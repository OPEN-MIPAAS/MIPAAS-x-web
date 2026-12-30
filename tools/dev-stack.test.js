import assert from 'node:assert/strict';
import { test } from 'node:test';
import { config } from './dev-stack.js';

test('overridden API port is propagated to each dependent service', () => {
  const before = process.env.PORT;
  try {
    process.env.PORT = '9180';
    const settings = config();
    for (const key of ['API_ORIGIN', 'MIPAAS_API_URL', 'MIPAAS_BACKEND_URL', 'VITE_MIPAAS_SERVER_URL']) {
      assert.equal(settings.webEnv[key], 'http://127.0.0.1:9180');
    }
    assert.equal(settings.apiEnv.PORT, '9180');
    assert.equal(settings.agentEnv.MIPAAS_BACKEND_URL, 'http://127.0.0.1:9180');
  } finally {
    if (before === undefined) {
      delete process.env.PORT;
    } else {
      process.env.PORT = before;
    }
  }
});

test('rejects remote database and unexpected app environment', () => {
  const original = { ...process.env };
  try {
    process.env.DATABASE_URL = 'postgresql://example.org/db';
    assert.throws(config, /local development/);
    delete process.env.DATABASE_URL;
    process.env.APP_ENV = 'production';
    assert.throws(config, /APP_ENV=development/);
  } finally {
    for (const key of ['DATABASE_URL', 'APP_ENV']) {
      if (original[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original[key];
      }
    }
  }
});
