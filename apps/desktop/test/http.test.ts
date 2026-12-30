import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkedFetch, fetchJson, CommandError } from '../src/http.ts';

test('HTTP errors preserve server codes and map protected 401 to session expiry', async (t) => {
  for (const status of [401, 403, 422, 500]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json(
      { error: { code: 'BACKEND_ERROR', message: 'A request failed' } }, { status },
    ));
    await assert.rejects(fetchJson('http://localhost'), (error: unknown) =>
      error instanceof CommandError &&
      error.code === (status === 401 ? 'SESSION_EXPIRED' : 'BACKEND_ERROR') &&
      error.message === 'A request failed');
    mock.mock.restore();
  }
});

test('login errors preserve invalid credentials and MFA codes', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(
    { error: { code: 'INVALID', message: 'Invalid credentials' } }, { status: 401 },
  ));
  await assert.rejects(fetchJson('http://localhost', {}, true), { code: 'INVALID' });
});

test('non-JSON errors and malformed successful JSON are handled', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('Bad gateway', { status: 502 }));
  await assert.rejects(checkedFetch('http://localhost'), { code: 'HTTP_502' });
  mock.mock.mockImplementation(async () => new Response('not json'));
  await assert.rejects(fetchJson('http://localhost'), { code: 'SERVER' });
});

test('success supports JSON, binary and no-content responses', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { id: 1 } }));
  assert.deepEqual(await fetchJson('http://localhost'), { data: { id: 1 } });
  mock.mock.mockImplementation(async () => new Response(new Uint8Array([1, 2])));
  assert.deepEqual(new Uint8Array(await (await checkedFetch('http://localhost')).arrayBuffer()), new Uint8Array([1, 2]));
  mock.mock.mockImplementation(async () => new Response(null, { status: 204 }));
  assert.equal((await checkedFetch('http://localhost')).status, 204);
});
