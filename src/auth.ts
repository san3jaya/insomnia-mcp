import axios from 'axios';
import { renderTemplate } from './template.js';
import { getCachedToken, setCachedToken } from './state.js';
import type { InsomniaDocument, InsomniaRequest } from './insomnia-db.js';

// ─── Auth types mirroring Insomnia's authentication field ─────────────────

export type AuthType = 'bearer' | 'basic' | 'oauth2' | 'apikey' | 'ntlm' | 'none' | '';

export interface ResolvedAuth {
  /** Headers to inject into the request */
  headers: Record<string, string>;
  /** Query params to inject (API key in query style) */
  params: Record<string, string>;
  /** Human-readable description of what was applied */
  description: string;
}

// ─── JWT expiry decoder ────────────────────────────────────────────────────

function jwtExpiresAt(token: string): number {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return 0;
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf-8'));
    if (typeof payload.exp === 'number') return payload.exp * 1000;
  } catch {
    // not a JWT or malformed
  }
  return 0;
}

// ─── OAuth2 token fetcher ──────────────────────────────────────────────────

async function fetchOAuth2Token(
  auth: Record<string, unknown>,
  env: Record<string, unknown>,
  dbDir: string,
): Promise<string> {
  const render = (s: unknown) => (typeof s === 'string' ? renderTemplate(s, env) : String(s ?? ''));

  const grantType = render(auth['grantType'] ?? auth['grant_type'] ?? 'client_credentials');
  const tokenUrl = render(auth['accessTokenUrl'] ?? auth['token_url'] ?? '');
  const clientId = render(auth['clientId'] ?? auth['client_id'] ?? '');
  const clientSecret = render(auth['clientSecret'] ?? auth['client_secret'] ?? '');
  const scope = render(auth['scope'] ?? '');
  const username = render(auth['username'] ?? '');
  const password = render(auth['password'] ?? '');

  if (!tokenUrl) throw new Error('OAuth2: accessTokenUrl is missing or empty');

  const cacheKey = `oauth2:${tokenUrl}:${clientId}:${scope}:${username}`;
  const cached = await getCachedToken(dbDir, cacheKey);
  if (cached) return cached.token;

  const body: Record<string, string> = { grant_type: grantType };

  if (grantType === 'client_credentials' || grantType === 'password') {
    body['client_id'] = clientId;
    body['client_secret'] = clientSecret;
    if (scope) body['scope'] = scope;
  }

  if (grantType === 'password') {
    body['username'] = username;
    body['password'] = password;
  }

  const response = await axios.post(tokenUrl, new URLSearchParams(body).toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    validateStatus: () => true,
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(
      `OAuth2 token request failed: ${response.status} ${JSON.stringify(response.data)}`,
    );
  }

  const data = response.data as Record<string, unknown>;
  const token = String(data['access_token'] ?? '');
  if (!token) throw new Error('OAuth2 response did not include access_token');

  const expiresIn = typeof data['expires_in'] === 'number' ? data['expires_in'] : 0;
  const expiresAt = expiresIn > 0 ? Date.now() + expiresIn * 1000 : jwtExpiresAt(token);

  await setCachedToken(dbDir, cacheKey, { token, expiresAt, type: 'bearer' });
  return token;
}

// ─── Auth inheritance ──────────────────────────────────────────────────────

/**
 * Walk up the parent chain from a request to find the nearest ancestor
 * (RequestGroup or Workspace) that has auth configured.
 * Returns the inherited auth block, or null if none found.
 */
export function resolveInheritedAuth(
  request: InsomniaRequest,
  allDocs: InsomniaDocument[],
): { auth: Record<string, unknown>; inheritedFrom: string } | null {
  // If the request itself has auth set and not "inherit", use it directly
  const reqAuthType = (request.authentication?.['type'] ??
    request.authentication?.['authType'] ??
    '') as string;
  if (reqAuthType && reqAuthType !== 'none' && reqAuthType !== 'inherit' && reqAuthType !== '') {
    return null; // caller should use request.authentication directly
  }

  // Walk up the tree
  let currentId: string | null = request.parentId;
  while (currentId) {
    const parent = allDocs.find((d) => d._id === currentId);
    if (!parent) break;

    const parentAuth = (parent as Record<string, unknown>)['authentication'] as
      | Record<string, unknown>
      | undefined;

    if (parentAuth) {
      const parentAuthType = (parentAuth['type'] ?? parentAuth['authType'] ?? '') as string;
      if (
        parentAuthType &&
        parentAuthType !== 'none' &&
        parentAuthType !== 'inherit' &&
        parentAuthType !== ''
      ) {
        return {
          auth: parentAuth,
          inheritedFrom: `${parent.type} "${(parent as Record<string, unknown>)['name'] ?? parent._id}"`,
        };
      }
    }

    currentId = parent.parentId;
  }

  return null;
}

// ─── Main resolver ─────────────────────────────────────────────────────────

/**
 * Given a request's `authentication` block and the resolved environment,
 * return headers/params to inject and a short description.
 * Pass allDocs to enable auth inheritance from parent folders.
 */
export async function resolveAuth(
  auth: Record<string, unknown>,
  env: Record<string, unknown>,
  dbDir: string,
  request?: InsomniaRequest,
  allDocs?: InsomniaDocument[],
): Promise<ResolvedAuth> {
  // Check for auth inheritance
  let effectiveAuth = auth;
  let inheritNote = '';

  const authType = (auth['type'] ?? auth['authType'] ?? '') as string;
  if ((authType === 'inherit' || authType === '' || authType === 'none') && request && allDocs) {
    const inherited = resolveInheritedAuth(request, allDocs);
    if (inherited) {
      effectiveAuth = inherited.auth;
      inheritNote = ` (inherited from ${inherited.inheritedFrom})`;
    }
  }

  const render = (s: unknown) => (typeof s === 'string' ? renderTemplate(s, env) : String(s ?? ''));

  const type = (effectiveAuth['type'] ?? effectiveAuth['authType'] ?? '') as AuthType;

  // ── Bearer ──────────────────────────────────────────────────────────────
  if (type === 'bearer') {
    const token = render(effectiveAuth['token'] ?? effectiveAuth['value'] ?? '');
    if (!token) return { headers: {}, params: {}, description: 'bearer (no token configured)' };
    return {
      headers: { Authorization: `Bearer ${token}` },
      params: {},
      description: `Bearer token${inheritNote}`,
    };
  }

  // ── Basic ────────────────────────────────────────────────────────────────
  if (type === 'basic') {
    const username = render(effectiveAuth['username'] ?? '');
    const password = render(effectiveAuth['password'] ?? '');
    const encoded = Buffer.from(`${username}:${password}`).toString('base64');
    return {
      headers: { Authorization: `Basic ${encoded}` },
      params: {},
      description: `Basic auth (user: ${username})${inheritNote}`,
    };
  }

  // ── OAuth2 ───────────────────────────────────────────────────────────────
  if (type === 'oauth2') {
    const token = await fetchOAuth2Token(effectiveAuth, env, dbDir);
    return {
      headers: { Authorization: `Bearer ${token}` },
      params: {},
      description: `OAuth2 token (auto-fetched)${inheritNote}`,
    };
  }

  // ── API Key ──────────────────────────────────────────────────────────────
  if (type === 'apikey') {
    const key = render(effectiveAuth['key'] ?? effectiveAuth['name'] ?? 'X-API-Key');
    const value = render(effectiveAuth['value'] ?? '');
    const addTo = (effectiveAuth['addTo'] ?? 'header') as string;

    if (addTo === 'queryParams' || addTo === 'query') {
      return {
        headers: {},
        params: { [key]: value },
        description: `API Key in query param '${key}'${inheritNote}`,
      };
    }
    return {
      headers: { [key]: value },
      params: {},
      description: `API Key header '${key}'${inheritNote}`,
    };
  }

  // ── None / unknown ───────────────────────────────────────────────────────
  return { headers: {}, params: {}, description: 'no auth' };
}

/**
 * Detect if a request has meaningful auth configured (including inherit).
 */
export function hasAuth(
  auth: Record<string, unknown>,
  request?: InsomniaRequest,
  allDocs?: InsomniaDocument[],
): boolean {
  const type = (auth['type'] ?? auth['authType'] ?? '') as string;
  if (type && type !== 'none' && type !== '') return true;
  // Check for inherited auth
  if (request && allDocs) {
    return resolveInheritedAuth(request, allDocs) !== null;
  }
  return false;
}
