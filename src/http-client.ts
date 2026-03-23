import axios, { type AxiosRequestConfig, type AxiosResponse } from 'axios';
import type { InsomniaRequest, InsomniaEnvironment, InsomniaDocument } from './insomnia-db.js';
import { renderTemplate, extractJsonPath, maskHeaders } from './template.js';
import { resolveAuth, hasAuth } from './auth.js';
import { addResponseHistory } from './state.js';
import { warnIfPrivateUrl, assertExternalUrlConfirmed } from './security.js';

export interface SendResult {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  durationMs: number;
  url: string;
  method: string;
  authApplied?: string;
}

// ─── Environment merge ─────────────────────────────────────────────────────

export function mergeEnvironments(
  base: InsomniaEnvironment | undefined,
  active: InsomniaEnvironment | undefined,
): Record<string, unknown> {
  return {
    ...(base?.data ?? {}),
    ...(active?.data ?? {}),
  };
}

// ─── Core Axios sender ─────────────────────────────────────────────────────

async function executeRequest(config: AxiosRequestConfig): Promise<{
  response: AxiosResponse;
  durationMs: number;
}> {
  const start = Date.now();
  const response = await axios.request({ ...config, validateStatus: () => true });
  return { response, durationMs: Date.now() - start };
}

function buildResponseHeaders(response: AxiosResponse): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(response.headers)) {
    out[k] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
  }
  return out;
}

function responseBodyText(data: unknown): string {
  return typeof data === 'string' ? data : JSON.stringify(data, null, 2);
}

// ─── Main: send a stored Insomnia request ─────────────────────────────────

export async function sendInsomniaRequest(
  request: InsomniaRequest,
  env: Record<string, unknown> = {},
  dbDir = '',
  allDocs: InsomniaDocument[] = [],
  confirmed?: boolean,
): Promise<SendResult> {
  const render = (s: string) => renderTemplate(s, env);

  const url = render(request.url);
  warnIfPrivateUrl(url);
  assertExternalUrlConfirmed(url, confirmed);
  const method = request.method.toUpperCase();

  // Headers
  const headers: Record<string, string> = {};
  for (const h of request.headers ?? []) {
    if (!h.disabled) headers[render(h.name)] = render(h.value);
  }

  // Query params
  const params: Record<string, string> = {};
  for (const p of request.parameters ?? []) {
    if (!p.disabled) params[render(p.name)] = render(p.value);
  }

  // Body
  let data: string | Record<string, string> | undefined;
  const body = request.body;
  if (body?.mimeType === 'application/x-www-form-urlencoded' && body.params) {
    data = Object.fromEntries(
      (body.params ?? []).filter((p) => !p.disabled).map((p) => [render(p.name), render(p.value)]),
    );
  } else if (body?.text) {
    data = render(body.text);
    if (!headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = body.mimeType ?? 'application/json';
    }
  }

  // Auth — inject on top of any existing headers
  let authDescription = 'none';
  if (request.authentication && hasAuth(request.authentication, request, allDocs)) {
    const resolved = await resolveAuth(request.authentication, env, dbDir, request, allDocs);
    Object.assign(headers, resolved.headers);
    Object.assign(params, resolved.params);
    authDescription = resolved.description;
  }

  const config: AxiosRequestConfig = {
    url,
    method,
    headers,
    params,
    data,
    maxRedirects: request.settingFollowRedirects === 'off' ? 0 : 10,
    timeout: 30_000,
  };

  const { response, durationMs } = await executeRequest(config);
  const responseHeaders = buildResponseHeaders(response);
  const bodyText = responseBodyText(response.data);

  // Persist history
  if (dbDir) {
    await addResponseHistory(dbDir, {
      timestamp: Date.now(),
      requestId: request._id,
      requestName: request.name,
      method,
      url: response.config.url ?? url,
      status: response.status,
      durationMs,
      body: bodyText,
      headers: responseHeaders,
    }).catch(() => {
      /* non-fatal */
    });
  }

  return {
    status: response.status,
    statusText: response.statusText,
    headers: maskHeaders(responseHeaders),
    body: bodyText,
    durationMs,
    url: response.config.url ?? url,
    method,
    authApplied: authDescription,
  };
}

// ─── Ad-hoc request ────────────────────────────────────────────────────────

export async function sendAdHocRequest(opts: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  params?: Record<string, string>;
  body?: string;
  contentType?: string;
  confirmed?: boolean;
}): Promise<SendResult> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.body && opts.contentType && !headers['Content-Type']) {
    headers['Content-Type'] = opts.contentType;
  }

  warnIfPrivateUrl(opts.url);
  assertExternalUrlConfirmed(opts.url, opts.confirmed);

  const config: AxiosRequestConfig = {
    url: opts.url,
    method: opts.method.toUpperCase(),
    headers,
    params: opts.params,
    data: opts.body,
    maxRedirects: 10,
    timeout: 30_000,
  };

  const { response, durationMs } = await executeRequest(config);
  const responseHeaders = buildResponseHeaders(response);

  return {
    status: response.status,
    statusText: response.statusText,
    headers: maskHeaders(responseHeaders),
    body: responseBodyText(response.data),
    durationMs,
    url: response.config.url ?? opts.url,
    method: opts.method.toUpperCase(),
  };
}

// ─── Response value extractor ──────────────────────────────────────────────

/**
 * Parse a response body as JSON and extract a value at a dotted path.
 * e.g. path = "data.access_token"
 */
export function extractFromResponse(result: SendResult, path: string): unknown {
  try {
    const parsed = JSON.parse(result.body);
    return extractJsonPath(parsed, path);
  } catch {
    return undefined;
  }
}
