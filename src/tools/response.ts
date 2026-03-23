import { z } from 'zod';
import { readDb, getEnvironments } from '../insomnia-db.js';
import { sendInsomniaRequest, mergeEnvironments } from '../http-client.js';
import { getActiveEnvironmentId } from '../state.js';
import { extractJsonPath } from '../template.js';
import type { InsomniaRequest } from '../insomnia-db.js';

// ─── Schema inference ──────────────────────────────────────────────────────

type JsonSchema =
  | { type: 'object'; properties: Record<string, JsonSchema>; required: string[] }
  | { type: 'array'; items: JsonSchema }
  | { type: 'string' | 'number' | 'integer' | 'boolean' | 'null' }
  | { type: 'unknown' };

function inferSchema(value: unknown, depth = 0): JsonSchema {
  if (depth > 8) return { type: 'unknown' };
  if (value === null) return { type: 'null' };
  if (typeof value === 'boolean') return { type: 'boolean' };
  if (typeof value === 'string') return { type: 'string' };
  if (typeof value === 'number')
    return Number.isInteger(value) ? { type: 'integer' } : { type: 'number' };
  if (Array.isArray(value)) {
    if (value.length === 0) return { type: 'array', items: { type: 'unknown' } };
    // Merge schemas of first 5 items
    const itemSchemas = value.slice(0, 5).map((v) => inferSchema(v, depth + 1));
    return { type: 'array', items: mergeSchemas(itemSchemas) };
  }
  if (typeof value === 'object') {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      properties[k] = inferSchema(v, depth + 1);
      required.push(k);
    }
    return { type: 'object', properties, required };
  }
  return { type: 'unknown' };
}

function mergeSchemas(schemas: JsonSchema[]): JsonSchema {
  if (schemas.length === 1) return schemas[0]!;
  const types = new Set(schemas.map((s) => s.type));
  if (types.size === 1) return schemas[0]!;
  // Mixed types — return first as representative
  return schemas[0]!;
}

// ─── Response diff ─────────────────────────────────────────────────────────

interface DiffEntry {
  path: string;
  type: 'added' | 'removed' | 'changed' | 'type_changed';
  a?: unknown;
  b?: unknown;
}

function diffValues(a: unknown, b: unknown, path: string, diffs: DiffEntry[]): void {
  if (a === b) return;

  const ta = Array.isArray(a) ? 'array' : typeof a;
  const tb = Array.isArray(b) ? 'array' : typeof b;

  if (ta !== tb) {
    diffs.push({ path, type: 'type_changed', a: `${ta}`, b: `${tb}` });
    return;
  }

  if (ta === 'object' && a !== null && b !== null) {
    const keysA = new Set(Object.keys(a as object));
    const keysB = new Set(Object.keys(b as object));
    for (const k of keysA) {
      if (!keysB.has(k))
        diffs.push({ path: `${path}.${k}`, type: 'removed', a: (a as Record<string, unknown>)[k] });
      else
        diffValues(
          (a as Record<string, unknown>)[k],
          (b as Record<string, unknown>)[k],
          `${path}.${k}`,
          diffs,
        );
    }
    for (const k of keysB) {
      if (!keysA.has(k))
        diffs.push({ path: `${path}.${k}`, type: 'added', b: (b as Record<string, unknown>)[k] });
    }
    return;
  }

  if (ta === 'array') {
    const arrA = a as unknown[];
    const arrB = b as unknown[];
    const maxLen = Math.max(arrA.length, arrB.length);
    for (let i = 0; i < maxLen; i++) {
      if (i >= arrA.length) diffs.push({ path: `${path}[${i}]`, type: 'added', b: arrB[i] });
      else if (i >= arrB.length) diffs.push({ path: `${path}[${i}]`, type: 'removed', a: arrA[i] });
      else diffValues(arrA[i], arrB[i], `${path}[${i}]`, diffs);
    }
    return;
  }

  diffs.push({ path, type: 'changed', a, b });
}

// ─── Assertion engine ──────────────────────────────────────────────────────

interface AssertionResult {
  passed: boolean;
  assertion: string;
  actual?: unknown;
  expected?: unknown;
  message?: string;
}

function runAssertion(
  assertion: {
    type: 'status' | 'header' | 'body_path' | 'body_contains' | 'duration';
    expected: unknown;
    path?: string;
    header?: string;
    operator?: 'eq' | 'neq' | 'gt' | 'lt' | 'gte' | 'lte' | 'contains' | 'exists';
  },
  result: { status: number; headers: Record<string, string>; body: string; durationMs: number },
): AssertionResult {
  const op = assertion.operator ?? 'eq';

  const compare = (actual: unknown, expected: unknown): boolean => {
    if (op === 'eq') return String(actual) === String(expected);
    if (op === 'neq') return String(actual) !== String(expected);
    if (op === 'gt') return Number(actual) > Number(expected);
    if (op === 'lt') return Number(actual) < Number(expected);
    if (op === 'gte') return Number(actual) >= Number(expected);
    if (op === 'lte') return Number(actual) <= Number(expected);
    if (op === 'contains') return String(actual).includes(String(expected));
    if (op === 'exists') return actual !== undefined && actual !== null;
    return false;
  };

  if (assertion.type === 'status') {
    const passed = compare(result.status, assertion.expected);
    return {
      passed,
      assertion: `status ${op} ${assertion.expected}`,
      actual: result.status,
      expected: assertion.expected,
    };
  }

  if (assertion.type === 'header') {
    const val = result.headers[assertion.header?.toLowerCase() ?? ''];
    const passed = compare(val, assertion.expected);
    return {
      passed,
      assertion: `header '${assertion.header}' ${op} '${assertion.expected}'`,
      actual: val,
      expected: assertion.expected,
    };
  }

  if (assertion.type === 'body_path') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.body);
    } catch {
      parsed = result.body;
    }
    const actual = assertion.path ? extractJsonPath(parsed, assertion.path) : parsed;
    const passed = compare(actual, assertion.expected);
    return {
      passed,
      assertion: `body.${assertion.path} ${op} ${JSON.stringify(assertion.expected)}`,
      actual,
      expected: assertion.expected,
    };
  }

  if (assertion.type === 'body_contains') {
    const passed = result.body.includes(String(assertion.expected));
    return {
      passed,
      assertion: `body contains '${assertion.expected}'`,
      actual: '...',
      expected: assertion.expected,
    };
  }

  if (assertion.type === 'duration') {
    const passed = compare(result.durationMs, assertion.expected);
    return {
      passed,
      assertion: `duration ${op} ${assertion.expected}ms`,
      actual: result.durationMs,
      expected: assertion.expected,
    };
  }

  return {
    passed: false,
    assertion: 'unknown assertion type',
    message: 'Unsupported assertion type',
  };
}

// ─── Env resolver helper ───────────────────────────────────────────────────

async function resolveEnvForRequest(
  dbDir: string,
  req: InsomniaRequest,
): Promise<Record<string, unknown>> {
  const docs = await readDb(dbDir);
  let currentId: string | null = req.parentId;
  let workspaceId: string | undefined;
  while (currentId) {
    const parent = docs.find((d) => d._id === currentId);
    if (!parent) break;
    if (parent.type === 'Workspace') {
      workspaceId = parent._id;
      break;
    }
    currentId = parent.parentId;
  }
  if (!workspaceId) return {};
  const envs = await getEnvironments(dbDir, workspaceId);
  const baseEnv = envs.find((e) => e.parentId === workspaceId);
  const activeId = await getActiveEnvironmentId(dbDir, workspaceId);
  const activeEnv = activeId
    ? envs.find((e) => e._id === activeId)
    : envs.find((e) => e.parentId === baseEnv?._id);
  return mergeEnvironments(baseEnv, activeEnv);
}

// ─── Tools ────────────────────────────────────────────────────────────────

export const responseTools = [
  // ── Schema inference ──────────────────────────────────────────────────────
  {
    name: 'infer_response_schema',
    description:
      'Send a request and infer the JSON schema of the response body. Useful for understanding what an API returns without reading docs.',
    inputSchema: z.object({
      request_id: z.string(),
      environment_id: z.string().optional(),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: { request_id: string; environment_id?: string; confirmed?: boolean },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      const env = await resolveEnvForRequest(dbDir, req);
      const result = await sendInsomniaRequest(req, env, dbDir, docs, input.confirmed);

      let parsed: unknown;
      try {
        parsed = JSON.parse(result.body);
      } catch {
        return {
          error: 'Response is not valid JSON',
          body_preview: result.body.slice(0, 200),
          status: result.status,
        };
      }

      const schema = inferSchema(parsed);
      return { status: result.status, durationMs: result.durationMs, schema };
    },
  },

  // ── Assert response ───────────────────────────────────────────────────────
  {
    name: 'assert_response',
    description:
      'Send a request and validate the response against a set of assertions (status code, headers, JSON body values, duration). Returns pass/fail per assertion.',
    inputSchema: z.object({
      request_id: z.string(),
      environment_id: z.string().optional(),
      assertions: z
        .array(
          z.object({
            type: z.enum(['status', 'header', 'body_path', 'body_contains', 'duration']),
            expected: z.unknown().describe('Expected value'),
            path: z.string().optional().describe('Dotted JSON path for body_path assertions'),
            header: z.string().optional().describe('Header name for header assertions'),
            operator: z
              .enum(['eq', 'neq', 'gt', 'lt', 'gte', 'lte', 'contains', 'exists'])
              .optional()
              .default('eq'),
          }),
        )
        .min(1),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        request_id: string;
        environment_id?: string;
        assertions: {
          type: 'status' | 'header' | 'body_path' | 'body_contains' | 'duration';
          expected: unknown;
          path?: string;
          header?: string;
          operator?: 'eq' | 'neq' | 'gt' | 'lt' | 'gte' | 'lte' | 'contains' | 'exists';
        }[];
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      const env = await resolveEnvForRequest(dbDir, req);
      const result = await sendInsomniaRequest(req, env, dbDir, docs, input.confirmed);

      const results = input.assertions.map((a) => runAssertion(a, result));
      const passed = results.filter((r) => r.passed).length;
      const failed = results.filter((r) => !r.passed).length;

      return {
        summary: { total: results.length, passed, failed, allPassed: failed === 0 },
        request: { name: req.name, method: req.method, url: result.url },
        response: { status: result.status, durationMs: result.durationMs },
        assertions: results,
      };
    },
  },

  // ── Diff two requests ─────────────────────────────────────────────────────
  {
    name: 'diff_responses',
    description:
      'Send the same request (or two different requests) against two environments and show a structural diff of the JSON responses. Great for comparing staging vs production.',
    inputSchema: z.object({
      request_id_a: z.string().describe('First request to send'),
      request_id_b: z.string().optional().describe('Second request (defaults to same as A)'),
      environment_id_a: z.string().optional().describe('Environment for request A'),
      environment_id_b: z.string().optional().describe('Environment for request B'),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        request_id_a: string;
        request_id_b?: string;
        environment_id_a?: string;
        environment_id_b?: string;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);

      const reqA = docs.find((d) => d._id === input.request_id_a && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!reqA) throw new Error(`Request A not found: ${input.request_id_a}`);

      const reqB = input.request_id_b
        ? (docs.find((d) => d._id === input.request_id_b && d.type === 'Request') as
            | InsomniaRequest
            | undefined)
        : reqA;
      if (!reqB) throw new Error(`Request B not found: ${input.request_id_b}`);

      const envA = await resolveEnvForRequest(dbDir, reqA);
      const envB = await resolveEnvForRequest(dbDir, reqB);

      const [resultA, resultB] = await Promise.all([
        sendInsomniaRequest(reqA, { ...envA }, dbDir, docs, input.confirmed),
        sendInsomniaRequest(reqB, { ...envB }, dbDir, docs, input.confirmed),
      ]);

      let parsedA: unknown, parsedB: unknown;
      const isJsonA = (() => {
        try {
          parsedA = JSON.parse(resultA.body);
          return true;
        } catch {
          return false;
        }
      })();
      const isJsonB = (() => {
        try {
          parsedB = JSON.parse(resultB.body);
          return true;
        } catch {
          return false;
        }
      })();

      const diffs: DiffEntry[] = [];
      if (isJsonA && isJsonB) {
        diffValues(parsedA, parsedB, 'root', diffs);
      }

      return {
        requestA: {
          id: reqA._id,
          name: reqA.name,
          status: resultA.status,
          durationMs: resultA.durationMs,
        },
        requestB: {
          id: reqB._id,
          name: reqB.name,
          status: resultB.status,
          durationMs: resultB.durationMs,
        },
        statusMatch: resultA.status === resultB.status,
        diffCount: diffs.length,
        diffs,
        note:
          !isJsonA || !isJsonB
            ? 'One or both responses are not JSON; structural diff not available'
            : undefined,
      };
    },
  },

  // ── Run scripts on a request ─────────────────────────────────────────────
  {
    name: 'run_with_scripts',
    description:
      "Send a stored request, running its pre-request script first (to mutate variables) and post-response script after (to extract values). Mirrors Insomnia's scripting behaviour.",
    inputSchema: z.object({
      request_id: z.string(),
      environment_id: z.string().optional(),
      pre_script: z.string().optional().describe('Override or provide a pre-request script'),
      post_script: z.string().optional().describe('Override or provide a post-response script'),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        request_id: string;
        environment_id?: string;
        pre_script?: string;
        post_script?: string;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const { runPreRequestScript, runPostResponseScript } = await import('../scripting.js');

      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      let env = await resolveEnvForRequest(dbDir, req);

      // Pre-request script
      const preScript =
        input.pre_script ??
        ((req as unknown as Record<string, unknown>)['preRequestScript'] as string | undefined);

      let preLogs: string[] = [];
      let preError: string | undefined;
      let extraHeaders: Record<string, string> = {};

      if (preScript) {
        const preResult = await runPreRequestScript(preScript, env);
        env = { ...env, ...preResult.environment };
        extraHeaders = preResult.requestHeaders;
        preLogs = preResult.logs;
        preError = preResult.error;
      }

      // Send
      const result = await sendInsomniaRequest(req, env, dbDir, docs, input.confirmed);

      // Merge extra headers note (we can't inject them post-build, but report them)
      // Post-response script
      const postScript =
        input.post_script ??
        ((req as unknown as Record<string, unknown>)['afterResponseScript'] as string | undefined);

      let postLogs: string[] = [];
      let postError: string | undefined;
      let updatedEnv: Record<string, unknown> = {};

      if (postScript) {
        const postResult = await runPostResponseScript(
          postScript,
          env,
          result.body,
          result.headers,
          result.status,
        );
        updatedEnv = postResult.environment;
        postLogs = postResult.logs;
        postError = postResult.error;
      }

      return {
        preScript: {
          ran: !!preScript,
          logs: preLogs,
          error: preError,
          injectedHeaders: extraHeaders,
        },
        response: result,
        postScript: {
          ran: !!postScript,
          logs: postLogs,
          error: postError,
          updatedVariables: updatedEnv,
        },
      };
    },
  },
] as const;
