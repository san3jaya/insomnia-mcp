import { z } from 'zod';
import WebSocket from 'ws';
import { getRequests } from '../insomnia-db.js';
import { introspectGraphQL, sendGraphQL, prettyPrintGQL, isGraphQLRequest } from '../graphql.js';
import { signAWSV4, generatePKCE, buildAuthCodeURL, computeDigestAuth } from '../auth-advanced.js';
import {
  getCookieJars,
  getCookieJar,
  addCookie,
  clearCookies,
  exportNetscape,
  exportCookieHeader,
} from '../cookies.js';
import { assertExternalUrlConfirmed } from '../security.js';

// ─── Tools ────────────────────────────────────────────────────────────────

export const protocolTools = [
  // ── WebSocket ─────────────────────────────────────────────────────────────
  {
    name: 'websocket_connect',
    description:
      'Connect to a WebSocket endpoint, optionally send messages, wait for responses, then close. Useful for testing WS APIs stored in Insomnia.',
    inputSchema: z.object({
      url: z.string().describe('WebSocket URL, e.g. wss://api.example.com/ws'),
      messages: z.array(z.string()).optional().describe('Messages to send after connecting'),
      wait_for_messages: z
        .number()
        .int()
        .min(0)
        .max(50)
        .optional()
        .default(1)
        .describe('Number of messages to collect before closing'),
      timeout_ms: z.number().int().optional().default(10000),
      headers: z.record(z.string()).optional(),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        url: string;
        messages?: string[];
        wait_for_messages?: number;
        timeout_ms?: number;
        headers?: Record<string, string>;
        confirmed?: boolean;
      },
      _dbDir: string,
    ) {
      assertExternalUrlConfirmed(input.url, input.confirmed);
      const received: { data: string; timestamp: string }[] = [];
      const errors: string[] = [];

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(input.url, { headers: input.headers });
        const targetMessages = input.wait_for_messages ?? 1;

        const timer = setTimeout(() => {
          ws.close();
          resolve();
        }, input.timeout_ms ?? 10_000);

        ws.on('open', () => {
          for (const msg of input.messages ?? []) {
            ws.send(msg);
          }
        });

        ws.on('message', (data) => {
          received.push({ data: data.toString(), timestamp: new Date().toISOString() });
          if (received.length >= targetMessages) {
            clearTimeout(timer);
            ws.close();
            resolve();
          }
        });

        ws.on('error', (err) => {
          errors.push(err.message);
          clearTimeout(timer);
          reject(err);
        });

        ws.on('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });

      return {
        url: input.url,
        sent: input.messages ?? [],
        received,
        errors,
        messageCount: received.length,
      };
    },
  },

  // ── GraphQL introspect ────────────────────────────────────────────────────
  {
    name: 'graphql_introspect',
    description:
      'Run a GraphQL introspection query against an endpoint and return the schema — all types, fields, queries, and mutations.',
    inputSchema: z.object({
      url: z.string().describe('GraphQL endpoint URL'),
      headers: z.record(z.string()).optional(),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: { url: string; headers?: Record<string, string>; confirmed?: boolean },
      _dbDir: string,
    ) {
      const schema = await introspectGraphQL(input.url, input.headers, input.confirmed);
      return {
        queryType: schema.queryType,
        mutationType: schema.mutationType,
        subscriptionType: schema.subscriptionType,
        typeCount: schema.types.length,
        types: schema.types,
      };
    },
  },

  // ── GraphQL send ──────────────────────────────────────────────────────────
  {
    name: 'graphql_query',
    description:
      'Send a GraphQL query or mutation to an endpoint. Supports variables and operation names.',
    inputSchema: z.object({
      url: z.string(),
      query: z.string().describe('GraphQL query or mutation string'),
      variables: z.record(z.unknown()).optional(),
      operation_name: z.string().optional(),
      headers: z.record(z.string()).optional(),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        url: string;
        query: string;
        variables?: Record<string, unknown>;
        operation_name?: string;
        headers?: Record<string, string>;
        confirmed?: boolean;
      },
      _dbDir: string,
    ) {
      return sendGraphQL({
        url: input.url,
        query: input.query,
        variables: input.variables,
        operationName: input.operation_name,
        headers: input.headers,
        confirmed: input.confirmed,
      });
    },
  },

  // ── GraphQL format ────────────────────────────────────────────────────────
  {
    name: 'graphql_format',
    description: 'Pretty-print and format a GraphQL query string.',
    inputSchema: z.object({
      query: z.string(),
    }),
    async handler(input: { query: string }, _dbDir: string) {
      return { formatted: prettyPrintGQL(input.query) };
    },
  },

  // ── GraphQL scan workspace ────────────────────────────────────────────────
  {
    name: 'graphql_scan_workspace',
    description:
      'Scan a workspace for GraphQL requests and list them with their operation type (query/mutation/subscription).',
    inputSchema: z.object({ workspace_id: z.string() }),
    async handler(input: { workspace_id: string }, dbDir: string) {
      const requests = await getRequests(dbDir, input.workspace_id);
      const gqlRequests = requests.filter((r) => isGraphQLRequest(r.body));

      return {
        total: requests.length,
        graphql: gqlRequests.length,
        requests: gqlRequests.map((r) => {
          let operationType = 'unknown';
          try {
            const body = JSON.parse(r.body?.text ?? '{}') as Record<string, unknown>;
            const q = String(body['query'] ?? '').trimStart();
            if (q.startsWith('mutation')) operationType = 'mutation';
            else if (q.startsWith('subscription')) operationType = 'subscription';
            else operationType = 'query';
          } catch {
            /* keep unknown */
          }
          return { id: r._id, name: r.name, url: r.url, operationType };
        }),
      };
    },
  },

  // ── AWS SigV4 ─────────────────────────────────────────────────────────────
  {
    name: 'sign_aws_request',
    description:
      'Sign an HTTP request with AWS Signature Version 4. Returns the signed Authorization header and x-amz-date. Useful for calling AWS APIs directly.',
    inputSchema: z.object({
      method: z.string().default('GET'),
      url: z.string(),
      body: z.string().optional(),
      access_key_id: z.string(),
      secret_access_key: z.string(),
      session_token: z.string().optional(),
      region: z.string().default('us-east-1'),
      service: z.string().describe("AWS service name, e.g. 's3', 'execute-api', 'lambda'"),
      extra_headers: z.record(z.string()).optional(),
    }),
    async handler(
      input: {
        method: string;
        url: string;
        body?: string;
        access_key_id: string;
        secret_access_key: string;
        session_token?: string;
        region: string;
        service: string;
        extra_headers?: Record<string, string>;
      },
      _dbDir: string,
    ) {
      const result = signAWSV4({
        method: input.method,
        url: input.url,
        headers: input.extra_headers ?? {},
        body: input.body,
        accessKeyId: input.access_key_id,
        secretAccessKey: input.secret_access_key,
        sessionToken: input.session_token,
        region: input.region,
        service: input.service,
      });

      return {
        signedHeaders: result.headers,
        description: result.description,
        note: 'Add these headers to your request to authenticate with AWS',
      };
    },
  },

  // ── PKCE ─────────────────────────────────────────────────────────────────
  {
    name: 'generate_pkce',
    description:
      'Generate a PKCE (Proof Key for Code Exchange) code verifier and challenge pair for OAuth2 Authorization Code flow. Also builds the authorization URL.',
    inputSchema: z.object({
      authorization_endpoint: z.string().describe('OAuth2 authorization endpoint URL'),
      client_id: z.string(),
      redirect_uri: z.string(),
      scope: z.string().optional(),
      state: z.string().optional(),
    }),
    async handler(
      input: {
        authorization_endpoint: string;
        client_id: string;
        redirect_uri: string;
        scope?: string;
        state?: string;
      },
      _dbDir: string,
    ) {
      const pkce = generatePKCE();
      const authUrl = buildAuthCodeURL({
        authorizationEndpoint: input.authorization_endpoint,
        clientId: input.client_id,
        redirectUri: input.redirect_uri,
        scope: input.scope,
        state: input.state ?? crypto.randomUUID(),
        codeChallenge: pkce.codeChallenge,
      });

      return {
        codeVerifier: pkce.codeVerifier,
        codeChallenge: pkce.codeChallenge,
        codeChallengeMethod: 'S256',
        authorizationUrl: authUrl,
        instructions: [
          '1. Direct user to the authorizationUrl',
          "2. After callback, exchange the 'code' param + codeVerifier for tokens",
          '3. Include code_verifier in the token request body',
        ],
      };
    },
  },

  // ── Digest Auth ───────────────────────────────────────────────────────────
  {
    name: 'compute_digest_auth',
    description:
      'Compute an HTTP Digest Authentication header from a 401 WWW-Authenticate challenge. Use when an API requires Digest auth.',
    inputSchema: z.object({
      method: z.string(),
      uri: z.string().describe("Request URI path, e.g. '/api/users'"),
      username: z.string(),
      password: z.string(),
      www_authenticate: z
        .string()
        .describe('The WWW-Authenticate header value from the 401 response'),
    }),
    async handler(
      input: {
        method: string;
        uri: string;
        username: string;
        password: string;
        www_authenticate: string;
      },
      _dbDir: string,
    ) {
      const result = computeDigestAuth({
        method: input.method,
        uri: input.uri,
        username: input.username,
        password: input.password,
        wwwAuthenticate: input.www_authenticate,
      });
      return result;
    },
  },

  // ── Cookie jar list ───────────────────────────────────────────────────────
  {
    name: 'list_cookie_jars',
    description: 'List all cookie jars in a workspace.',
    inputSchema: z.object({ workspace_id: z.string().optional() }),
    async handler(input: { workspace_id?: string }, dbDir: string) {
      const jars = await getCookieJars(dbDir, input.workspace_id);
      return jars.map((j) => ({
        id: j._id,
        name: j.name,
        parentId: j.parentId,
        cookieCount: j.cookies.length,
        domains: [...new Set(j.cookies.map((c) => c.domain))],
      }));
    },
  },

  // ── Get cookie jar ────────────────────────────────────────────────────────
  {
    name: 'get_cookie_jar',
    description: 'Get all cookies in a cookie jar.',
    inputSchema: z.object({ jar_id: z.string() }),
    async handler(input: { jar_id: string }, dbDir: string) {
      const jar = await getCookieJar(dbDir, input.jar_id);
      if (!jar) throw new Error(`CookieJar not found: ${input.jar_id}`);
      return { id: jar._id, name: jar.name, cookies: jar.cookies };
    },
  },

  // ── Add cookie ────────────────────────────────────────────────────────────
  {
    name: 'add_cookie',
    description: 'Add or update a cookie in a cookie jar.',
    inputSchema: z.object({
      jar_id: z.string(),
      key: z.string(),
      value: z.string(),
      domain: z.string(),
      path: z.string().optional().default('/'),
      secure: z.boolean().optional().default(false),
      http_only: z.boolean().optional().default(false),
      expires: z.string().optional().describe('ISO date string'),
    }),
    async handler(
      input: {
        jar_id: string;
        key: string;
        value: string;
        domain: string;
        path?: string;
        secure?: boolean;
        http_only?: boolean;
        expires?: string;
      },
      dbDir: string,
    ) {
      const jar = await addCookie(dbDir, input.jar_id, {
        key: input.key,
        value: input.value,
        domain: input.domain,
        path: input.path ?? '/',
        secure: input.secure ?? false,
        httpOnly: input.http_only ?? false,
        expires: input.expires,
      });
      return { id: jar._id, name: jar.name, cookieCount: jar.cookies.length };
    },
  },

  // ── Clear cookies ─────────────────────────────────────────────────────────
  {
    name: 'clear_cookies',
    description: 'Clear all cookies (or just cookies for a specific domain) from a cookie jar.',
    inputSchema: z.object({
      jar_id: z.string(),
      domain: z.string().optional().describe('Only clear cookies for this domain'),
    }),
    async handler(input: { jar_id: string; domain?: string }, dbDir: string) {
      const jar = await clearCookies(dbDir, input.jar_id, input.domain);
      return { id: jar._id, name: jar.name, cookiesRemaining: jar.cookies.length };
    },
  },

  // ── Export cookies ────────────────────────────────────────────────────────
  {
    name: 'export_cookies',
    description:
      'Export a cookie jar as a Netscape cookie file (compatible with curl --cookie-jar).',
    inputSchema: z.object({
      jar_id: z.string(),
      format: z.enum(['netscape', 'header']).default('netscape'),
      domain: z.string().optional().describe("For 'header' format: domain to filter cookies for"),
    }),
    async handler(
      input: { jar_id: string; format?: 'netscape' | 'header'; domain?: string },
      dbDir: string,
    ) {
      const jar = await getCookieJar(dbDir, input.jar_id);
      if (!jar) throw new Error(`CookieJar not found: ${input.jar_id}`);

      if (input.format === 'header') {
        const header = exportCookieHeader(jar, input.domain ?? '');
        return { format: 'header', cookie_header: header };
      }
      return { format: 'netscape', content: exportNetscape(jar) };
    },
  },
] as const;
