/**
 * Background worker entry point: processes imaging analyses, AI agent runs, e-mail and text
 * messages from the BullMQ queues. Scale it independently of the API (imaging work is CPU-bound in
 * the model service and slow; the API stays fast).
 *
 *   npm run dev:worker     development
 *   npm run start:worker   production (compiled dist/)
 */
import { bootstrap, onShutdown } from './bootstrap.ts';
import { createQueueRedis } from './infra/redis.ts';
import { createProcessors, requeueStaleMail } from './jobs/processors.ts';
import { startWorkers } from './jobs/queue.ts';

const runtime = bootstrap('mipaas-worker');
const { ctx } = runtime;

if (!ctx.config.REDIS_URL) {
  ctx.log.error('REDIS_URL is not set: without Redis the API runs jobs in-process and no worker is needed.');
  process.exit(1);
}

const connection = createQueueRedis(ctx.config.REDIS_URL, ctx.log);
const workers = startWorkers(
  connection,
  createProcessors(ctx),
  { imaging: ctx.config.WORKER_CONCURRENCY_IMAGING, default: ctx.config.WORKER_CONCURRENCY_DEFAULT },
  ctx.log,
);
/** E-mail written while Redis was unreachable has no job yet; queue it again (job ids dedupe replicas). */
const MAIL_SWEEP_MS = 5 * 60_000;

async function sweepMail(): Promise<void> {
  try {
    const requeued = await requeueStaleMail(ctx);
    if (requeued > 0) {
      ctx.log.info({ requeued_mail: requeued }, 'mail_requeued');
    }
  } catch (error) {
    ctx.log.warn({ err: error }, 'mail_requeue_failed');
  }
}


await sweepMail();
const sweeper = setInterval(() => {
  void sweepMail();
}, MAIL_SWEEP_MS);
sweeper.unref();
ctx.log.info({ queues: workers.length }, 'worker_started');

onShutdown(ctx.log, async () => {
  clearInterval(sweeper);
  await Promise.all(workers.map((worker) => worker.close())); // finish the jobs in hand
  await connection.quit();
  await runtime.close();
});
