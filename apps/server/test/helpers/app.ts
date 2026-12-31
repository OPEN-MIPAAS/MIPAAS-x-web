/**
 * A complete API for tests: real PostgreSQL (PGlite, in-process), the real migrations, the
 * in-process job queue, and fake model and agents services that record what they were sent.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import pino from 'pino';
import { loadConfig } from '../../src/config/env.ts';
import { createContext, type AppContext } from '../../src/context.ts';
import type { Database, DatabaseHandle } from '../../src/db/client.ts';
import { migrate } from '../../src/db/migrate.ts';
import * as schema from '../../src/db/schema/index.ts';
import { createProcessors } from '../../src/jobs/processors.ts';
import { InlineQueue } from '../../src/jobs/queue.ts';
import type { AgentsClient } from '../../src/modules/agents/agents.client.ts';
import type { InferenceClient, InferenceResult } from '../../src/modules/imaging/inference.client.ts';
import { buildApp } from '../../src/server.ts';

export const ORIGIN = 'http://localhost:3000';
/** A 1x1 PNG, used as the model's preview and attention map. */
export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

export interface TestApp {
  app: FastifyInstance;
  ctx: AppContext;
  db: Database;
  queue: InlineQueue;
  inferenceCalls: string[];
  agentCalls: { key: string; body: { input: unknown; llm_allowed: boolean } }[];
  close(): Promise<void>;
}

export function inferenceResult(overrides: Partial<InferenceResult> = {}): InferenceResult {
  return {
    model_name: 'CheXpert ensemble (test)',
    model_version: 'v1.0.0-test',
    findings: [
      {
        name: 'Consolidation',
        probability: 0.62,
        threshold: 0.3,
        positive: true,
        description: 'Air spaces filled',
      },
      {
        name: 'Cardiomegaly',
        probability: 0.1,
        threshold: 0.4,
        positive: false,
        description: 'Enlarged heart',
      },
    ],
    primary_finding: 'Consolidation',
    severity: 'HIGH',
    clinical_summary: 'The model flagged: consolidation (high confidence).',
    recommended_actions: ['Review the image to confirm or dismiss each flagged finding.'],
    disclaimer: 'Decision support, not a diagnosis.',
    preview_png: `data:image/png;base64,${TINY_PNG.toString('base64')}`,
    heatmap_png: null,
    segmentation_mask_png: null,
    measurements: [],
    structured_assessment: null,
    ...overrides,
  };
}


export async function createTestApp(env: Record<string, string> = {}): Promise<TestApp> {
  const dataDir = await mkdtemp(join(tmpdir(), 'mipaas-test-'));
  const client = new PGlite();
  const db = drizzle(client, { schema }) as unknown as Database;
  const handle: DatabaseHandle = {
    db,
    exec: async (statements) => {
      await client.exec(statements);
    },
    query: async <T>(statement: string) => (await client.query<T>(statement)).rows,
    withConnection: (work) =>
      work(async (statements) => {
        await client.exec(statements);
      }),
    ping: () => Promise.resolve(1),
    close: () => client.close(),
  };
  await migrate(handle);

  const config = loadConfig({
    APP_ENV: 'test',
    MIPAAS_DATA_DIR: dataDir,
    ANALYSIS_WAIT_MS: '5000',
    AGENTS_URL: 'http://agents.test',
    ...env,
  });
  const log = pino({ level: 'silent' });
  const queue = new InlineQueue(log);
  const inferenceCalls: string[] = [];
  const agentCalls: TestApp['agentCalls'] = [];
  const inference: InferenceClient = {
    availability: () => Promise.resolve(new Map([['chest_xray', true]])),
    analyze: (analyzerId) => {
      inferenceCalls.push(analyzerId);
      return Promise.resolve(inferenceResult());
    },
  };
  const agents: AgentsClient = {
    configured: true,
    run: (key, body) => {
      agentCalls.push({ key, body });
      return Promise.resolve({
        draft: 'Impression: test.',
        _meta: { llm_used: body.llm_allowed, llm_model: body.llm_allowed ? 'test-model' : null, guard: null },
      });
    },
  };
  const ctx = createContext({ config, log, database: handle, redis: null, queue, inference, agents });
  queue.bind(createProcessors(ctx));
  const app = await buildApp(ctx);
  await app.ready();
  return {
    app,
    ctx,
    db,
    queue,
    inferenceCalls,
    agentCalls,
    async close() {
      await queue.drain();
      await app.close();
      await client.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}


// ---------------------------------------------------------------------------------- HTTP client

export interface Reply<T = Record<string, unknown>> {
  status: number;
  body: { success: boolean; data: T; error: { code: number; type: string; message: string } };
  headers: LightMyRequestResponse['headers'];
  raw: LightMyRequestResponse;
}

/** A browser-like client: keeps the session cookie and sends Origin on state-changing requests. */
export class Client {
  cookie = '';
  bearer = '';
  /** Source address for the request (rate limits are per address). */
  remoteAddress = '127.0.0.1';
  private readonly app: FastifyInstance;

  constructor(app: FastifyInstance) {
    this.app = app;
  }


  async request<T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    payload?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply<T>> {
    const response = await this.app.inject({
      method,
      url: `/api/v1${path}`,
      remoteAddress: this.remoteAddress,
      headers: {
        ...(method === 'GET' ? {} : { origin: ORIGIN, 'sec-fetch-site': 'same-origin' }),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(this.bearer ? { authorization: `Bearer ${this.bearer}` } : {}),
        ...(payload !== undefined && !(payload instanceof Buffer)
          ? { 'content-type': 'application/json' }
          : {}),
        ...headers,
      },
      ...(payload === undefined
        ? {}
        : { payload: payload instanceof Buffer ? payload : JSON.stringify(payload) }),
    });
    const setCookie = response.cookies.find((c) => c.name === 'mipaas_session');
    if (setCookie) {
      this.cookie = setCookie.value ? `mipaas_session=${setCookie.value}` : '';
    }
    let parsed: Reply<T>['body'];
    try {
      parsed = response.json();
    } catch {
      parsed = {
        success: response.statusCode < 400,
        data: {} as T,
        error: { code: response.statusCode, type: '', message: response.body },
      };
    }
    return { status: response.statusCode, body: parsed, headers: response.headers, raw: response };
  }


  get<T = Record<string, unknown>>(path: string, headers?: Record<string, string>) {
    return this.request<T>('GET', path, undefined, headers);
  }


  post<T = Record<string, unknown>>(path: string, payload: unknown = {}, headers?: Record<string, string>) {
    return this.request<T>('POST', path, payload, headers);
  }


  put<T = Record<string, unknown>>(path: string, payload: unknown = {}) {
    return this.request<T>('PUT', path, payload);
  }


  patch<T = Record<string, unknown>>(path: string, payload: unknown = {}) {
    return this.request<T>('PATCH', path, payload);
  }


  delete<T = Record<string, unknown>>(path: string, payload?: unknown) {
    return this.request<T>('DELETE', path, payload);
  }


  /** multipart/form-data with one file field named "file". */
  upload<T = Record<string, unknown>>(
    path: string,
    file: { name: string; blob: Buffer },
    fields: Record<string, string> = {},
  ) {
    const boundary = `----mipaas${Date.now()}`;
    const parts: Buffer[] = [];
    for (const [key, value] of Object.entries(fields)) {
      parts.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`),
      );
    }
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      file.blob,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    );
    return this.request<T>('POST', path, Buffer.concat(parts), {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    });
  }
}
