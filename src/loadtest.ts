import axios, { type AxiosRequestConfig } from 'axios';
import { renderTemplate } from './template.js';
import type { InsomniaRequest } from './insomnia-db.js';
import { assertExternalUrlConfirmed } from './security.js';

// ─── Types ─────────────────────────────────────────────────────────────────

export interface LoadTestOptions {
  concurrency: number; // simultaneous requests
  totalRequests: number; // total to fire
  thinkTimeMs?: number; // delay between batches
  timeoutMs?: number;
}

export interface LoadTestResult {
  totalRequests: number;
  completed: number;
  failed: number;
  durationMs: number;
  requestsPerSecond: number;
  latency: {
    min: number;
    max: number;
    mean: number;
    p50: number;
    p90: number;
    p95: number;
    p99: number;
  };
  statusCodes: Record<string, number>;
  errors: string[];
}

// ─── Percentile helper ─────────────────────────────────────────────────────

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))]!;
}

// ─── Single request fire ───────────────────────────────────────────────────

async function fireSingle(
  config: AxiosRequestConfig,
  timeoutMs: number,
): Promise<{ status: number; durationMs: number; error?: string }> {
  const start = Date.now();
  try {
    const resp = await axios.request({ ...config, timeout: timeoutMs, validateStatus: () => true });
    return { status: resp.status, durationMs: Date.now() - start };
  } catch (err) {
    return {
      status: 0,
      durationMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ─── Main runner ───────────────────────────────────────────────────────────

export async function runLoadTest(
  request: InsomniaRequest,
  env: Record<string, unknown>,
  opts: LoadTestOptions,
  confirmed?: boolean,
): Promise<LoadTestResult> {
  const render = (s: string) => renderTemplate(s, env);

  const resolvedUrl = render(request.url);
  assertExternalUrlConfirmed(resolvedUrl, confirmed);

  const headers: Record<string, string> = {};
  for (const h of request.headers ?? []) {
    if (!h.disabled) headers[render(h.name)] = render(h.value);
  }

  const params: Record<string, string> = {};
  for (const p of request.parameters ?? []) {
    if (!p.disabled) params[render(p.name)] = render(p.value);
  }

  let data: string | undefined;
  if (request.body?.text) {
    data = render(request.body.text);
    if (!headers['Content-Type'])
      headers['Content-Type'] = request.body.mimeType ?? 'application/json';
  }

  const config: AxiosRequestConfig = {
    url: resolvedUrl,
    method: request.method,
    headers,
    params,
    data,
  };

  const timeoutMs = opts.timeoutMs ?? 10_000;
  const latencies: number[] = [];
  const statusCodes: Record<string, number> = {};
  const errors: string[] = [];
  let completed = 0;
  let failed = 0;

  const overall = Date.now();

  // Run in batches of `concurrency`
  let remaining = opts.totalRequests;
  while (remaining > 0) {
    const batch = Math.min(remaining, opts.concurrency);
    remaining -= batch;

    const results = await Promise.all(
      Array.from({ length: batch }, () => fireSingle(config, timeoutMs)),
    );

    for (const r of results) {
      completed++;
      latencies.push(r.durationMs);
      const key = r.status === 0 ? 'error' : String(r.status);
      statusCodes[key] = (statusCodes[key] ?? 0) + 1;
      if (r.status === 0 || r.status >= 500) {
        failed++;
        if (r.error && errors.length < 10) errors.push(r.error);
      }
    }

    if (opts.thinkTimeMs && remaining > 0) {
      await new Promise((r) => setTimeout(r, opts.thinkTimeMs));
    }
  }

  const totalDuration = Date.now() - overall;
  latencies.sort((a, b) => a - b);
  const mean = latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;

  return {
    totalRequests: opts.totalRequests,
    completed,
    failed,
    durationMs: totalDuration,
    requestsPerSecond: Math.round((completed / totalDuration) * 1000 * 100) / 100,
    latency: {
      min: latencies[0] ?? 0,
      max: latencies[latencies.length - 1] ?? 0,
      mean: Math.round(mean),
      p50: percentile(latencies, 50),
      p90: percentile(latencies, 90),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
    },
    statusCodes,
    errors,
  };
}
