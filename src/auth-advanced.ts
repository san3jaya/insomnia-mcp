import crypto from 'crypto';

// ─── AWS Signature Version 4 ───────────────────────────────────────────────

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function hash(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

export interface AWSV4Options {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
}

export interface AWSV4Result {
  headers: Record<string, string>;
  description: string;
}

export function signAWSV4(opts: AWSV4Options): AWSV4Result {
  const url = new URL(opts.url);
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
  const amzDate = now.toISOString().replace(/[:-]/g, '').slice(0, 15) + 'Z';

  const headers: Record<string, string> = {
    ...opts.headers,
    host: url.hostname,
    'x-amz-date': amzDate,
  };
  if (opts.sessionToken) headers['x-amz-security-token'] = opts.sessionToken;

  // Canonical request
  const signedHeaderNames = Object.keys(headers)
    .map((k) => k.toLowerCase())
    .sort()
    .join(';');
  const canonicalHeaders =
    Object.entries(headers)
      .map(([k, v]) => `${k.toLowerCase()}:${v.trim()}`)
      .sort()
      .join('\n') + '\n';

  const canonicalQueryString = [...url.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

  const payloadHash = hash(opts.body ?? '');

  const canonicalRequest = [
    opts.method.toUpperCase(),
    url.pathname || '/',
    canonicalQueryString,
    canonicalHeaders,
    signedHeaderNames,
    payloadHash,
  ].join('\n');

  // String to sign
  const credentialScope = `${dateStamp}/${opts.region}/${opts.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, hash(canonicalRequest)].join(
    '\n',
  );

  // Signing key
  const kDate = hmac(`AWS4${opts.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, opts.region);
  const kService = hmac(kRegion, opts.service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign).toString('hex');

  const authHeader = [
    `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${credentialScope}`,
    `SignedHeaders=${signedHeaderNames}`,
    `Signature=${signature}`,
  ].join(', ');

  return {
    headers: { ...headers, Authorization: authHeader },
    description: `AWS SigV4 (${opts.service}/${opts.region})`,
  };
}

// ─── PKCE (OAuth2 Auth Code + PKCE) ───────────────────────────────────────

export interface PKCEPair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

export function generatePKCE(): PKCEPair {
  // Code verifier: 43–128 chars, URL-safe base64
  const codeVerifier = crypto.randomBytes(64).toString('base64url').slice(0, 128);

  // Code challenge: BASE64URL(SHA256(ASCII(codeVerifier)))
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier, 'ascii')
    .digest('base64url');

  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

export function buildAuthCodeURL(opts: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scope?: string;
  state?: string;
  codeChallenge: string;
}): string {
  const url = new URL(opts.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', opts.clientId);
  url.searchParams.set('redirect_uri', opts.redirectUri);
  url.searchParams.set('code_challenge', opts.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (opts.scope) url.searchParams.set('scope', opts.scope);
  if (opts.state) url.searchParams.set('state', opts.state);
  return url.toString();
}

// ─── HTTP Digest Auth ──────────────────────────────────────────────────────

function md5(s: string): string {
  return crypto.createHash('md5').update(s).digest('hex');
}

export interface DigestAuthResult {
  authorizationHeader: string;
  description: string;
}

/**
 * Compute the Authorization header for HTTP Digest auth
 * given the WWW-Authenticate challenge from a 401 response.
 */
export function computeDigestAuth(opts: {
  method: string;
  uri: string;
  username: string;
  password: string;
  wwwAuthenticate: string;
}): DigestAuthResult {
  const parse = (header: string) => {
    const result: Record<string, string> = {};
    for (const match of header.matchAll(/(\w+)=(?:"([^"]+)"|([^,\s]+))/g)) {
      result[match[1]!] = match[2] ?? match[3] ?? '';
    }
    return result;
  };

  const params = parse(opts.wwwAuthenticate);
  const realm = params['realm'] ?? '';
  const nonce = params['nonce'] ?? '';
  const opaque = params['opaque'];
  const qop = params['qop'];
  const algorithm = (params['algorithm'] ?? 'MD5').toUpperCase();

  const nc = '00000001';
  const cnonce = crypto.randomBytes(8).toString('hex');

  let ha1 = md5(`${opts.username}:${realm}:${opts.password}`);
  if (algorithm === 'MD5-SESS') {
    ha1 = md5(`${ha1}:${nonce}:${cnonce}`);
  }

  const ha2 = md5(`${opts.method.toUpperCase()}:${opts.uri}`);

  let response: string;
  if (qop === 'auth' || qop === 'auth-int') {
    response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`);
  } else {
    response = md5(`${ha1}:${nonce}:${ha2}`);
  }

  const parts = [
    `Digest username="${opts.username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${opts.uri}"`,
    qop ? `qop=${qop}` : null,
    qop ? `nc=${nc}` : null,
    qop ? `cnonce="${cnonce}"` : null,
    `response="${response}"`,
    opaque ? `opaque="${opaque}"` : null,
    `algorithm=${algorithm}`,
  ].filter(Boolean);

  return {
    authorizationHeader: parts.join(', '),
    description: `HTTP Digest auth (${algorithm}, realm: ${realm})`,
  };
}
