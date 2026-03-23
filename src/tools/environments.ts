import { z } from 'zod';
import {
  readDb,
  upsertDoc,
  deleteDoc,
  getEnvironments,
  generateId,
  now,
  type InsomniaEnvironment,
} from '../insomnia-db.js';

export const environmentTools = [
  {
    name: 'list_environments',
    description: 'List all environments, optionally filtered by workspace',
    inputSchema: z.object({
      workspace_id: z.string().optional().describe('Filter by workspace ID'),
    }),
    async handler(input: { workspace_id?: string }, dbPath: string) {
      const envs = await getEnvironments(dbPath, input.workspace_id);
      return envs.map((e) => ({
        id: e._id,
        name: e.name,
        parentId: e.parentId,
        isPrivate: e.isPrivate,
        variables: Object.keys(e.data ?? {}),
      }));
    },
  },

  {
    name: 'get_environment',
    description: 'Get an environment and all its variable values',
    inputSchema: z.object({
      environment_id: z.string().describe('The environment _id'),
    }),
    async handler(input: { environment_id: string }, dbPath: string) {
      const docs = await readDb(dbPath);
      const env = docs.find((d) => d._id === input.environment_id && d.type === 'Environment') as
        | InsomniaEnvironment
        | undefined;

      if (!env) throw new Error(`Environment not found: ${input.environment_id}`);

      return {
        id: env._id,
        name: env.name,
        parentId: env.parentId,
        isPrivate: env.isPrivate,
        data: env.data,
      };
    },
  },

  {
    name: 'create_environment',
    description:
      'Create a new environment for a workspace. Sub-environments should have a base environment as their parentId.',
    inputSchema: z.object({
      parent_id: z
        .string()
        .describe('Workspace ID (for base env) or base environment ID (for sub-env)'),
      name: z.string().describe("Environment name, e.g. 'Production' or 'Local'"),
      data: z.record(z.unknown()).optional().describe('Initial key-value variable pairs'),
      is_private: z.boolean().optional().default(false).describe('Mark as private (not synced)'),
    }),
    async handler(
      input: {
        parent_id: string;
        name: string;
        data?: Record<string, unknown>;
        is_private?: boolean;
      },
      dbPath: string,
    ) {
      const env: InsomniaEnvironment = {
        _id: generateId('env'),
        type: 'Environment',
        parentId: input.parent_id,
        name: input.name,
        data: input.data ?? {},
        isPrivate: input.is_private ?? false,
        modified: now(),
        created: now(),
      };
      await upsertDoc(dbPath, env);
      return { id: env._id, name: env.name, variableCount: Object.keys(env.data).length };
    },
  },

  {
    name: 'update_environment',
    description:
      'Update environment variables. By default merges with existing vars; set replace=true to overwrite all.',
    inputSchema: z.object({
      environment_id: z.string().describe('The environment _id to update'),
      data: z.record(z.unknown()).describe('Variable key-value pairs to set'),
      replace: z
        .boolean()
        .optional()
        .default(false)
        .describe('If true, replaces all variables; if false, merges'),
      name: z.string().optional().describe('Optionally rename the environment'),
    }),
    async handler(
      input: {
        environment_id: string;
        data: Record<string, unknown>;
        replace?: boolean;
        name?: string;
      },
      dbPath: string,
    ) {
      const docs = await readDb(dbPath);
      const existing = docs.find(
        (d) => d._id === input.environment_id && d.type === 'Environment',
      ) as InsomniaEnvironment | undefined;

      if (!existing) throw new Error(`Environment not found: ${input.environment_id}`);

      const updated: InsomniaEnvironment = {
        ...existing,
        name: input.name ?? existing.name,
        data: input.replace ? input.data : { ...existing.data, ...input.data },
        modified: now(),
      };

      await upsertDoc(dbPath, updated);
      return {
        id: updated._id,
        name: updated.name,
        variableCount: Object.keys(updated.data).length,
        data: updated.data,
      };
    },
  },

  {
    name: 'delete_environment_variable',
    description: 'Remove one or more variables from an environment',
    inputSchema: z.object({
      environment_id: z.string().describe('The environment _id'),
      keys: z.array(z.string()).describe('Variable names to remove'),
    }),
    async handler(input: { environment_id: string; keys: string[] }, dbPath: string) {
      const docs = await readDb(dbPath);
      const existing = docs.find(
        (d) => d._id === input.environment_id && d.type === 'Environment',
      ) as InsomniaEnvironment | undefined;

      if (!existing) throw new Error(`Environment not found: ${input.environment_id}`);

      const newData = Object.fromEntries(
        Object.entries(existing.data).filter(([k]) => !input.keys.includes(k)),
      );

      const updated: InsomniaEnvironment = { ...existing, data: newData, modified: now() };
      await upsertDoc(dbPath, updated);

      return {
        id: updated._id,
        removed: input.keys,
        remainingVariables: Object.keys(updated.data),
      };
    },
  },

  {
    name: 'delete_environment',
    description: 'Delete an environment by ID',
    inputSchema: z.object({
      environment_id: z.string().describe('The environment _id to delete'),
    }),
    async handler(input: { environment_id: string }, dbPath: string) {
      const deleted = await deleteDoc(dbPath, input.environment_id);
      if (!deleted) throw new Error(`Environment not found: ${input.environment_id}`);
      return { deleted: true, id: input.environment_id };
    },
  },
] as const;
