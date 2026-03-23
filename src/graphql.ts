import axios from 'axios';
import { assertExternalUrlConfirmed } from './security.js';

// ─── GraphQL introspection ─────────────────────────────────────────────────

const INTROSPECTION_QUERY = `
query IntrospectionQuery {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types {
      ...FullType
    }
  }
}
fragment FullType on __Type {
  kind name description
  fields(includeDeprecated: true) {
    name description isDeprecated deprecationReason
    args { ...InputValue }
    type { ...TypeRef }
  }
  inputFields { ...InputValue }
  enumValues(includeDeprecated: true) { name description isDeprecated deprecationReason }
}
fragment InputValue on __InputValue { name description type { ...TypeRef } defaultValue }
fragment TypeRef on __Type {
  kind name
  ofType { kind name ofType { kind name ofType { kind name } } }
}
`.trim();

export interface GraphQLField {
  name: string;
  description?: string;
  type: string;
  args?: string[];
  deprecated?: boolean;
}

export interface GraphQLType {
  name: string;
  kind: string;
  description?: string;
  fields?: GraphQLField[];
}

export interface GraphQLSchema {
  queryType: string | null;
  mutationType: string | null;
  subscriptionType: string | null;
  types: GraphQLType[];
}

function unwrapType(typeRef: Record<string, unknown>): string {
  if (typeRef['name']) return typeRef['name'] as string;
  if (typeRef['kind'] === 'NON_NULL')
    return `${unwrapType(typeRef['ofType'] as Record<string, unknown>)}!`;
  if (typeRef['kind'] === 'LIST')
    return `[${unwrapType(typeRef['ofType'] as Record<string, unknown>)}]`;
  return 'unknown';
}

export async function introspectGraphQL(
  url: string,
  headers: Record<string, string> = {},
  confirmed?: boolean,
): Promise<GraphQLSchema> {
  assertExternalUrlConfirmed(url, confirmed);
  const response = await axios.post(
    url,
    { query: INTROSPECTION_QUERY },
    {
      headers: { 'Content-Type': 'application/json', ...headers },
      validateStatus: () => true,
      timeout: 15_000,
    },
  );

  if (response.status !== 200) {
    throw new Error(`Introspection failed: ${response.status} ${JSON.stringify(response.data)}`);
  }

  const schema = response.data?.data?.__schema;
  if (!schema) throw new Error('Response did not contain __schema — is this a GraphQL endpoint?');

  const BUILTIN_PREFIXES = ['__'];
  const SCALAR_TYPES = new Set(['String', 'Int', 'Float', 'Boolean', 'ID']);

  const types: GraphQLType[] = (schema.types ?? [])
    .filter(
      (t: Record<string, unknown>) =>
        !BUILTIN_PREFIXES.some((p) => (t['name'] as string).startsWith(p)) &&
        !SCALAR_TYPES.has(t['name'] as string),
    )
    .map((t: Record<string, unknown>) => ({
      name: t['name'] as string,
      kind: t['kind'] as string,
      description: t['description'] as string | undefined,
      fields: (t['fields'] as Record<string, unknown>[] | null)?.map((f) => ({
        name: f['name'] as string,
        description: f['description'] as string | undefined,
        type: unwrapType(f['type'] as Record<string, unknown>),
        deprecated: f['isDeprecated'] as boolean,
        args: (f['args'] as Record<string, unknown>[])?.map((a) => a['name'] as string),
      })),
    }));

  return {
    queryType: schema.queryType?.name ?? null,
    mutationType: schema.mutationType?.name ?? null,
    subscriptionType: schema.subscriptionType?.name ?? null,
    types,
  };
}

// ─── GraphQL query builder ─────────────────────────────────────────────────

export function buildGraphQLQuery(
  operation: 'query' | 'mutation',
  operationName: string,
  fields: string[],
  args?: Record<string, unknown>,
): string {
  const argStr =
    args && Object.keys(args).length
      ? `(${Object.entries(args)
          .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
          .join(', ')})`
      : '';

  return `${operation} ${operationName} {\n  ${operationName}${argStr} {\n    ${fields.join('\n    ')}\n  }\n}`;
}

// ─── GraphQL pretty printer ────────────────────────────────────────────────

export function prettyPrintGQL(query: string): string {
  let indent = 0;
  const lines: string[] = [];
  const tokens = query
    .replace(/\s+/g, ' ')
    .trim()
    .split(/([{}()])/);

  for (let raw of tokens) {
    raw = raw.trim();
    if (!raw) continue;

    if (raw === '}') {
      indent--;
      lines.push(' '.repeat(indent * 2) + raw);
    } else if (raw === '{') {
      lines[lines.length - 1] = (lines[lines.length - 1] ?? '') + ' {';
      indent++;
    } else if (raw === '(') {
      lines[lines.length - 1] = (lines[lines.length - 1] ?? '') + '(';
    } else if (raw === ')') {
      lines[lines.length - 1] = (lines[lines.length - 1] ?? '') + ')';
    } else {
      const parts = raw.split(' ').filter(Boolean);
      for (const part of parts) {
        lines.push(' '.repeat(indent * 2) + part);
      }
    }
  }

  return lines.filter(Boolean).join('\n');
}

// ─── Detect GraphQL request ────────────────────────────────────────────────

export function isGraphQLRequest(body?: { mimeType?: string; text?: string }): boolean {
  if (!body?.text) return false;
  if (body.mimeType?.includes('graphql')) return true;
  try {
    const parsed = JSON.parse(body.text) as Record<string, unknown>;
    return typeof parsed['query'] === 'string' && parsed['query'].trim().length > 0;
  } catch {
    return (
      body.text.trimStart().startsWith('query') ||
      body.text.trimStart().startsWith('mutation') ||
      body.text.trimStart().startsWith('subscription')
    );
  }
}

// ─── Send GraphQL ──────────────────────────────────────────────────────────

export async function sendGraphQL(opts: {
  url: string;
  query: string;
  variables?: Record<string, unknown>;
  operationName?: string;
  headers?: Record<string, string>;
  confirmed?: boolean;
}): Promise<{
  data?: unknown;
  errors?: unknown[];
  raw: string;
  status: number;
  durationMs: number;
}> {
  assertExternalUrlConfirmed(opts.url, opts.confirmed);
  const body: Record<string, unknown> = { query: opts.query };
  if (opts.variables) body['variables'] = opts.variables;
  if (opts.operationName) body['operationName'] = opts.operationName;

  const start = Date.now();
  const response = await axios.post(opts.url, body, {
    headers: { 'Content-Type': 'application/json', ...opts.headers },
    validateStatus: () => true,
    timeout: 30_000,
  });
  const durationMs = Date.now() - start;

  const raw =
    typeof response.data === 'string' ? response.data : JSON.stringify(response.data, null, 2);

  return {
    data: response.data?.data,
    errors: response.data?.errors,
    raw,
    status: response.status,
    durationMs,
  };
}
