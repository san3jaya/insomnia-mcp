import { z } from 'zod';
import {
  readDb,
  upsertDoc,
  deleteDoc,
  getRequests,
  getEnvironments,
  generateId,
  now,
  type InsomniaRequest,
  type InsomniaRequestGroup,
} from '../insomnia-db.js';
import {
  sendInsomniaRequest,
  sendAdHocRequest,
  mergeEnvironments,
  extractFromResponse,
} from '../http-client.js';
import {
  getActiveEnvironmentId,
  setActiveEnvironmentId,
  getResponseHistory,
  clearTokenCache,
} from '../state.js';
import { findCandidates } from '../matcher.js';
import { maskSecrets } from '../template.js';

// ─── Shared env resolver ───────────────────────────────────────────────────

async function resolveEnv(
  dbDir: string,
  workspaceId: string,
  explicitEnvId?: string,
): Promise<Record<string, unknown>> {
  const envs = await getEnvironments(dbDir, workspaceId);
  const baseEnv = envs.find((e) => e.parentId === workspaceId);

  const activeId = explicitEnvId ?? (await getActiveEnvironmentId(dbDir, workspaceId));
  const activeEnv = activeId
    ? envs.find((e) => e._id === activeId)
    : envs.find((e) => e.parentId === baseEnv?._id);

  return mergeEnvironments(baseEnv, activeEnv);
}

// ─── Workspace resolver (walk up from request) ─────────────────────────────

async function resolveWorkspaceId(
  dbDir: string,
  requestOrGroupId: string,
): Promise<string | undefined> {
  const docs = await readDb(dbDir);
  let current = docs.find((d) => d._id === requestOrGroupId);
  while (current) {
    if (current.type === 'Workspace') return current._id;
    current = docs.find((d) => d._id === current?.parentId);
  }
  return undefined;
}

// ─── Tools ────────────────────────────────────────────────────────────────

export const requestTools = [
  // ── List ──────────────────────────────────────────────────────────────────
  {
    name: 'list_requests',
    description: 'List all requests, optionally filtered by workspace',
    inputSchema: z.object({
      workspace_id: z.string().optional().describe('Filter by workspace ID'),
    }),
    async handler(input: { workspace_id?: string }, dbDir: string) {
      const requests = await getRequests(dbDir, input.workspace_id);
      return requests.map((r) => ({
        id: r._id,
        name: r.name,
        method: r.method,
        url: r.url,
        parentId: r.parentId,
        description: r.description,
        hasAuth: !!(r.authentication && Object.keys(r.authentication).length > 0),
      }));
    },
  },

  // ── Get ───────────────────────────────────────────────────────────────────
  {
    name: 'get_request',
    description: 'Get full details of a single request',
    inputSchema: z.object({
      request_id: z.string().describe('The request _id'),
    }),
    async handler(input: { request_id: string }, dbDir: string) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);
      return {
        id: req._id,
        name: req.name,
        method: req.method,
        url: req.url,
        description: req.description,
        headers: req.headers,
        parameters: req.parameters,
        body: req.body,
        authentication: req.authentication,
        parentId: req.parentId,
      };
    },
  },

  // ── Search (NL + structured) ──────────────────────────────────────────────
  {
    name: 'search_requests',
    description:
      "Find requests by method, URL path pattern, or free-text name. Returns ranked matches. Use this before send_request when you don't have an exact request ID.",
    inputSchema: z.object({
      workspace_id: z.string().optional().describe('Scope search to a workspace'),
      method: z.string().optional().describe("HTTP method filter, e.g. 'GET'"),
      path: z.string().optional().describe("URL path to match, e.g. '/users' or '/users/:id'"),
      name: z.string().optional().describe("Free-text name search, e.g. 'login' or 'create user'"),
    }),
    async handler(
      input: {
        workspace_id?: string;
        method?: string;
        path?: string;
        name?: string;
      },
      dbDir: string,
    ) {
      const requests = await getRequests(dbDir, input.workspace_id);

      // Resolve env for better URL matching ({{ base_url }} expansion)
      let env: Record<string, unknown> = {};
      if (input.workspace_id) {
        env = await resolveEnv(dbDir, input.workspace_id);
      }

      const candidates = findCandidates(
        requests,
        { method: input.method, path: input.path, name: input.name },
        env,
        10,
        5,
      );

      if (candidates.length === 0) {
        return { matches: [], message: 'No matching requests found' };
      }

      return {
        matches: candidates.map((c) => ({
          id: c.request._id,
          name: c.request.name,
          method: c.request.method,
          url: c.request.url,
          score: c.score,
          matchReasons: c.reasons,
          hasAuth: !!(c.request.authentication && Object.keys(c.request.authentication).length > 0),
        })),
      };
    },
  },

  // ── Create ────────────────────────────────────────────────────────────────
  {
    name: 'create_request',
    description: 'Create a new HTTP request in a workspace or folder',
    inputSchema: z.object({
      parent_id: z.string().describe('Parent workspace ID or folder ID'),
      name: z.string().describe('Request name'),
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']).default('GET'),
      url: z.string().describe('Request URL (can include {{ variables }})'),
      description: z.string().optional(),
      headers: z
        .array(z.object({ name: z.string(), value: z.string(), disabled: z.boolean().optional() }))
        .optional(),
      parameters: z
        .array(z.object({ name: z.string(), value: z.string(), disabled: z.boolean().optional() }))
        .optional(),
      body_text: z.string().optional(),
      body_mime_type: z.string().optional().default('application/json'),
    }),
    async handler(
      input: {
        parent_id: string;
        name: string;
        method: InsomniaRequest['method'];
        url: string;
        description?: string;
        headers?: { name: string; value: string; disabled?: boolean }[];
        parameters?: { name: string; value: string; disabled?: boolean }[];
        body_text?: string;
        body_mime_type?: string;
      },
      dbDir: string,
    ) {
      const req: InsomniaRequest = {
        _id: generateId('req'),
        type: 'Request',
        parentId: input.parent_id,
        name: input.name,
        method: input.method,
        url: input.url,
        description: input.description ?? '',
        headers: input.headers ?? [],
        parameters: input.parameters ?? [],
        body: input.body_text
          ? { mimeType: input.body_mime_type ?? 'application/json', text: input.body_text }
          : {},
        authentication: {},
        settingFollowRedirects: 'global',
        settingStoreCookies: true,
        settingSendCookies: true,
        settingRebuildPath: true,
        modified: now(),
        created: now(),
      };
      await upsertDoc(dbDir, req);
      return { id: req._id, name: req.name, method: req.method, url: req.url };
    },
  },

  // ── Update ────────────────────────────────────────────────────────────────
  {
    name: 'update_request',
    description: 'Update an existing request (partial update)',
    inputSchema: z.object({
      request_id: z.string(),
      name: z.string().optional(),
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']).optional(),
      url: z.string().optional(),
      description: z.string().optional(),
      headers: z
        .array(z.object({ name: z.string(), value: z.string(), disabled: z.boolean().optional() }))
        .optional(),
      parameters: z
        .array(z.object({ name: z.string(), value: z.string(), disabled: z.boolean().optional() }))
        .optional(),
      body_text: z.string().optional(),
      body_mime_type: z.string().optional(),
    }),
    async handler(
      input: {
        request_id: string;
        name?: string;
        method?: string;
        url?: string;
        description?: string;
        headers?: { name: string; value: string; disabled?: boolean }[];
        parameters?: { name: string; value: string; disabled?: boolean }[];
        body_text?: string;
        body_mime_type?: string;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const existing = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!existing) throw new Error(`Request not found: ${input.request_id}`);

      const updated: InsomniaRequest = {
        ...existing,
        name: input.name ?? existing.name,
        method: (input.method ?? existing.method) as InsomniaRequest['method'],
        url: input.url ?? existing.url,
        description: input.description ?? existing.description,
        headers: input.headers ?? existing.headers,
        parameters: input.parameters ?? existing.parameters,
        body:
          input.body_text !== undefined
            ? {
                mimeType: input.body_mime_type ?? existing.body?.mimeType ?? 'application/json',
                text: input.body_text,
              }
            : existing.body,
        modified: now(),
      };
      await upsertDoc(dbDir, updated);
      return { id: updated._id, name: updated.name, method: updated.method, url: updated.url };
    },
  },

  // ── Delete ────────────────────────────────────────────────────────────────
  {
    name: 'delete_request',
    description: 'Delete a request by ID',
    inputSchema: z.object({ request_id: z.string() }),
    async handler(input: { request_id: string }, dbDir: string) {
      const deleted = await deleteDoc(dbDir, input.request_id);
      if (!deleted) throw new Error(`Request not found: ${input.request_id}`);
      return { deleted: true, id: input.request_id };
    },
  },

  // ── Create folder ─────────────────────────────────────────────────────────
  {
    name: 'create_folder',
    description: 'Create a request folder inside a workspace or another folder',
    inputSchema: z.object({
      parent_id: z.string(),
      name: z.string(),
    }),
    async handler(input: { parent_id: string; name: string }, dbDir: string) {
      const folder: InsomniaRequestGroup = {
        _id: generateId('fld'),
        type: 'RequestGroup',
        parentId: input.parent_id,
        name: input.name,
        description: '',
        environment: {},
        modified: now(),
        created: now(),
      };
      await upsertDoc(dbDir, folder);
      return { id: folder._id, name: folder.name };
    },
  },

  // ── Set active environment ────────────────────────────────────────────────
  {
    name: 'set_active_environment',
    description:
      'Set the active environment for a workspace. All subsequent send_request calls for that workspace will use this environment automatically.',
    inputSchema: z.object({
      workspace_id: z.string(),
      environment_id: z.string().describe('The environment _id to activate'),
    }),
    async handler(input: { workspace_id: string; environment_id: string }, dbDir: string) {
      const envs = await getEnvironments(dbDir, input.workspace_id);
      const env = envs.find((e) => e._id === input.environment_id);
      if (!env) throw new Error(`Environment not found: ${input.environment_id}`);
      await setActiveEnvironmentId(dbDir, input.workspace_id, input.environment_id);
      return {
        message: `Active environment set to "${env.name}" for this workspace`,
        environmentId: env._id,
        variables: maskSecrets(env.data),
      };
    },
  },

  // ── Send stored request ───────────────────────────────────────────────────
  {
    name: 'send_request',
    description:
      "Send a stored Insomnia request. Auto-resolves environment variables (including base_url), applies authentication (Bearer, OAuth2, Basic, API Key), and records response history. If you only have a path like '/users', use search_requests first to find the request ID.",
    inputSchema: z.object({
      request_id: z.string().describe('The request _id to send'),
      environment_id: z
        .string()
        .optional()
        .describe('Override the active environment for this call'),
      extra_vars: z
        .record(z.string())
        .optional()
        .describe('Extra {{ variables }} to inject for this call only'),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        request_id: string;
        environment_id?: string;
        extra_vars?: Record<string, string>;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      const workspaceId = await resolveWorkspaceId(dbDir, req._id);
      const env = workspaceId ? await resolveEnv(dbDir, workspaceId, input.environment_id) : {};

      const mergedEnv = { ...env, ...(input.extra_vars ?? {}) };
      const result = await sendInsomniaRequest(req, mergedEnv, dbDir, docs, input.confirmed);

      return {
        request: { id: req._id, name: req.name, method: req.method, url: req.url },
        authApplied: result.authApplied,
        response: result,
      };
    },
  },

  // ── Send ad-hoc request ───────────────────────────────────────────────────
  {
    name: 'send_http_request',
    description: 'Send a one-off HTTP request without a saved Insomnia request.',
    inputSchema: z.object({
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']).default('GET'),
      url: z.string(),
      headers: z.record(z.string()).optional(),
      params: z.record(z.string()).optional(),
      body: z.string().optional(),
      content_type: z.string().optional(),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        method: string;
        url: string;
        headers?: Record<string, string>;
        params?: Record<string, string>;
        body?: string;
        content_type?: string;
        confirmed?: boolean;
      },
      _dbDir: string,
    ) {
      return sendAdHocRequest({
        method: input.method,
        url: input.url,
        headers: input.headers,
        params: input.params,
        body: input.body,
        contentType: input.content_type,
        confirmed: input.confirmed,
      });
    },
  },

  // ── Request chain ─────────────────────────────────────────────────────────
  {
    name: 'run_request_chain',
    description:
      'Execute a sequence of requests in order, passing extracted values from each response as variables into subsequent requests. Perfect for: login → get token → call authenticated endpoint.',
    inputSchema: z.object({
      workspace_id: z.string(),
      steps: z
        .array(
          z.object({
            request_id: z.string().describe('Request to send in this step'),
            extract: z
              .array(
                z.object({
                  from_path: z
                    .string()
                    .describe("Dotted JSON path in response body, e.g. 'data.access_token'"),
                  into_var: z
                    .string()
                    .describe("Variable name to inject into subsequent steps, e.g. 'access_token'"),
                }),
              )
              .optional()
              .describe('Values to extract from this response and pass forward'),
            extra_vars: z
              .record(z.string())
              .optional()
              .describe('Additional variables to inject for this step only'),
          }),
        )
        .min(1)
        .max(20),
      stop_on_error: z
        .boolean()
        .optional()
        .default(true)
        .describe('Halt the chain if any step returns a non-2xx status'),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        workspace_id: string;
        steps: {
          request_id: string;
          extract?: { from_path: string; into_var: string }[];
          extra_vars?: Record<string, string>;
        }[];
        stop_on_error?: boolean;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const baseEnv = await resolveEnv(dbDir, input.workspace_id);
      const chainVars: Record<string, unknown> = {};
      const results = [];

      for (const [i, step] of input.steps.entries()) {
        const req = docs.find((d) => d._id === step.request_id && d.type === 'Request') as
          | InsomniaRequest
          | undefined;
        if (!req) throw new Error(`Step ${i + 1}: request not found: ${step.request_id}`);

        const stepEnv = { ...baseEnv, ...chainVars, ...(step.extra_vars ?? {}) } as Record<
          string,
          unknown
        >;
        const result = await sendInsomniaRequest(req, stepEnv, dbDir, docs, input.confirmed);

        const extracted: Record<string, unknown> = {};
        for (const ex of step.extract ?? []) {
          const value = extractFromResponse(result, ex.from_path);
          if (value !== undefined) {
            chainVars[ex.into_var] = value;
            extracted[ex.into_var] = value;
          }
        }

        results.push({
          step: i + 1,
          requestName: req.name,
          method: req.method,
          status: result.status,
          durationMs: result.durationMs,
          authApplied: result.authApplied,
          extracted,
          body: result.body,
        });

        const success = result.status >= 200 && result.status < 300;
        if (!success && input.stop_on_error) {
          return {
            completed: i + 1,
            total: input.steps.length,
            haltedAt: `Step ${i + 1} (${req.name}) returned ${result.status}`,
            results,
          };
        }
      }

      return { completed: input.steps.length, total: input.steps.length, results };
    },
  },

  // ── Response history ──────────────────────────────────────────────────────
  {
    name: 'get_response_history',
    description: 'View the last 10 responses for a stored request',
    inputSchema: z.object({
      request_id: z.string(),
    }),
    async handler(input: { request_id: string }, dbDir: string) {
      const history = await getResponseHistory(dbDir, input.request_id);
      if (history.length === 0)
        return { message: 'No history found for this request', history: [] };
      return {
        count: history.length,
        history: history.map((h) => ({
          timestamp: new Date(h.timestamp).toISOString(),
          status: h.status,
          durationMs: h.durationMs,
          url: h.url,
          bodyPreview: h.body.slice(0, 300) + (h.body.length > 300 ? '…' : ''),
        })),
      };
    },
  },

  // ── Export to cURL ────────────────────────────────────────────────────────
  {
    name: 'export_as_curl',
    description: 'Export a stored request as a curl command with environment variables resolved',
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

      const workspaceId = await resolveWorkspaceId(dbDir, req._id);
      const env = workspaceId ? await resolveEnv(dbDir, workspaceId, input.environment_id) : {};

      const { renderTemplate } = await import('../template.js');
      const render = (s: string) => renderTemplate(s, env);

      const url = render(req.url);
      const parts = [`curl -X ${req.method}`];

      for (const h of req.headers ?? []) {
        if (!h.disabled) {
          parts.push(`  -H '${render(h.name)}: ${render(h.value)}'`);
        }
      }

      const qp = (req.parameters ?? []).filter((p) => !p.disabled);
      const fullUrl = qp.length
        ? `${url}?${qp.map((p) => `${encodeURIComponent(render(p.name))}=${encodeURIComponent(render(p.value))}`).join('&')}`
        : url;

      if (req.body?.text) {
        const body = render(req.body.text).replace(/'/g, `'\\''`);
        parts.push(`  -d '${body}'`);
      }

      parts.push(`  '${fullUrl}'`);
      return { curl: parts.join(' \\\n') };
    },
  },

  // ── Import from cURL ──────────────────────────────────────────────────────
  {
    name: 'import_from_curl',
    description:
      'Parse a curl command and save it as a new Insomnia request. Supports -X, -H, -d, -u, --data, --header flags.',
    inputSchema: z.object({
      curl_command: z.string().describe('The full curl command to import'),
      parent_id: z.string().describe('Workspace or folder ID to save into'),
      name: z.string().optional().describe('Request name (defaults to URL path)'),
    }),
    async handler(
      input: { curl_command: string; parent_id: string; name?: string },
      dbDir: string,
    ) {
      const cmd = input.curl_command.replace(/\\\n/g, ' ').trim();
      const tokens = cmd.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
      const unquote = (s: string) => s.replace(/^['"]|['"]$/g, '');

      let method = 'GET';
      let url = '';
      const headers: { name: string; value: string }[] = [];
      let bodyText: string | undefined;
      let mimeType = 'application/json';

      for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i]!;
        if (t === '-X' || t === '--request') {
          method = unquote(tokens[++i] ?? 'GET').toUpperCase();
        } else if (t === '-H' || t === '--header') {
          const raw = unquote(tokens[++i] ?? '');
          const colon = raw.indexOf(':');
          if (colon > 0) {
            headers.push({ name: raw.slice(0, colon).trim(), value: raw.slice(colon + 1).trim() });
          }
        } else if (t === '-d' || t === '--data' || t === '--data-raw' || t === '--data-binary') {
          bodyText = unquote(tokens[++i] ?? '');
          if (method === 'GET') method = 'POST';
        } else if (t === '-u' || t === '--user') {
          const creds = unquote(tokens[++i] ?? '');
          headers.push({
            name: 'Authorization',
            value: `Basic ${Buffer.from(creds).toString('base64')}`,
          });
        } else if (!t.startsWith('-') && !url) {
          url = unquote(t);
        }
      }

      // Detect content type from headers
      const ctHeader = headers.find((h) => h.name.toLowerCase() === 'content-type');
      if (ctHeader) mimeType = ctHeader.value.split(';')[0]?.trim() ?? mimeType;

      if (!url) throw new Error('Could not extract URL from curl command');

      const reqName =
        input.name ??
        (() => {
          try {
            return new URL(url).pathname.split('/').filter(Boolean).pop() ?? url;
          } catch {
            return url;
          }
        })();

      const req: InsomniaRequest = {
        _id: generateId('req'),
        type: 'Request',
        parentId: input.parent_id,
        name: reqName,
        method,
        url,
        description: 'Imported from curl',
        headers,
        parameters: [],
        body: bodyText ? { mimeType, text: bodyText } : {},
        authentication: {},
        settingFollowRedirects: 'global',
        settingStoreCookies: true,
        settingSendCookies: true,
        settingRebuildPath: true,
        modified: now(),
        created: now(),
      };

      await upsertDoc(dbDir, req);
      return { id: req._id, name: req.name, method: req.method, url: req.url, headers };
    },
  },

  // ── Clear token cache ─────────────────────────────────────────────────────
  {
    name: 'clear_token_cache',
    description:
      "Clear cached OAuth2 / auth tokens so they are re-fetched on the next request. Use when tokens have been revoked or you've rotated credentials.",
    inputSchema: z.object({
      cache_key: z
        .string()
        .optional()
        .describe('Specific cache key to clear (leave blank to clear all)'),
    }),
    async handler(input: { cache_key?: string }, dbDir: string) {
      await clearTokenCache(dbDir, input.cache_key);
      return {
        cleared: input.cache_key ? `cache key: ${input.cache_key}` : 'all tokens',
      };
    },
  },
] as const;
