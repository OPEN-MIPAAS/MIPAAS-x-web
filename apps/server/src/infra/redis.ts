/**
 * Redis connections, each with the failure behaviour its callers need:
 *   - `createFastRedis` for request-path work (rate limits, record events): commands fail fast
 *     when Redis is unreachable, so a Redis outage degrades features instead of hanging requests;
 *   - `createProducerRedis` for adding jobs (BullMQ Queue): fails fast too, so a request that
 *     queues work answers instead of waiting for Redis to come back (BullMQ, "Going to
 *     production": disable the offline queue for Queue instances, keep it for Workers);
 *   - `createQueueRedis` for BullMQ Workers and QueueEvents, which wait out an outage and require
 *     `maxRetriesPerRequest: null`.
 */
import { Redis } from 'ioredis';

interface Log {
  warn(obj: object, msg: string): void;
}

export function createFastRedis(url: string, log: Log): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 1,
    commandTimeout: 1_000,
    connectTimeout: 2_000,
    enableOfflineQueue: false,
  });
  redis.on('error', (error: Error) => {
    log.warn({ err: error }, 'redis_error');
  });
  return redis;
}


export function createProducerRedis(url: string, log: Log): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: 1, connectTimeout: 5_000, enableOfflineQueue: false });
  redis.on('error', (error: Error) => {
    log.warn({ err: error }, 'redis_producer_error');
  });
  return redis;
}


export function createQueueRedis(url: string, log: Log): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: null, connectTimeout: 5_000 });
  redis.on('error', (error: Error) => {
    log.warn({ err: error }, 'redis_queue_error');
  });
  return redis;
}
