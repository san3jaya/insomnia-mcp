import { z } from 'zod';
import {
  getWorkspaces,
  getRequests,
  getRequestGroups,
  readDb,
  upsertDoc,
  deleteDoc,
  generateId,
  now,
  type InsomniaWorkspace,
} from '../insomnia-db.js';

export const workspaceTools = [
  {
    name: 'list_workspaces',
    description: 'List all Insomnia workspaces (collections and design documents)',
    inputSchema: z.object({}),
    async handler(_input: Record<string, never>, dbPath: string) {
      const workspaces = await getWorkspaces(dbPath);
      return workspaces.map((w) => ({
        id: w._id,
        name: w.name,
        scope: w.scope,
        description: w.description,
        modified: new Date(w.modified).toISOString(),
      }));
    },
  },

  {
    name: 'get_workspace',
    description:
      'Get full details of a workspace including its request groups (folders) and requests',
    inputSchema: z.object({
      workspace_id: z.string().describe('The workspace _id'),
    }),
    async handler(input: { workspace_id: string }, dbPath: string) {
      const docs = await readDb(dbPath);
      const workspace = docs.find((d) => d._id === input.workspace_id && d.type === 'Workspace') as
        | InsomniaWorkspace
        | undefined;

      if (!workspace) {
        throw new Error(`Workspace not found: ${input.workspace_id}`);
      }

      const requests = await getRequests(dbPath, input.workspace_id);
      const groups = await getRequestGroups(dbPath, input.workspace_id);

      return {
        id: workspace._id,
        name: workspace.name,
        scope: workspace.scope,
        description: workspace.description,
        folders: groups.map((g) => ({
          id: g._id,
          name: g.name,
          parentId: g.parentId,
        })),
        requests: requests.map((r) => ({
          id: r._id,
          name: r.name,
          method: r.method,
          url: r.url,
          parentId: r.parentId,
        })),
      };
    },
  },

  {
    name: 'create_workspace',
    description: 'Create a new Insomnia workspace (collection)',
    inputSchema: z.object({
      name: z.string().describe('Workspace name'),
      description: z.string().optional().describe('Optional description'),
      scope: z
        .enum(['design', 'collection'])
        .optional()
        .default('collection')
        .describe("'collection' for requests, 'design' for API specs"),
    }),
    async handler(
      input: { name: string; description?: string; scope: 'design' | 'collection' },
      dbPath: string,
    ) {
      const workspace: InsomniaWorkspace = {
        _id: generateId('wrk'),
        type: 'Workspace',
        parentId: null,
        name: input.name,
        description: input.description ?? '',
        scope: input.scope,
        modified: now(),
        created: now(),
      };
      await upsertDoc(dbPath, workspace);
      return { id: workspace._id, name: workspace.name, scope: workspace.scope };
    },
  },

  {
    name: 'delete_workspace',
    description: 'Delete a workspace and all its contents',
    inputSchema: z.object({
      workspace_id: z.string().describe('The workspace _id to delete'),
    }),
    async handler(input: { workspace_id: string }, dbPath: string) {
      // Delete workspace and all child documents
      const docs = await readDb(dbPath);
      const toDelete = new Set<string>([input.workspace_id]);

      // BFS to find all descendants
      let changed = true;
      while (changed) {
        changed = false;
        for (const doc of docs) {
          if (doc.parentId && toDelete.has(doc.parentId) && !toDelete.has(doc._id)) {
            toDelete.add(doc._id);
            changed = true;
          }
        }
      }

      for (const id of toDelete) {
        await deleteDoc(dbPath, id);
      }

      return { deleted: toDelete.size, ids: [...toDelete] };
    },
  },
] as const;
