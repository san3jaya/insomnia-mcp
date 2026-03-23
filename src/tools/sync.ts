import { z } from 'zod';
import {
  readDb,
  upsertDoc,
  getRequests,
  generateId,
  now,
  type InsomniaWorkspace,
  type InsomniaEnvironment,
} from '../insomnia-db.js';
import { importPostman, exportToPostman } from '../postman.js';
import { importHAR } from '../har.js';

// ─── Tools ────────────────────────────────────────────────────────────────

export const syncTools = [
  // ── Import Postman ────────────────────────────────────────────────────────
  {
    name: 'import_postman',
    description:
      'Import a Postman Collection v2.1 JSON string. Creates a workspace with all folders and requests, preserving auth, headers, and body.',
    inputSchema: z.object({
      collection_json: z.string().describe('Full Postman Collection v2.1 JSON'),
      create_environment: z.boolean().optional().default(true),
    }),
    async handler(input: { collection_json: string; create_environment?: boolean }, dbDir: string) {
      const result = importPostman(input.collection_json);

      await upsertDoc(dbDir, result.workspace);
      for (const folder of result.folders) await upsertDoc(dbDir, folder);
      for (const req of result.requests) await upsertDoc(dbDir, req);

      let env: InsomniaEnvironment | null = null;
      if (input.create_environment && Object.keys(result.envData).length > 0) {
        env = {
          _id: generateId('env'),
          type: 'Environment',
          parentId: result.workspace._id,
          name: 'Collection Variables',
          data: result.envData,
          isPrivate: false,
          modified: now(),
          created: now(),
        };
        await upsertDoc(dbDir, env);
      }

      return {
        workspace: { id: result.workspace._id, name: result.workspace.name },
        folders: result.folders.length,
        requests: result.requests.length,
        environment: env ? { id: env._id, variables: Object.keys(result.envData) } : null,
      };
    },
  },

  // ── Export Postman ────────────────────────────────────────────────────────
  {
    name: 'export_postman',
    description:
      'Export a workspace as a Postman Collection v2.1 JSON string. Can be imported directly into Postman.',
    inputSchema: z.object({
      workspace_id: z.string(),
    }),
    async handler(input: { workspace_id: string }, dbDir: string) {
      const docs = await readDb(dbDir);
      const workspace = docs.find((d) => d._id === input.workspace_id && d.type === 'Workspace') as
        | InsomniaWorkspace
        | undefined;
      if (!workspace) throw new Error(`Workspace not found: ${input.workspace_id}`);

      const requests = await getRequests(dbDir, input.workspace_id);
      const folders = docs.filter(
        (d) => d.type === 'RequestGroup' && d.parentId === input.workspace_id,
      ) as Parameters<typeof exportToPostman>[2];

      const json = exportToPostman(workspace, requests, folders);
      return { json, requestCount: requests.length, workspace: workspace.name };
    },
  },

  // ── Import HAR ────────────────────────────────────────────────────────────
  {
    name: 'import_har',
    description:
      'Import an HTTP Archive (HAR) file — exported from browser DevTools Network tab. Creates a workspace with requests grouped by hostname.',
    inputSchema: z.object({
      har_json: z.string().describe('Full HAR JSON string'),
      deduplicate: z
        .boolean()
        .optional()
        .default(true)
        .describe('Skip duplicate method+URL combos'),
      filter_hosts: z
        .array(z.string())
        .optional()
        .describe('Only import requests from these hostnames'),
      filter_status: z
        .array(z.number().int())
        .optional()
        .describe('Only import entries with these response status codes'),
    }),
    async handler(
      input: {
        har_json: string;
        deduplicate?: boolean;
        filter_hosts?: string[];
        filter_status?: number[];
      },
      dbDir: string,
    ) {
      const result = importHAR(input.har_json, {
        deduplicateUrls: input.deduplicate,
        filterHosts: input.filter_hosts,
        filterStatus: input.filter_status,
        groupByHost: true,
      });

      await upsertDoc(dbDir, result.workspace);
      for (const folder of result.folders) await upsertDoc(dbDir, folder);
      for (const req of result.requests) await upsertDoc(dbDir, req);

      return {
        workspace: { id: result.workspace._id, name: result.workspace.name },
        folders: result.folders.length,
        requests: result.requests.length,
      };
    },
  },

  // ── Export bundle ─────────────────────────────────────────────────────────
  {
    name: 'export_insomnia_bundle',
    description:
      'Export a workspace as an Insomnia v4 JSON bundle (.json) — the format Insomnia uses for Import/Export. Can be shared with teammates and imported directly into Insomnia.',
    inputSchema: z.object({
      workspace_id: z.string(),
      include_environments: z.boolean().optional().default(true),
    }),
    async handler(input: { workspace_id: string; include_environments?: boolean }, dbDir: string) {
      const docs = await readDb(dbDir);

      // Collect workspace + all descendants
      const toExport: typeof docs = [];
      const queue = [input.workspace_id];
      while (queue.length) {
        const id = queue.shift()!;
        const doc = docs.find((d) => d._id === id);
        if (!doc) continue;

        if (!input.include_environments && doc.type === 'Environment') continue;
        toExport.push(doc);

        const children = docs.filter((d) => d.parentId === id);
        queue.push(...children.map((c) => c._id));
      }

      const bundle = {
        _type: 'export',
        __export_format: 4,
        __export_date: new Date().toISOString(),
        __export_source: 'insomnia-mcp',
        resources: toExport,
      };

      return {
        json: JSON.stringify(bundle, null, 2),
        resourceCount: toExport.length,
        workspaceId: input.workspace_id,
      };
    },
  },

  // ── Changelog ─────────────────────────────────────────────────────────────
  {
    name: 'workspace_changelog',
    description:
      'Generate a changelog by comparing the current workspace against a snapshot (previous export bundle JSON). Shows added, removed, and modified requests.',
    inputSchema: z.object({
      workspace_id: z.string(),
      previous_bundle_json: z.string().describe('Previous Insomnia bundle JSON to diff against'),
    }),
    async handler(input: { workspace_id: string; previous_bundle_json: string }, dbDir: string) {
      const current = await getRequests(dbDir, input.workspace_id);

      interface BundleResource {
        _id: string;
        type: string;
        name?: string;
        method?: string;
        url?: string;
        modified?: number;
      }
      const prevBundle = JSON.parse(input.previous_bundle_json) as { resources?: BundleResource[] };
      const prevRequests = (prevBundle.resources ?? []).filter((r) => r.type === 'Request');

      const currentMap = new Map(current.map((r) => [r._id, r]));
      const prevMap = new Map(prevRequests.map((r) => [r._id, r]));

      const added = current
        .filter((r) => !prevMap.has(r._id))
        .map((r) => ({ id: r._id, name: r.name, method: r.method, url: r.url }));
      const removed = prevRequests
        .filter((r) => !currentMap.has(r._id))
        .map((r) => ({ id: r._id, name: r.name, method: r.method }));
      const modified = current
        .filter((r) => {
          const prev = prevMap.get(r._id);
          return prev && (r.modified ?? 0) > (prev.modified ?? 0);
        })
        .map((r) => {
          const prev = prevMap.get(r._id)!;
          const changes: string[] = [];
          if (r.name !== prev.name) changes.push(`name: "${prev.name}" → "${r.name}"`);
          if (r.method !== prev.method) changes.push(`method: ${prev.method} → ${r.method}`);
          if (r.url !== prev.url) changes.push(`url changed`);
          return { id: r._id, name: r.name, changes };
        })
        .filter((r) => r.changes.length > 0);

      return {
        summary: `+${added.length} added, -${removed.length} removed, ~${modified.length} modified`,
        added,
        removed,
        modified,
      };
    },
  },
] as const;
