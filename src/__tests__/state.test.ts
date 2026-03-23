/**
 * Tests for src/state.ts — focuses on the file-permission (chmod 0o600)
 * behaviour added as a security fix, plus read/write round-trips.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import {
  readState,
  writeState,
  getActiveEnvironmentId,
  setActiveEnvironmentId,
  getCachedToken,
  setCachedToken,
  clearTokenCache,
  addResponseHistory,
  getResponseHistory,
  type InsomniaState,
  type TokenCacheEntry,
  type ResponseHistoryEntry,
} from '../state.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'insomnia-state-test-'));
}

// ─── readState / writeState ───────────────────────────────────────────────────

describe('readState', () => {
  it('returns empty state when no file exists', async () => {
    const dir = await tmpDir();
    const state = await readState(dir);
    expect(state.activeEnvironments).toEqual({});
    expect(state.tokenCache).toEqual({});
    expect(state.responseHistory).toEqual({});
    await fs.rm(dir, { recursive: true });
  });

  it('returns the written state after writeState', async () => {
    const dir = await tmpDir();
    const s: InsomniaState = {
      activeEnvironments: { ws1: 'env1' },
      tokenCache: {},
      responseHistory: {},
    };
    await writeState(dir, s);
    const read = await readState(dir);
    expect(read.activeEnvironments['ws1']).toBe('env1');
    await fs.rm(dir, { recursive: true });
  });

  it('merges missing fields with empty defaults when file is partial', async () => {
    const dir = await tmpDir();
    // Write a partial JSON directly
    await fs.writeFile(
      path.join(dir, 'mcp-state.json'),
      JSON.stringify({ activeEnvironments: { x: 'y' } }),
    );
    const state = await readState(dir);
    // Missing keys should default to empty objects
    expect(state.tokenCache).toEqual({});
    expect(state.responseHistory).toEqual({});
    await fs.rm(dir, { recursive: true });
  });
});

describe('writeState — file permissions', () => {
  it('sets file mode 0o600 on the written state file', async () => {
    const dir = await tmpDir();
    await writeState(dir, { activeEnvironments: {}, tokenCache: {}, responseHistory: {} });
    const filePath = path.join(dir, 'mcp-state.json');
    const stat = await fs.stat(filePath);
    // On Linux/macOS, stat.mode & 0o777 should equal 0o600
    const mode = stat.mode & 0o777;
    // Skip this assertion on Windows (chmod is a no-op)
    if (os.platform() !== 'win32') {
      expect(mode).toBe(0o600);
    }
    await fs.rm(dir, { recursive: true });
  });

  it('writes valid JSON that can be read back', async () => {
    const dir = await tmpDir();
    const original: InsomniaState = {
      activeEnvironments: { ws: 'env' },
      tokenCache: {},
      responseHistory: {},
    };
    await writeState(dir, original);
    const raw = await fs.readFile(path.join(dir, 'mcp-state.json'), 'utf-8');
    expect(() => JSON.parse(raw)).not.toThrow();
    await fs.rm(dir, { recursive: true });
  });

  it('does not leave a .tmp file after writing', async () => {
    const dir = await tmpDir();
    await writeState(dir, { activeEnvironments: {}, tokenCache: {}, responseHistory: {} });
    const files = await fs.readdir(dir);
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);
    await fs.rm(dir, { recursive: true });
  });
});

// ─── Active environment helpers ───────────────────────────────────────────────

describe('setActiveEnvironmentId / getActiveEnvironmentId', () => {
  it('persists and retrieves an active environment', async () => {
    const dir = await tmpDir();
    await setActiveEnvironmentId(dir, 'ws1', 'env-abc');
    const id = await getActiveEnvironmentId(dir, 'ws1');
    expect(id).toBe('env-abc');
    await fs.rm(dir, { recursive: true });
  });

  it('returns undefined for an unknown workspace', async () => {
    const dir = await tmpDir();
    const id = await getActiveEnvironmentId(dir, 'unknown-ws');
    expect(id).toBeUndefined();
    await fs.rm(dir, { recursive: true });
  });

  it('overwrites an existing active environment', async () => {
    const dir = await tmpDir();
    await setActiveEnvironmentId(dir, 'ws1', 'env-old');
    await setActiveEnvironmentId(dir, 'ws1', 'env-new');
    const id = await getActiveEnvironmentId(dir, 'ws1');
    expect(id).toBe('env-new');
    await fs.rm(dir, { recursive: true });
  });
});

// ─── Token cache helpers ──────────────────────────────────────────────────────

describe('setCachedToken / getCachedToken', () => {
  it('stores and retrieves a non-expiring token', async () => {
    const dir = await tmpDir();
    const entry: TokenCacheEntry = { token: 'tok123', expiresAt: 0, type: 'bearer' };
    await setCachedToken(dir, 'key1', entry);
    const result = await getCachedToken(dir, 'key1');
    expect(result?.token).toBe('tok123');
    await fs.rm(dir, { recursive: true });
  });

  it('returns null for an unknown cache key', async () => {
    const dir = await tmpDir();
    const result = await getCachedToken(dir, 'nonexistent');
    expect(result).toBeNull();
    await fs.rm(dir, { recursive: true });
  });

  it('returns null for a token expiring within 30 seconds', async () => {
    const dir = await tmpDir();
    const entry: TokenCacheEntry = {
      token: 'expiring',
      expiresAt: Date.now() + 10_000, // expires in 10s — within the 30s grace
      type: 'bearer',
    };
    await setCachedToken(dir, 'key2', entry);
    const result = await getCachedToken(dir, 'key2');
    expect(result).toBeNull();
    await fs.rm(dir, { recursive: true });
  });

  it('returns token that expires far in the future', async () => {
    const dir = await tmpDir();
    const entry: TokenCacheEntry = {
      token: 'valid',
      expiresAt: Date.now() + 60_000 * 60, // 1 hour
      type: 'bearer',
    };
    await setCachedToken(dir, 'key3', entry);
    const result = await getCachedToken(dir, 'key3');
    expect(result?.token).toBe('valid');
    await fs.rm(dir, { recursive: true });
  });
});

describe('clearTokenCache', () => {
  it('removes a specific cache key', async () => {
    const dir = await tmpDir();
    await setCachedToken(dir, 'k1', { token: 'a', expiresAt: 0, type: 'bearer' });
    await setCachedToken(dir, 'k2', { token: 'b', expiresAt: 0, type: 'bearer' });
    await clearTokenCache(dir, 'k1');
    expect(await getCachedToken(dir, 'k1')).toBeNull();
    expect((await getCachedToken(dir, 'k2'))?.token).toBe('b');
    await fs.rm(dir, { recursive: true });
  });

  it('clears all cache entries when no key is provided', async () => {
    const dir = await tmpDir();
    await setCachedToken(dir, 'k1', { token: 'a', expiresAt: 0, type: 'bearer' });
    await setCachedToken(dir, 'k2', { token: 'b', expiresAt: 0, type: 'bearer' });
    await clearTokenCache(dir);
    expect(await getCachedToken(dir, 'k1')).toBeNull();
    expect(await getCachedToken(dir, 'k2')).toBeNull();
    await fs.rm(dir, { recursive: true });
  });
});

// ─── Response history helpers ─────────────────────────────────────────────────

function makeHistoryEntry(overrides: Partial<ResponseHistoryEntry> = {}): ResponseHistoryEntry {
  return {
    timestamp: Date.now(),
    requestId: 'req1',
    requestName: 'Test Request',
    method: 'GET',
    url: 'https://api.example.com/test',
    status: 200,
    durationMs: 100,
    body: '{}',
    headers: {},
    ...overrides,
  };
}

describe('addResponseHistory / getResponseHistory', () => {
  it('stores and retrieves a response history entry', async () => {
    const dir = await tmpDir();
    const entry = makeHistoryEntry({ requestId: 'req-test', status: 200 });
    await addResponseHistory(dir, entry);
    const history = await getResponseHistory(dir, 'req-test');
    expect(history).toHaveLength(1);
    expect(history[0]?.status).toBe(200);
    await fs.rm(dir, { recursive: true });
  });

  it('returns empty array for a request with no history', async () => {
    const dir = await tmpDir();
    const history = await getResponseHistory(dir, 'no-such-request');
    expect(history).toEqual([]);
    await fs.rm(dir, { recursive: true });
  });

  it('keeps only the 10 most recent entries', async () => {
    const dir = await tmpDir();
    for (let i = 0; i < 12; i++) {
      await addResponseHistory(dir, makeHistoryEntry({ requestId: 'req-many', status: 200 + i }));
    }
    const history = await getResponseHistory(dir, 'req-many');
    expect(history).toHaveLength(10);
    await fs.rm(dir, { recursive: true });
  });

  it('stores newest entry first (unshift order)', async () => {
    const dir = await tmpDir();
    await addResponseHistory(dir, makeHistoryEntry({ requestId: 'req-order', status: 200 }));
    await addResponseHistory(dir, makeHistoryEntry({ requestId: 'req-order', status: 201 }));
    const history = await getResponseHistory(dir, 'req-order');
    // Most recent (201) should be first
    expect(history[0]?.status).toBe(201);
    expect(history[1]?.status).toBe(200);
    await fs.rm(dir, { recursive: true });
  });
});
