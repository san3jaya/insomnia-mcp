#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadConfig, generateConfigTemplate } from './config.js';
import { startHttpServer } from './http-transport.js';
import { workspaceTools } from './tools/workspaces.js';
import { requestTools } from './tools/requests.js';
import { environmentTools } from './tools/environments.js';
import { statusTools } from './tools/status.js';
import { responseTools } from './tools/response.js';
import { projectTools } from './tools/projects.js';
import { bulkTools } from './tools/bulk.js';
import { testingTools } from './tools/testing.js';
import { syncTools } from './tools/sync.js';
import { aiTools } from './tools/ai-tools.js';
import { observabilityTools } from './tools/observability.js';
import { protocolTools } from './tools/protocols.js';
import { fileTools } from './tools/files.js';

// ─── Handle --init flag ────────────────────────────────────────────────────

if (process.argv.includes('--init')) {
  const { getInsomniaDbPath } = await import('./insomnia-db.js');
  const dbDir = getInsomniaDbPath();
  const template = generateConfigTemplate(dbDir);
  process.stdout.write(template + '\n');
  process.exit(0);
}

// ─── Load config ───────────────────────────────────────────────────────────

const config = loadConfig();

if (config.verbose) {
  console.error(
    `[insomnia-mcp] Config:`,
    JSON.stringify({ ...config, httpAuthToken: config.httpAuthToken ? '***' : '' }, null, 2),
  );
}

// ─── Build MCP server ──────────────────────────────────────────────────────

const server = new McpServer({ name: 'insomnia-mcp', version: '4.0.0' });

interface AnyTool {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  handler: (input: Record<string, unknown>, dbDir: string) => Promise<unknown>;
}

const allTools: AnyTool[] = [
  ...workspaceTools, // 4  — list/get/create/delete workspaces
  ...requestTools, // 15 — CRUD, search, send, chain, history, curl, env
  ...environmentTools, // 6  — CRUD environments + variables
  ...statusTools, // 3  — health, endpoint summary, env diff
  ...responseTools, // 4  — schema inference, assertions, diff, scripts
  ...projectTools, // 4  — projects, git sync, stale data, folder runner
  ...bulkTools, // 7  — CRUD gen, duplicate, move, bulk header, dedup, OpenAPI
  ...testingTools, // 6  — load test, contract, health check, data-driven, trend, JUnit
  ...syncTools, // 5  — Postman/HAR import/export, bundle, changelog
  ...aiTools, // 5  — document, generate body, breaking changes, suggest tests, fix
  ...observabilityTools, // 7  — SSL, redirects, lint, mock server
  ...protocolTools, // 13 — WebSocket, GraphQL, AWS SigV4, PKCE, Digest, cookies
  ...fileTools, // 3  — multipart upload, save response, inspect binary
] as AnyTool[];

for (const tool of allTools) {
  server.tool(
    tool.name,
    tool.description,
    tool.inputSchema instanceof z.ZodObject ? tool.inputSchema.shape : {},
    async (input: Record<string, unknown>) => {
      try {
        const result = await tool.handler(input, config.dbDir);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true };
      }
    },
  );
}

console.error(`[insomnia-mcp] v4.0.0 — ${allTools.length} tools — db: ${config.dbDir}`);

// ─── Start transport(s) ────────────────────────────────────────────────────

if (config.transport === 'stdio') {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[insomnia-mcp] stdio transport ready`);
} else if (config.transport === 'http') {
  const handle = await startHttpServer(server, config, allTools.length);
  console.error(`[insomnia-mcp] HTTP transport ready`);
  console.error(`  MCP endpoint : ${handle.url}${config.httpBasePath}/mcp`);
  console.error(`  Health check : ${handle.url}${config.httpBasePath}/health`);
  console.error(`  Server info  : ${handle.url}${config.httpBasePath}/info`);
  if (config.httpAuthToken) {
    console.error(`  Auth         : Bearer token required`);
  }
  // Keep process alive
  process.on('SIGINT', async () => {
    await handle.stop();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    await handle.stop();
    process.exit(0);
  });
} else if (config.transport === 'both') {
  // Stdio for local editors + HTTP for remote/browser tools simultaneously
  const stdioTransport = new StdioServerTransport();

  // Create a second server instance for HTTP (each transport needs its own server)
  const httpServer = new McpServer({ name: 'insomnia-mcp', version: '4.0.0' });
  for (const tool of allTools) {
    httpServer.tool(
      tool.name,
      tool.description,
      tool.inputSchema instanceof z.ZodObject ? tool.inputSchema.shape : {},
      async (input: Record<string, unknown>) => {
        try {
          const result = await tool.handler(input, config.dbDir);
          return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true };
        }
      },
    );
  }

  const [, handle] = await Promise.all([
    server.connect(stdioTransport),
    startHttpServer(httpServer, config, allTools.length),
  ]);

  console.error(`[insomnia-mcp] stdio + HTTP transports ready`);
  console.error(`  MCP endpoint : ${handle.url}${config.httpBasePath}/mcp`);
  console.error(`  Health check : ${handle.url}${config.httpBasePath}/health`);

  process.on('SIGINT', async () => {
    await handle.stop();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    await handle.stop();
    process.exit(0);
  });
}
