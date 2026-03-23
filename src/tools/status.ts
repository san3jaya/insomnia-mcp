import { z } from 'zod';
import fs from 'fs/promises';
import path from 'path';
import { readDb, getWorkspaces, getRequests, getEnvironments } from '../insomnia-db.js';
import { getActiveEnvironmentId, readState } from '../state.js';
import { maskSecrets, renderTemplate } from '../template.js';
import { mergeEnvironments } from '../http-client.js';

// ─── Tools ────────────────────────────────────────────────────────────────

export const statusTools = [
  // ── Health check ──────────────────────────────────────────────────────────
  {
    name: 'insomnia_status',
    description:
      'Show the health and summary of the current Insomnia database: DB format, workspace count, active environments, cached tokens, and any config issues.',
    inputSchema: z.object({}),
    async handler(_input: Record<string, never>, dbDir: string) {
      // Detect DB files
      let dbFiles: string[];
      try {
        const entries = await fs.readdir(dbDir);
        dbFiles = entries.filter((e) => e.endsWith('.db'));
      } catch {
        return { error: `Cannot read Insomnia data directory: ${dbDir}` };
      }

      const hasSingleFile = dbFiles.includes('insomnia.db');
      const hasMultiFile = dbFiles.some((f) => f !== 'insomnia.db');
      const format = hasMultiFile
        ? 'multi-file (v12+)'
        : hasSingleFile
          ? 'single-file (legacy)'
          : 'unknown';

      const workspaces = await getWorkspaces(dbDir);
      const state = await readState(dbDir);

      const tokenCount = Object.keys(state.tokenCache).length;
      const validTokens = Object.values(state.tokenCache).filter(
        (t) => t.expiresAt === 0 || t.expiresAt > Date.now(),
      ).length;

      const workspaceSummaries = await Promise.all(
        workspaces.map(async (w) => {
          const requests = await getRequests(dbDir, w._id);
          const envs = await getEnvironments(dbDir, w._id);
          const activeEnvId = await getActiveEnvironmentId(dbDir, w._id);
          const activeEnv = envs.find((e) => e._id === activeEnvId);
          return {
            id: w._id,
            name: w.name,
            scope: w.scope,
            requestCount: requests.length,
            environmentCount: envs.length,
            activeEnvironment: activeEnv ? { id: activeEnv._id, name: activeEnv.name } : null,
          };
        }),
      );

      return {
        dbDirectory: dbDir,
        dbFormat: format,
        dbFiles,
        workspaces: workspaceSummaries,
        tokenCache: { total: tokenCount, valid: validTokens, expired: tokenCount - validTokens },
        stateFile: path.join(dbDir, 'mcp-state.json'),
      };
    },
  },

  // ── Endpoint summary ───────────────────────────────────────────────────────
  {
    name: 'endpoint_summary',
    description:
      'List all endpoints in a workspace as a compact API reference: method, path, auth type, and folder.',
    inputSchema: z.object({
      workspace_id: z.string(),
      resolve_variables: z
        .boolean()
        .optional()
        .default(true)
        .describe('Expand {{ base_url }} and other variables using the active environment'),
    }),
    async handler(input: { workspace_id: string; resolve_variables?: boolean }, dbDir: string) {
      const docs = await readDb(dbDir);
      const requests = await getRequests(dbDir, input.workspace_id);

      // Build folder name lookup
      const folderNames: Record<string, string> = {};
      for (const doc of docs) {
        if (doc.type === 'RequestGroup') {
          folderNames[doc._id] = (doc as { name: string })['name'] ?? doc._id;
        }
      }

      // Resolve env for variable expansion
      let env: Record<string, unknown> = {};
      if (input.resolve_variables) {
        const envs = await getEnvironments(dbDir, input.workspace_id);
        const baseEnv = envs.find((e) => e.parentId === input.workspace_id);
        const activeId = await getActiveEnvironmentId(dbDir, input.workspace_id);
        const activeEnv = activeId
          ? envs.find((e) => e._id === activeId)
          : envs.find((e) => e.parentId === baseEnv?._id);
        env = mergeEnvironments(baseEnv, activeEnv);
      }

      const endpoints = requests.map((r) => {
        const authType = r.authentication
          ? ((r.authentication['type'] ?? r.authentication['authType'] ?? 'none') as string)
          : 'none';

        const url = input.resolve_variables ? renderTemplate(r.url, env) : r.url;

        return {
          id: r._id,
          name: r.name,
          method: r.method,
          url,
          authType,
          folder: r.parentId ? (folderNames[r.parentId] ?? null) : null,
        };
      });

      // Group by folder
      const byFolder: Record<string, typeof endpoints> = {};
      for (const ep of endpoints) {
        const key = ep.folder ?? '(root)';
        (byFolder[key] ??= []).push(ep);
      }

      return { workspaceId: input.workspace_id, totalEndpoints: endpoints.length, byFolder };
    },
  },

  // ── Cross-environment variable diff ───────────────────────────────────────
  {
    name: 'compare_environments',
    description:
      'Show a diff of variables between two environments — useful for spotting what differs between staging and production.',
    inputSchema: z.object({
      environment_id_a: z.string().describe('First environment _id'),
      environment_id_b: z.string().describe('Second environment _id'),
      show_values: z
        .boolean()
        .optional()
        .default(false)
        .describe('Include values in the diff (secrets will be masked)'),
    }),
    async handler(
      input: {
        environment_id_a: string;
        environment_id_b: string;
        show_values?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const envA = docs.find(
        (d) => d._id === input.environment_id_a && d.type === 'Environment',
      ) as { name: string; data: Record<string, unknown> } | undefined;
      const envB = docs.find(
        (d) => d._id === input.environment_id_b && d.type === 'Environment',
      ) as { name: string; data: Record<string, unknown> } | undefined;

      if (!envA) throw new Error(`Environment not found: ${input.environment_id_a}`);
      if (!envB) throw new Error(`Environment not found: ${input.environment_id_b}`);

      const keysA = new Set(Object.keys(envA.data));
      const keysB = new Set(Object.keys(envB.data));
      const allKeys = new Set([...keysA, ...keysB]);

      const maskedA = maskSecrets(envA.data);
      const maskedB = maskSecrets(envB.data);

      const onlyInA: string[] = [];
      const onlyInB: string[] = [];
      const different: { key: string; a?: unknown; b?: unknown }[] = [];
      const same: string[] = [];

      for (const key of allKeys) {
        if (!keysB.has(key)) {
          onlyInA.push(key);
        } else if (!keysA.has(key)) {
          onlyInB.push(key);
        } else if (JSON.stringify(envA.data[key]) !== JSON.stringify(envB.data[key])) {
          different.push(input.show_values ? { key, a: maskedA[key], b: maskedB[key] } : { key });
        } else {
          same.push(key);
        }
      }

      return {
        envA: { id: input.environment_id_a, name: envA.name },
        envB: { id: input.environment_id_b, name: envB.name },
        summary: {
          total: allKeys.size,
          same: same.length,
          different: different.length,
          onlyInA: onlyInA.length,
          onlyInB: onlyInB.length,
        },
        onlyInA,
        onlyInB,
        different,
        same,
      };
    },
  },
] as const;
