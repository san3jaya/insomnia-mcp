/**
 * HAR (HTTP Archive) import — browser DevTools → Insomnia requests
 * Spec: http://www.softwareishard.com/blog/har-12-spec/
 */

import type { InsomniaRequest, InsomniaRequestGroup, InsomniaWorkspace } from './insomnia-db.js';
import { generateId, now } from './insomnia-db.js';

interface HARNameValue {
  name: string;
  value: string;
}
interface HARPostData {
  mimeType?: string;
  text?: string;
  params?: HARNameValue[];
}
interface HARRequest {
  method: string;
  url: string;
  headers?: HARNameValue[];
  queryString?: HARNameValue[];
  postData?: HARPostData;
}
interface HAREntry {
  startedDateTime?: string;
  request: HARRequest;
  response?: { status?: number };
  _initiator?: { url?: string };
  pageref?: string;
}
interface HARPage {
  id?: string;
  title?: string;
}
interface HAR {
  log: { pages?: HARPage[]; entries: HAREntry[] };
}

// ─── Import ────────────────────────────────────────────────────────────────

export interface HARImportResult {
  workspace: InsomniaWorkspace;
  folders: InsomniaRequestGroup[];
  requests: InsomniaRequest[];
}

function sanitiseName(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.split('/').filter(Boolean).slice(-2).join('/');
    return path || u.hostname;
  } catch {
    return url.slice(0, 60);
  }
}

export function importHAR(
  raw: string,
  options?: {
    filterStatus?: number[]; // only import entries with these response statuses
    filterHosts?: string[]; // only import entries from these hosts
    deduplicateUrls?: boolean; // skip entries with same method+url
    groupByHost?: boolean; // create a folder per hostname
  },
): HARImportResult {
  const har: HAR = JSON.parse(raw);
  const entries = har.log.entries ?? [];

  const workspaceName = har.log.pages?.[0]?.title ?? 'HAR Import';
  const workspace: InsomniaWorkspace = {
    _id: generateId('wrk'),
    type: 'Workspace',
    parentId: null,
    name: workspaceName,
    description: `Imported from HAR — ${entries.length} entries`,
    scope: 'collection',
    modified: now(),
    created: now(),
  };

  const folders: InsomniaRequestGroup[] = [];
  const requests: InsomniaRequest[] = [];
  const seenKeys = new Set<string>();
  const hostFolders = new Map<string, InsomniaRequestGroup>();

  // SKIP_EXTENSIONS: common static asset types to skip
  const SKIP_EXT = /\.(css|js|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot|map)(\?.*)?$/i;

  for (const entry of entries) {
    const req = entry.request;
    if (!req?.url || !req.method) continue;

    // Filter by status
    if (options?.filterStatus?.length) {
      const status = entry.response?.status ?? 0;
      if (!options.filterStatus.includes(status)) continue;
    }

    // Skip static assets
    if (SKIP_EXT.test(req.url)) continue;

    // Filter by host
    let hostname: string;
    try {
      hostname = new URL(req.url).hostname;
    } catch {
      continue;
    }
    if (options?.filterHosts?.length && !options.filterHosts.includes(hostname)) continue;

    // Deduplicate
    const dedupeKey = `${req.method}:${req.url.split('?')[0]}`;
    if (options?.deduplicateUrls && seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    // Get or create host folder
    let parentId = workspace._id;
    if (options?.groupByHost !== false) {
      if (!hostFolders.has(hostname)) {
        const folder: InsomniaRequestGroup = {
          _id: generateId('fld'),
          type: 'RequestGroup',
          parentId: workspace._id,
          name: hostname,
          description: '',
          environment: {},
          modified: now(),
          created: now(),
        };
        hostFolders.set(hostname, folder);
        folders.push(folder);
      }
      parentId = hostFolders.get(hostname)!._id;
    }

    // Headers — skip browser-internal headers
    const SKIP_HEADERS = new Set([
      'host',
      'connection',
      'content-length',
      'transfer-encoding',
      'sec-fetch-dest',
      'sec-fetch-mode',
      'sec-fetch-site',
      'sec-ch-ua',
      'sec-ch-ua-mobile',
      'sec-ch-ua-platform',
    ]);
    const headers = (req.headers ?? [])
      .filter((h) => !SKIP_HEADERS.has(h.name.toLowerCase()))
      .map((h) => ({ name: h.name, value: h.value }));

    const parameters = (req.queryString ?? []).map((q) => ({ name: q.name, value: q.value }));

    let body: { mimeType?: string; text?: string } = {};
    if (req.postData) {
      if (req.postData.text) {
        body = { mimeType: req.postData.mimeType, text: req.postData.text };
      } else if (req.postData.params?.length) {
        body = {
          mimeType: 'application/x-www-form-urlencoded',
          text: req.postData.params
            .map((p) => `${encodeURIComponent(p.name)}=${encodeURIComponent(p.value)}`)
            .join('&'),
        };
      }
    }

    const insomniaReq: InsomniaRequest = {
      _id: generateId('req'),
      type: 'Request',
      parentId,
      name: sanitiseName(req.url),
      method: req.method.toUpperCase(),
      url: req.url,
      description: entry.startedDateTime ? `Captured at ${entry.startedDateTime}` : '',
      headers,
      parameters,
      body,
      authentication: {},
      settingFollowRedirects: 'global',
      settingStoreCookies: true,
      settingSendCookies: true,
      settingRebuildPath: true,
      modified: now(),
      created: now(),
    };

    requests.push(insomniaReq);
  }

  return { workspace, folders, requests };
}
