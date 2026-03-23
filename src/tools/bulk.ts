import { z } from 'zod';
import {
  readDb,
  upsertDoc,
  getRequests,
  getEnvironments,
  generateId,
  now,
  type InsomniaRequest,
  type InsomniaRequestGroup,
  type InsomniaWorkspace,
  type InsomniaEnvironment,
} from '../insomnia-db.js';
import { importOpenAPI, exportToOpenAPI } from '../openapi.js';
import { getActiveEnvironmentId } from '../state.js';
import { mergeEnvironments } from '../http-client.js';
import { renderTemplate } from '../template.js';

// ─── Deep clone with new IDs ───────────────────────────────────────────────

async function deepCloneSubtree(
  dbDir: string,
  rootId: string,
  newParentId: string | null,
): Promise<void> {
  const docs = await readDb(dbDir);
  const idMap = new Map<string, string>(); // old → new

  // BFS to collect all descendant docs
  const queue = [rootId];
  const collected = [];
  while (queue.length) {
    const id = queue.shift()!;
    const doc = docs.find((d) => d._id === id);
    if (!doc) continue;
    collected.push(doc);
    const children = docs.filter((d) => d.parentId === id);
    queue.push(...children.map((c) => c._id));
  }

  // Assign new IDs
  for (const doc of collected) {
    idMap.set(doc._id, generateId(doc.type.slice(0, 3).toLowerCase()));
  }

  // Upsert with remapped IDs and parentIds
  for (const doc of collected) {
    const newId = idMap.get(doc._id)!;
    const rawParent = doc.parentId;
    const newParent =
      doc._id === rootId ? newParentId : rawParent ? (idMap.get(rawParent) ?? rawParent) : null;

    const cloned = {
      ...doc,
      _id: newId,
      parentId: newParent,
      name:
        doc._id === rootId
          ? `${(doc as Record<string, unknown>)['name'] as string} (copy)`
          : (doc as Record<string, unknown>)['name'],
      created: now(),
      modified: now(),
    };
    await upsertDoc(dbDir, cloned as typeof doc);
  }
}

// ─── Tools ────────────────────────────────────────────────────────────────

export const bulkTools = [
  // ── Generate CRUD set ─────────────────────────────────────────────────────
  {
    name: 'generate_crud_requests',
    description:
      "Auto-generate a complete CRUD set of requests for a REST resource (e.g. 'users' → GET list, GET by ID, POST, PUT, PATCH, DELETE). Creates a folder containing all 6 requests.",
    inputSchema: z.object({
      parent_id: z.string().describe('Workspace or folder to create the CRUD folder in'),
      resource: z.string().describe("Resource name, e.g. 'users', 'orders', 'products'"),
      base_url_var: z
        .string()
        .optional()
        .default('base_url')
        .describe('Environment variable name for the base URL'),
      id_var: z
        .string()
        .optional()
        .default('id')
        .describe('Variable name to use for the resource ID placeholder'),
      include_body_template: z
        .boolean()
        .optional()
        .default(true)
        .describe('Include a sample JSON body in POST/PUT/PATCH requests'),
    }),
    async handler(
      input: {
        parent_id: string;
        resource: string;
        base_url_var?: string;
        id_var?: string;
        include_body_template?: boolean;
      },
      dbDir: string,
    ) {
      const res = input.resource.toLowerCase().trim();
      const baseVar = input.base_url_var ?? 'base_url';
      const idVar = input.id_var ?? 'id';
      const baseUrl = `{{ ${baseVar} }}`;
      const resourcePath = `${baseUrl}/${res}`;
      const itemPath = `${baseUrl}/${res}/{{ ${idVar} }}`;

      const folder: InsomniaRequestGroup = {
        _id: generateId('fld'),
        type: 'RequestGroup',
        parentId: input.parent_id,
        name: res.charAt(0).toUpperCase() + res.slice(1),
        description: `CRUD endpoints for ${res}`,
        environment: {},
        modified: now(),
        created: now(),
      };

      const sampleBody = input.include_body_template
        ? JSON.stringify({ name: 'string', description: 'string' }, null, 2)
        : undefined;

      const crud: [string, string, string, string | undefined][] = [
        [`List ${res}`, 'GET', resourcePath, undefined],
        [`Get ${res} by ID`, 'GET', itemPath, undefined],
        [`Create ${res}`, 'POST', resourcePath, sampleBody],
        [`Update ${res}`, 'PUT', itemPath, sampleBody],
        [`Patch ${res}`, 'PATCH', itemPath, sampleBody],
        [`Delete ${res}`, 'DELETE', itemPath, undefined],
      ];

      await upsertDoc(dbDir, folder);

      const created: InsomniaRequest[] = [];
      for (const [name, method, url, body] of crud) {
        const req: InsomniaRequest = {
          _id: generateId('req'),
          type: 'Request',
          parentId: folder._id,
          name,
          method,
          url,
          description: '',
          headers: body ? [{ name: 'Content-Type', value: 'application/json' }] : [],
          parameters: [],
          body: body ? { mimeType: 'application/json', text: body } : {},
          authentication: {},
          settingFollowRedirects: 'global',
          settingStoreCookies: true,
          settingSendCookies: true,
          settingRebuildPath: true,
          modified: now(),
          created: now(),
        };
        await upsertDoc(dbDir, req);
        created.push(req);
      }

      return {
        folder: { id: folder._id, name: folder.name },
        requests: created.map((r) => ({ id: r._id, name: r.name, method: r.method, url: r.url })),
      };
    },
  },

  // ── Duplicate workspace ───────────────────────────────────────────────────
  {
    name: 'duplicate_workspace',
    description: 'Create a full deep copy of a workspace including all folders and requests.',
    inputSchema: z.object({
      workspace_id: z.string(),
    }),
    async handler(input: { workspace_id: string }, dbDir: string) {
      const docs = await readDb(dbDir);
      const workspace = docs.find((d) => d._id === input.workspace_id && d.type === 'Workspace') as
        | InsomniaWorkspace
        | undefined;
      if (!workspace) throw new Error(`Workspace not found: ${input.workspace_id}`);

      await deepCloneSubtree(dbDir, input.workspace_id, null);

      // Find newly created workspace (it'll have name ending in " (copy)")
      const after = await readDb(dbDir);
      const copy = after.find(
        (d) =>
          d.type === 'Workspace' && (d as InsomniaWorkspace).name === `${workspace.name} (copy)`,
      ) as InsomniaWorkspace | undefined;

      return {
        original: { id: workspace._id, name: workspace.name },
        copy: copy
          ? { id: copy._id, name: copy.name }
          : { message: 'Created — check workspace list' },
      };
    },
  },

  // ── Move folder ───────────────────────────────────────────────────────────
  {
    name: 'move_folder',
    description:
      'Move a request folder (and all its contents) to a different parent workspace or folder.',
    inputSchema: z.object({
      folder_id: z.string(),
      new_parent_id: z.string().describe('Target workspace or folder ID'),
    }),
    async handler(input: { folder_id: string; new_parent_id: string }, dbDir: string) {
      const docs = await readDb(dbDir);
      const folder = docs.find((d) => d._id === input.folder_id && d.type === 'RequestGroup') as
        | InsomniaRequestGroup
        | undefined;
      if (!folder) throw new Error(`Folder not found: ${input.folder_id}`);

      const updated = { ...folder, parentId: input.new_parent_id, modified: now() };
      await upsertDoc(dbDir, updated);
      return { id: folder._id, name: folder.name, movedTo: input.new_parent_id };
    },
  },

  // ── Bulk update header ────────────────────────────────────────────────────
  {
    name: 'bulk_update_header',
    description:
      'Add, update, or remove a header across all requests in a workspace or folder. Useful for things like rotating an API key header everywhere at once.',
    inputSchema: z.object({
      workspace_id: z.string(),
      folder_id: z.string().optional().describe('Scope to a specific folder only'),
      header_name: z.string().describe("Header name, e.g. 'X-API-Key'"),
      header_value: z.string().optional().describe('New value. Omit to remove the header.'),
      action: z.enum(['set', 'remove']).default('set'),
    }),
    async handler(
      input: {
        workspace_id: string;
        folder_id?: string;
        header_name: string;
        header_value?: string;
        action: 'set' | 'remove';
      },
      dbDir: string,
    ) {
      const requests = await getRequests(dbDir, input.workspace_id);
      const scoped = input.folder_id
        ? requests.filter((r) => r.parentId === input.folder_id)
        : requests;

      let updated = 0;
      for (const req of scoped) {
        let headers = req.headers ?? [];
        const existingIdx = headers.findIndex(
          (h) => h.name.toLowerCase() === input.header_name.toLowerCase(),
        );

        if (input.action === 'remove') {
          if (existingIdx >= 0) {
            headers = headers.filter((_, i) => i !== existingIdx);
          }
        } else {
          if (existingIdx >= 0) {
            headers = headers.map((h, i) =>
              i === existingIdx ? { ...h, value: input.header_value ?? '' } : h,
            );
          } else {
            headers = [...headers, { name: input.header_name, value: input.header_value ?? '' }];
          }
        }

        await upsertDoc(dbDir, { ...req, headers, modified: now() });
        updated++;
      }

      return {
        updated,
        action: input.action,
        header: input.header_name,
        scopedToFolder: input.folder_id ?? null,
      };
    },
  },

  // ── Detect duplicates ─────────────────────────────────────────────────────
  {
    name: 'find_duplicate_requests',
    description:
      'Scan a workspace for requests with identical method + URL (after variable resolution). Returns groups of duplicates so you can clean them up.',
    inputSchema: z.object({
      workspace_id: z.string(),
    }),
    async handler(input: { workspace_id: string }, dbDir: string) {
      const requests = await getRequests(dbDir, input.workspace_id);

      // Resolve env for better URL comparison
      const envs = await getEnvironments(dbDir, input.workspace_id);
      const baseEnv = envs.find((e) => e.parentId === input.workspace_id);
      const activeId = await getActiveEnvironmentId(dbDir, input.workspace_id);
      const activeEnv = activeId ? envs.find((e) => e._id === activeId) : undefined;
      const env = mergeEnvironments(baseEnv, activeEnv);

      const seen = new Map<string, InsomniaRequest[]>();
      for (const req of requests) {
        const resolvedUrl = renderTemplate(req.url, env).split('?')[0] ?? req.url;
        const key = `${req.method.toUpperCase()}:${resolvedUrl}`;
        const group = seen.get(key) ?? [];
        group.push(req);
        seen.set(key, group);
      }

      const duplicates = [...seen.entries()]
        .filter(([, group]) => group.length > 1)
        .map(([key, group]) => ({
          key,
          count: group.length,
          requests: group.map((r) => ({ id: r._id, name: r.name, url: r.url })),
        }));

      return {
        totalRequests: requests.length,
        duplicateGroups: duplicates.length,
        duplicates,
        message: duplicates.length === 0 ? 'No duplicate requests found' : undefined,
      };
    },
  },

  // ── Import OpenAPI ────────────────────────────────────────────────────────
  {
    name: 'import_openapi',
    description:
      'Parse an OpenAPI 3.x or Swagger 2.x spec (JSON or YAML string) and create a workspace with all endpoints as Insomnia requests, grouped by tag into folders.',
    inputSchema: z.object({
      spec: z.string().describe('Full OpenAPI/Swagger spec as a JSON or YAML string'),
      create_environment: z
        .boolean()
        .optional()
        .default(true)
        .describe('Automatically create a base environment with the server base_url'),
    }),
    async handler(input: { spec: string; create_environment?: boolean }, dbDir: string) {
      const result = importOpenAPI(input.spec);

      // Save workspace
      await upsertDoc(dbDir, result.workspace);

      // Save folders
      for (const folder of result.folders) {
        await upsertDoc(dbDir, folder);
      }

      // Save requests
      for (const req of result.requests) {
        await upsertDoc(dbDir, req);
      }

      // Optionally create base environment
      let environment: InsomniaEnvironment | null = null;
      if (input.create_environment && Object.keys(result.envData).length > 0) {
        environment = {
          _id: generateId('env'),
          type: 'Environment',
          parentId: result.workspace._id,
          name: 'Base Environment',
          data: result.envData,
          isPrivate: false,
          modified: now(),
          created: now(),
        };
        await upsertDoc(dbDir, environment);
      }

      return {
        workspace: { id: result.workspace._id, name: result.workspace.name },
        folders: result.folders.length,
        requests: result.requests.length,
        environment: environment ? { id: environment._id, variables: result.envData } : null,
        baseUrl: result.baseUrl,
      };
    },
  },

  // ── Export OpenAPI ────────────────────────────────────────────────────────
  {
    name: 'export_openapi',
    description:
      'Generate an OpenAPI 3.0 spec from all requests in a workspace. Returns the spec as a JSON string you can save to a file.',
    inputSchema: z.object({
      workspace_id: z.string(),
      base_url: z
        .string()
        .optional()
        .describe('Override base URL in the spec (e.g. https://api.example.com)'),
    }),
    async handler(input: { workspace_id: string; base_url?: string }, dbDir: string) {
      const docs = await readDb(dbDir);
      const workspace = docs.find((d) => d._id === input.workspace_id && d.type === 'Workspace') as
        | InsomniaWorkspace
        | undefined;
      if (!workspace) throw new Error(`Workspace not found: ${input.workspace_id}`);

      const requests = await getRequests(dbDir, input.workspace_id);

      // Resolve env to get base_url value
      let baseUrl = input.base_url ?? '';
      if (!baseUrl) {
        const envs = await getEnvironments(dbDir, input.workspace_id);
        const baseEnv = envs.find((e) => e.parentId === input.workspace_id);
        const activeId = await getActiveEnvironmentId(dbDir, input.workspace_id);
        const activeEnv = activeId ? envs.find((e) => e._id === activeId) : undefined;
        const env = mergeEnvironments(baseEnv, activeEnv);
        baseUrl = String(
          env['base_url'] ?? env['baseUrl'] ?? env['BASE_URL'] ?? 'https://api.example.com',
        );
      }

      const spec = exportToOpenAPI(requests, workspace.name, baseUrl);
      return { spec, requestCount: requests.length, workspace: workspace.name };
    },
  },
] as const;
