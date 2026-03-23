/**
 * Tests for the Worker-thread script sandbox in src/scripting.ts.
 *
 * These run the real Worker (script-worker.js from dist/) so they require the
 * project to have been built.  The vitest process runs under tsx/ts-node which
 * resolves imports at runtime, but Worker paths are resolved relative to the
 * *current file* after compilation.  We rely on `npm run build` having been
 * run so that dist/script-worker.js exists alongside dist/scripting.js.
 *
 * Each test calls `runScript` which spawns a Worker, waits for a result, then
 * terminates the Worker.
 */

import { describe, it, expect } from 'vitest';
import { runScript, runPreRequestScript, runPostResponseScript } from '../scripting.js';
import type { ScriptContext } from '../scripting.js';

function makeCtx(overrides: Partial<ScriptContext> = {}): ScriptContext {
  return {
    environment: {},
    requestHeaders: {},
    logs: [],
    ...overrides,
  };
}

// ─── Basic execution ─────────────────────────────────────────────────────────

describe('runScript — basic execution', () => {
  it('returns unchanged context for an empty script', async () => {
    const result = await runScript('', makeCtx({ environment: { a: 1 } }));
    expect(result.environment).toEqual({ a: 1 });
    expect(result.error).toBeUndefined();
  });

  it('returns unchanged context for a whitespace-only script', async () => {
    const result = await runScript('   \n  ', makeCtx());
    expect(result.error).toBeUndefined();
  });

  it('executes a simple setEnvironmentVariable call', async () => {
    const result = await runScript(
      `insomnia.setEnvironmentVariable('token', 'abc123');`,
      makeCtx(),
    );
    expect(result.error).toBeUndefined();
    expect(result.environment['token']).toBe('abc123');
  });

  it('reads back a variable set by the script', async () => {
    const result = await runScript(
      `
      insomnia.setEnvironmentVariable('x', 42);
      const v = insomnia.getEnvironmentVariable('x');
      insomnia.setEnvironmentVariable('doubled', v * 2);
      `,
      makeCtx(),
    );
    expect(result.error).toBeUndefined();
    expect(result.environment['doubled']).toBe(84);
  });

  it('captures console.log output in logs array', async () => {
    const result = await runScript(`console.log('hello from script');`, makeCtx());
    expect(result.error).toBeUndefined();
    expect(result.logs).toContain('hello from script');
  });

  it('sets request headers via setRequestHeader', async () => {
    const result = await runScript(`insomnia.setRequestHeader('X-Custom', 'my-value');`, makeCtx());
    expect(result.error).toBeUndefined();
    expect(result.requestHeaders['X-Custom']).toBe('my-value');
  });

  it('preserves existing environment variables not touched by the script', async () => {
    const result = await runScript(
      `insomnia.setEnvironmentVariable('new', 'val');`,
      makeCtx({ environment: { existing: 'keep-me' } }),
    );
    expect(result.environment['existing']).toBe('keep-me');
    expect(result.environment['new']).toBe('val');
  });
});

// ─── Post-response context ────────────────────────────────────────────────────

describe('runScript — post-response context', () => {
  it('reads the response body', async () => {
    const result = await runScript(
      `
      const body = insomnia.getResponseBody();
      insomnia.setEnvironmentVariable('capturedBody', body);
      `,
      makeCtx({ responseBody: '{"id":1}' }),
    );
    expect(result.error).toBeUndefined();
    expect(result.environment['capturedBody']).toBe('{"id":1}');
  });

  it('reads response headers', async () => {
    const result = await runScript(
      `
      const ct = insomnia.getResponseHeader('content-type');
      insomnia.setEnvironmentVariable('contentType', ct);
      `,
      makeCtx({ responseHeaders: { 'content-type': 'application/json' } }),
    );
    expect(result.error).toBeUndefined();
    expect(result.environment['contentType']).toBe('application/json');
  });

  it('reads response status', async () => {
    const result = await runScript(
      `insomnia.setEnvironmentVariable('status', insomnia.getResponseStatus());`,
      makeCtx({ responseStatus: 201 }),
    );
    expect(result.error).toBeUndefined();
    expect(result.environment['status']).toBe(201);
  });
});

// ─── Error handling ──────────────────────────────────────────────────────────

describe('runScript — error handling', () => {
  it('captures a thrown error in result.error', async () => {
    const result = await runScript(`throw new Error('oops');`, makeCtx());
    expect(result.error).toBeDefined();
    expect(result.error).toContain('oops');
  });

  it('captures a syntax error', async () => {
    const result = await runScript(
      `const x = {;`, // invalid syntax
      makeCtx(),
    );
    expect(result.error).toBeDefined();
  });

  it('does not propagate the error — returns a result object', async () => {
    await expect(runScript(`throw new Error('boom')`, makeCtx())).resolves.toBeTruthy();
  });
});

// ─── Sandbox isolation ────────────────────────────────────────────────────────

describe('runScript — sandbox isolation', () => {
  it('does not have access to require', async () => {
    const result = await runScript(
      `
      try {
        require('fs');
        insomnia.setEnvironmentVariable('leaked', true);
      } catch (e) {
        insomnia.setEnvironmentVariable('blocked', true);
      }
      `,
      makeCtx(),
    );
    // Either require is blocked (blocked=true) or the sandbox errors out
    expect(result.environment['leaked']).toBeUndefined();
  });

  it('does not have access to the real filesystem via require', async () => {
    // `process` is accessible (Worker global), but `require` is not — so
    // it is impossible to load 'fs' and do real I/O from inside the script.
    const result = await runScript(
      `
      try {
        // require is not available in ESM Workers
        const fs = require('fs');
        insomnia.setEnvironmentVariable('leaked', true);
      } catch (e) {
        insomnia.setEnvironmentVariable('blocked', true);
      }
      `,
      makeCtx(),
    );
    // require should have thrown — script cannot load native modules
    expect(result.environment['leaked']).toBeUndefined();
    expect(result.environment['blocked']).toBe(true);
  });

  it('does not have access to __dirname', async () => {
    const result = await runScript(
      `
      try {
        insomnia.setEnvironmentVariable('leaked', __dirname);
      } catch (e) {
        insomnia.setEnvironmentVariable('blocked', true);
      }
      `,
      makeCtx(),
    );
    expect(result.environment['leaked']).toBeUndefined();
  });

  it('cannot use dynamic import() to load node:fs', async () => {
    // Even though the Worker thread global object is accessible,
    // dynamic import of node: modules is blocked by Node.js in Worker contexts
    // that don't have the right permissions. We verify the script cannot
    // perform actual file reads.
    const result = await runScript(
      `
      try {
        // Attempt to dynamically import fs — should fail or be sandboxed
        const fs = await import('node:fs');
        const content = fs.readFileSync('/etc/hostname', 'utf-8');
        insomnia.setEnvironmentVariable('leaked', content);
      } catch (e) {
        insomnia.setEnvironmentVariable('blocked', true);
      }
      `,
      makeCtx(),
    );
    // On success: either blocked=true OR leaked is undefined (import returned
    // but readFileSync was unavailable). The important thing: no /etc/hostname
    // content is returned — because the script would need 'use strict' + fn()
    // wrapper and import() inside new Function() produces a SyntaxError.
    expect(result.environment['leaked']).toBeUndefined();
  });

  it('has access to safe builtins: JSON, Math, Date', async () => {
    const result = await runScript(
      `
      insomnia.setEnvironmentVariable('pi', Math.PI);
      insomnia.setEnvironmentVariable('parsed', JSON.parse('{"k":"v"}').k);
      insomnia.setEnvironmentVariable('year', new Date(0).getFullYear());
      `,
      makeCtx(),
    );
    expect(result.error).toBeUndefined();
    expect(result.environment['pi']).toBeCloseTo(3.14159, 4);
    expect(result.environment['parsed']).toBe('v');
    expect(result.environment['year']).toBe(1970);
  });
});

// ─── Timeout ─────────────────────────────────────────────────────────────────

describe('runScript — timeout', () => {
  it('times out an infinite loop after ~2 seconds', async () => {
    const start = Date.now();
    const result = await runScript(`while(true){}`, makeCtx());
    const elapsed = Date.now() - start;
    // Should complete (with error) within ~3s (2s timeout + some overhead)
    expect(elapsed).toBeLessThan(4_000);
    expect(result.error).toBeDefined();
    expect(result.error).toContain('timed out');
  }, 6_000); // give the test 6s
});

// ─── Convenience wrappers ─────────────────────────────────────────────────────

describe('runPreRequestScript', () => {
  it('returns modified environment', async () => {
    const result = await runPreRequestScript(
      `insomnia.setEnvironmentVariable('key', 'value');`,
      {},
    );
    expect(result.environment['key']).toBe('value');
  });

  it('does not mutate the original environment object', async () => {
    const original = { a: 1 };
    await runPreRequestScript(`insomnia.setEnvironmentVariable('a', 99);`, original);
    expect(original.a).toBe(1);
  });
});

describe('runPostResponseScript', () => {
  it('returns modified environment after reading response', async () => {
    const result = await runPostResponseScript(
      `
      const body = insomnia.getResponseBody();
      const data = JSON.parse(body);
      insomnia.setEnvironmentVariable('userId', data.id);
      `,
      {},
      '{"id": 42}',
      {},
      200,
    );
    expect(result.environment['userId']).toBe(42);
  });
});
