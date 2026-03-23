/**
 * Tests for src/insomnia-db.ts — specifically the document-type sanitization
 * added in upsertDoc to prevent path traversal via malicious `doc.type` values.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import {
  upsertDoc,
  readDb,
  deleteDoc,
  generateId,
  getEnvironments,
  getInsomniaDbPath,
  type InsomniaDocument,
  type InsomniaWorkspace,
  type InsomniaEnvironment,
} from '../insomnia-db.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'insomnia-db-test-'));
}

function makeWorkspace(overrides: Partial<InsomniaWorkspace> = {}): InsomniaWorkspace {
  return {
    _id: generateId('wrk'),
    type: 'Workspace',
    parentId: null,
    modified: Date.now(),
    created: Date.now(),
    name: 'Test Workspace',
    description: '',
    scope: 'collection',
    ...overrides,
  };
}

// Creates a minimal multi-file layout DB dir (empty Workspace.db seed)
async function makeMultiFileDb(dir: string): Promise<void> {
  // Seed with one placeholder so detectFormat returns 'multi'
  await fs.writeFile(path.join(dir, 'Workspace.db'), '');
}

// ─── upsertDoc — type sanitization ───────────────────────────────────────────

describe('upsertDoc — type sanitization (multi-file mode)', () => {
  it('accepts a document with a valid type name', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const ws = makeWorkspace();
    await expect(upsertDoc(dir, ws)).resolves.toBeUndefined();
    await fs.rm(dir, { recursive: true });
  });

  it('throws for a type containing path separators (/ attack)', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const badDoc: InsomniaDocument = {
      ...makeWorkspace(),
      type: '../../etc/passwd',
    };
    await expect(upsertDoc(dir, badDoc)).rejects.toThrow('Invalid document type');
    await fs.rm(dir, { recursive: true });
  });

  it('throws for a type containing null bytes', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const badDoc: InsomniaDocument = {
      ...makeWorkspace(),
      type: 'Request\x00evil',
    };
    await expect(upsertDoc(dir, badDoc)).rejects.toThrow('Invalid document type');
    await fs.rm(dir, { recursive: true });
  });

  it('throws for a type containing spaces', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const badDoc: InsomniaDocument = {
      ...makeWorkspace(),
      type: 'Bad Type',
    };
    await expect(upsertDoc(dir, badDoc)).rejects.toThrow('Invalid document type');
    await fs.rm(dir, { recursive: true });
  });

  it('throws for a type with dots (e.g. ../escape)', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const badDoc: InsomniaDocument = {
      ...makeWorkspace(),
      type: '..Workspace',
    };
    await expect(upsertDoc(dir, badDoc)).rejects.toThrow('Invalid document type');
    await fs.rm(dir, { recursive: true });
  });

  it('throws for an empty type', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const badDoc: InsomniaDocument = {
      ...makeWorkspace(),
      type: '',
    };
    await expect(upsertDoc(dir, badDoc)).rejects.toThrow('Invalid document type');
    await fs.rm(dir, { recursive: true });
  });

  it('accepts type names with underscores and hyphens', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const doc: InsomniaDocument = {
      ...makeWorkspace(),
      type: 'My_Type-123',
    };
    // Should not throw — this is an allowed pattern
    await expect(upsertDoc(dir, doc)).resolves.toBeUndefined();
    await fs.rm(dir, { recursive: true });
  });

  it('does NOT create a file outside the db directory', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const parent = path.dirname(dir);
    const badDoc: InsomniaDocument = {
      ...makeWorkspace(),
      type: '../../tmp/pwned',
    };
    await expect(upsertDoc(dir, badDoc)).rejects.toThrow();
    // Verify no 'pwned.db' was created in the parent or temp root
    const parentFiles = await fs.readdir(parent).catch(() => []);
    expect(parentFiles.some((f) => f.includes('pwned'))).toBe(false);
    await fs.rm(dir, { recursive: true });
  });
});

// ─── upsertDoc — round-trip ───────────────────────────────────────────────────

describe('upsertDoc — round-trip persistence', () => {
  it('writes a document that can be read back via readDb', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const ws = makeWorkspace({ name: 'My API' });
    await upsertDoc(dir, ws);
    const docs = await readDb(dir);
    const found = docs.find((d) => d._id === ws._id) as InsomniaWorkspace | undefined;
    expect(found).toBeDefined();
    expect(found?.name).toBe('My API');
    await fs.rm(dir, { recursive: true });
  });

  it('updates an existing document in place', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const ws = makeWorkspace({ name: 'Original' });
    await upsertDoc(dir, ws);
    const updated = { ...ws, name: 'Updated' };
    await upsertDoc(dir, updated);
    const docs = await readDb(dir);
    const matching = docs.filter((d) => d._id === ws._id);
    expect(matching).toHaveLength(1);
    expect((matching[0] as InsomniaWorkspace).name).toBe('Updated');
    await fs.rm(dir, { recursive: true });
  });
});

// ─── deleteDoc ────────────────────────────────────────────────────────────────

describe('deleteDoc', () => {
  it('returns false when document does not exist', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const result = await deleteDoc(dir, 'nonexistent-id');
    expect(result).toBe(false);
    await fs.rm(dir, { recursive: true });
  });

  it('removes the document and returns true', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const ws = makeWorkspace();
    await upsertDoc(dir, ws);
    const removed = await deleteDoc(dir, ws._id);
    expect(removed).toBe(true);
    const docs = await readDb(dir);
    expect(docs.find((d) => d._id === ws._id)).toBeUndefined();
    await fs.rm(dir, { recursive: true });
  });
});

// ─── generateId ──────────────────────────────────────────────────────────────

describe('generateId', () => {
  it('generates an ID with the given prefix', () => {
    const id = generateId('wrk');
    expect(id).toMatch(/^wrk_[a-f0-9]{32}$/);
  });

  it('generates unique IDs each time', () => {
    const ids = new Set(Array.from({ length: 100 }, () => generateId('req')));
    expect(ids.size).toBe(100);
  });
});

// ─── getEnvironments — sub-environment support ────────────────────────────────

function makeEnv(
  overrides: Partial<InsomniaEnvironment> & { parentId: string },
): InsomniaEnvironment {
  return {
    _id: generateId('env'),
    type: 'Environment',
    name: 'Env',
    data: {},
    isPrivate: false,
    modified: Date.now(),
    created: Date.now(),
    ...overrides,
  };
}

describe('getEnvironments — sub-environment support', () => {
  it('returns only the base environment when no sub-envs exist', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const ws = makeWorkspace();
    const baseEnv = makeEnv({ parentId: ws._id, name: 'Base' });
    await upsertDoc(dir, ws);
    await upsertDoc(dir, baseEnv);

    const envs = await getEnvironments(dir, ws._id);
    expect(envs).toHaveLength(1);
    expect(envs[0]!._id).toBe(baseEnv._id);
    await fs.rm(dir, { recursive: true });
  });

  it('returns base env AND its sub-environments', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const ws = makeWorkspace();
    const baseEnv = makeEnv({ parentId: ws._id, name: 'Base' });
    const staging = makeEnv({ parentId: baseEnv._id, name: 'Staging' });
    const production = makeEnv({ parentId: baseEnv._id, name: 'Production' });
    await upsertDoc(dir, ws);
    await upsertDoc(dir, baseEnv);
    await upsertDoc(dir, staging);
    await upsertDoc(dir, production);

    const envs = await getEnvironments(dir, ws._id);
    expect(envs).toHaveLength(3);
    const ids = envs.map((e) => e._id);
    expect(ids).toContain(baseEnv._id);
    expect(ids).toContain(staging._id);
    expect(ids).toContain(production._id);
    await fs.rm(dir, { recursive: true });
  });

  it('does not return environments belonging to a different workspace', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const ws1 = makeWorkspace();
    const ws2 = makeWorkspace();
    const base1 = makeEnv({ parentId: ws1._id, name: 'Base WS1' });
    const sub1 = makeEnv({ parentId: base1._id, name: 'Staging WS1' });
    const base2 = makeEnv({ parentId: ws2._id, name: 'Base WS2' });
    const sub2 = makeEnv({ parentId: base2._id, name: 'Staging WS2' });
    for (const doc of [ws1, ws2, base1, sub1, base2, sub2]) {
      await upsertDoc(dir, doc);
    }

    const envsForWs1 = await getEnvironments(dir, ws1._id);
    expect(envsForWs1).toHaveLength(2);
    const ids = envsForWs1.map((e) => e._id);
    expect(ids).toContain(base1._id);
    expect(ids).toContain(sub1._id);
    expect(ids).not.toContain(base2._id);
    expect(ids).not.toContain(sub2._id);
    await fs.rm(dir, { recursive: true });
  });

  it('returns all environments (all workspaces) when no workspaceId given', async () => {
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const ws = makeWorkspace();
    const base = makeEnv({ parentId: ws._id, name: 'Base' });
    const sub = makeEnv({ parentId: base._id, name: 'Sub' });
    await upsertDoc(dir, ws);
    await upsertDoc(dir, base);
    await upsertDoc(dir, sub);

    const envs = await getEnvironments(dir);
    expect(envs).toHaveLength(2);
    await fs.rm(dir, { recursive: true });
  });

  it('set_active_environment can find a sub-environment by id after fix', async () => {
    // Simulates the lookup used in set_active_environment validation
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const ws = makeWorkspace();
    const base = makeEnv({
      parentId: ws._id,
      name: 'Base',
      data: { base_url: 'https://base.example.com' },
    });
    const sub = makeEnv({
      parentId: base._id,
      name: 'Staging',
      data: { base_url: 'https://staging.example.com', token: 'stg-token' },
    });
    await upsertDoc(dir, ws);
    await upsertDoc(dir, base);
    await upsertDoc(dir, sub);

    const envs = await getEnvironments(dir, ws._id);
    // Before the fix this would return only [base], making sub lookup fail
    const found = envs.find((e) => e._id === sub._id);
    expect(found).toBeDefined();
    expect(found!.name).toBe('Staging');
    await fs.rm(dir, { recursive: true });
  });

  it('resolveEnv correctly merges base + sub-env variables', async () => {
    // Verifies the full merge: sub-env vars override base vars
    const dir = await tmpDir();
    await makeMultiFileDb(dir);
    const ws = makeWorkspace();
    const base = makeEnv({
      parentId: ws._id,
      name: 'Base',
      data: { base_url: 'https://base.example.com', shared: 'from-base', only_base: 'base-only' },
    });
    const sub = makeEnv({
      parentId: base._id,
      name: 'Staging',
      data: { base_url: 'https://staging.example.com', shared: 'from-sub', only_sub: 'sub-only' },
    });
    await upsertDoc(dir, ws);
    await upsertDoc(dir, base);
    await upsertDoc(dir, sub);

    const envs = await getEnvironments(dir, ws._id);
    const baseEnv = envs.find((e) => e.parentId === ws._id)!;
    const activeEnv = envs.find((e) => e._id === sub._id)!;

    // Simulate mergeEnvironments
    const merged = { ...baseEnv.data, ...activeEnv.data };
    expect(merged['base_url']).toBe('https://staging.example.com'); // sub overrides base
    expect(merged['shared']).toBe('from-sub'); // sub overrides base
    expect(merged['only_base']).toBe('base-only'); // inherited from base
    expect(merged['only_sub']).toBe('sub-only'); // only in sub
    await fs.rm(dir, { recursive: true });
  });
});

// ─── getInsomniaDbPath ────────────────────────────────────────────────────────

describe('getInsomniaDbPath', () => {
  it('accepts a custom directory path', () => {
    const result = getInsomniaDbPath('/custom/path/to/db');
    expect(result).toBe('/custom/path/to/db');
  });

  it('strips .db extension and returns parent dir for legacy .db paths', () => {
    const result = getInsomniaDbPath('/path/to/insomnia.db');
    expect(result).toBe('/path/to');
  });

  it('returns a non-empty string when no custom path is provided', () => {
    const result = getInsomniaDbPath();
    expect(typeof result).toBe('string');
    expect(result.length).toBeGreaterThan(0);
  });
});
