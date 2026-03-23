import type { InsomniaRequest } from './insomnia-db.js';
import { renderTemplate } from './template.js';

export interface MatchScore {
  request: InsomniaRequest;
  score: number;
  reasons: string[];
}

// ─── URL path normalisation ────────────────────────────────────────────────

/**
 * Extract just the path from a full URL or partial path.
 * "/api/v1/users" → "/api/v1/users"
 * "https://example.com/api/v1/users?foo=bar" → "/api/v1/users"
 */
function extractPath(url: string): string {
  try {
    // If it's a full URL
    const u = new URL(url.includes('://') ? url : `http://placeholder${url}`);
    return u.pathname;
  } catch {
    return url.split('?')[0] ?? url;
  }
}

/**
 * Normalise a path by replacing :param and {param} segments with a wildcard.
 * "/users/123" and "/users/:id" should match.
 */
function normalisePath(path: string): string {
  return path
    .toLowerCase()
    .replace(/\/:[^/]+/g, '/:*') // :id style
    .replace(/\/\{[^}]+\}/g, '/:*') // {id} style
    .replace(/\/[0-9a-f-]{8,}/gi, '/:*') // UUIDs / numeric IDs
    .replace(/\/\d+/g, '/:*'); // plain numbers
}

/**
 * Compute how similar two path strings are (0–1).
 * Exact match = 1.0, partial segment overlap = partial score.
 */
function pathSimilarity(a: string, b: string): number {
  const na = normalisePath(a);
  const nb = normalisePath(b);
  if (na === nb) return 1.0;

  const partsA = na.split('/').filter(Boolean);
  const partsB = nb.split('/').filter(Boolean);
  if (partsA.length === 0 && partsB.length === 0) return 1.0;

  const maxLen = Math.max(partsA.length, partsB.length);
  let matches = 0;
  for (let i = 0; i < Math.min(partsA.length, partsB.length); i++) {
    if (partsA[i] === partsB[i] || partsA[i] === ':*' || partsB[i] === ':*') {
      matches++;
    }
  }
  return matches / maxLen;
}

// ─── Name / description fuzzy match ───────────────────────────────────────

function nameSimilarity(name: string, query: string): number {
  const n = name.toLowerCase();
  const q = query.toLowerCase();
  if (n === q) return 1.0;
  if (n.includes(q) || q.includes(n)) return 0.7;

  // Word overlap
  const nWords = new Set(n.split(/\W+/).filter(Boolean));
  const qWords = q.split(/\W+/).filter(Boolean);
  const overlap = qWords.filter((w) => nWords.has(w)).length;
  return qWords.length > 0 ? overlap / qWords.length : 0;
}

// ─── Main matcher ──────────────────────────────────────────────────────────

export interface MatchQuery {
  /** e.g. "GET", "POST" — if omitted, not used in scoring */
  method?: string;
  /** URL path or full URL, e.g. "/users" or "https://api.example.com/users" */
  path?: string;
  /** Free-text name/description, e.g. "login" or "create user" */
  name?: string;
}

/**
 * Score all requests against a query and return them sorted best-first.
 * Optionally render {{ variables }} in stored URLs using the env before matching.
 */
export function matchRequests(
  requests: InsomniaRequest[],
  query: MatchQuery,
  env: Record<string, unknown> = {},
): MatchScore[] {
  const scores: MatchScore[] = [];

  for (const req of requests) {
    let score = 0;
    const reasons: string[] = [];

    // Resolve the stored URL (handles {{ base_url }}/users)
    const resolvedUrl = req.url.includes('{{') ? renderTemplate(req.url, env) : req.url;
    const reqPath = extractPath(resolvedUrl);

    // ── Method match ─────────────────────────────────────────────────────
    if (query.method) {
      if (req.method.toUpperCase() === query.method.toUpperCase()) {
        score += 30;
        reasons.push(`method match (${req.method})`);
      } else {
        // Penalise method mismatch but don't eliminate — user may be vague
        score -= 10;
      }
    }

    // ── Path match ───────────────────────────────────────────────────────
    if (query.path) {
      const qPath = extractPath(query.path);
      const sim = pathSimilarity(qPath, reqPath);
      if (sim > 0) {
        const pathScore = Math.round(sim * 50);
        score += pathScore;
        reasons.push(`path similarity ${Math.round(sim * 100)}% ("${reqPath}")`);
      }
    }

    // ── Name / description match ─────────────────────────────────────────
    if (query.name) {
      const nameSim = nameSimilarity(req.name, query.name);
      const descSim = req.description ? nameSimilarity(req.description, query.name) : 0;
      const best = Math.max(nameSim, descSim);
      if (best > 0.3) {
        const nameScore = Math.round(best * 40);
        score += nameScore;
        reasons.push(`name match ${Math.round(best * 100)}% ("${req.name}")`);
      }
    }

    if (score > 0) {
      scores.push({ request: req, score, reasons });
    }
  }

  return scores.sort((a, b) => b.score - a.score);
}

/**
 * Find the single best match, or null if nothing scores above threshold.
 */
export function findBestMatch(
  requests: InsomniaRequest[],
  query: MatchQuery,
  env: Record<string, unknown> = {},
  threshold = 20,
): InsomniaRequest | null {
  const results = matchRequests(requests, query, env);
  if (results.length === 0 || results[0]!.score < threshold) return null;
  return results[0]!.request;
}

/**
 * Return top N ambiguous candidates (for disambiguation UI).
 */
export function findCandidates(
  requests: InsomniaRequest[],
  query: MatchQuery,
  env: Record<string, unknown> = {},
  top = 5,
  threshold = 10,
): MatchScore[] {
  return matchRequests(requests, query, env)
    .filter((r) => r.score >= threshold)
    .slice(0, top);
}
