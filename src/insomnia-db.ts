import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';

// ─── Insomnia NeDB types ───────────────────────────────────────────────────

export interface InsomniaBase {
  _id: string;
  type: string;
  parentId: string | null;
  modified: number;
  created: number;
  isPrivate?: boolean;
}

export interface InsomniaWorkspace extends InsomniaBase {
  type: 'Workspace';
  name: string;
  description: string;
  scope: 'design' | 'collection';
}

export interface InsomniaRequestGroup extends InsomniaBase {
  type: 'RequestGroup';
  name: string;
  description: string;
  environment: Record<string, string>;
}

export interface InsomniaHeader {
  name: string;
  value: string;
  disabled?: boolean;
}

export interface InsomniaParameter {
  name: string;
  value: string;
  disabled?: boolean;
}

export interface InsomniaBody {
  mimeType?: string;
  text?: string;
  params?: InsomniaParameter[];
}

export interface InsomniaRequest extends InsomniaBase {
  type: 'Request';
  name: string;
  method: string;
  url: string;
  body: InsomniaBody;
  headers: InsomniaHeader[];
  parameters: InsomniaParameter[];
  description: string;
  authentication: Record<string, unknown>;
  settingFollowRedirects: 'global' | 'on' | 'off';
  settingStoreCookies: boolean;
  settingSendCookies: boolean;
  settingRebuildPath: boolean;
}

export interface InsomniaEnvironment extends InsomniaBase {
  type: 'Environment';
  name: string;
  data: Record<string, unknown>;
  color?: string;
  isPrivate: boolean;
}

export type InsomniaDocument =
  | InsomniaWorkspace
  | InsomniaRequestGroup
  | InsomniaRequest
  | InsomniaEnvironment
  | (InsomniaBase & Record<string, unknown>);

// ─── Known per-type file names (v12+ multi-file layout) ───────────────────

const TYPE_FILES = [
  'Workspace.db',
  'Request.db',
  'RequestGroup.db',
  'Environment.db',
  'ApiSpec.db',
  'Project.db',
  'ProtoFile.db',
  'GrpcRequest.db',
  'WebSocketRequest.db',
  'UnitTest.db',
  'UnitTestSuite.db',
  'CookieJar.db',
];

// ─── DB directory resolution ───────────────────────────────────────────────

/**
 * Returns the Insomnia data *directory* (not a file path).
 * Accepts an override via INSOMNIA_DB_PATH env var or CLI arg —
 * that value is treated as the directory when it has no .db extension,
 * or its parent directory when it ends in .db (backwards-compat).
 */
export function getInsomniaDbPath(customPath?: string): string {
  if (customPath) {
    return customPath.endsWith('.db') ? path.dirname(customPath) : customPath;
  }

  const platform = os.platform();
  const home = os.homedir();

  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Insomnia');
  } else if (platform === 'win32') {
    return path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Insomnia');
  } else {
    return path.join(home, '.config', 'Insomnia');
  }
}

// ─── Format detection ──────────────────────────────────────────────────────

type DbFormat = 'single' | 'multi';

async function detectFormat(dbDir: string): Promise<DbFormat> {
  // v12+ multi-file: at least one of the known type files exists in the dir
  for (const file of TYPE_FILES) {
    try {
      await fs.access(path.join(dbDir, file));
      return 'multi';
    } catch {
      // keep checking
    }
  }
  // Legacy single-file
  try {
    await fs.access(path.join(dbDir, 'insomnia.db'));
    return 'single';
  } catch {
    // default to multi so new installs get the right behaviour
    return 'multi';
  }
}

// ─── NeDB line parser ──────────────────────────────────────────────────────

function parseNedbLines(content: string): InsomniaDocument[] {
  const docs: InsomniaDocument[] = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      docs.push(JSON.parse(trimmed));
    } catch {
      // skip malformed lines
    }
  }
  return docs;
}

// ─── Core read ─────────────────────────────────────────────────────────────

/**
 * Read all documents from the Insomnia data directory.
 * Handles both legacy single-file and v12+ per-type multi-file layouts.
 */
export async function readDb(dbDir: string): Promise<InsomniaDocument[]> {
  const format = await detectFormat(dbDir);

  if (format === 'single') {
    const content = await fs.readFile(path.join(dbDir, 'insomnia.db'), 'utf-8');
    return parseNedbLines(content);
  }

  // Multi-file: read every *.db file present in the directory
  const entries = await fs.readdir(dbDir);
  const dbFiles = entries.filter((e) => e.endsWith('.db'));

  const all: InsomniaDocument[] = [];
  await Promise.all(
    dbFiles.map(async (file) => {
      try {
        const content = await fs.readFile(path.join(dbDir, file), 'utf-8');
        all.push(...parseNedbLines(content));
      } catch {
        // skip unreadable files
      }
    }),
  );
  return all;
}

// ─── Core write ────────────────────────────────────────────────────────────

/**
 * Write docs back. In multi-file mode, each document type goes to its own file.
 * In single-file mode, everything goes to insomnia.db.
 */
async function writeNedbFile(filePath: string, docs: InsomniaDocument[]): Promise<void> {
  const content = docs.map((d) => JSON.stringify(d)).join('\n') + '\n';
  const tmp = filePath + '.tmp';
  await fs.writeFile(tmp, content, 'utf-8');
  await fs.rename(tmp, filePath);
}

export async function upsertDoc(dbDir: string, doc: InsomniaDocument): Promise<void> {
  const format = await detectFormat(dbDir);

  if (format === 'single') {
    const filePath = path.join(dbDir, 'insomnia.db');
    const docs = parseNedbLines(await fs.readFile(filePath, 'utf-8'));
    const idx = docs.findIndex((d) => d._id === doc._id);
    if (idx >= 0) {
      docs[idx] = doc;
    } else {
      docs.push(doc);
    }
    await writeNedbFile(filePath, docs);
    return;
  }

  // Multi-file: write to the type-specific file
  // Sanitize doc.type to prevent path traversal via malicious type strings
  const safeType = doc.type.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeType || safeType !== doc.type) {
    throw new Error(
      `Invalid document type "${doc.type}" — must only contain alphanumeric, underscore, or hyphen characters`,
    );
  }
  const fileName = `${safeType}.db`;
  const filePath = path.join(dbDir, fileName);

  let existing: InsomniaDocument[] = [];
  try {
    existing = parseNedbLines(await fs.readFile(filePath, 'utf-8'));
  } catch {
    // file doesn't exist yet — will be created
  }

  const idx = existing.findIndex((d) => d._id === doc._id);
  if (idx >= 0) {
    existing[idx] = doc;
  } else {
    existing.push(doc);
  }
  await writeNedbFile(filePath, existing);
}

export async function deleteDoc(dbDir: string, id: string): Promise<boolean> {
  const format = await detectFormat(dbDir);

  if (format === 'single') {
    const filePath = path.join(dbDir, 'insomnia.db');
    const docs = parseNedbLines(await fs.readFile(filePath, 'utf-8'));
    const filtered = docs.filter((d) => d._id !== id);
    if (filtered.length === docs.length) return false;
    await writeNedbFile(filePath, filtered);
    return true;
  }

  // Multi-file: scan each .db file for the id
  const entries = await fs.readdir(dbDir);
  const dbFiles = entries.filter((e) => e.endsWith('.db'));

  for (const file of dbFiles) {
    const filePath = path.join(dbDir, file);
    try {
      const docs = parseNedbLines(await fs.readFile(filePath, 'utf-8'));
      const filtered = docs.filter((d) => d._id !== id);
      if (filtered.length < docs.length) {
        await writeNedbFile(filePath, filtered);
        return true;
      }
    } catch {
      // skip
    }
  }
  return false;
}

// ─── Typed helpers ─────────────────────────────────────────────────────────

export async function getWorkspaces(dbDir: string): Promise<InsomniaWorkspace[]> {
  const docs = await readDb(dbDir);
  return docs.filter((d): d is InsomniaWorkspace => d.type === 'Workspace');
}

export async function getRequests(dbDir: string, workspaceId?: string): Promise<InsomniaRequest[]> {
  const docs = await readDb(dbDir);
  const requests = docs.filter((d): d is InsomniaRequest => d.type === 'Request');
  if (!workspaceId) return requests;

  const groups = docs.filter(
    (d): d is InsomniaRequestGroup =>
      d.type === 'RequestGroup' && isDescendantOf(d, workspaceId, docs),
  );
  const groupIds = new Set(groups.map((g) => g._id));

  return requests.filter((r) => r.parentId === workspaceId || groupIds.has(r.parentId ?? ''));
}

export async function getRequestGroups(
  dbDir: string,
  workspaceId?: string,
): Promise<InsomniaRequestGroup[]> {
  const docs = await readDb(dbDir);
  const groups = docs.filter((d): d is InsomniaRequestGroup => d.type === 'RequestGroup');
  if (!workspaceId) return groups;
  return groups.filter((g) => isDescendantOf(g, workspaceId, docs));
}

export async function getEnvironments(
  dbDir: string,
  workspaceId?: string,
): Promise<InsomniaEnvironment[]> {
  const docs = await readDb(dbDir);
  const envs = docs.filter((d): d is InsomniaEnvironment => d.type === 'Environment');
  if (!workspaceId) return envs;

  // Base environments have parentId === workspaceId.
  // Sub-environments (children of the base env) have parentId === baseEnv._id.
  // We need both levels so that set_active_environment and resolveEnv can find
  // sub-environments and properly merge base + sub-env variables.
  const baseEnvs = envs.filter((e) => e.parentId === workspaceId);
  const baseEnvIds = new Set(baseEnvs.map((e) => e._id));
  const subEnvs = envs.filter((e) => e.parentId !== null && baseEnvIds.has(e.parentId));
  return [...baseEnvs, ...subEnvs];
}

function isDescendantOf(
  doc: InsomniaBase,
  ancestorId: string,
  allDocs: InsomniaDocument[],
): boolean {
  let current: string | null = doc.parentId;
  while (current) {
    if (current === ancestorId) return true;
    const parent = allDocs.find((d) => d._id === current);
    current = parent?.parentId ?? null;
  }
  return false;
}

// ─── ID generation ─────────────────────────────────────────────────────────

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(16).toString('hex')}`;
}

export function now(): number {
  return Date.now();
}
