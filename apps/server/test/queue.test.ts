/**
 * The Redis job queue when Redis is unreachable: adding a job must fail fast with a typed error the
 * callers handle (the study or run is marked failed), never wait for Redis to come back.
 * Port 9 is closed, so no Redis server is needed.
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { createProducerRedis, createQueueRedis } from '../src/infra/redis.ts';
import { QueueUnavailableError, RedisQueue } from '../src/jobs/queue.ts';

const silent = { warn: () => undefined, error: () => undefined };
const UNREACHABLE = 'redis://127.0.0.1:9';

describe('RedisQueue without Redis', () => {
  it('rejects an enqueue within its timeout with QueueUnavailableError', async () => {
    const producer = createProducerRedis(UNREACHABLE, silent);
    const blocking = createQueueRedis(UNREACHABLE, silent);
    const queue = new RedisQueue(producer, blocking, silent, { enqueueTimeoutMs: 300 });
    const started = performance.now();
    try {
      await assert.rejects(queue.enqueue('mail.deliver', { outboxId: 'outbox-1' }), QueueUnavailableError);
      assert.ok(performance.now() - started < 2_000, 'the request did not wait for Redis');
    } finally {
      producer.disconnect();
      blocking.disconnect();
    }
  });
});
