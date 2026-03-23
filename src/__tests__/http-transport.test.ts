/**
 * Integration tests for src/http-transport.ts.
 *
 * We spin up a real HTTP server on an ephemeral port (port 0) for each test
 * group so we can exercise the timing-safe auth, CORS allowlist, and
 * rate-limiter purely through the public interface — no private-function access
 * needed.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { startHttpServer, type HttpServerHandle } from '../http-transport.js';
import type { Config } from '../config.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    dbDir: '/tmp',
    transport: 'http',
    httpPort: 0, // ephemeral
    httpHost: '127.0.0.1',
    httpBasePath: '',
    cors: false,
    corsOrigins: [],
    httpAuthToken: '',
    tlsCert: '',
    tlsKey: '',
    rateLimitRpm: 0, // disabled by default in these tests
    verbose: false,
    ...overrides,
  };
}

function makeServer(): McpServer {
  return new McpServer({ name: 'test', version: '0.0.0' });
}

/** Minimal HTTP GET/POST helper that returns { status, headers, body } */
async function req(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const reqOpts: http.RequestOptions = {
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname + parsed.search,
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
    };
    const r = http.request(reqOpts, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on('error', reject);
    if (options.body) r.write(options.body);
    r.end();
  });
}

// ─── Health check (no auth) ──────────────────────────────────────────────────

describe('GET /health', () => {
  let handle: HttpServerHandle;

  beforeAll(async () => {
    handle = await startHttpServer(makeServer(), baseConfig(), 0);
  });

  afterAll(async () => {
    await handle.stop();
  });

  it('returns 200 with { status: "ok" }', async () => {
    const r = await req(`${handle.url}/health`);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ status: 'ok' });
  });

  it('returns JSON content-type', async () => {
    const r = await req(`${handle.url}/health`);
    expect(r.headers['content-type']).toContain('application/json');
  });
});

// ─── Auth guard ──────────────────────────────────────────────────────────────

describe('timing-safe auth', () => {
  let handle: HttpServerHandle;
  const TOKEN = 'super-secret-token-abc123';

  beforeAll(async () => {
    handle = await startHttpServer(makeServer(), baseConfig({ httpAuthToken: TOKEN }), 0);
  });

  afterAll(async () => {
    await handle.stop();
  });

  it('returns 401 with no Authorization header', async () => {
    const r = await req(`${handle.url}/mcp`, { method: 'POST' });
    expect(r.status).toBe(401);
  });

  it('returns 401 with wrong token', async () => {
    const r = await req(`${handle.url}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(r.status).toBe(401);
  });

  it('returns 401 with correct prefix but truncated token', async () => {
    const r = await req(`${handle.url}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN.slice(0, -1)}` },
    });
    expect(r.status).toBe(401);
  });

  it('returns 401 with correct token but extra character appended', async () => {
    const r = await req(`${handle.url}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}X` },
    });
    expect(r.status).toBe(401);
  });

  it('proceeds past 401 with correct Bearer token (reaches MCP layer)', async () => {
    // The MCP layer will return 4xx/5xx since we didn't send a valid JSON-RPC
    // body, but the key assertion is: status is NOT 401.
    const r = await req(`${handle.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    expect(r.status).not.toBe(401);
  });

  it('health endpoint is exempt from auth', async () => {
    // No Authorization header — health should still be 200
    const r = await req(`${handle.url}/health`);
    expect(r.status).toBe(200);
  });

  it('info endpoint is exempt from auth', async () => {
    const r = await req(`${handle.url}/info`);
    expect(r.status).toBe(200);
  });
});

// ─── No auth configured ───────────────────────────────────────────────────────

describe('no auth configured', () => {
  let handle: HttpServerHandle;

  beforeAll(async () => {
    handle = await startHttpServer(makeServer(), baseConfig({ httpAuthToken: '' }), 0);
  });

  afterAll(async () => {
    await handle.stop();
  });

  it('allows request with no Authorization header when no auth token set', async () => {
    const r = await req(`${handle.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(r.status).not.toBe(401);
  });
});

// ─── CORS ────────────────────────────────────────────────────────────────────

describe('CORS headers — no allowlist (wildcard fallback)', () => {
  let handle: HttpServerHandle;

  beforeAll(async () => {
    handle = await startHttpServer(makeServer(), baseConfig({ cors: true, corsOrigins: [] }), 0);
  });

  afterAll(async () => {
    await handle.stop();
  });

  it('responds to OPTIONS preflight with 204', async () => {
    const r = await req(`${handle.url}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://example.com' },
    });
    expect(r.status).toBe(204);
  });

  it('sets Access-Control-Allow-Origin: * when no allowlist', async () => {
    const r = await req(`${handle.url}/health`, {
      headers: { Origin: 'https://example.com' },
    });
    expect(r.headers['access-control-allow-origin']).toBe('*');
  });

  it('does NOT set Allow-Credentials with wildcard origin', async () => {
    const r = await req(`${handle.url}/health`, {
      headers: { Origin: 'https://example.com' },
    });
    expect(r.headers['access-control-allow-credentials']).toBeUndefined();
  });
});

describe('CORS headers — with allowlist', () => {
  let handle: HttpServerHandle;
  const ALLOWED = 'https://app.example.com';
  const OTHER = 'https://evil.example.com';

  beforeAll(async () => {
    handle = await startHttpServer(
      makeServer(),
      baseConfig({ cors: true, corsOrigins: [ALLOWED] }),
      0,
    );
  });

  afterAll(async () => {
    await handle.stop();
  });

  it('reflects the allowlisted origin back', async () => {
    const r = await req(`${handle.url}/health`, {
      headers: { Origin: ALLOWED },
    });
    expect(r.headers['access-control-allow-origin']).toBe(ALLOWED);
  });

  it('sets Allow-Credentials: true for allowlisted origin', async () => {
    const r = await req(`${handle.url}/health`, {
      headers: { Origin: ALLOWED },
    });
    expect(r.headers['access-control-allow-credentials']).toBe('true');
  });

  it('does NOT reflect a non-allowlisted origin', async () => {
    const r = await req(`${handle.url}/health`, {
      headers: { Origin: OTHER },
    });
    expect(r.headers['access-control-allow-origin']).not.toBe(OTHER);
  });

  it('falls back to first allowed origin for non-allowlisted origin', async () => {
    const r = await req(`${handle.url}/health`, {
      headers: { Origin: OTHER },
    });
    expect(r.headers['access-control-allow-origin']).toBe(ALLOWED);
  });
});

describe('CORS disabled', () => {
  let handle: HttpServerHandle;

  beforeAll(async () => {
    handle = await startHttpServer(makeServer(), baseConfig({ cors: false }), 0);
  });

  afterAll(async () => {
    await handle.stop();
  });

  it('does not set Access-Control-Allow-Origin when cors=false', async () => {
    const r = await req(`${handle.url}/health`, {
      headers: { Origin: 'https://example.com' },
    });
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });
});

// ─── Rate limiter ─────────────────────────────────────────────────────────────

describe('rate limiter', () => {
  let handle: HttpServerHandle;

  beforeAll(async () => {
    // Very low limit (3 RPM) so tests don't take long
    handle = await startHttpServer(makeServer(), baseConfig({ rateLimitRpm: 3 }), 0);
  });

  afterAll(async () => {
    await handle.stop();
  });

  it('allows requests below the limit', async () => {
    // First 3 requests should succeed (not 429)
    for (let i = 0; i < 3; i++) {
      const r = await req(`${handle.url}/health`);
      expect(r.status).not.toBe(429);
    }
  });

  it('returns 429 after exceeding the limit', async () => {
    // We already sent 3 in the previous test — send more now.
    // Because vitest may run test cases within the same describe sequentially
    // and the rate limiter uses a 60s window tied to the same IP (127.0.0.1),
    // the counter carries over.
    const r = await req(`${handle.url}/health`);
    expect(r.status).toBe(429);
  });

  it('429 response includes Retry-After header', async () => {
    const r = await req(`${handle.url}/health`);
    expect(r.status).toBe(429);
    expect(r.headers['retry-after']).toBe('60');
  });

  it('429 response has JSON error body', async () => {
    const r = await req(`${handle.url}/health`);
    expect(r.status).toBe(429);
    const body = JSON.parse(r.body);
    expect(body).toHaveProperty('error');
  });
});

describe('rate limiter disabled (rpm=0)', () => {
  let handle: HttpServerHandle;

  beforeAll(async () => {
    handle = await startHttpServer(makeServer(), baseConfig({ rateLimitRpm: 0 }), 0);
  });

  afterAll(async () => {
    await handle.stop();
  });

  it('never returns 429 when rate limiting is disabled', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => req(`${handle.url}/health`)),
    );
    for (const r of results) {
      expect(r.status).not.toBe(429);
    }
  });
});

// ─── 404 for unknown paths ────────────────────────────────────────────────────

describe('404 handling', () => {
  let handle: HttpServerHandle;

  beforeAll(async () => {
    handle = await startHttpServer(makeServer(), baseConfig(), 0);
  });

  afterAll(async () => {
    await handle.stop();
  });

  it('returns 404 for unknown paths', async () => {
    const r = await req(`${handle.url}/unknown-path`);
    expect(r.status).toBe(404);
  });

  it('404 body includes known endpoints', async () => {
    const r = await req(`${handle.url}/unknown-path`);
    const body = JSON.parse(r.body);
    expect(body).toHaveProperty('endpoints');
  });
});
