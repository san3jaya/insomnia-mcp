import { z } from 'zod';
import fs from 'fs/promises';
import path from 'path';
import { readDb, getRequests, getEnvironments } from '../insomnia-db.js';
import { sendInsomniaRequest, mergeEnvironments } from '../http-client.js';
import { getActiveEnvironmentId, readState } from '../state.js';
import { extractFromResponse } from '../http-client.js';

// ─── Helpers ───────────────────────────────────────────────────────────────

async function resolveEnv(dbDir: string, workspaceId: string): Promise<Record<string, unknown>> {
  const envs = await getEnvironments(dbDir, workspaceId);
  const baseEnv = envs.find((e) => e.parentId === workspaceId);
  const activeId = await getActiveEnvironmentId(dbDir, workspaceId);
  const activeEnv = activeId
    ? envs.find((e) => e._id === activeId)
    : envs.find((e) => e.parentId === baseEnv?._id);
  return mergeEnvironments(baseEnv, activeEnv);
}

async function getDbFileMtimes(dbDir: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  try {
    const entries = await fs.readdir(dbDir);
    await Promise.all(
      entries
        .filter((e) => e.endsWith('.db'))
        .map(async (f) => {
          const stat = await fs.stat(path.join(dbDir, f));
          out[f] = stat.mtimeMs;
        }),
    );
  } catch {
    /* ignore */
  }
  return out;
}

// ─── Tools ────────────────────────────────────────────────────────────────

export const projectTools = [
  // ── List projects ─────────────────────────────────────────────────────────
  {
    name: 'list_projects',
    description:
      'List all Insomnia projects (v12+ only). Projects are the top-level containers above workspaces.',
    inputSchema: z.object({}),
    async handler(_: Record<string, never>, dbDir: string) {
      const docs = await readDb(dbDir);
      const projects = docs.filter((d) => d.type === 'Project') as {
        _id: string;
        name: string;
        remoteId?: string;
        type: string;
      }[];

      if (projects.length === 0) {
        return {
          message:
            "No projects found. You may be on an older Insomnia version that doesn't use projects.",
          projects: [],
        };
      }

      const workspaces = docs.filter((d) => d.type === 'Workspace');
      return {
        projects: projects.map((p) => ({
          id: p._id,
          name: p.name,
          remoteId: p.remoteId ?? null,
          workspaceCount: workspaces.filter((w) => w.parentId === p._id).length,
        })),
      };
    },
  },

  // ── Git sync status ───────────────────────────────────────────────────────
  {
    name: 'git_sync_status',
    description:
      "Detect if a workspace uses Insomnia's Git sync and return branch/remote info. Reads the .insomnia folder if present.",
    inputSchema: z.object({
      workspace_id: z.string(),
    }),
    async handler(input: { workspace_id: string }, dbDir: string) {
      const docs = await readDb(dbDir);
      const workspace = docs.find((d) => d._id === input.workspace_id && d.type === 'Workspace');
      if (!workspace) throw new Error(`Workspace not found: ${input.workspace_id}`);

      // Check for a GitRepository document linked to this workspace
      const gitRepos = docs.filter((d) => d.type === 'GitRepository') as Record<string, unknown>[];
      const linked = gitRepos.find((g) => g['parentId'] === input.workspace_id);

      // Also look for .insomnia/ folder alongside the db directory
      let dotInsomniaExists = false;
      let dotInsomniaFiles: string[] = [];
      try {
        const insomniaDir = path.join(dbDir, '.insomnia');
        dotInsomniaFiles = await fs.readdir(insomniaDir);
        dotInsomniaExists = true;
      } catch {
        /* not present */
      }

      if (!linked && !dotInsomniaExists) {
        return {
          workspaceId: input.workspace_id,
          gitSync: false,
          message: 'No Git sync detected for this workspace',
        };
      }

      return {
        workspaceId: input.workspace_id,
        gitSync: true,
        remote: linked?.['uri'] ?? linked?.['remote'] ?? null,
        branch: linked?.['branch'] ?? linked?.['currentBranch'] ?? null,
        author: linked?.['authorName'] ?? null,
        dotInsomniaFolder: dotInsomniaExists ? dotInsomniaFiles : null,
        raw: linked ?? null,
      };
    },
  },

  // ── Stale data check ──────────────────────────────────────────────────────
  {
    name: 'check_stale_data',
    description:
      'Check whether Insomnia has modified the database files since the MCP server last read them. Warns you if Insomnia is open and may have changed data.',
    inputSchema: z.object({}),
    async handler(_: Record<string, never>, dbDir: string) {
      const state = await readState(dbDir);
      const currentMtimes = await getDbFileMtimes(dbDir);

      const staleFiles: string[] = [];
      const lastRead = (state as unknown as Record<string, unknown>)['lastReadAt'] as
        | Record<string, number>
        | undefined;

      if (!lastRead) {
        return {
          stale: false,
          message: 'No previous read recorded — data freshness unknown',
          currentFiles: currentMtimes,
        };
      }

      for (const [file, mtime] of Object.entries(currentMtimes)) {
        const lastMtime = lastRead[file] ?? 0;
        if (mtime > lastMtime) staleFiles.push(file);
      }

      return {
        stale: staleFiles.length > 0,
        staleFiles,
        message:
          staleFiles.length > 0
            ? `${staleFiles.length} file(s) changed since last read — Insomnia may be open. Data may be stale.`
            : 'All files match last-read timestamps',
      };
    },
  },

  // ── Run folder as test suite ──────────────────────────────────────────────
  {
    name: 'run_folder',
    description:
      'Execute all requests in a folder (RequestGroup) sequentially, like an Insomnia test suite. Optionally extract values from each response and pass them forward.',
    inputSchema: z.object({
      folder_id: z.string().describe('RequestGroup _id to run'),
      workspace_id: z.string(),
      environment_id: z.string().optional(),
      stop_on_error: z.boolean().optional().default(true),
      extract_rules: z
        .array(
          z.object({
            request_name_contains: z
              .string()
              .describe('Run this rule on requests whose name contains this string'),
            from_path: z.string().describe("JSON path to extract, e.g. 'data.token'"),
            into_var: z.string().describe('Variable name for subsequent requests'),
          }),
        )
        .optional()
        .describe('Rules for extracting response values and passing to next requests'),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        folder_id: string;
        workspace_id: string;
        environment_id?: string;
        stop_on_error?: boolean;
        extract_rules?: {
          request_name_contains: string;
          from_path: string;
          into_var: string;
        }[];
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);

      // Get all requests in this folder (direct children only)
      const allRequests = await getRequests(dbDir, input.workspace_id);
      const folderRequests = allRequests
        .filter((r) => r.parentId === input.folder_id)
        .sort((a, b) => a.modified - b.modified); // rough ordering

      if (folderRequests.length === 0) {
        return { message: 'No requests found in this folder', results: [] };
      }

      const baseEnv = await resolveEnv(dbDir, input.workspace_id);
      const chainVars: Record<string, unknown> = {};
      const results = [];
      let passed = 0;
      let failed = 0;

      for (const [i, req] of folderRequests.entries()) {
        const stepEnv = { ...baseEnv, ...chainVars };
        let result;
        let error: string | undefined;

        try {
          result = await sendInsomniaRequest(req, stepEnv, dbDir, docs, input.confirmed);
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          failed++;
          results.push({ step: i + 1, name: req.name, method: req.method, error });
          if (input.stop_on_error) {
            return {
              completed: i + 1,
              total: folderRequests.length,
              passed,
              failed,
              haltedAt: req.name,
              results,
            };
          }
          continue;
        }

        // Apply extract rules
        const extracted: Record<string, unknown> = {};
        for (const rule of input.extract_rules ?? []) {
          if (req.name.includes(rule.request_name_contains)) {
            const val = extractFromResponse(result, rule.from_path);
            if (val !== undefined) {
              chainVars[rule.into_var] = val;
              extracted[rule.into_var] = val;
            }
          }
        }

        const success = result.status >= 200 && result.status < 300;
        if (success) {
          passed++;
        } else {
          failed++;
        }

        results.push({
          step: i + 1,
          name: req.name,
          method: req.method,
          status: result.status,
          durationMs: result.durationMs,
          authApplied: result.authApplied,
          success,
          extracted,
        });

        if (!success && input.stop_on_error) {
          return {
            completed: i + 1,
            total: folderRequests.length,
            passed,
            failed,
            haltedAt: `${req.name} (${result.status})`,
            results,
          };
        }
      }

      return {
        completed: folderRequests.length,
        total: folderRequests.length,
        passed,
        failed,
        allPassed: failed === 0,
        results,
      };
    },
  },
] as const;
