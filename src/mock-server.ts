import http from 'http';

// ─── Types ─────────────────────────────────────────────────────────────────

export interface MockRoute {
  method: string; // "GET", "POST", "*" for any
  path: string; // exact path or prefix if ends with *
  status: number;
  headers?: Record<string, string>;
  body: string;
  delay?: number; // ms
}

export interface MockServerOptions {
  port: number;
  routes: MockRoute[];
  /** Log requests to stderr */
  verbose?: boolean;
}

export interface MockServerHandle {
  port: number;
  stop: () => Promise<void>;
  requestLog: { method: string; path: string; timestamp: number; matchedRoute: boolean }[];
}

// ─── Global registry (port → server) ──────────────────────────────────────
// Kept module-level so the MCP server can start/stop servers across calls.

const runningServers = new Map<number, MockServerHandle>();

export function getRunningServers(): number[] {
  return [...runningServers.keys()];
}

// ─── Route matcher ─────────────────────────────────────────────────────────

function matchRoute(routes: MockRoute[], method: string, path: string): MockRoute | undefined {
  for (const route of routes) {
    const methodMatch = route.method === '*' || route.method.toUpperCase() === method.toUpperCase();
    if (!methodMatch) continue;

    if (route.path.endsWith('*')) {
      if (path.startsWith(route.path.slice(0, -1))) return route;
    } else {
      if (path === route.path) return route;
    }
  }
  return undefined;
}

// ─── Start server ──────────────────────────────────────────────────────────

export async function startMockServer(opts: MockServerOptions): Promise<MockServerHandle> {
  if (runningServers.has(opts.port)) {
    throw new Error(`Mock server already running on port ${opts.port}. Stop it first.`);
  }

  const requestLog: MockServerHandle['requestLog'] = [];

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    const path = url.split('?')[0] ?? '/';

    const route = matchRoute(opts.routes, method, path);
    const matched = !!route;

    requestLog.push({ method, path: url, timestamp: Date.now(), matchedRoute: matched });

    if (opts.verbose) {
      process.stderr.write(
        `[mock:${opts.port}] ${method} ${url} → ${matched ? route!.status : 404}\n`,
      );
    }

    if (!route) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No mock route matched', method, path: url }));
      return;
    }

    if (route.delay) {
      await new Promise((r) => setTimeout(r, route.delay));
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Mock-Server': 'insomnia-mcp',
      ...route.headers,
    };

    res.writeHead(route.status, headers);
    res.end(route.body);
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(opts.port, '127.0.0.1', () => resolve());
    server.once('error', reject);
  });

  const handle: MockServerHandle = {
    port: opts.port,
    requestLog,
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          runningServers.delete(opts.port);
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      }),
  };

  runningServers.set(opts.port, handle);
  return handle;
}

export async function stopMockServer(port: number): Promise<boolean> {
  const handle = runningServers.get(port);
  if (!handle) return false;
  await handle.stop();
  return true;
}

export function getMockServerLog(port: number): MockServerHandle['requestLog'] | null {
  return runningServers.get(port)?.requestLog ?? null;
}
