/**
 * Insomnia pre-request and post-response script executor.
 *
 * Insomnia scripts use a global `insomnia` object with methods like:
 *   insomnia.setEnvironmentVariable('key', 'value')
 *   insomnia.getEnvironmentVariable('key')
 *   insomnia.setRequestHeader('X-Custom', 'value')
 *   insomnia.getResponseBody()           <- post-response only
 *   insomnia.getResponseHeader('name')   <- post-response only
 *
 * Scripts run in an isolated Worker thread so they cannot access the host
 * process's file system, network APIs, or Node.js internals. The worker is
 * hard-killed after TIMEOUT_MS if it does not complete.
 */

import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

// ─── Types ─────────────────────────────────────────────────────────────────

export interface ScriptContext {
  /** Current env variables (read + write) */
  environment: Record<string, unknown>;
  /** Extra headers to inject into the request */
  requestHeaders: Record<string, string>;
  /** Logs emitted by console.log inside the script */
  logs: string[];
  /** For post-response scripts: the response body string */
  responseBody?: string;
  /** For post-response scripts: response headers */
  responseHeaders?: Record<string, string>;
  /** For post-response scripts: status code */
  responseStatus?: number;
}

export interface ScriptResult {
  environment: Record<string, unknown>;
  requestHeaders: Record<string, string>;
  logs: string[];
  error?: string;
}

// ─── Worker path resolution ─────────────────────────────────────────────────

function resolveWorkerPath(): string {
  // In production (compiled), both files are in dist/
  // In development/test (tsx), import.meta.url points to src/ but the Worker
  // must be a plain .js file — fall back to dist/ when src/script-worker.js
  // does not exist on disk.
  const currentFile = fileURLToPath(import.meta.url);
  const dir = path.dirname(currentFile);
  const candidate = path.join(dir, 'script-worker.js');
  if (fs.existsSync(candidate)) return candidate;

  // Fallback: walk up from src/ to project root, then into dist/
  const projectRoot = path.resolve(dir, '..');
  return path.join(projectRoot, 'dist', 'script-worker.js');
}

// ─── Runner ────────────────────────────────────────────────────────────────

const TIMEOUT_MS = 2_000;

export async function runScript(script: string, ctx: ScriptContext): Promise<ScriptResult> {
  if (!script?.trim()) {
    return { environment: ctx.environment, requestHeaders: ctx.requestHeaders, logs: [] };
  }

  return new Promise<ScriptResult>((resolve) => {
    let settled = false;

    const worker = new Worker(resolveWorkerPath(), {
      workerData: { script, ctx },
    });

    // Hard kill after timeout
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        worker.terminate().catch(() => undefined);
        resolve({
          environment: ctx.environment,
          requestHeaders: ctx.requestHeaders,
          logs: ctx.logs,
          error: `Script timed out after ${TIMEOUT_MS}ms`,
        });
      }
    }, TIMEOUT_MS);

    worker.on('message', (result: ScriptResult) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        worker.terminate().catch(() => undefined);
        resolve(result);
      }
    });

    worker.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          environment: ctx.environment,
          requestHeaders: ctx.requestHeaders,
          logs: ctx.logs,
          error: err.message,
        });
      }
    });

    worker.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          environment: ctx.environment,
          requestHeaders: ctx.requestHeaders,
          logs: ctx.logs,
          error:
            code !== 0
              ? `Script worker exited with code ${code}`
              : 'Script worker exited unexpectedly',
        });
      }
    });
  });
}

// ─── Convenience wrappers ──────────────────────────────────────────────────

export async function runPreRequestScript(
  script: string,
  environment: Record<string, unknown>,
): Promise<ScriptResult> {
  return runScript(script, {
    environment: { ...environment },
    requestHeaders: {},
    logs: [],
  });
}

export async function runPostResponseScript(
  script: string,
  environment: Record<string, unknown>,
  responseBody: string,
  responseHeaders: Record<string, string>,
  responseStatus: number,
): Promise<ScriptResult> {
  return runScript(script, {
    environment: { ...environment },
    requestHeaders: {},
    logs: [],
    responseBody,
    responseHeaders,
    responseStatus,
  });
}
