/**
 * The agents toolset: a real MCP client over an in-memory transport, and a real HTTP server standing
 * in for the agents service (so the service client, its multipart upload and its errors are exercised).
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { buildAgentsServer } from '../src/agents/server.ts';
import { createAgentsService, looksLikeImage } from '../src/agents/service.ts';

const KEY = 'test-service-key';
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

interface Seen {
  method: string;
  url: string;
  key: string | undefined;
  contentType: string | undefined;
  body: Buffer;
}

let registry: { key: string; description: string; inputs: Record<string, unknown> }[] = [];
let failNext: { status: number; error: string } | null = null;
const seen: Seen[] = [];
let http: HttpServer;
let baseUrl = '';
let folder = '';

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}


function answer(url: string): { status: number; body: unknown } {
  if (failNext) {
    const { status, error } = failNext;
    failNext = null;
    return { status, body: { error } };
  }
  if (url === '/agents') {
    return { status: 200, body: { agents: registry } };
  }
  if (url === '/upload') {
    return { status: 200, body: { upload_id: 'u1', quality: { ok: true } } };
  }
  const run = /^\/agents\/([^/]+)\/run$/u.exec(url);
  if (run && registry.some((agent) => agent.key === decodeURIComponent(run[1] ?? ''))) {
    return {
      status: 200,
      body: { result: { upload_id: 'u1', gradcam: [{ name: 'Edema', overlay: '/xai/u1/image/Edema.png' }] } },
    };
  }
  return { status: 404, body: { error: 'Not found.' } };
}


async function connect(): Promise<Client> {
  const server = buildAgentsServer(createAgentsService({ baseUrl, serviceKey: KEY }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}


function text(result: Awaited<ReturnType<Client['callTool']>>): string {
  const first = (result.content as { type: string; text?: string }[])[0];
  return first?.text ?? '';
}


describe('MIPAAS MCP agents toolset', () => {
  before(async () => {
    http = createServer((req, res) => {
      void readBody(req).then((body) => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          key: req.headers['x-agents-key'] as string | undefined,
          contentType: req.headers['content-type'],
          body,
        });
        const { status, body: payload } = answer(req.url ?? '');
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
      });
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    baseUrl = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
    folder = await mkdtemp(join(tmpdir(), 'mipaas-mcp-'));
  });

  after(async () => {
    http.close();
    await rm(folder, { recursive: true, force: true });
  });

  beforeEach(() => {
    registry = [
      {
        key: 'xai_cxr_report',
        description: 'Chest X-ray report.',
        inputs: { type: 'object', properties: { upload_id: { type: 'string' } }, required: ['upload_id'] },
      },
    ];
    failNext = null;
    seen.length = 0;
  });

  it('lists upload_image and every registered agent, read live from the registry', async () => {
    const client = await connect();
    const first = await client.listTools();
    assert.deepEqual(
      first.tools.map((t) => t.name),
      ['upload_image', 'xai_cxr_report'],
    );
    assert.deepEqual(first.tools[1]?.inputSchema.required, ['upload_id']);
    assert.equal(seen[0]?.key, KEY);

    registry.push({ key: 'voice_translate', description: 'Translate and speak.', inputs: {} });
    const second = await client.listTools();
    assert.deepEqual(
      second.tools.map((t) => t.name),
      ['upload_image', 'xai_cxr_report', 'voice_translate'],
    );
    // An agent without an object schema still gets a valid MCP input schema.
    assert.equal(second.tools[2]?.inputSchema.type, 'object');
  });

  it('runs an agent and returns its result with absolute file URLs', async () => {
    const client = await connect();
    const result = await client.callTool({ name: 'xai_cxr_report', arguments: { upload_id: 'u1' } });
    assert.notEqual(result.isError, true);
    const data = JSON.parse(text(result)) as { gradcam: { overlay: string }[] };
    assert.equal(data.gradcam[0]?.overlay, `${baseUrl}/xai/u1/image/Edema.png`);
    const run = seen.find((s) => s.url === '/agents/xai_cxr_report/run');
    assert.equal(run?.method, 'POST');
    assert.deepEqual(JSON.parse(run.body.toString('utf8')), { upload_id: 'u1' });
  });

  it('answers an unknown agent with a protocol error, and a failing agent with a tool error', async () => {
    const client = await connect();
    await assert.rejects(client.callTool({ name: 'no_such_agent', arguments: {} }), (error: unknown) => {
      assert.equal((error as { code?: number }).code, -32602);
      return true;
    });

    failNext = { status: 500, error: 'model not loaded' };
    const failed = await client.callTool({ name: 'xai_cxr_report', arguments: { upload_id: 'u1' } });
    assert.equal(failed.isError, true);
    assert.match(text(failed), /agents service 500: model not loaded/u);
  });

  it('reports a service that is down as a protocol error on tools/list', async () => {
    const server = buildAgentsServer(
      createAgentsService({ baseUrl: 'http://127.0.0.1:9', serviceKey: null }),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(clientTransport);
    await assert.rejects(client.listTools(), /not reachable/u);
  });

  it('uploads an image file as multipart, and refuses files that are not images', async () => {
    const client = await connect();
    const image = join(folder, 'chest.png');
    await writeFile(image, Buffer.from([...PNG_HEAD, 0, 0, 0, 13]));
    const uploaded = await client.callTool({ name: 'upload_image', arguments: { path: image } });
    assert.notEqual(uploaded.isError, true);
    assert.equal((JSON.parse(text(uploaded)) as { upload_id: string }).upload_id, 'u1');
    const upload = seen.find((s) => s.url === '/upload');
    assert.match(upload?.contentType ?? '', /^multipart\/form-data; boundary=/u);
    assert.match(upload?.body.toString('latin1') ?? '', /filename="chest\.png"/u);

    seen.length = 0;
    const secret = join(folder, 'notes.txt');
    await writeFile(secret, 'not an image');
    const refused = await client.callTool({ name: 'upload_image', arguments: { path: secret } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /not a PNG, JPEG, BMP, TIFF or DICOM image/u);
    const missing = await client.callTool({
      name: 'upload_image',
      arguments: { path: join(folder, 'none.png') },
    });
    assert.match(text(missing), /no file at/u);
    assert.equal(seen.length, 0, 'nothing was sent to the agents service');
  });

  it('recognises images by content', () => {
    const dicom = new Uint8Array(132);
    dicom.set([0x44, 0x49, 0x43, 0x4d], 128);
    assert.equal(looksLikeImage(Uint8Array.from(PNG_HEAD)), true);
    assert.equal(looksLikeImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), true);
    assert.equal(looksLikeImage(Uint8Array.from([0x42, 0x4d, 1, 2, 3, 4, 0, 0, 0, 0])), true);
    assert.equal(looksLikeImage(Uint8Array.from([0x49, 0x49, 0x2a, 0x00])), true);
    assert.equal(looksLikeImage(Uint8Array.from([0x4d, 0x4d, 0x00, 0x2a])), true);
    assert.equal(looksLikeImage(dicom), true);
    assert.equal(looksLikeImage(new TextEncoder().encode('BM, but a text file')), false);
    assert.equal(looksLikeImage(new TextEncoder().encode('-----BEGIN PRIVATE KEY-----')), false);
  });
});
