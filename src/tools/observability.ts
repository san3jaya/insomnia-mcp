import { z } from 'zod';
import { readDb, getRequests, getEnvironments, type InsomniaRequest } from '../insomnia-db.js';
import { mergeEnvironments } from '../http-client.js';
import { getActiveEnvironmentId } from '../state.js';
import { inspectSSL, followRedirects, lintRequest } from '../observability.js';
import {
  startMockServer,
  stopMockServer,
  getMockServerLog,
  getRunningServers,
  type MockRoute,
} from '../mock-server.js';

// ─── Tools ────────────────────────────────────────────────────────────────

export const observabilityTools = [
  // ── SSL inspector ─────────────────────────────────────────────────────────
  {
    name: 'inspect_ssl',
    description:
      'Inspect the TLS/SSL certificate for any HTTPS URL. Returns subject, issuer, expiry date, SANs, cipher suite, and days until expiry.',
    inputSchema: z.object({
      url: z.string().describe('HTTPS URL or hostname to inspect'),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(input: { url: string; confirmed?: boolean }, _dbDir: string) {
      const cert = await inspectSSL(input.url, input.confirmed);
      return {
        ...cert,
        status: cert.expired ? 'EXPIRED' : cert.daysUntilExpiry < 30 ? 'EXPIRING_SOON' : 'VALID',
        warning: cert.expired
          ? '⚠️ Certificate has expired!'
          : cert.daysUntilExpiry < 30
            ? `⚠️ Certificate expires in ${cert.daysUntilExpiry} days`
            : null,
      };
    },
  },

  // ── Redirect follower ─────────────────────────────────────────────────────
  {
    name: 'follow_redirects',
    description:
      'Trace the full redirect chain for a URL. Shows each hop, status code, Location header, and duration.',
    inputSchema: z.object({
      url: z.string().describe('Starting URL'),
      max_hops: z.number().int().min(1).max(30).optional().default(15),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(input: { url: string; max_hops?: number; confirmed?: boolean }, _dbDir: string) {
      const hops = await followRedirects(input.url, input.max_hops ?? 15, input.confirmed);
      const final = hops[hops.length - 1];
      return {
        hopCount: hops.length,
        finalUrl: final?.url ?? input.url,
        finalStatus: final?.status ?? 0,
        totalDurationMs: hops.reduce((s, h) => s + h.durationMs, 0),
        hops,
        isRedirectLoop: hops.length >= (input.max_hops ?? 15),
      };
    },
  },

  // ── Request linter ────────────────────────────────────────────────────────
  {
    name: 'lint_request',
    description:
      'Lint a stored request for common problems: unresolved variables, missing Content-Type, hardcoded secrets, invalid JSON body, GET with body, duplicate headers.',
    inputSchema: z.object({
      request_id: z.string(),
      environment_id: z.string().optional(),
    }),
    async handler(input: { request_id: string; environment_id?: string }, dbDir: string) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      // Resolve env
      let env: Record<string, unknown> = {};
      let current = docs.find((d) => d._id === req.parentId);
      while (current) {
        if (current.type === 'Workspace') {
          const envs = await getEnvironments(dbDir, current._id);
          const base = envs.find((e) => e.parentId === current!._id);
          const activeId = await getActiveEnvironmentId(dbDir, current._id);
          const active = activeId ? envs.find((e) => e._id === activeId) : undefined;
          env = mergeEnvironments(base, active);
          break;
        }
        current = docs.find((d) => d._id === current?.parentId);
      }

      const issues = lintRequest(req, env);
      const errors = issues.filter((i) => i.severity === 'error');
      const warnings = issues.filter((i) => i.severity === 'warning');
      const infos = issues.filter((i) => i.severity === 'info');

      return {
        request: { id: req._id, name: req.name, method: req.method },
        summary: `${errors.length} errors, ${warnings.length} warnings, ${infos.length} info`,
        clean: issues.length === 0,
        issues,
      };
    },
  },

  // ── Lint workspace ────────────────────────────────────────────────────────
  {
    name: 'lint_workspace',
    description:
      'Lint all requests in a workspace and return a summary of issues. Good for running before a release.',
    inputSchema: z.object({
      workspace_id: z.string(),
      min_severity: z.enum(['error', 'warning', 'info']).optional().default('warning'),
    }),
    async handler(
      input: { workspace_id: string; min_severity?: 'error' | 'warning' | 'info' },
      dbDir: string,
    ) {
      const _docs = await readDb(dbDir);
      const requests = await getRequests(dbDir, input.workspace_id);
      const envs = await getEnvironments(dbDir, input.workspace_id);
      const base = envs.find((e) => e.parentId === input.workspace_id);
      const activeId = await getActiveEnvironmentId(dbDir, input.workspace_id);
      const active = activeId ? envs.find((e) => e._id === activeId) : undefined;
      const env = mergeEnvironments(base, active);

      const severityOrder = { error: 0, warning: 1, info: 2 };
      const minOrder = severityOrder[input.min_severity ?? 'warning'];

      const results = requests
        .map((req) => {
          const issues = lintRequest(req, env).filter((i) => severityOrder[i.severity] <= minOrder);
          return {
            id: req._id,
            name: req.name,
            method: req.method,
            issueCount: issues.length,
            issues,
          };
        })
        .filter((r) => r.issueCount > 0);

      const totalErrors = results
        .flatMap((r) => r.issues)
        .filter((i) => i.severity === 'error').length;
      const totalWarnings = results
        .flatMap((r) => r.issues)
        .filter((i) => i.severity === 'warning').length;

      return {
        totalRequests: requests.length,
        requestsWithIssues: results.length,
        totalErrors,
        totalWarnings,
        results,
      };
    },
  },

  // ── Start mock server ─────────────────────────────────────────────────────
  {
    name: 'start_mock_server',
    description:
      'Start a local HTTP mock server on a given port. Define routes with method, path, status, and response body. Useful for testing without a real backend.',
    inputSchema: z.object({
      port: z.number().int().min(1024).max(65535).default(4010),
      routes: z
        .array(
          z.object({
            method: z.string().default('*').describe("HTTP method or '*' for any"),
            path: z.string().describe("Exact path or prefix ending with * e.g. '/api/users*'"),
            status: z.number().int().default(200),
            body: z.string().default('{}'),
            headers: z.record(z.string()).optional(),
            delay_ms: z.number().int().optional().describe('Simulated delay in ms'),
          }),
        )
        .min(1),
      verbose: z.boolean().optional().default(false),
    }),
    async handler(
      input: {
        port: number;
        routes: {
          method: string;
          path: string;
          status: number;
          body: string;
          headers?: Record<string, string>;
          delay_ms?: number;
        }[];
        verbose?: boolean;
      },
      _dbDir: string,
    ) {
      const routes: MockRoute[] = input.routes.map((r) => ({
        method: r.method,
        path: r.path,
        status: r.status,
        body: r.body,
        headers: r.headers,
        delay: r.delay_ms,
      }));

      const handle = await startMockServer({ port: input.port, routes, verbose: input.verbose });

      return {
        started: true,
        port: handle.port,
        url: `http://localhost:${handle.port}`,
        routes: routes.length,
        message: `Mock server running at http://localhost:${handle.port} with ${routes.length} route(s)`,
      };
    },
  },

  // ── Stop mock server ──────────────────────────────────────────────────────
  {
    name: 'stop_mock_server',
    description: 'Stop a running mock server on a given port.',
    inputSchema: z.object({
      port: z.number().int(),
    }),
    async handler(input: { port: number }, _dbDir: string) {
      const stopped = await stopMockServer(input.port);
      return stopped
        ? { stopped: true, port: input.port }
        : { stopped: false, message: `No mock server running on port ${input.port}` };
    },
  },

  // ── Mock server log ───────────────────────────────────────────────────────
  {
    name: 'mock_server_log',
    description: 'View the request log for a running mock server.',
    inputSchema: z.object({
      port: z.number().int(),
    }),
    async handler(input: { port: number }, _dbDir: string) {
      const running = getRunningServers();
      const log = getMockServerLog(input.port);

      if (!log) {
        return {
          running: false,
          message: `No mock server on port ${input.port}. Running servers: ${running.join(', ') || 'none'}`,
        };
      }

      return {
        port: input.port,
        totalRequests: log.length,
        unmatched: log.filter((e) => !e.matchedRoute).length,
        log: log.slice(-50).map((e) => ({
          ...e,
          timestamp: new Date(e.timestamp).toISOString(),
        })),
      };
    },
  },
] as const;
