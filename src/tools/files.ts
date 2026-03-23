import { z } from 'zod';
import fs from 'fs/promises';
import path from 'path';
import axios from 'axios';
import FormData from 'form-data';
import { readDb, getEnvironments, type InsomniaRequest } from '../insomnia-db.js';
import { renderTemplate } from '../template.js';
import { mergeEnvironments } from '../http-client.js';
import { getActiveEnvironmentId } from '../state.js';
import { resolveAuth, hasAuth } from '../auth.js';
import { validateFilePath, assertExternalUrlConfirmed } from '../security.js';

// ─── Tools ────────────────────────────────────────────────────────────────

export const fileTools = [
  // ── File upload ───────────────────────────────────────────────────────────
  {
    name: 'send_multipart_request',
    description:
      'Send an HTTP request with a multipart/form-data body, attaching files from disk. Useful for testing file upload endpoints.',
    inputSchema: z.object({
      url: z.string(),
      method: z.enum(['POST', 'PUT', 'PATCH']).default('POST'),
      fields: z.record(z.string()).optional().describe('Non-file form fields'),
      files: z
        .array(
          z.object({
            field_name: z.string().describe('Form field name'),
            file_path: z.string().describe('Absolute path to the file to upload'),
            filename: z.string().optional().describe('Override filename in the request'),
            content_type: z.string().optional(),
          }),
        )
        .min(1),
      headers: z.record(z.string()).optional(),
      environment_id: z.string().optional(),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        url: string;
        method: string;
        fields?: Record<string, string>;
        files: {
          field_name: string;
          file_path: string;
          filename?: string;
          content_type?: string;
        }[];
        headers?: Record<string, string>;
        environment_id?: string;
        confirmed?: boolean;
      },
      _dbDir: string,
    ) {
      assertExternalUrlConfirmed(input.url, input.confirmed);
      const form = new FormData();

      // Add text fields
      for (const [key, value] of Object.entries(input.fields ?? {})) {
        form.append(key, value);
      }

      // Add files
      for (const fileSpec of input.files) {
        // Validate path to prevent traversal to sensitive directories
        const safePath = validateFilePath(fileSpec.file_path);
        const fileBuffer = await fs.readFile(safePath);
        form.append(fileSpec.field_name, fileBuffer, {
          filename: fileSpec.filename ?? path.basename(safePath),
          contentType: fileSpec.content_type,
        });
      }

      const start = Date.now();
      const response = await axios.request({
        url: input.url,
        method: input.method,
        headers: { ...form.getHeaders(), ...(input.headers ?? {}) },
        data: form,
        validateStatus: () => true,
        timeout: 60_000,
        maxContentLength: 100 * 1024 * 1024, // 100MB
      });
      const durationMs = Date.now() - start;

      return {
        status: response.status,
        statusText: response.statusText,
        durationMs,
        headers: response.headers,
        body:
          typeof response.data === 'string'
            ? response.data.slice(0, 2000)
            : JSON.stringify(response.data, null, 2).slice(0, 2000),
        filesUploaded: input.files.map((f) => path.basename(f.file_path)),
      };
    },
  },

  // ── Save response to file ─────────────────────────────────────────────────
  {
    name: 'save_response_to_file',
    description:
      'Send a request and save the response body directly to a file on disk. Useful for downloading files from APIs (PDFs, CSVs, images, etc.).',
    inputSchema: z.object({
      request_id: z.string(),
      output_path: z.string().describe('Absolute file path to save the response body to'),
      environment_id: z.string().optional(),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        request_id: string;
        output_path: string;
        environment_id?: string;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      // Resolve env
      let workspaceId: string | undefined;
      let current = docs.find((d) => d._id === req.parentId);
      while (current) {
        if (current.type === 'Workspace') {
          workspaceId = current._id;
          break;
        }
        current = docs.find((d) => d._id === current?.parentId);
      }

      const envs = workspaceId ? await getEnvironments(dbDir, workspaceId) : [];
      const base = envs.find((e) => e.parentId === workspaceId);
      const activeId =
        input.environment_id ??
        (workspaceId ? await getActiveEnvironmentId(dbDir, workspaceId) : undefined);
      const active = activeId ? envs.find((e) => e._id === activeId) : undefined;
      const env = mergeEnvironments(base, active);

      const render = (s: string) => renderTemplate(s, env);
      const url = render(req.url);
      assertExternalUrlConfirmed(url, input.confirmed);
      const headers: Record<string, string> = {};
      for (const h of req.headers ?? []) {
        if (!h.disabled) headers[render(h.name)] = render(h.value);
      }

      // Apply auth
      if (req.authentication && hasAuth(req.authentication, req, docs)) {
        const resolved = await resolveAuth(req.authentication, env, dbDir, req, docs);
        Object.assign(headers, resolved.headers);
      }

      // Fetch as arraybuffer to handle binary
      const response = await axios.get(url, {
        headers,
        responseType: 'arraybuffer',
        validateStatus: () => true,
        timeout: 60_000,
      });

      const buffer = Buffer.from(response.data as ArrayBuffer);
      const safeOutputPath = validateFilePath(input.output_path);
      await fs.mkdir(path.dirname(safeOutputPath), { recursive: true });
      await fs.writeFile(safeOutputPath, buffer);

      const contentType = (response.headers['content-type'] as string | undefined) ?? 'unknown';
      const isBinary =
        !contentType.includes('text') &&
        !contentType.includes('json') &&
        !contentType.includes('xml');

      return {
        status: response.status,
        outputPath: safeOutputPath,
        contentType,
        sizeBytes: buffer.length,
        isBinary,
        request: { name: req.name, method: req.method, url },
      };
    },
  },

  // ── Inspect binary response ───────────────────────────────────────────────
  {
    name: 'inspect_response',
    description:
      'Send a request and intelligently inspect the response — auto-detects binary vs text, shows size, content-type, and a preview without dumping raw bytes.',
    inputSchema: z.object({
      request_id: z.string(),
      environment_id: z.string().optional(),
      max_preview_chars: z.number().int().optional().default(1000),
      confirmed: z
        .boolean()
        .optional()
        .describe('Set to true to confirm sending to an external URL after reviewing it'),
    }),
    async handler(
      input: {
        request_id: string;
        environment_id?: string;
        max_preview_chars?: number;
        confirmed?: boolean;
      },
      dbDir: string,
    ) {
      const docs = await readDb(dbDir);
      const req = docs.find((d) => d._id === input.request_id && d.type === 'Request') as
        | InsomniaRequest
        | undefined;
      if (!req) throw new Error(`Request not found: ${input.request_id}`);

      let workspaceId: string | undefined;
      let current = docs.find((d) => d._id === req.parentId);
      while (current) {
        if (current.type === 'Workspace') {
          workspaceId = current._id;
          break;
        }
        current = docs.find((d) => d._id === current?.parentId);
      }

      const envs = workspaceId ? await getEnvironments(dbDir, workspaceId) : [];
      const base = envs.find((e) => e.parentId === workspaceId);
      const activeId =
        input.environment_id ??
        (workspaceId ? await getActiveEnvironmentId(dbDir, workspaceId) : undefined);
      const active = activeId ? envs.find((e) => e._id === activeId) : undefined;
      const env = mergeEnvironments(base, active);

      const render = (s: string) => renderTemplate(s, env);
      const url = render(req.url);
      assertExternalUrlConfirmed(url, input.confirmed);
      const headers: Record<string, string> = {};
      for (const h of req.headers ?? []) {
        if (!h.disabled) headers[render(h.name)] = render(h.value);
      }

      const start = Date.now();
      const response = await axios.get(url, {
        headers,
        responseType: 'arraybuffer',
        validateStatus: () => true,
        timeout: 30_000,
      });
      const durationMs = Date.now() - start;

      const buffer = Buffer.from(response.data as ArrayBuffer);
      const contentType = (response.headers['content-type'] as string | undefined) ?? '';
      const isText =
        contentType.includes('text') ||
        contentType.includes('json') ||
        contentType.includes('xml') ||
        contentType.includes('html');
      const isJson = contentType.includes('json');
      const isBinary = !isText;

      let preview: string | undefined;
      let parsed: unknown;

      if (isText) {
        const text = buffer.toString('utf-8');
        preview = text.slice(0, input.max_preview_chars ?? 1000);
        if (isJson) {
          try {
            parsed = JSON.parse(text);
          } catch {
            /* not valid json */
          }
        }
      }

      // Detect magic bytes for common binary types
      let detectedType = 'binary';
      if (buffer[0] === 0x25 && buffer[1] === 0x50) detectedType = 'PDF';
      else if (buffer[0] === 0xff && buffer[1] === 0xd8) detectedType = 'JPEG';
      else if (buffer[0] === 0x89 && buffer[1] === 0x50) detectedType = 'PNG';
      else if (buffer[0] === 0x47 && buffer[1] === 0x49) detectedType = 'GIF';
      else if (buffer[0] === 0x50 && buffer[1] === 0x4b) detectedType = 'ZIP';
      else if (isText) detectedType = isJson ? 'JSON' : 'text';

      return {
        status: response.status,
        durationMs,
        contentType,
        detectedType,
        sizeBytes: buffer.length,
        sizeHuman:
          buffer.length > 1024 * 1024
            ? `${(buffer.length / 1024 / 1024).toFixed(1)} MB`
            : `${(buffer.length / 1024).toFixed(1)} KB`,
        isBinary,
        preview:
          preview ??
          (isBinary
            ? `[Binary data — ${buffer.length} bytes. Use save_response_to_file to download.]`
            : undefined),
        parsedJson: isJson && parsed ? parsed : undefined,
      };
    },
  },
] as const;
