import fs from 'fs/promises';
import path from 'path';

// ─── State shape ───────────────────────────────────────────────────────────

export interface TokenCacheEntry {
  token: string;
  expiresAt: number; // epoch ms, 0 = never expires
  type: 'bearer' | 'basic' | 'apikey';
}

export interface ResponseHistoryEntry {
  timestamp: number;
  requestId: string;
  requestName: string;
  method: string;
  url: string;
  status: number;
  durationMs: number;
  body: string;
  headers: Record<string, string>;
}

export interface InsomniaState {
  /** workspaceId → environmentId */
  activeEnvironments: Record<string, string>;
  /** cacheKey → token entry  (cacheKey = requestId or auth endpoint url) */
  tokenCache: Record<string, TokenCacheEntry>;
  /** requestId → last N responses (capped at 10) */
  responseHistory: Record<string, ResponseHistoryEntry[]>;
}

const EMPTY_STATE: InsomniaState = {
  activeEnvironments: {},
  tokenCache: {},
  responseHistory: {},
};

// ─── File path ─────────────────────────────────────────────────────────────

function stateFilePath(dbDir: string): string {
  return path.join(dbDir, 'mcp-state.json');
}

// ─── Read / write ──────────────────────────────────────────────────────────

export async function readState(dbDir: string): Promise<InsomniaState> {
  try {
    const raw = await fs.readFile(stateFilePath(dbDir), 'utf-8');
    return { ...EMPTY_STATE, ...JSON.parse(raw) };
  } catch {
    return { ...EMPTY_STATE };
  }
}

export async function writeState(dbDir: string, state: InsomniaState): Promise<void> {
  const tmp = stateFilePath(dbDir) + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8');
  await fs.rename(tmp, stateFilePath(dbDir));
  // Restrict to owner read/write only (no-op on Windows)
  try {
    await fs.chmod(stateFilePath(dbDir), 0o600);
  } catch {
    // chmod is not reliably supported on all platforms (e.g. Windows NTFS)
  }
}

// ─── Active environment helpers ────────────────────────────────────────────

export async function getActiveEnvironmentId(
  dbDir: string,
  workspaceId: string,
): Promise<string | undefined> {
  const state = await readState(dbDir);
  return state.activeEnvironments[workspaceId];
}

export async function setActiveEnvironmentId(
  dbDir: string,
  workspaceId: string,
  environmentId: string,
): Promise<void> {
  const state = await readState(dbDir);
  state.activeEnvironments[workspaceId] = environmentId;
  await writeState(dbDir, state);
}

// ─── Token cache helpers ───────────────────────────────────────────────────

export async function getCachedToken(
  dbDir: string,
  cacheKey: string,
): Promise<TokenCacheEntry | null> {
  const state = await readState(dbDir);
  const entry = state.tokenCache[cacheKey];
  if (!entry) return null;
  // Treat tokens expiring within 30s as already expired
  if (entry.expiresAt > 0 && Date.now() > entry.expiresAt - 30_000) return null;
  return entry;
}

export async function setCachedToken(
  dbDir: string,
  cacheKey: string,
  entry: TokenCacheEntry,
): Promise<void> {
  const state = await readState(dbDir);
  state.tokenCache[cacheKey] = entry;
  await writeState(dbDir, state);
}

export async function clearTokenCache(dbDir: string, cacheKey?: string): Promise<void> {
  const state = await readState(dbDir);
  if (cacheKey) {
    const { [cacheKey]: _, ...rest } = state.tokenCache;
    state.tokenCache = rest;
  } else {
    state.tokenCache = {};
  }
  await writeState(dbDir, state);
}

// ─── Response history helpers ──────────────────────────────────────────────

const MAX_HISTORY = 10;

export async function addResponseHistory(
  dbDir: string,
  entry: ResponseHistoryEntry,
): Promise<void> {
  const state = await readState(dbDir);
  const history = state.responseHistory[entry.requestId] ?? [];
  history.unshift(entry); // newest first
  state.responseHistory[entry.requestId] = history.slice(0, MAX_HISTORY);
  await writeState(dbDir, state);
}

export async function getResponseHistory(
  dbDir: string,
  requestId: string,
): Promise<ResponseHistoryEntry[]> {
  const state = await readState(dbDir);
  return state.responseHistory[requestId] ?? [];
}
