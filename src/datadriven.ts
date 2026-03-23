/**
 * Data-driven testing: run a request once per row of CSV or JSON data,
 * substituting row values as {{ variables }}.
 */

import { sendInsomniaRequest } from './http-client.js';
import type { InsomniaRequest, InsomniaDocument } from './insomnia-db.js';

// ─── CSV parser (no deps) ──────────────────────────────────────────────────

export function parseCSV(raw: string): Record<string, string>[] {
  const lines = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().split('\n');
  if (lines.length < 2) return [];

  const parseRow = (line: string): string[] => {
    const cells: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === '"' && !inQuotes) {
        inQuotes = true;
        continue;
      }
      if (ch === '"' && inQuotes) {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else inQuotes = false;
        continue;
      }
      if (ch === ',' && !inQuotes) {
        cells.push(current);
        current = '';
        continue;
      }
      current += ch;
    }
    cells.push(current);
    return cells;
  };

  const headers = parseRow(lines[0]!).map((h) => h.trim());
  const rows: Record<string, string>[] = [];

  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const cells = parseRow(line);
    const row: Record<string, string> = {};
    for (let i = 0; i < headers.length; i++) {
      row[headers[i]!] = cells[i] ?? '';
    }
    rows.push(row);
  }
  return rows;
}

// ─── JSON row extractor ────────────────────────────────────────────────────

export function parseJSONRows(raw: string): Record<string, unknown>[] {
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed === 'object' && parsed !== null) {
    // Maybe { rows: [...] } or { data: [...] }
    for (const key of ['rows', 'data', 'items', 'records']) {
      if (Array.isArray((parsed as Record<string, unknown>)[key])) {
        return (parsed as Record<string, unknown>)[key] as Record<string, unknown>[];
      }
    }
    return [parsed];
  }
  throw new Error('JSON data must be an array or an object with a rows/data/items key');
}

// ─── Runner ────────────────────────────────────────────────────────────────

export interface DataDrivenResult {
  row: Record<string, unknown>;
  rowIndex: number;
  status: number;
  durationMs: number;
  passed: boolean;
  body: string;
  error?: string;
  assertions?: { assertion: string; passed: boolean; actual?: unknown }[];
}

export interface DataDrivenOptions {
  /** Base env (from Insomnia environment) */
  baseEnv: Record<string, unknown>;
  /** Stop after first failure */
  stopOnFailure?: boolean;
  /** Expected HTTP status for pass/fail */
  expectedStatus?: number;
  /** Max rows to process */
  limit?: number;
  /** User confirmation for external URLs */
  confirmed?: boolean;
}

export async function runDataDriven(
  request: InsomniaRequest,
  rows: Record<string, unknown>[],
  opts: DataDrivenOptions,
  dbDir: string,
  allDocs: InsomniaDocument[],
): Promise<DataDrivenResult[]> {
  const limit = opts.limit ?? rows.length;
  const results: DataDrivenResult[] = [];

  for (let i = 0; i < Math.min(rows.length, limit); i++) {
    const row = rows[i]!;

    // Merge row values into env — row values override base env
    const env: Record<string, unknown> = { ...opts.baseEnv, ...row };

    try {
      const result = await sendInsomniaRequest(request, env, dbDir, allDocs, opts.confirmed);
      const expectedStatus = opts.expectedStatus ?? 200;
      const passed =
        result.status >= 200 &&
        result.status < 300 &&
        (opts.expectedStatus === undefined || result.status === expectedStatus);

      results.push({
        row,
        rowIndex: i + 1,
        status: result.status,
        durationMs: result.durationMs,
        passed,
        body: result.body.slice(0, 500),
      });

      if (!passed && opts.stopOnFailure) break;
    } catch (err) {
      results.push({
        row,
        rowIndex: i + 1,
        status: 0,
        durationMs: 0,
        passed: false,
        body: '',
        error: err instanceof Error ? err.message : String(err),
      });
      if (opts.stopOnFailure) break;
    }
  }

  return results;
}
