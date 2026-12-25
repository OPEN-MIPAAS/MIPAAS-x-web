/**
 * Process bootstrap shared by the API and the worker: configuration, logger, database, Redis,
 * queue and context, plus a graceful shutdown that drains work before exiting.
 */
import pino, { type Logger } from 'pino';
import { loadConfig, type Config } from './config/env.ts';
import { assertProductionReady } from './config/preflight.ts';
import { createContext, type AppContext } from './context.ts';
import { createDatabase } from './db/client.ts';
import { createFastRedis, createProducerRedis, createQueueRedis } from './infra/redis.ts';
import { InlineQueue, RedisQueue, type JobQueue } from './jobs/queue.ts';
import { createProcessors } from './jobs/processors.ts';

export function createLogger(config: Config, name: string): Logger {
  return pino({
    name,
    level: config.LOG_LEVEL,
    base: { service: name, version: config.MIPAAS_VERSION },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        '*.password',
        '*.token',
        '*.mfa_token',
        '*.code',
      ],
      censor: '[redacted]',
    },
  });
}


export interface Runtime {
  ctx: AppContext;
  close(): Promise<void>;
}

export function bootstrap(name: string): Runtime {
  const config = loadConfig();
  assertProductionReady(config);
  const log = createLogger(config, name);
  const database = createDatabase({
    url: config.DATABASE_URL,
    poolSize: config.DATABASE_POOL_SIZE,
    statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
    applicationName: name,
  });
  const redis = config.REDIS_URL ? createFastRedis(config.REDIS_URL, log) : null;
  const producerRedis = config.REDIS_URL ? createProducerRedis(config.REDIS_URL, log) : null;
  const queueRedis = config.REDIS_URL ? createQueueRedis(config.REDIS_URL, log) : null;
  const queue: JobQueue =
    producerRedis && queueRedis ? new RedisQueue(producerRedis, queueRedis, log) : new InlineQueue(log);
  const ctx = createContext({ config, log, database, redis, queue });
  if (queue instanceof InlineQueue) {
    queue.bind(createProcessors(ctx));
    log.warn('job queue: in-process (set REDIS_URL for durable background jobs)');
  }
  return {
    ctx,
    async close() {
      await queue.close();
      ctx.mailer.close();
      await Promise.allSettled([redis?.quit(), producerRedis?.quit(), queueRedis?.quit()]);
      await database.close();
    },
  };
}


/** Run `stop` once on SIGTERM or SIGINT, then exit; a second signal exits immediately. */
export function onShutdown(log: Logger, stop: () => Promise<void>): void {
  let stopping = false;
  const handler = (signal: NodeJS.Signals): void => {
    if (stopping) {
      process.exit(1);
    }
    stopping = true;
    log.info({ signal }, 'shutting_down');
    stop()
      .then(() => {
        process.exit(0);
      })
      .catch((error: unknown) => {
        log.error({ err: error }, 'shutdown_failed');
        process.exit(1);
      });
  };
  process.once('SIGTERM', handler);
  process.once('SIGINT', handler);
}
