import tls from 'tls';
import { URL } from 'url';
import axios from 'axios';
import type { InsomniaRequest } from './insomnia-db.js';
import { renderTemplate } from './template.js';
import { assertExternalUrlConfirmed } from './security.js';

// ─── SSL Inspector ─────────────────────────────────────────────────────────

export interface CertInfo {
  subject: Record<string, string>;
  issuer: Record<string, string>;
  validFrom: string;
  validTo: string;
  daysUntilExpiry: number;
  expired: boolean;
  serialNumber: string;
  fingerprint: string;
  san: string[];
  protocol: string;
  cipher: string;
}

export async function inspectSSL(urlStr: string, confirmed?: boolean): Promise<CertInfo> {
  const url = new URL(urlStr.startsWith('http') ? urlStr : `https://${urlStr}`);
  if (url.protocol !== 'https:') throw new Error('SSL inspection only works with HTTPS URLs');
  assertExternalUrlConfirmed(url.href, confirmed);

  const port = parseInt(url.port || '443', 10);
  const host = url.hostname;

  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: false }, () => {
      const cert = socket.getPeerCertificate(true);
      const protocol = socket.getProtocol() ?? 'unknown';
      const cipher = socket.getCipher()?.name ?? 'unknown';

      const parseDate = (d: string) => new Date(d);
      const validFrom = cert.valid_from ?? '';
      const validTo = cert.valid_to ?? '';
      const expiryDate = parseDate(validTo);
      const daysUntilExpiry = Math.floor((expiryDate.getTime() - Date.now()) / 86_400_000);

      const san = (cert.subjectaltname ?? '')
        .split(',')
        .map((s) => s.trim().replace(/^DNS:|^IP:/, ''))
        .filter(Boolean);

      socket.destroy();
      resolve({
        subject: cert.subject as Record<string, string>,
        issuer: cert.issuer as Record<string, string>,
        validFrom,
        validTo,
        daysUntilExpiry,
        expired: daysUntilExpiry < 0,
        serialNumber: cert.serialNumber ?? '',
        fingerprint: cert.fingerprint ?? '',
        san,
        protocol,
        cipher,
      });
    });
    socket.once('error', reject);
  });
}

// ─── Redirect Follower ─────────────────────────────────────────────────────

export interface RedirectHop {
  url: string;
  status: number;
  location: string | null;
  durationMs: number;
}

export async function followRedirects(
  startUrl: string,
  maxHops = 15,
  confirmed?: boolean,
): Promise<RedirectHop[]> {
  assertExternalUrlConfirmed(startUrl, confirmed);
  const hops: RedirectHop[] = [];
  let currentUrl = startUrl;

  for (let i = 0; i < maxHops; i++) {
    const start = Date.now();
    const resp = await axios.get(currentUrl, {
      maxRedirects: 0,
      validateStatus: () => true,
      timeout: 10_000,
    });
    const durationMs = Date.now() - start;

    const location = (resp.headers['location'] as string | undefined) ?? null;

    hops.push({
      url: currentUrl,
      status: resp.status,
      location,
      durationMs,
    });

    const isRedirect = [301, 302, 303, 307, 308].includes(resp.status);
    if (!isRedirect || !location) break;

    // Resolve relative redirects
    try {
      currentUrl = new URL(location, currentUrl).toString();
    } catch {
      currentUrl = location;
    }
  }

  return hops;
}

// ─── Request Linter ────────────────────────────────────────────────────────

export interface LintIssue {
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  field?: string;
}

const SECRET_PATTERNS = [
  /^(api[_-]?key|secret|password|token|auth|bearer|credential)/i,
  /^x-api-key$/i,
  /^authorization$/i,
];

export function lintRequest(req: InsomniaRequest, env: Record<string, unknown>): LintIssue[] {
  const issues: LintIssue[] = [];
  const render = (s: string) => {
    try {
      return renderTemplate(s, env);
    } catch {
      return s;
    }
  };

  const url = render(req.url);

  // ── URL checks ────────────────────────────────────────────────────────────

  // Unresolved template variables
  const unresolved = req.url.match(/\{\{\s*[\w.]+\s*\}\}/g);
  if (unresolved) {
    const resolved = url.match(/\{\{\s*[\w.]+\s*\}\}/g);
    if (resolved) {
      issues.push({
        severity: 'error',
        code: 'UNRESOLVED_VARIABLE',
        message: `Unresolved template variables: ${resolved.join(', ')}`,
        field: 'url',
      });
    }
  }

  // HTTP in production-looking URL
  if (url.startsWith('http://') && !url.includes('localhost') && !url.includes('127.0.0.1')) {
    issues.push({
      severity: 'warning',
      code: 'INSECURE_HTTP',
      message: 'Request uses HTTP instead of HTTPS for a non-local URL',
      field: 'url',
    });
  }

  // ── Method + body checks ──────────────────────────────────────────────────

  const hasBody = !!(req.body?.text || req.body?.params?.length);
  const bodyMethods = ['POST', 'PUT', 'PATCH'];
  const _noBodyMethods = ['GET', 'HEAD', 'DELETE'];

  if (bodyMethods.includes(req.method) && !hasBody) {
    issues.push({
      severity: 'info',
      code: 'MISSING_BODY',
      message: `${req.method} request has no body`,
      field: 'body',
    });
  }

  if (req.method === 'GET' && hasBody) {
    issues.push({
      severity: 'warning',
      code: 'GET_WITH_BODY',
      message: 'GET requests should not have a body',
      field: 'body',
    });
  }

  // ── Content-Type check ────────────────────────────────────────────────────

  if (hasBody && req.body?.mimeType?.includes('json')) {
    const ctHeader = req.headers?.find((h) => h.name.toLowerCase() === 'content-type');
    if (!ctHeader) {
      issues.push({
        severity: 'warning',
        code: 'MISSING_CONTENT_TYPE',
        message: 'JSON body present but no Content-Type header',
        field: 'headers',
      });
    }

    // Validate JSON body
    if (req.body?.text && !req.body.text.includes('{{')) {
      try {
        JSON.parse(req.body.text);
      } catch {
        issues.push({
          severity: 'error',
          code: 'INVALID_JSON_BODY',
          message: 'Request body is not valid JSON',
          field: 'body',
        });
      }
    }
  }

  // ── Hardcoded secret check ────────────────────────────────────────────────

  for (const header of req.headers ?? []) {
    if (header.disabled) continue;
    const isSecretHeader = SECRET_PATTERNS.some((p) => p.test(header.name));
    if (isSecretHeader) {
      const val = render(header.value);
      if (!header.value.includes('{{') && val.length > 4) {
        issues.push({
          severity: 'warning',
          code: 'HARDCODED_SECRET',
          message: `Header '${header.name}' appears to have a hardcoded secret value. Consider using {{ variables }}.`,
          field: `headers.${header.name}`,
        });
      }
    }
  }

  // Auth header hardcoded check
  const authType = req.authentication?.['type'] as string | undefined;
  if (authType === 'bearer') {
    const token = req.authentication?.['token'] as string | undefined;
    if (token && !token.includes('{{') && token.length > 10) {
      issues.push({
        severity: 'warning',
        code: 'HARDCODED_TOKEN',
        message:
          'Bearer token appears to be hardcoded. Use {{ token }} and store it in an environment.',
        field: 'authentication.token',
      });
    }
  }

  // ── Duplicate headers ─────────────────────────────────────────────────────

  const headerNames = (req.headers ?? [])
    .filter((h) => !h.disabled)
    .map((h) => h.name.toLowerCase());
  const seen = new Set<string>();
  for (const name of headerNames) {
    if (seen.has(name)) {
      issues.push({
        severity: 'warning',
        code: 'DUPLICATE_HEADER',
        message: `Duplicate header: '${name}'`,
        field: 'headers',
      });
    }
    seen.add(name);
  }

  // ── No name ───────────────────────────────────────────────────────────────

  if (!req.name || req.name === 'New Request') {
    issues.push({
      severity: 'info',
      code: 'UNNAMED_REQUEST',
      message: 'Request has a generic or missing name',
    });
  }

  return issues;
}

// ─── Request Timeline ──────────────────────────────────────────────────────

export interface TimelineEntry {
  requestId: string;
  requestName: string;
  method: string;
  url: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  status: number;
  relativeStart: number; // ms from chain start
}

export function buildWaterfall(
  results: {
    requestId: string;
    requestName: string;
    method: string;
    url: string;
    status: number;
    startedAt: number;
    durationMs: number;
  }[],
): TimelineEntry[] {
  if (results.length === 0) return [];
  const chainStart = results[0]!.startedAt;
  return results.map((r) => ({
    requestId: r.requestId,
    requestName: r.requestName,
    method: r.method,
    url: r.url,
    startMs: r.startedAt,
    endMs: r.startedAt + r.durationMs,
    durationMs: r.durationMs,
    status: r.status,
    relativeStart: r.startedAt - chainStart,
  }));
}
