/**
 * Shared security utilities for insomnia-mcp.
 *
 * Covers:
 *   - Path traversal prevention for file read/write operations
 *   - SSRF warning for outbound HTTP requests to private/internal IPs
 */

import path from 'path';

// ─── Path traversal prevention ─────────────────────────────────────────────

/**
 * Sensitive system directories that should never be written to or read from.
 * The list is conservative and targets the most commonly exploited paths.
 */
const BLOCKED_PATH_PREFIXES = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/run',
  '/var/run',
  // Windows equivalents (resolved paths on Windows won't start with these but
  // adding them as a belt-and-suspenders measure for cross-platform correctness)
  'C:\\Windows\\System32',
  'C:\\Windows\\SysWOW64',
];

/**
 * Validate a user-supplied file path.
 *
 * Resolves the path to an absolute form, then checks:
 *   1. No remaining `..` components (after resolution path.resolve handles this)
 *   2. Not targeting a blocked system directory
 *   3. (Optional) Must be inside `allowedBase` if provided
 *
 * @throws {Error} with a descriptive message if validation fails.
 * @returns The resolved absolute path (safe to use directly).
 */
export function validateFilePath(userPath: string, allowedBase?: string): string {
  if (!userPath || typeof userPath !== 'string') {
    throw new Error('File path must be a non-empty string');
  }

  // Resolve to absolute — this collapses any .. sequences
  const resolved = path.resolve(userPath);

  // Check against blocked system directories
  for (const blocked of BLOCKED_PATH_PREFIXES) {
    if (resolved.startsWith(blocked + path.sep) || resolved === blocked) {
      throw new Error(
        `File path "${resolved}" targets a restricted system directory and cannot be accessed`,
      );
    }
  }

  // If an allowed base directory is provided, enforce confinement
  if (allowedBase) {
    const resolvedBase = path.resolve(allowedBase);
    if (!resolved.startsWith(resolvedBase + path.sep) && resolved !== resolvedBase) {
      throw new Error(`File path "${resolved}" is outside the allowed directory "${resolvedBase}"`);
    }
  }

  return resolved;
}

// ─── SSRF warning ──────────────────────────────────────────────────────────

/**
 * Private IP ranges and special addresses that should not be targeted by
 * outbound requests in production. Matches the most common SSRF targets.
 */
const PRIVATE_IP_PATTERNS = [
  // Loopback
  /^localhost$/i,
  /^127\.\d+\.\d+\.\d+$/,
  /^::1$/,
  // Link-local / cloud metadata
  /^169\.254\.\d+\.\d+$/,
  // RFC-1918 private ranges
  /^10\.\d+\.\d+\.\d+$/,
  /^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/,
  /^192\.168\.\d+\.\d+$/,
  // Wildcard bind address
  /^0\.0\.0\.0$/,
  /^::$/,
  // IPv6 loopback / link-local
  /^fe80:/i,
];

/**
 * Well-known internal hostnames that suggest an SSRF risk.
 */
const PRIVATE_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'instance-data', // EC2 legacy
]);

/**
 * Check whether a URL targets a private/internal address and emit a
 * warning to stderr if so. Does NOT block the request.
 *
 * @param urlStr The URL to check (absolute, e.g. "http://192.168.1.1/api")
 */
export function warnIfPrivateUrl(urlStr: string): void {
  let hostname: string;
  try {
    hostname = new URL(urlStr).hostname.toLowerCase();
  } catch {
    // Unparseable URL — let the HTTP client handle it
    return;
  }

  const isPrivate =
    PRIVATE_HOSTNAMES.has(hostname) || PRIVATE_IP_PATTERNS.some((re) => re.test(hostname));

  if (isPrivate) {
    process.stderr.write(
      `[SECURITY WARNING] Outbound request to private/internal address: ${hostname} (${urlStr})\n` +
        `  This may expose internal services. Ensure this is intentional.\n`,
    );
  }
}

// ─── External URL confirmation gate ────────────────────────────────────────

/**
 * Returns true if the URL targets a local or private/internal address
 * (loopback, RFC-1918, link-local, etc.). Returns false for public URLs.
 *
 * Unparseable URLs are treated as non-local (external) to be safe.
 */
export function isLocalUrl(urlStr: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(urlStr).hostname.toLowerCase();
  } catch {
    return false;
  }

  return PRIVATE_HOSTNAMES.has(hostname) || PRIVATE_IP_PATTERNS.some((re) => re.test(hostname));
}

/**
 * Gate function that blocks requests to external (non-local) URLs unless the
 * caller has explicitly confirmed the request by passing `confirmed: true`.
 *
 * Local URLs (localhost, RFC-1918, link-local, etc.) are always allowed.
 * External URLs require `confirmed === true` or an error is thrown — the
 * error message instructs the AI agent to ask the user first, then retry
 * with `confirmed: true`.
 *
 * @throws {Error} if the URL is external and `confirmed` is not `true`.
 */
export function assertExternalUrlConfirmed(urlStr: string, confirmed?: boolean): void {
  if (isLocalUrl(urlStr)) {
    // Local/private address — always allowed, no confirmation needed.
    return;
  }

  if (confirmed === true) {
    // User explicitly confirmed — proceed.
    return;
  }

  let hostname: string;
  try {
    hostname = new URL(urlStr).hostname;
  } catch {
    hostname = urlStr;
  }

  throw new Error(
    `External URL requires confirmation: "${hostname}" is not a local address.\n` +
      `Please show the user the full URL and ask them to confirm before proceeding.\n` +
      `Once confirmed, re-send this request with confirmed: true.`,
  );
}
