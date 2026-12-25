/**
 * The MIPAAS agents service (apps/agents/server.py) over HTTP, with its service key.
 *
 *   GET  /agents             the registry: each agent's key, description and input JSON Schema
 *   POST /agents/<key>/run   run one agent; answers { result }
 *   POST /upload             store an image for the image agents; answers with its upload_id
 *
 * The service names its own files by path (/xai/<id>/..., /voice/<id>/hi.wav); results come back with
 * those paths made absolute, so a client can fetch them.
 */
import { openAsBlob } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export class AgentsError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'AgentsError';
    this.status = status;
  }
}

export interface AgentInfo {
  key: string;
  description: string;
  /** JSON Schema of the agent's inputs (always an object schema). */
  inputs: Record<string, unknown>;
}

export interface AgentsService {
  readonly baseUrl: string;
  list(): Promise<AgentInfo[]>;
  run(key: string, inputs: Record<string, unknown>): Promise<unknown>;
  upload(path: unknown): Promise<unknown>;
}

export interface AgentsServiceOptions {
  baseUrl: string;
  serviceKey: string | null;
  fetchImpl?: typeof fetch;
}

/** The agents service's own default limit (UPLOAD_MAX_MB=100 in apps/agents/server.py). */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

const LIST_TIMEOUT_MS = 10_000;
const UPLOAD_TIMEOUT_MS = 120_000;
/** An X-ray report with the language-model review can take several minutes. */
const RUN_TIMEOUT_MS = 900_000;
const SERVED_FILE = /^\/(upload|xai|voice)\//u;

/**
 * Accept a file by its content, never by its name: PNG signature (PNG specification, section 5.2),
 * JPEG start-of-image marker, BMP "BM" with the reserved header words zero (BITMAPFILEHEADER),
 * TIFF byte-order header (TIFF 6.0, section 2), DICOM "DICM" after the 128-byte preamble
 * (DICOM PS3.10, section 7.1). This keeps the upload tool from sending arbitrary local files.
 */
export function looksLikeImage(head: Uint8Array): boolean {
  const starts = (...bytes: number[]): boolean => bytes.every((byte, i) => head[i] === byte);
  return (
    starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) ||
    starts(0xff, 0xd8, 0xff) ||
    (starts(0x42, 0x4d) && head.length >= 10 && head.subarray(6, 10).every((byte) => byte === 0)) ||
    starts(0x49, 0x49, 0x2a, 0x00) ||
    starts(0x4d, 0x4d, 0x00, 0x2a) ||
    (head.length >= 132 && String.fromCharCode(...head.subarray(128, 132)) === 'DICM')
  );
}


/** Make the service's file paths absolute URLs, anywhere in a result. */
export function absolute(value: unknown, baseUrl: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => absolute(item, baseUrl));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, absolute(item, baseUrl)]));
  }
  return typeof value === 'string' && SERVED_FILE.test(value) ? baseUrl + value : value;
}


function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') || path.startsWith('~\\')
    ? join(homedir(), path.slice(1))
    : path;
}


async function readHead(file: string, length: number): Promise<Uint8Array> {
  const handle = await open(file, 'r');
  try {
    const buffer = new Uint8Array(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}


function toAgentInfo(entry: unknown): AgentInfo | null {
  if (!isRecord(entry) || typeof entry.key !== 'string' || !entry.key) {
    return null;
  }
  const inputs = isRecord(entry.inputs) && entry.inputs.type === 'object' ? entry.inputs : { type: 'object' };
  return {
    key: entry.key,
    description: typeof entry.description === 'string' ? entry.description : '',
    inputs,
  };
}


function parseJson(text: string): unknown {
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}


export function createAgentsService(options: AgentsServiceOptions): AgentsService {
  const baseUrl = options.baseUrl.replace(/\/+$/u, '');
  const doFetch = options.fetchImpl ?? fetch;
  const keyHeader: Record<string, string> = options.serviceKey ? { 'x-agents-key': options.serviceKey } : {};

  async function request(
    method: 'GET' | 'POST',
    path: string,
    timeoutMs: number,
    body?: { json: unknown } | { form: FormData },
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        method,
        headers: body && 'json' in body ? { ...keyHeader, 'content-type': 'application/json' } : keyHeader,
        ...(body ? { body: 'json' in body ? JSON.stringify(body.json) : body.form } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new AgentsError(
        timedOut
          ? `the agents service at ${baseUrl} did not answer in ${Math.round(timeoutMs / 1000)} s`
          : `the agents service is not reachable at ${baseUrl}; start it with: python apps/agents/server.py`,
      );
    }
    const text = await response.text();
    const parsed = parseJson(text);
    if (!response.ok) {
      const message =
        isRecord(parsed) && typeof parsed.error === 'string' ? parsed.error : text.slice(0, 500);
      throw new AgentsError(`agents service ${response.status}: ${message}`, response.status);
    }
    return parsed;
  }

  return {
    baseUrl,

    async list() {
      const listing = await request('GET', '/agents', LIST_TIMEOUT_MS);
      const agents = isRecord(listing) && Array.isArray(listing.agents) ? listing.agents : [];
      return agents.map(toAgentInfo).filter((agent) => agent !== null);
    },

    async run(key, inputs) {
      const answer = await request('POST', `/agents/${encodeURIComponent(key)}/run`, RUN_TIMEOUT_MS, {
        json: inputs,
      });
      return isRecord(answer) ? answer.result : answer;
    },

    async upload(path) {
      if (typeof path !== 'string' || !path.trim()) {
        throw new AgentsError('path is required');
      }
      const file = resolve(expandHome(path.trim()));
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) {
        throw new AgentsError(`no file at ${file}`);
      }
      if (info.size > MAX_UPLOAD_BYTES) {
        throw new AgentsError(`${file} is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
      }
      if (!looksLikeImage(await readHead(file, 132))) {
        throw new AgentsError(`${file} is not a PNG, JPEG, BMP, TIFF or DICOM image`);
      }
      const form = new FormData();
      form.append('file', await openAsBlob(file), basename(file));
      return request('POST', '/upload', UPLOAD_TIMEOUT_MS, { form });
    },
  };
}
