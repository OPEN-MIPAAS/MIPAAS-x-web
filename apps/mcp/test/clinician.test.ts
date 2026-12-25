/**
 * Protocol-level tests: a real MCP client talks to the server over an in-memory transport, and the
 * MIPAAS API is a recorded fake.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { ApiError, type Api } from '../src/clinician/api.ts';
import { buildServer, resetCatalogCache } from '../src/clinician/server.ts';

interface Call {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
}

function fakeApi(responses: Record<string, unknown>, calls: Call[]): Api {
  const answer = (method: Call['method'], path: string, body?: unknown) => {
    calls.push({ method, path, ...(body === undefined ? {} : { body }) });
    const key = `${method} ${path.split('?')[0] ?? ''}`;
    const value = responses[key];
    if (value instanceof ApiError) {
      return Promise.reject(value);
    }
    if (value === undefined) {
      return Promise.reject(new ApiError(`no fake for ${key}`, 404, 'NOT_FOUND'));
    }
    return Promise.resolve(value);
  };
  return {
    get: <T>(path: string) => answer('GET', path) as Promise<T>,
    post: <T>(path: string, body: unknown) => answer('POST', path, body) as Promise<T>,
  };
}


const CATALOG = {
  tools: [
    {
      key: 'news2',
      title: 'NEWS2 early warning score',
      description: 'National Early Warning Score 2.',
      kind: 'calculator',
      reads_patient_data: false,
      input_schema: {
        type: 'object',
        properties: { respiration_rate: { type: 'integer' }, spo2: { type: 'integer' } },
        required: ['respiration_rate', 'spo2'],
      },
    },
  ],
};

async function connect(api: Api): Promise<Client> {
  const server = await buildServer(api);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}


describe('MIPAAS MCP server', () => {
  beforeEach(() => {
    resetCatalogCache();
  });

  it('publishes the API catalogue and the doctor tools, all read-only', async () => {
    const client = await connect(fakeApi({ 'GET /doctor/tools': CATALOG }, []));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['consult_brief', 'draft_report', 'list_patients', 'news2', 'worklist']);
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
      assert.equal(tool.annotations.openWorldHint, false, tool.name);
    }
    const news2 = tools.find((t) => t.name === 'news2');
    assert.deepEqual(news2?.inputSchema.required, ['respiration_rate', 'spo2']);
  });

  it('runs a calculator through the API and returns structured content', async () => {
    const calls: Call[] = [];
    const client = await connect(
      fakeApi(
        {
          'GET /doctor/tools': CATALOG,
          'POST /doctor/tools/news2/run': { tool: 'news2', result: { score: 5, clinical_risk: 'medium' } },
        },
        calls,
      ),
    );
    const result = await client.callTool({ name: 'news2', arguments: { respiration_rate: 22, spo2: 93 } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { score: 5, clinical_risk: 'medium' });
    assert.deepEqual(calls.at(-1), {
      method: 'POST',
      path: '/doctor/tools/news2/run',
      body: { respiration_rate: 22, spo2: 93 },
    });
  });

  it('strips names from the patient list', async () => {
    const client = await connect(
      fakeApi(
        {
          'GET /doctor/tools': CATALOG,
          'GET /doctor/patients': {
            patients: [
              {
                id: 'link-1',
                status: 'active',
                scopes: ['vitals'],
                patient: { id: 'u1', name: 'Asha Rao', email: 'asha@example.org', age: 54, sex: 'female' },
                unread_messages: 2,
              },
            ],
          },
        },
        [],
      ),
    );
    const result = await client.callTool({ name: 'list_patients', arguments: {} });
    const text = JSON.stringify(result.structuredContent);
    assert.ok(!text.includes('Asha') && !text.includes('example.org'));
    assert.deepEqual(result.structuredContent, {
      patients: [
        {
          link_id: 'link-1',
          status: 'active',
          shares: ['vitals'],
          age: 54,
          sex: 'female',
          unread_messages: 2,
        },
      ],
    });
  });

  it('reports a refusal (no consent) as a tool error the assistant can read', async () => {
    const client = await connect(
      fakeApi(
        {
          'GET /doctor/tools': CATALOG,
          'POST /agents/consult_brief/runs': new ApiError(
            "This patient hasn't allowed AI processing of their record.",
            409,
            'consent_required',
          ),
        },
        [],
      ),
    );
    const result = await client.callTool({ name: 'consult_brief', arguments: { link_id: 'link-1' } });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /consent_required/u);
  });

  it('waits for an agent run to finish', async () => {
    let polls = 0;
    const api = fakeApi(
      {
        'GET /doctor/tools': CATALOG,
        'POST /agents/report_draft/runs': {
          run: { id: 'r1', status: 'queued', output: null, error: null, llm_used: false },
        },
      },
      [],
    );
    const polled: Api = {
      post: (path, body) => api.post(path, body),
      get: <T>(path: string) => {
        if (path === '/agents/runs/r1') {
          polls += 1;
          return Promise.resolve({
            run: {
              id: 'r1',
              status: polls < 2 ? 'running' : 'succeeded',
              output: { draft: 'Impression' },
              error: null,
              llm_used: false,
            },
          } as T);
        }
        return api.get<T>(path);
      },
    };
    const client = await connect(polled);
    const result = await client.callTool({ name: 'draft_report', arguments: { study_id: 's1' } });
    assert.deepEqual(result.structuredContent, {
      run_id: 'r1',
      language_model_used: false,
      output: { draft: 'Impression' },
    });
    assert.equal(polls, 2);
  });
});
