import { z } from 'zod';
import { readDb, getRequests, type InsomniaRequest } from '../insomnia-db.js';
import { sendInsomniaRequest, mergeEnvironments } from '../http-client.js';
import { getEnvironments } from '../insomnia-db.js';
import { getActiveEnvironmentId } from '../state.js';

// ─── Claude API caller ─────────────────────────────────────────────────────

async function callClaude(prompt: string, system?: string): Promise<string> {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1000,
      system:
        system ??
        'You are an expert API documentation and testing assistant. Be concise and precise.',
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  const data = (await response.json()) as { content?: { type: string; text?: string }[] };
  return data.content?.find((b) => b.type === 'text')?.text ?? '';
}

// ─── Env resolver ──────────────────────────────────────────────────────────

async function resolveEnv(dbDir: string, workspaceId: string) {
  const envs = await getEnvironments(dbDir, workspaceId);
  const baseEnv = envs.find((e) => e.parentId === workspaceId);
  const activeId = await getActiveEnvironmentId(dbDir, workspaceId);
  const activeEnv = activeId ? envs.find((e) => e._id === activeId) : undefined;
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

// ─── Tools ────────────────────────────────────────────────────────────────

export const aiTools = [
  // ── Auto-document endpoint ────────────────────────────────────────────────
  {
    name: 'ai_document_endpoint',
    description:
      'Send a request, analyse the response, and use AI to generate a markdown description of what the endpoint does, its inputs, outputs, and error cases.',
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

      const workspaceId = await resolveWorkspace(dbDir, req._id);
      const env = workspaceId ? await resolveEnv(dbDir, workspaceId) : {};
      const result = await sendInsomniaRequest(req, env, dbDir, docs, input.confirmed);

      const prompt = `Analyse this HTTP API endpoint and write concise markdown documentation for it.

Request:
- Name: ${req.name}
- Method: ${req.method}
- URL: ${req.url}
- Auth: ${JSON.stringify(req.authentication)}
- Headers: ${JSON.stringify(req.headers)}
- Body: ${req.body?.text?.slice(0, 500) ?? 'none'}

Response:
- Status: ${result.status} ${result.statusText}
- Headers: ${JSON.stringify(result.headers)}
- Body (first 1000 chars): ${result.body.slice(0, 1000)}

Write:
1. A one-line summary
2. Description (2-3 sentences)
3. Request parameters/body fields table (if any)
4. Response fields table (if JSON)
5. Example curl command
6. Common error codes

Use markdown formatting.`;

      const docs_md = await callClaude(prompt);
      return {
        documentation: docs_md,
        status: result.status,
        request: { name: req.name, method: req.method },
      };
    },
  },

  // ── Generate request body ─────────────────────────────────────────────────
  {
    name: 'ai_generate_body',
    description:
      'Given a request with a JSON body template or example response, use AI to generate a valid, realistic request body with appropriate test data.',
    inputSchema: z.object({
      request_id: z.string(),
      context: z
        .string()
        .optional()
        .describe("Extra context, e.g. 'create a user named John in the UK'"),
    }),
    async handler(input: { request_id: string; context?: string }, dbDir: string) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      const existingBody = req.body?.text ?? '';

      const prompt = `Generate a realistic, valid JSON request body for this API endpoint.

Endpoint: ${req.method} ${req.url}
Description: ${req.description || 'none'}
Existing body template: ${existingBody || 'none'}
Content-Type: ${req.body?.mimeType ?? 'application/json'}
${input.context ? `Context: ${input.context}` : ''}

Rules:
- Return ONLY valid JSON, no markdown, no explanation
- Use realistic values (real-looking names, valid emails, proper UUIDs, etc.)
- If there's an existing template, fill in realistic values for the fields
- Keep the same structure as the template if one exists`;

      const body = await callClaude(
        prompt,
        'You are a JSON generator. Return only valid JSON, nothing else.',
      );

      // Validate it's parseable JSON
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return { error: 'AI returned invalid JSON', raw: body };
      }

      return {
        body: JSON.stringify(parsed, null, 2),
        request: { id: req._id, name: req.name },
      };
    },
  },

  // ── Detect breaking changes ───────────────────────────────────────────────
  {
    name: 'ai_detect_breaking_changes',
    description:
      'Compare two OpenAPI specs (current vs previous) and use AI to classify changes as breaking vs non-breaking, with impact analysis.',
    inputSchema: z.object({
      current_spec: z.string().describe('Current OpenAPI JSON/YAML spec'),
      previous_spec: z.string().describe('Previous OpenAPI JSON/YAML spec'),
    }),
    async handler(input: { current_spec: string; previous_spec: string }, _dbDir: string) {
      const prompt = `Compare these two OpenAPI API specs and identify all breaking vs non-breaking changes.

PREVIOUS SPEC (first 3000 chars):
${input.previous_spec.slice(0, 3000)}

CURRENT SPEC (first 3000 chars):
${input.current_spec.slice(0, 3000)}

Classify every change as:
- BREAKING: removes endpoints, changes required params, changes response structure, removes fields
- NON-BREAKING: adds endpoints, adds optional params, adds response fields, improves descriptions

Format your response as JSON:
{
  "summary": "one line summary",
  "breakingChanges": [{"path": "...", "change": "...", "impact": "..."}],
  "nonBreakingChanges": [{"path": "...", "change": "..."}],
  "recommendation": "..."
}`;

      const raw = await callClaude(
        prompt,
        'You are an API versioning expert. Return only valid JSON.',
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
      } catch {
        return { raw, error: 'Could not parse AI response as JSON' };
      }
      return parsed;
    },
  },

  // ── Suggest test cases ────────────────────────────────────────────────────
  {
    name: 'ai_suggest_tests',
    description:
      "Analyse existing requests in a workspace and suggest assertions, edge cases, and test scenarios you haven't covered yet.",
    inputSchema: z.object({
      workspace_id: z.string(),
      environment_id: z.string().optional(),
    }),
    async handler(input: { workspace_id: string }, dbDir: string) {
      const requests = await getRequests(dbDir, input.workspace_id);
      if (requests.length === 0) throw new Error('No requests found in workspace');

      const summary = requests.map((r) => ({
        name: r.name,
        method: r.method,
        url: r.url,
        hasAuth: !!(r.authentication?.['type'] && r.authentication?.['type'] !== 'none'),
        hasBody: !!r.body?.text,
      }));

      const prompt = `Here are the API endpoints in an Insomnia collection:

${JSON.stringify(summary, null, 2)}

Suggest:
1. Missing test assertions for each endpoint (status codes, response fields, error cases)
2. Edge cases that aren't covered (empty inputs, large payloads, concurrent requests)
3. Security checks to add (auth failure, permissions, rate limiting)
4. Integration test flows (e.g. create → read → update → delete)

Format as JSON:
{
  "assertionSuggestions": [{"endpoint": "...", "assertions": ["..."]}],
  "edgeCases": ["..."],
  "securityChecks": ["..."],
  "integrationFlows": [{"name": "...", "steps": ["..."]}]
}`;

      const raw = await callClaude(
        prompt,
        'You are an API testing expert. Return only valid JSON.',
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
      } catch {
        return { raw, error: 'Could not parse AI response as JSON' };
      }
      return parsed;
    },
  },

  // ── Fix failing request ───────────────────────────────────────────────────
  {
    name: 'ai_fix_request',
    description:
      "Send a request, and if it fails (4xx/5xx), use AI to diagnose what's wrong and suggest fixes — missing headers, bad auth, wrong body shape, etc.",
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

      const workspaceId = await resolveWorkspace(dbDir, req._id);
      const env = workspaceId ? await resolveEnv(dbDir, workspaceId) : {};
      const result = await sendInsomniaRequest(req, env, dbDir, docs, input.confirmed);

      if (result.status >= 200 && result.status < 300) {
        return {
          status: result.status,
          healthy: true,
          message: `Request succeeded with ${result.status}. No fix needed.`,
        };
      }

      const prompt = `An HTTP API request is failing. Diagnose the issue and suggest fixes.

Request:
- Method: ${req.method}
- URL: ${req.url}
- Auth type: ${req.authentication?.['type'] ?? 'none'}
- Headers: ${JSON.stringify(req.headers?.slice(0, 10))}
- Body: ${req.body?.text?.slice(0, 500) ?? 'none'}
- Content-Type: ${req.body?.mimeType ?? 'none'}

Response:
- Status: ${result.status} ${result.statusText}
- Response headers: ${JSON.stringify(result.headers)}
- Response body: ${result.body.slice(0, 800)}

Diagnose what's wrong and return JSON:
{
  "diagnosis": "what is likely wrong",
  "severity": "likely-fix | investigate | unknown",
  "fixes": [
    {
      "issue": "...",
      "suggestion": "...",
      "field": "headers|body|url|auth|params"
    }
  ]
}`;

      const raw = await callClaude(
        prompt,
        'You are an API debugging expert. Return only valid JSON.',
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
      } catch {
        return {
          status: result.status,
          body: result.body.slice(0, 500),
          raw,
          error: 'Could not parse AI response',
        };
      }
      return { status: result.status, healthy: false, ...(parsed as object) };
    },
  },
] as const;
