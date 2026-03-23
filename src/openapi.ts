/**
 * OpenAPI 3.x / Swagger 2.x import → Insomnia requests
 * Insomnia requests → OpenAPI 3.0 export
 */

import type {
  InsomniaRequest,
  InsomniaRequestGroup,
  InsomniaWorkspace,
  InsomniaHeader,
} from './insomnia-db.js';
import { generateId, now } from './insomnia-db.js';

// ─── Minimal OpenAPI types ─────────────────────────────────────────────────

interface OAServer {
  url: string;
  description?: string;
}
interface OAParameter {
  name: string;
  in: 'query' | 'header' | 'path' | 'cookie';
  required?: boolean;
  schema?: { type?: string; example?: unknown };
  example?: unknown;
}
interface OAMediaType {
  schema?: Record<string, unknown>;
  example?: unknown;
}
interface OARequestBody {
  content?: Record<string, OAMediaType>;
  required?: boolean;
}
interface OAOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: OAParameter[];
  requestBody?: OARequestBody;
  security?: Record<string, string[]>[];
}
interface OASecurityScheme {
  type: string;
  scheme?: string;
  name?: string;
  in?: string;
  flows?: Record<string, { tokenUrl?: string; scopes?: Record<string, string> }>;
}
interface OpenAPIDoc {
  openapi?: string;
  swagger?: string;
  info?: { title?: string; version?: string; description?: string };
  servers?: OAServer[];
  host?: string; // Swagger 2.x
  basePath?: string; // Swagger 2.x
  schemes?: string[]; // Swagger 2.x
  paths?: Record<string, Record<string, OAOperation>>;
  components?: { securitySchemes?: Record<string, OASecurityScheme> };
  securityDefinitions?: Record<string, OASecurityScheme>; // Swagger 2.x
}

// ─── Import ────────────────────────────────────────────────────────────────

export interface ImportResult {
  workspace: InsomniaWorkspace;
  folders: InsomniaRequestGroup[];
  requests: InsomniaRequest[];
  baseUrl: string;
  envData: Record<string, string>;
}

export function importOpenAPI(raw: string): ImportResult {
  let doc: OpenAPIDoc;
  try {
    doc = JSON.parse(raw);
  } catch {
    // Try basic YAML → JSON (key: value lines only — no full YAML parser dep)
    doc = parseMinimalYaml(raw) as OpenAPIDoc;
  }

  // Resolve base URL
  let baseUrl = '';
  if (doc.servers?.length) {
    baseUrl = doc.servers[0]!.url ?? '';
  } else if (doc.host) {
    const scheme = doc.schemes?.[0] ?? 'https';
    baseUrl = `${scheme}://${doc.host}${doc.basePath ?? ''}`;
  }

  const title = doc.info?.title ?? 'Imported API';
  const workspaceId = generateId('wrk');

  const workspace: InsomniaWorkspace = {
    _id: workspaceId,
    type: 'Workspace',
    parentId: null,
    name: title,
    description: doc.info?.description ?? `Imported from OpenAPI spec`,
    scope: 'collection',
    modified: now(),
    created: now(),
  };

  // Group by tag → folder
  const tagFolders = new Map<string, InsomniaRequestGroup>();
  const folders: InsomniaRequestGroup[] = [];
  const requests: InsomniaRequest[] = [];

  const getFolder = (tag: string): InsomniaRequestGroup => {
    if (!tagFolders.has(tag)) {
      const folder: InsomniaRequestGroup = {
        _id: generateId('fld'),
        type: 'RequestGroup',
        parentId: workspaceId,
        name: tag,
        description: '',
        environment: {},
        modified: now(),
        created: now(),
      };
      tagFolders.set(tag, folder);
      folders.push(folder);
    }
    return tagFolders.get(tag)!;
  };

  const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

  for (const [path, pathItem] of Object.entries(doc.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method] as OAOperation | undefined;
      if (!operation) continue;

      const tag = operation.tags?.[0] ?? 'Default';
      const folder = getFolder(tag);

      // Build URL — replace {param} with {{ param }} for Insomnia
      const url = `{{ base_url }}${path.replace(/\{(\w+)\}/g, '{{ $1 }}')}`;

      // Headers from parameters
      const headers: InsomniaHeader[] = [];
      const parameters: InsomniaHeader[] = [];

      for (const param of operation.parameters ?? []) {
        const exampleVal = String(param.example ?? param.schema?.example ?? '');
        if (param.in === 'header') {
          headers.push({ name: param.name, value: exampleVal });
        } else if (param.in === 'query') {
          parameters.push({ name: param.name, value: exampleVal });
        }
      }

      // Request body
      let bodyText: string | undefined;
      let mimeType = 'application/json';
      if (operation.requestBody?.content) {
        const contentTypes = Object.entries(operation.requestBody.content);
        const [ct, media] = contentTypes[0] ?? [];
        if (ct) mimeType = ct;
        if (media?.example) {
          bodyText = JSON.stringify(media.example, null, 2);
        } else if (media?.schema) {
          bodyText = buildExampleFromSchema(media.schema);
        }
      }

      // Auth hint from security requirement
      const authentication: Record<string, unknown> = {};
      const secReqs = operation.security ?? [];
      if (secReqs.length > 0) {
        const schemeName = Object.keys(secReqs[0]!)[0];
        const scheme =
          doc.components?.securitySchemes?.[schemeName ?? ''] ??
          doc.securityDefinitions?.[schemeName ?? ''];
        if (scheme) {
          if (scheme.type === 'http' && scheme.scheme === 'bearer') {
            authentication['type'] = 'bearer';
            authentication['token'] = '{{ token }}';
          } else if (scheme.type === 'apiKey') {
            authentication['type'] = 'apikey';
            authentication['key'] = scheme.name ?? 'X-API-Key';
            authentication['addTo'] = scheme.in === 'query' ? 'queryParams' : 'header';
            authentication['value'] = '{{ api_key }}';
          } else if (scheme.type === 'oauth2') {
            authentication['type'] = 'oauth2';
            const flows = scheme.flows ?? {};
            const flow = flows['clientCredentials'] ?? flows['password'] ?? {};
            authentication['accessTokenUrl'] = flow.tokenUrl ?? '{{ token_url }}';
          }
        }
      }

      const reqName =
        operation.summary ?? operation.operationId ?? `${method.toUpperCase()} ${path}`;

      const req: InsomniaRequest = {
        _id: generateId('req'),
        type: 'Request',
        parentId: folder._id,
        name: reqName,
        method: method.toUpperCase(),
        url,
        description: operation.description ?? operation.summary ?? '',
        headers,
        parameters,
        body: bodyText ? { mimeType, text: bodyText } : {},
        authentication,
        settingFollowRedirects: 'global',
        settingStoreCookies: true,
        settingSendCookies: true,
        settingRebuildPath: true,
        modified: now(),
        created: now(),
      };

      requests.push(req);
    }
  }

  return {
    workspace,
    folders,
    requests,
    baseUrl,
    envData: baseUrl ? { base_url: baseUrl } : {},
  };
}

// ─── Export ────────────────────────────────────────────────────────────────

export function exportToOpenAPI(
  requests: InsomniaRequest[],
  workspaceName: string,
  baseUrl: string,
): string {
  const paths: Record<string, Record<string, unknown>> = {};

  for (const req of requests) {
    // Normalise URL back: {{ param }} → {param}, strip base_url prefix
    const rawPath =
      req.url
        .replace(/\{\{\s*base_url\s*\}\}/g, '')
        .replace(/\{\{\s*(\w+)\s*\}\}/g, '{$1}')
        .split('?')[0] ?? '/';

    const path = rawPath || '/';
    const method = req.method.toLowerCase();

    if (!paths[path]) paths[path] = {};

    const headers = (req.headers ?? []).filter((h) => !h.disabled);
    const parameters = [
      ...(req.parameters ?? [])
        .filter((p) => !p.disabled)
        .map((p) => ({
          name: p.name,
          in: 'query' as const,
          schema: { type: 'string' },
          example: p.value,
        })),
      ...headers
        .filter((h) => h.name.toLowerCase() !== 'content-type')
        .map((h) => ({
          name: h.name,
          in: 'header' as const,
          schema: { type: 'string' },
          example: h.value,
        })),
    ];

    const operation: Record<string, unknown> = {
      summary: req.name,
      description: req.description ?? '',
      parameters,
    };

    if (req.body?.text) {
      const mimeType = req.body.mimeType ?? 'application/json';
      let example: unknown = req.body.text;
      if (mimeType.includes('json')) {
        try {
          example = JSON.parse(req.body.text);
        } catch {
          /* keep as string */
        }
      }
      operation['requestBody'] = {
        content: { [mimeType]: { example } },
      };
    }

    const authType = req.authentication?.['type'] as string | undefined;
    if (authType && authType !== 'none') {
      operation['security'] = [{ [authType]: [] }];
    }

    operation['responses'] = { '200': { description: 'OK' } };

    paths[path]![method] = operation;
  }

  const doc = {
    openapi: '3.0.0',
    info: { title: workspaceName, version: '1.0.0' },
    servers: [{ url: baseUrl || 'https://api.example.com' }],
    paths,
  };

  return JSON.stringify(doc, null, 2);
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function buildExampleFromSchema(schema: Record<string, unknown>): string {
  const example = schemaToExample(schema);
  return JSON.stringify(example, null, 2);
}

function schemaToExample(schema: Record<string, unknown>): unknown {
  if (schema['example'] !== undefined) return schema['example'];
  const type = schema['type'] as string | undefined;
  if (type === 'object' || schema['properties']) {
    const props = (schema['properties'] ?? {}) as Record<string, Record<string, unknown>>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      out[k] = schemaToExample(v);
    }
    return out;
  }
  if (type === 'array') {
    const items = (schema['items'] ?? {}) as Record<string, unknown>;
    return [schemaToExample(items)];
  }
  if (type === 'string') return 'string';
  if (type === 'integer' || type === 'number') return 0;
  if (type === 'boolean') return true;
  return null;
}

/**
 * Extremely minimal YAML parser — handles simple key: value and nested blocks.
 * Does NOT handle arrays with - syntax beyond basic cases.
 * Good enough for most OpenAPI specs; falls back gracefully.
 */
function parseMinimalYaml(yaml: string): unknown {
  const lines = yaml.split('\n');
  const root: Record<string, unknown> = {};
  const stack: { indent: number; obj: Record<string, unknown>; key: string | null }[] = [
    { indent: -1, obj: root, key: null },
  ];

  for (const line of lines) {
    const trimmed = line.trimEnd();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = line.length - line.trimStart().length;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx < 0) continue;

    const key = trimmed.slice(0, colonIdx).trim();
    const rawVal = trimmed.slice(colonIdx + 1).trim();

    // Pop stack to correct depth
    while (stack.length > 1 && stack[stack.length - 1]!.indent >= indent) {
      stack.pop();
    }

    const parent = stack[stack.length - 1]!.obj;
    if (rawVal === '' || rawVal === null) {
      const child: Record<string, unknown> = {};
      parent[key] = child;
      stack.push({ indent, obj: child, key });
    } else {
      parent[key] = parseYamlScalar(rawVal);
    }
  }

  return root;
}

function parseYamlScalar(val: string): unknown {
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (val === 'null' || val === '~') return null;
  if (!isNaN(Number(val)) && val !== '') return Number(val);
  // Strip surrounding quotes
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    return val.slice(1, -1);
  }
  return val;
}
