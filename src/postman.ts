/**
 * Postman Collection v2.1 ↔ Insomnia conversion
 */

import type {
  InsomniaRequest,
  InsomniaRequestGroup,
  InsomniaWorkspace,
  InsomniaHeader,
} from './insomnia-db.js';
import { generateId, now } from './insomnia-db.js';

// ─── Postman types (minimal) ───────────────────────────────────────────────

interface PMHeader {
  key: string;
  value: string;
  disabled?: boolean;
}
interface PMUrlQuery {
  key: string;
  value: string;
  disabled?: boolean;
}
interface PMUrl {
  raw?: string;
  host?: string[];
  path?: string[];
  query?: PMUrlQuery[];
  protocol?: string;
}
interface PMBody {
  mode?: 'raw' | 'urlencoded' | 'formdata' | 'file' | 'graphql';
  raw?: string;
  options?: { raw?: { language?: string } };
  urlencoded?: { key: string; value: string; disabled?: boolean }[];
  formdata?: { key: string; value: string; disabled?: boolean }[];
}
interface PMAuth {
  type: string;
  bearer?: { key: string; value: string }[];
  basic?: { key: string; value: string }[];
  apikey?: { key: string; value: string }[];
  oauth2?: { key: string; value: string }[];
}
interface PMRequest {
  method?: string;
  header?: PMHeader[];
  url?: PMUrl | string;
  body?: PMBody;
  auth?: PMAuth;
  description?: string;
}
interface PMItem {
  name: string;
  item?: PMItem[]; // folder
  request?: PMRequest; // leaf
  description?: string;
}
interface PMVariable {
  key: string;
  value: string;
}
interface PostmanCollection {
  info?: { name?: string; description?: string };
  item?: PMItem[];
  variable?: PMVariable[];
}

// ─── Import ────────────────────────────────────────────────────────────────

export interface PostmanImportResult {
  workspace: InsomniaWorkspace;
  folders: InsomniaRequestGroup[];
  requests: InsomniaRequest[];
  envData: Record<string, string>;
}

function pmUrlToString(url: PMUrl | string | undefined): string {
  if (!url) return '';
  if (typeof url === 'string') return url;
  if (url.raw) return url.raw;
  const proto = url.protocol ?? 'https';
  const host = (url.host ?? []).join('.');
  const path = (url.path ?? []).join('/');
  const query = (url.query ?? [])
    .filter((q) => !q.disabled)
    .map((q) => `${q.key}=${q.value}`)
    .join('&');
  return `${proto}://${host}/${path}${query ? '?' + query : ''}`;
}

function pmAuthToInsomnia(auth?: PMAuth): Record<string, unknown> {
  if (!auth) return {};
  const get = (arr: { key: string; value: string }[] | undefined, key: string) =>
    arr?.find((i) => i.key === key)?.value ?? '';

  if (auth.type === 'bearer') {
    return { type: 'bearer', token: get(auth.bearer, 'token') };
  }
  if (auth.type === 'basic') {
    return {
      type: 'basic',
      username: get(auth.basic, 'username'),
      password: get(auth.basic, 'password'),
    };
  }
  if (auth.type === 'apikey') {
    return {
      type: 'apikey',
      key: get(auth.apikey, 'key'),
      value: get(auth.apikey, 'value'),
      addTo: get(auth.apikey, 'in') === 'query' ? 'queryParams' : 'header',
    };
  }
  if (auth.type === 'oauth2') {
    return {
      type: 'oauth2',
      accessTokenUrl: get(auth.oauth2, 'accessTokenUrl'),
      clientId: get(auth.oauth2, 'clientId'),
      clientSecret: get(auth.oauth2, 'clientSecret'),
      scope: get(auth.oauth2, 'scope'),
    };
  }
  return {};
}

function pmBodyToInsomnia(body?: PMBody): { mimeType?: string; text?: string } {
  if (!body) return {};
  if (body.mode === 'raw') {
    const lang = body.options?.raw?.language ?? 'json';
    const mimeMap: Record<string, string> = {
      json: 'application/json',
      xml: 'application/xml',
      html: 'text/html',
      text: 'text/plain',
      javascript: 'application/javascript',
    };
    return { mimeType: mimeMap[lang] ?? 'text/plain', text: body.raw ?? '' };
  }
  if (body.mode === 'urlencoded') {
    const text = (body.urlencoded ?? [])
      .filter((f) => !f.disabled)
      .map((f) => `${encodeURIComponent(f.key)}=${encodeURIComponent(f.value)}`)
      .join('&');
    return { mimeType: 'application/x-www-form-urlencoded', text };
  }
  return {};
}

function convertPMItems(
  items: PMItem[],
  parentId: string,
  folders: InsomniaRequestGroup[],
  requests: InsomniaRequest[],
): void {
  for (const item of items) {
    if (item.item) {
      // It's a folder
      const folder: InsomniaRequestGroup = {
        _id: generateId('fld'),
        type: 'RequestGroup',
        parentId,
        name: item.name,
        description: item.description ?? '',
        environment: {},
        modified: now(),
        created: now(),
      };
      folders.push(folder);
      convertPMItems(item.item, folder._id, folders, requests);
    } else if (item.request) {
      const pmReq = item.request;
      const urlStr = pmUrlToString(pmReq.url);
      const urlObj = typeof pmReq.url === 'object' ? pmReq.url : undefined;

      const headers: InsomniaHeader[] = (pmReq.header ?? []).map((h) => ({
        name: h.key,
        value: h.value,
        disabled: h.disabled,
      }));

      const parameters = (urlObj?.query ?? [])
        .filter((q) => !q.disabled)
        .map((q) => ({ name: q.key, value: q.value }));

      const body = pmBodyToInsomnia(pmReq.body);
      const authentication = pmAuthToInsomnia(pmReq.auth);

      const req: InsomniaRequest = {
        _id: generateId('req'),
        type: 'Request',
        parentId,
        name: item.name,
        method: (pmReq.method ?? 'GET').toUpperCase(),
        url: urlStr,
        description: typeof pmReq.description === 'string' ? pmReq.description : '',
        headers,
        parameters,
        body,
        authentication,
        settingFollowRedirects: 'global',
        settingStoreCookies: true,
        settingSendCookies: true,
        settingRebuildPath: true,
        modified: now(),
        created: now(),
      };
      requests.push(req);
    }
  }
}

export function importPostman(raw: string): PostmanImportResult {
  const col: PostmanCollection = JSON.parse(raw);
  const name = col.info?.name ?? 'Imported Postman Collection';

  const workspace: InsomniaWorkspace = {
    _id: generateId('wrk'),
    type: 'Workspace',
    parentId: null,
    name,
    description: col.info?.description ?? 'Imported from Postman',
    scope: 'collection',
    modified: now(),
    created: now(),
  };

  const folders: InsomniaRequestGroup[] = [];
  const requests: InsomniaRequest[] = [];

  convertPMItems(col.item ?? [], workspace._id, folders, requests);

  // Collect collection-level variables as env data
  const envData: Record<string, string> = {};
  for (const v of col.variable ?? []) {
    envData[v.key] = v.value;
  }

  return { workspace, folders, requests, envData };
}

// ─── Export ────────────────────────────────────────────────────────────────

function insomniaAuthToPM(auth: Record<string, unknown>): PMAuth | undefined {
  const type = auth['type'] as string | undefined;
  if (!type || type === 'none') return undefined;

  if (type === 'bearer') {
    return { type: 'bearer', bearer: [{ key: 'token', value: String(auth['token'] ?? '') }] };
  }
  if (type === 'basic') {
    return {
      type: 'basic',
      basic: [
        { key: 'username', value: String(auth['username'] ?? '') },
        { key: 'password', value: String(auth['password'] ?? '') },
      ],
    };
  }
  if (type === 'apikey') {
    return {
      type: 'apikey',
      apikey: [
        { key: 'key', value: String(auth['key'] ?? 'X-API-Key') },
        { key: 'value', value: String(auth['value'] ?? '') },
        { key: 'in', value: auth['addTo'] === 'queryParams' ? 'query' : 'header' },
      ],
    };
  }
  return { type };
}

function buildPMItems(
  parentId: string,
  allRequests: InsomniaRequest[],
  allFolders: InsomniaRequestGroup[],
): PMItem[] {
  const items: PMItem[] = [];

  // Direct-child folders
  for (const folder of allFolders.filter((f) => f.parentId === parentId)) {
    items.push({
      name: folder.name,
      description: folder.description,
      item: buildPMItems(folder._id, allRequests, allFolders),
    });
  }

  // Direct-child requests
  for (const req of allRequests.filter((r) => r.parentId === parentId)) {
    const _urlParts = req.url.split('?');
    const query: PMUrlQuery[] = (req.parameters ?? []).map((p) => ({
      key: p.name,
      value: p.value,
      disabled: p.disabled,
    }));

    const pmReq: PMRequest = {
      method: req.method,
      header: (req.headers ?? []).map((h) => ({
        key: h.name,
        value: h.value,
        disabled: h.disabled,
      })),
      url: { raw: req.url, query },
      description: req.description,
    };

    if (req.body?.text) {
      const lang = req.body.mimeType?.includes('json') ? 'json' : 'text';
      pmReq.body = {
        mode: 'raw',
        raw: req.body.text,
        options: { raw: { language: lang } },
      };
    }

    const pmAuth = insomniaAuthToPM(req.authentication ?? {});
    if (pmAuth) pmReq.auth = pmAuth;

    items.push({ name: req.name, request: pmReq });
  }

  return items;
}

export function exportToPostman(
  workspace: InsomniaWorkspace,
  requests: InsomniaRequest[],
  folders: InsomniaRequestGroup[],
): string {
  const col: PostmanCollection = {
    info: {
      name: workspace.name,
      description: workspace.description,
    },
    item: buildPMItems(workspace._id, requests, folders),
    variable: [],
  };

  return JSON.stringify(col, null, 2);
}
