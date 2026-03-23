/**
 * HTTP + SSE transport for insomnia-mcp.
 *
 * Implements the MCP Streamable HTTP transport spec:
 *   POST /mcp        — send a JSON-RPC message, get a response (or start a stream)
 *   GET  /mcp        — open an SSE stream for server-initiated messages
 *   DELETE /mcp      — close a session
 *   GET  /health     — simple health check (no auth required)
 *   GET  /info       — server info: version, tool count, db path
 *
 * Security features:
 *   - Timing-safe bearer token comparison (prevents timing attacks)
 *   - CORS allowlist (prevents reflected-origin misconfiguration)
 *   - Optional TLS via cert+key file paths (enables HTTPS)
 *   - Per-IP sliding-window rate limiting (prevents DoS)
 *   - Warns when listening on non-loopback without TLS
 *
 * Compatible with:
 *   - VS Code MCP extension (http transport)
 *   - Cursor (http transport)
 *   - Any tool that supports MCP over HTTP/SSE
 *   - Direct REST calls via curl / Postman
 */

import http from 'http';
import https from 'https';
import fs from 'fs';
import crypto from 'crypto';
import { type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Config } from './config.js';

// ─── Types ─────────────────────────────────────────────────────────────────

export interface HttpServerHandle {
  port: number;
  host: string;
  url: string;
  stop: () => Promise<void>;
}

// ─── CORS headers ──────────────────────────────────────────────────────────

/**
 * Add CORS response headers.
 *
 * If corsOrigins is non-empty, only reflect the origin if it appears in the
 * allowlist — this prevents the classic "reflect any origin" misconfiguration.
 * If corsOrigins is empty (no allowlist configured), fall back to '*'.
 */
function addCORSHeaders(
  res: http.ServerResponse,
  origin: string,
  enableCors: boolean,
  corsOrigins: string[],
): void {
  if (!enableCors) return;

  let allowedOrigin: string;
  if (corsOrigins.length > 0) {
    // Only reflect the origin if it's explicitly allowlisted
    allowedOrigin = corsOrigins.includes(origin) ? origin : corsOrigins[0]!;
  } else {
    // No allowlist configured — use wildcard (no credentials allowed)
    allowedOrigin = '*';
  }

  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Mcp-Session-Id, Last-Event-ID',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  res.setHeader('Access-Control-Max-Age', '86400');
  // Only set Allow-Credentials when using a specific origin (not '*')
  if (allowedOrigin !== '*') {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
}

// ─── Timing-safe auth check ────────────────────────────────────────────────

/**
 * Constant-time bearer token comparison.
 * Using === would allow timing attacks to enumerate the token character-by-character.
 */
function checkAuth(req: http.IncomingMessage, authToken: string): boolean {
  if (!authToken) return true;
  const header = req.headers['authorization'] ?? '';
  const expected = `Bearer ${authToken}`;
  // Must check length first — timingSafeEqual requires equal-length buffers
  if (header.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(header), Buffer.from(expected));
}

// ─── Rate limiter ───────────────────────────────────────────────────────────

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

function createRateLimiter(rpm: number): ((ip: string) => boolean) | null {
  if (rpm <= 0) return null;

  const store = new Map<string, RateLimitEntry>();
  const windowMs = 60_000;

  // Prune stale entries every minute to avoid memory leaks
  const pruneInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of store) {
      if (now >= entry.resetAt) store.delete(key);
    }
  }, windowMs);
  // Unref so this interval does not prevent process exit
  pruneInterval.unref();

  return (ip: string): boolean => {
    const now = Date.now();
    const entry = store.get(ip);

    if (!entry || now >= entry.resetAt) {
      store.set(ip, { count: 1, resetAt: now + windowMs });
      return true; // allowed
    }

    entry.count++;
    if (entry.count > rpm) return false; // rate limited
    return true;
  };
}

// ─── Main HTTP server ──────────────────────────────────────────────────────

export async function startHttpServer(
  mcpServer: McpServer,
  config: Config,
  toolCount: number,
): Promise<HttpServerHandle> {
  const base = config.httpBasePath.replace(/\/$/, '');
  const mcpPath = `${base}/mcp`;
  const healthPath = `${base}/health`;
  const infoPath = `${base}/info`;

  const checkRate = createRateLimiter(config.rateLimitRpm);

  // One transport per session, keyed by Mcp-Session-Id
  const transports = new Map<string, StreamableHTTPServerTransport>();

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const origin = req.headers['origin'] ?? '';
    const url = req.url?.split('?')[0] ?? '/';
    const method = req.method ?? 'GET';

    addCORSHeaders(res, origin, config.cors, config.corsOrigins);

    // Handle preflight
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // ── Rate limiting ──────────────────────────────────────────────────────
    if (checkRate) {
      const ip =
        (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ??
        req.socket.remoteAddress ??
        'unknown';
      if (!checkRate(ip)) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': '60',
        });
        res.end(JSON.stringify({ error: 'Too many requests. Retry after 60 seconds.' }));
        return;
      }
    }

    // ── Health check (no auth) ─────────────────────────────────────────────
    if (url === healthPath && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', timestamp: new Date().toISOString() }));
      return;
    }

    // ── Server info (no auth) ──────────────────────────────────────────────
    if (url === infoPath && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          name: 'insomnia-mcp',
          version: '4.0.0',
          tools: toolCount,
          transport: 'http+sse',
          mcpEndpoint: mcpPath,
        }),
      );
      return;
    }

    // ── Auth guard for all MCP routes ──────────────────────────────────────
    if (!checkAuth(req, config.httpAuthToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    // ── MCP routes ─────────────────────────────────────────────────────────
    if (url === mcpPath) {
      // POST — incoming JSON-RPC message
      if (method === 'POST') {
        const sessionId = req.headers['mcp-session-id'] as string | undefined;

        // Reuse existing transport or create a new one
        let transport = sessionId ? transports.get(sessionId) : undefined;

        if (!transport) {
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            onsessioninitialized: (id) => {
              transports.set(id, transport!);
            },
          });

          transport.onclose = () => {
            const id = transport!.sessionId;
            if (id) transports.delete(id);
          };

          await mcpServer.connect(transport);
        }

        await transport.handleRequest(req, res);
        return;
      }

      // GET — SSE stream
      if (method === 'GET') {
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        const transport = sessionId ? transports.get(sessionId) : undefined;

        if (!transport) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No session. Send a POST first to initialise.' }));
          return;
        }

        await transport.handleRequest(req, res);
        return;
      }

      // DELETE — close session
      if (method === 'DELETE') {
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        if (sessionId) {
          const transport = transports.get(sessionId);
          await transport?.close();
          transports.delete(sessionId);
        }
        res.writeHead(204);
        res.end();
        return;
      }
    }

    // ── 404 ────────────────────────────────────────────────────────────────
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: 'Not found',
        endpoints: { mcp: mcpPath, health: healthPath, info: infoPath },
      }),
    );
  };

  // ── TLS detection ──────────────────────────────────────────────────────────
  const useTls = Boolean(config.tlsCert && config.tlsKey);

  let server: http.Server | https.Server;

  if (useTls) {
    const cert = fs.readFileSync(config.tlsCert, 'utf-8');
    const key = fs.readFileSync(config.tlsKey, 'utf-8');
    server = https.createServer({ cert, key }, handler);
  } else {
    server = http.createServer(handler);

    // Warn when binding to a non-loopback address without TLS
    const isLoopback =
      config.httpHost === '127.0.0.1' ||
      config.httpHost === '::1' ||
      config.httpHost === 'localhost';
    if (!isLoopback) {
      process.stderr.write(
        `[SECURITY WARNING] HTTP transport is listening on ${config.httpHost} without TLS.\n` +
          `  All traffic (including auth tokens) is transmitted in plaintext.\n` +
          `  Set tlsCert and tlsKey in your config to enable HTTPS, or use a TLS-terminating reverse proxy.\n`,
      );
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.listen(config.httpPort, config.httpHost, () => resolve());
    server.once('error', reject);
  });

  // Use the actual bound port (important when config.httpPort is 0 for ephemeral)
  const boundAddress = server.address();
  const boundPort =
    boundAddress && typeof boundAddress === 'object' ? boundAddress.port : config.httpPort;

  const scheme = useTls ? 'https' : 'http';
  const url = `${scheme}://${config.httpHost}:${boundPort}`;

  return {
    port: boundPort,
    host: config.httpHost,
    url,
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
