// ─── Recursive template renderer ──────────────────────────────────────────

const MAX_DEPTH = 10;

/**
 * Resolve {{ variable }} templates recursively.
 * Handles chained references like base_url = "{{ host }}/{{ version }}"
 */
export function renderTemplate(value: string, env: Record<string, unknown>, depth = 0): string {
  if (depth > MAX_DEPTH) return value; // guard against circular refs

  const result = value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, key: string) => {
    const resolved = key.split('.').reduce((obj: unknown, k: string) => {
      if (obj && typeof obj === 'object') {
        return (obj as Record<string, unknown>)[k];
      }
      return undefined;
    }, env);

    if (resolved === undefined) return `{{ ${key} }}`; // keep unresolved as-is
    const str = String(resolved);
    // Recurse if the resolved value itself contains templates
    return str.includes('{{') ? renderTemplate(str, env, depth + 1) : str;
  });

  return result;
}

export function renderObject(
  obj: Record<string, unknown>,
  env: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = typeof v === 'string' ? renderTemplate(v, env) : v;
  }
  return out;
}

// ─── Secret masking ────────────────────────────────────────────────────────

const SECRET_PATTERNS = [
  /password/i,
  /secret/i,
  /api[_-]?key/i,
  /auth[_-]?token/i,
  /access[_-]?token/i,
  /private[_-]?key/i,
  /client[_-]?secret/i,
  /bearer/i,
  /credential/i,
];

export function isLikelySecret(key: string): boolean {
  return SECRET_PATTERNS.some((p) => p.test(key));
}

/**
 * Return a copy of the env with likely-secret values redacted.
 */
export function maskSecrets(env: Record<string, unknown>): Record<string, unknown> {
  const masked: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(env)) {
    masked[k] = isLikelySecret(k) ? '••••••••' : v;
  }
  return masked;
}

/**
 * Mask Authorization header values in a headers map.
 */
export function maskHeaders(headers: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'authorization') {
      // Show type but redact credential: "Bearer ••••••••"
      const parts = v.split(' ');
      masked[k] = parts.length > 1 ? `${parts[0]} ••••••••` : '••••••••';
    } else {
      masked[k] = v;
    }
  }
  return masked;
}

// ─── JSON path extractor ───────────────────────────────────────────────────

/**
 * Simple dotted-path extractor: "data.user.id" or "access_token"
 * Also supports array indexing: "items[0].id"
 */
export function extractJsonPath(data: unknown, path: string): unknown {
  if (!path) return data;

  // Normalise array syntax: items[0] → items.0
  const normalised = path.replace(/\[(\d+)\]/g, '.$1');
  const parts = normalised.split('.').filter(Boolean);

  let current: unknown = data;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return current;
}
