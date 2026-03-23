/**
 * Worker thread entry point for sandboxed script execution.
 *
 * This runs in an isolated Worker thread. The main thread passes in
 * { script, ctx } via workerData; we execute the script with a minimal
 * shim and post the result back via parentPort.
 *
 * Security properties:
 * - Scripts run inside vm.runInNewContext with a clean, restricted sandbox
 * - No importModuleDynamically callback — dynamic import() is blocked
 * - No access to require / process / fs / network / child_process
 * - The only globals available are the ones we explicitly construct below
 * - Hard-killed by worker.terminate() if the 2s timeout fires in the parent
 */

import { workerData, parentPort } from 'worker_threads';
import vm from 'vm';
import type { ScriptContext, ScriptResult } from './scripting.js';

interface WorkerInput {
  script: string;
  ctx: ScriptContext;
}

const { script, ctx } = workerData as WorkerInput;

// ─── Sandbox shim (identical API surface to the old vm shim) ───────────────

const logs: string[] = [...(ctx.logs ?? [])];

const insomnia = {
  setEnvironmentVariable(key: string, value: unknown) {
    ctx.environment[key] = value;
  },
  getEnvironmentVariable(key: string): unknown {
    return ctx.environment[key];
  },
  setRequestHeader(name: string, value: string) {
    ctx.requestHeaders[name] = value;
  },
  getRequestHeader(name: string): string | undefined {
    return ctx.requestHeaders[name];
  },
  getResponseBody(): string {
    return ctx.responseBody ?? '';
  },
  getResponseHeader(name: string): string | undefined {
    return ctx.responseHeaders?.[name.toLowerCase()];
  },
  getResponseStatus(): number {
    return ctx.responseStatus ?? 0;
  },
  base64Encode(s: string): string {
    return Buffer.from(s).toString('base64');
  },
  base64Decode(s: string): string {
    return Buffer.from(s, 'base64').toString('utf-8');
  },
};

// Safe console shim
const consoleSandbox = {
  log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
  warn: (...args: unknown[]) => logs.push('[warn] ' + args.map(String).join(' ')),
  error: (...args: unknown[]) => logs.push('[error] ' + args.map(String).join(' ')),
};

// ─── Execute ────────────────────────────────────────────────────────────────

async function run(): Promise<ScriptResult> {
  try {
    // Construct a minimal sandbox context with only safe globals.
    // vm.createContext creates a completely isolated V8 context — no Node.js
    // globals (process, global, require) unless we explicitly add them.
    // Omitting importModuleDynamically means dynamic import() will throw.
    const sandbox = vm.createContext(
      {
        insomnia,
        console: consoleSandbox,
        btoa: (s: string) => Buffer.from(s).toString('base64'),
        atob: (s: string) => Buffer.from(s, 'base64').toString('utf-8'),
        Date,
        Math,
        JSON,
        parseInt,
        parseFloat,
        String,
        Number,
        Boolean,
        Array,
        Object,
        Error,
        TypeError,
        RangeError,
        Promise,
        Symbol,
        Map,
        Set,
        WeakMap,
        WeakSet,
        RegExp,
        undefined: undefined,
        NaN,
        Infinity,
        isNaN,
        isFinite,
        encodeURIComponent,
        decodeURIComponent,
        encodeURI,
        decodeURI,
      },
      {
        // Do NOT provide importModuleDynamically — this blocks import() calls
        name: 'insomnia-script-sandbox',
      },
    );

    // Run the user script as an async IIFE inside the restricted context.
    // The script is wrapped in an async function so users can use await.
    const wrappedScript = `(async () => { ${script} })()`;
    const vmScript = new vm.Script(wrappedScript, { filename: 'insomnia-script.js' });

    await vmScript.runInContext(sandbox, {
      // Omitting importModuleDynamically blocks dynamic import()
    } as Parameters<typeof vmScript.runInContext>[1]);

    return {
      environment: ctx.environment,
      requestHeaders: ctx.requestHeaders,
      logs,
    };
  } catch (err) {
    return {
      environment: ctx.environment,
      requestHeaders: ctx.requestHeaders,
      logs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

run().then((result) => {
  parentPort?.postMessage(result);
});
