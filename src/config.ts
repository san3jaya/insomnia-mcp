/**
 * Configuration loader for insomnia-mcp.
 *
 * Resolution order (highest priority first):
 *   1. CLI flag  --db-path / --port / --host / --transport
 *   2. Environment variables  INSOMNIA_DB_PATH / MCP_PORT / MCP_HOST / MCP_TRANSPORT
 *   3. Local config file  insomnia-mcp.config.json  (cwd or home dir)
 *   4. Built-in defaults
 *
 * This means tools like Windsurf or PHPStorm that don't inherit shell env vars
 * can still be configured via a config file placed in the project root.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { getInsomniaDbPath } from './insomnia-db.js';

// ─── Types ─────────────────────────────────────────────────────────────────

export type TransportMode = 'stdio' | 'http' | 'both';

export interface Config {
  dbDir: string;
  transport: TransportMode;
  httpPort: number;
  httpHost: string;
  /** Base path for the HTTP endpoints, e.g. "" or "/mcp" */
  httpBasePath: string;
  /** Whether to enable CORS headers (useful for browser-based tools) */
  cors: boolean;
  /**
   * Allowlist of origins permitted by CORS. If empty and cors=true, uses '*'.
   * Wildcards are not supported — only exact origin strings, e.g. "https://app.example.com".
   */
  corsOrigins: string[];
  /** Auth token required on HTTP requests (Bearer) — empty = no auth */
  httpAuthToken: string;
  /** Path to TLS certificate PEM file (enables HTTPS when set together with tlsKey) */
  tlsCert: string;
  /** Path to TLS private key PEM file (enables HTTPS when set together with tlsCert) */
  tlsKey: string;
  /** Max requests per IP per minute for the HTTP transport (0 = disabled) */
  rateLimitRpm: number;
  verbose: boolean;
}

// ─── Config file schema ─────────────────────────────────────────────────────

interface ConfigFile {
  dbPath?: string;
  transport?: TransportMode;
  port?: number;
  host?: string;
  basePath?: string;
  cors?: boolean;
  corsOrigins?: string[];
  authToken?: string;
  tlsCert?: string;
  tlsKey?: string;
  rateLimitRpm?: number;
  verbose?: boolean;
}

// ─── Locate config file ────────────────────────────────────────────────────

function findConfigFile(): string | null {
  const candidates = [
    path.join(process.cwd(), 'insomnia-mcp.config.json'),
    path.join(process.cwd(), '.insomnia-mcp.json'),
    path.join(os.homedir(), '.insomnia-mcp.json'),
    path.join(os.homedir(), '.config', 'insomnia-mcp', 'config.json'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function readConfigFile(): ConfigFile {
  const filePath = findConfigFile();
  if (!filePath) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as ConfigFile;
  } catch {
    return {};
  }
}

// ─── CLI arg parser ────────────────────────────────────────────────────────

function parseCliArgs(): Partial<ConfigFile> {
  const args = process.argv.slice(2);
  const result: Partial<ConfigFile> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const next = args[i + 1];

    if ((arg === '--db-path' || arg === '--db') && next) {
      result.dbPath = next;
      i++;
    } else if ((arg === '--port' || arg === '-p') && next) {
      result.port = parseInt(next, 10);
      i++;
    } else if (arg === '--host' && next) {
      result.host = next;
      i++;
    } else if (arg === '--transport' && next) {
      result.transport = next as TransportMode;
      i++;
    } else if (arg === '--base-path' && next) {
      result.basePath = next;
      i++;
    } else if (arg === '--auth-token' && next) {
      result.authToken = next;
      i++;
    } else if (arg === '--cors') {
      result.cors = true;
    } else if (arg === '--cors-origins' && next) {
      result.corsOrigins = next
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean);
      i++;
    } else if (arg === '--tls-cert' && next) {
      result.tlsCert = next;
      i++;
    } else if (arg === '--tls-key' && next) {
      result.tlsKey = next;
      i++;
    } else if (arg === '--rate-limit-rpm' && next) {
      result.rateLimitRpm = parseInt(next, 10);
      i++;
    } else if (arg === '--verbose' || arg === '-v') {
      result.verbose = true;
    } else if (arg === '--http') {
      result.transport = 'http';
    } else if (arg === '--both') {
      result.transport = 'both';
    } else if (!arg.startsWith('-') && !result.dbPath) {
      // Positional: first non-flag arg is db path (backwards compat)
      result.dbPath = arg;
    }
  }

  return result;
}

// ─── Main loader ───────────────────────────────────────────────────────────

export function loadConfig(): Config {
  const fileConfig = readConfigFile();
  const cliConfig = parseCliArgs();

  // Merge: CLI > env vars > file > defaults
  const dbPath =
    cliConfig.dbPath ?? process.env['INSOMNIA_DB_PATH'] ?? fileConfig.dbPath ?? undefined;

  const transport: TransportMode =
    cliConfig.transport ??
    (process.env['MCP_TRANSPORT'] as TransportMode | undefined) ??
    fileConfig.transport ??
    'stdio';

  const httpPort =
    cliConfig.port ??
    (process.env['MCP_PORT'] ? parseInt(process.env['MCP_PORT']!, 10) : undefined) ??
    fileConfig.port ??
    3282;

  const httpHost = cliConfig.host ?? process.env['MCP_HOST'] ?? fileConfig.host ?? '127.0.0.1';

  const httpBasePath =
    cliConfig.basePath ?? process.env['MCP_BASE_PATH'] ?? fileConfig.basePath ?? '';

  const cors =
    cliConfig.cors ??
    (process.env['MCP_CORS'] !== undefined ? process.env['MCP_CORS'] === 'true' : undefined) ??
    fileConfig.cors ??
    false;

  const corsOrigins: string[] = (() => {
    if (cliConfig.corsOrigins) return cliConfig.corsOrigins;
    if (process.env['MCP_CORS_ORIGINS']) {
      return process.env['MCP_CORS_ORIGINS']
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean);
    }
    return fileConfig.corsOrigins ?? [];
  })();

  const httpAuthToken =
    cliConfig.authToken ?? process.env['MCP_AUTH_TOKEN'] ?? fileConfig.authToken ?? '';

  const tlsCert = cliConfig.tlsCert ?? process.env['MCP_TLS_CERT'] ?? fileConfig.tlsCert ?? '';
  const tlsKey = cliConfig.tlsKey ?? process.env['MCP_TLS_KEY'] ?? fileConfig.tlsKey ?? '';

  const rateLimitRpm =
    cliConfig.rateLimitRpm ??
    (process.env['MCP_RATE_LIMIT_RPM']
      ? parseInt(process.env['MCP_RATE_LIMIT_RPM']!, 10)
      : undefined) ??
    fileConfig.rateLimitRpm ??
    100;

  const verbose =
    cliConfig.verbose ??
    (process.env['MCP_VERBOSE'] !== undefined
      ? process.env['MCP_VERBOSE'] === 'true'
      : undefined) ??
    fileConfig.verbose ??
    false;

  // Warn if auth token was passed via CLI (visible in process listings)
  if (cliConfig.authToken) {
    process.stderr.write(
      '[SECURITY] Auth token passed via --auth-token CLI flag is visible in process listings.\n' +
        '  Consider using MCP_AUTH_TOKEN env var or the config file instead.\n',
    );
  }

  return {
    dbDir: getInsomniaDbPath(dbPath),
    transport,
    httpPort,
    httpHost,
    httpBasePath,
    cors,
    corsOrigins,
    httpAuthToken,
    tlsCert,
    tlsKey,
    rateLimitRpm,
    verbose,
  };
}

// ─── Config file template generator ───────────────────────────────────────

export function generateConfigTemplate(dbDir: string): string {
  const template: ConfigFile = {
    dbPath: dbDir,
    transport: 'stdio',
    port: 3282,
    host: '127.0.0.1',
    basePath: '',
    cors: false,
    corsOrigins: [],
    authToken: '',
    tlsCert: '',
    tlsKey: '',
    rateLimitRpm: 100,
    verbose: false,
  };
  return JSON.stringify(template, null, 2);
}
