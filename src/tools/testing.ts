import { z } from 'zod';
import fs from 'fs/promises';
import { readDb, getRequests, getEnvironments, type InsomniaRequest } from '../insomnia-db.js';
import { sendInsomniaRequest, mergeEnvironments } from '../http-client.js';
import { getActiveEnvironmentId, getResponseHistory } from '../state.js';
import { runLoadTest } from '../loadtest.js';
import { parseCSV, parseJSONRows, runDataDriven } from '../datadriven.js';
import { validateFilePath } from '../security.js';

// ─── Shared env resolver ───────────────────────────────────────────────────

async function resolveEnv(dbDir: string, workspaceId: string, envId?: string) {
  const envs = await getEnvironments(dbDir, workspaceId);
  const baseEnv = envs.find((e) => e.parentId === workspaceId);
  const activeId = envId ?? (await getActiveEnvironmentId(dbDir, workspaceId));
  const activeEnv = activeId
    ? envs.find((e) => e._id === activeId)
    : envs.find((e) => e.parentId === baseEnv?._id);
  return mergeEnvironments(baseEnv, activeEnv);
}

async function resolveWorkspace(dbDir: string, requestId: string): Promise<string | undefined> {
  const docs = await readDb(dbDir);
  let current = docs.find((d) => d._id === requestId);
  while (current) {
    if (current.type === 'Workspace') return current._id;
    current = docs.find((d) => d._id === current?.parentId);
  }
  return undefined;
}

// ─── JUnit XML builder ─────────────────────────────────────────────────────

function buildJUnit(
  suiteName: string,
  cases: { name: string; passed: boolean; durationMs: number; message?: string }[],
): string {
  const total = cases.length;
  const failures = cases.filter((c) => !c.passed).length;
  const time = (cases.reduce((s, c) => s + c.durationMs, 0) / 1000).toFixed(3);

  const caseXml = cases
    .map((c) => {
      const t = (c.durationMs / 1000).toFixed(3);
      if (c.passed) return `    <testcase name="${escXML(c.name)}" time="${t}" />`;
      return `    <testcase name="${escXML(c.name)}" time="${t}">\n      <failure>${escXML(c.message ?? 'Assertion failed')}</failure>\n    </testcase>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="${escXML(suiteName)}" tests="${total}" failures="${failures}" time="${time}">
${caseXml}
</testsuite>`;
}

function escXML(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── Tools ────────────────────────────────────────────────────────────────

export const testingTools = [
  // ── Load test ─────────────────────────────────────────────────────────────
  {
    name: 'load_test',
    description:
      'Run a load test against a stored request. Reports p50/p90/p95/p99 latency, RPS, status code distribution, and error rate.',
    inputSchema: z.object({
      request_id: z.string(),
      concurrency: z.number().int().min(1).max(100).default(10).describe('Simultaneous requests'),
      total_requests: z.number().int().min(1).max(10000).default(100),
      think_time_ms: z.number().int().min(0).optional().describe('Pause between batches (ms)'),
      timeout_ms: z.number().int().optional().default(10000),
      environment_id: z.string().optional(),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        request_id: string;
        concurrency: number;
        total_requests: number;
        think_time_ms?: number;
        timeout_ms?: number;
        environment_id?: string;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      const workspaceId = await resolveWorkspace(dbDir, req._id);
      const env = workspaceId ? await resolveEnv(dbDir, workspaceId, input.environment_id) : {};

      const result = await runLoadTest(
        req,
        env,
        {
          concurrency: input.concurrency,
          totalRequests: input.total_requests,
          thinkTimeMs: input.think_time_ms,
          timeoutMs: input.timeout_ms ?? 10000,
        },
        input.confirmed,
      );

      return {
        request: { id: req._id, name: req.name, method: req.method },
        ...result,
        summary: `${result.completed} req @ ${result.requestsPerSecond} RPS — p95: ${result.latency.p95}ms — errors: ${result.failed}/${result.totalRequests}`,
      };
    },
  },

  // ── Contract test ─────────────────────────────────────────────────────────
  {
    name: 'contract_test',
    description:
      'Send a request and check the response against a stored expected JSON schema. Fails if the response structure has drifted (missing fields, type changes).',
    inputSchema: z.object({
      request_id: z.string(),
      expected_schema: z.record(z.unknown()).describe('JSON Schema object to validate against'),
      environment_id: z.string().optional(),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        request_id: string;
        expected_schema: Record<string, unknown>;
        environment_id?: string;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      const workspaceId = await resolveWorkspace(dbDir, req._id);
      const env = workspaceId ? await resolveEnv(dbDir, workspaceId, input.environment_id) : {};
      const result = await sendInsomniaRequest(req, env, dbDir, docs, input.confirmed);

      let parsed: unknown;
      try {
        parsed = JSON.parse(result.body);
      } catch {
        return { passed: false, reason: 'Response is not valid JSON', status: result.status };
      }

      // Simple structural validator
      const violations: string[] = [];
      function validate(schema: Record<string, unknown>, data: unknown, path: string) {
        const type = schema['type'] as string | undefined;
        if (type) {
          const actualType = Array.isArray(data) ? 'array' : data === null ? 'null' : typeof data;
          if (actualType !== type) {
            violations.push(`${path}: expected ${type}, got ${actualType}`);
            return;
          }
        }
        if (type === 'object' || schema['properties']) {
          const props = (schema['properties'] ?? {}) as Record<string, Record<string, unknown>>;
          const required = (schema['required'] ?? []) as string[];
          const obj = data as Record<string, unknown>;
          for (const key of required) {
            if (!(key in obj)) violations.push(`${path}.${key}: required field missing`);
          }
          for (const [key, subSchema] of Object.entries(props)) {
            if (key in obj) validate(subSchema, obj[key], `${path}.${key}`);
          }
        }
        if (type === 'array' && schema['items'] && Array.isArray(data) && data.length > 0) {
          validate(schema['items'] as Record<string, unknown>, data[0], `${path}[0]`);
        }
      }

      validate(input.expected_schema, parsed, 'root');

      return {
        passed: violations.length === 0,
        violations,
        status: result.status,
        durationMs: result.durationMs,
        request: { name: req.name, method: req.method },
      };
    },
  },

  // ── Health monitor ────────────────────────────────────────────────────────
  {
    name: 'health_check',
    description:
      'Run a set of requests and report their health (status, latency, pass/fail). Good for a quick smoke test of all endpoints in a workspace.',
    inputSchema: z.object({
      workspace_id: z.string(),
      environment_id: z.string().optional(),
      expected_status: z.number().int().optional().default(200),
      timeout_ms: z.number().int().optional().default(10000),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        workspace_id: string;
        environment_id?: string;
        expected_status?: number;
        timeout_ms?: number;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const requests = await getRequests(dbDir, input.workspace_id);
      const env = await resolveEnv(dbDir, input.workspace_id, input.environment_id);
      const expected = input.expected_status ?? 200;

      const results = await Promise.all(
        requests.map(async (req) => {
          const start = Date.now();
          try {
            const result = await sendInsomniaRequest(req, env, dbDir, docs, input.confirmed);
            return {
              id: req._id,
              name: req.name,
              method: req.method,
              url: result.url,
              status: result.status,
              durationMs: result.durationMs,
              passed: result.status === expected,
            };
          } catch (err) {
            return {
              id: req._id,
              name: req.name,
              method: req.method,
              url: req.url,
              status: 0,
              durationMs: Date.now() - start,
              passed: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );

      const passed = results.filter((r) => r.passed).length;
      return {
        total: results.length,
        passed,
        failed: results.length - passed,
        allHealthy: passed === results.length,
        results,
      };
    },
  },

  // ── Data-driven testing ───────────────────────────────────────────────────
  {
    name: 'run_data_driven',
    description:
      'Run a request once per row of CSV or JSON data, substituting row values as {{ variables }}. Returns pass/fail per row. Useful for bulk testing with different inputs.',
    inputSchema: z.object({
      request_id: z.string(),
      data: z.string().describe('CSV string (with headers) or JSON array of objects'),
      format: z.enum(['csv', 'json']).default('csv'),
      environment_id: z.string().optional(),
      expected_status: z.number().int().optional().default(200),
      stop_on_failure: z.boolean().optional().default(false),
      limit: z.number().int().min(1).max(1000).optional().describe('Max rows to process'),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        request_id: string;
        data: string;
        format: 'csv' | 'json';
        environment_id?: string;
        expected_status?: number;
        stop_on_failure?: boolean;
        limit?: number;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      const rows = input.format === 'csv' ? parseCSV(input.data) : parseJSONRows(input.data);
      if (rows.length === 0) throw new Error('No data rows found in input');

      const workspaceId = await resolveWorkspace(dbDir, req._id);
      const baseEnv = workspaceId ? await resolveEnv(dbDir, workspaceId, input.environment_id) : {};

      const results = await runDataDriven(
        req,
        rows,
        {
          baseEnv,
          stopOnFailure: input.stop_on_failure,
          expectedStatus: input.expected_status,
          limit: input.limit,
          confirmed: input.confirmed,
        },
        dbDir,
        docs,
      );

      const passed = results.filter((r) => r.passed).length;
      return {
        totalRows: rows.length,
        processed: results.length,
        passed,
        failed: results.length - passed,
        results,
      };
    },
  },

  // ── Response history trend ────────────────────────────────────────────────
  {
    name: 'response_trend',
    description:
      'Analyse the response history for a request over time. Shows latency trends, status code changes, and flags when it started failing.',
    inputSchema: z.object({ request_id: z.string() }),
    async handler(input: { request_id: string }, dbDir: string) {
      const history = await getResponseHistory(dbDir, input.request_id);
      if (history.length === 0) return { message: 'No history found', history: [] };

      const latencies = history.map((h) => h.durationMs).sort((a, b) => a - b);
      const mean = latencies.reduce((a, b) => a + b, 0) / latencies.length;
      const p95 = latencies[Math.ceil(latencies.length * 0.95) - 1] ?? 0;

      const statusChanges = [];
      for (let i = 1; i < history.length; i++) {
        if (history[i]!.status !== history[i - 1]!.status) {
          statusChanges.push({
            at: new Date(history[i]!.timestamp).toISOString(),
            from: history[i - 1]!.status,
            to: history[i]!.status,
          });
        }
      }

      const firstFailure = history.find((h) => h.status >= 400 || h.status === 0);

      return {
        requestId: input.request_id,
        samples: history.length,
        latency: {
          mean: Math.round(mean),
          p95,
          min: latencies[0],
          max: latencies[latencies.length - 1],
        },
        statusCodes: history.reduce(
          (acc, h) => {
            const k = String(h.status);
            acc[k] = (acc[k] ?? 0) + 1;
            return acc;
          },
          {} as Record<string, number>,
        ),
        statusChanges,
        firstFailure: firstFailure
          ? { at: new Date(firstFailure.timestamp).toISOString(), status: firstFailure.status }
          : null,
        timeline: history.map((h) => ({
          at: new Date(h.timestamp).toISOString(),
          status: h.status,
          durationMs: h.durationMs,
        })),
      };
    },
  },

  // ── JUnit XML export ──────────────────────────────────────────────────────
  {
    name: 'export_junit',
    description:
      'Run assertions on multiple requests and export the results as JUnit XML — compatible with GitHub Actions, GitLab CI, and Jenkins test reporters.',
    inputSchema: z.object({
      workspace_id: z.string(),
      environment_id: z.string().optional(),
      suite_name: z.string().optional().default('Insomnia API Tests'),
      expected_status: z.number().int().optional().default(200),
      output_path: z.string().optional().describe('File path to write JUnit XML (optional)'),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        workspace_id: string;
        environment_id?: string;
        suite_name?: string;
        expected_status?: number;
        output_path?: string;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const requests = await getRequests(dbDir, input.workspace_id);
      const env = await resolveEnv(dbDir, input.workspace_id, input.environment_id);
      const expected = input.expected_status ?? 200;

      const cases = await Promise.all(
        requests.map(async (req) => {
          try {
            const result = await sendInsomniaRequest(req, env, dbDir, docs, input.confirmed);
            const passed = result.status === expected;
            return {
              name: `${req.method} ${req.name}`,
              passed,
              durationMs: result.durationMs,
              message: passed ? undefined : `Expected status ${expected}, got ${result.status}`,
            };
          } catch (err) {
            return {
              name: `${req.method} ${req.name}`,
              passed: false,
              durationMs: 0,
              message: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );

      const xml = buildJUnit(input.suite_name ?? 'Insomnia API Tests', cases);

      if (input.output_path) {
        const safeOutputPath = validateFilePath(input.output_path);
        await fs.writeFile(safeOutputPath, xml, 'utf-8');
      }

      return {
        passed: cases.filter((c) => c.passed).length,
        failed: cases.filter((c) => !c.passed).length,
        total: cases.length,
        xml,
        writtenTo: input.output_path ?? null,
      };
    },
  },
] as const;
