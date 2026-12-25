/**
 * Background jobs.
 *
 * Slow or failure-prone work never runs inside an HTTP request or a database transaction: model
 * inference, AI agent runs, e-mail and text-message delivery go through this queue. With REDIS_URL
 * the queue is BullMQ (durable, retried with backoff, processed by `src/worker.ts`, scaled
 * independently of the API). Without it (development, tests) jobs run in-process.
 *
 * Payloads carry ids only. The worker reads everything else from the database at run time, so no
 * health data is copied into Redis, and a consent or permission change made after the job was
 * queued is still honoured.
 */
import { Queue, QueueEvents, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

export interface JobPayloads {
  'imaging.analyze': { target: 'patient_xray' | 'doctor_study'; id: string };
  'agents.run': { runId: string };
  'mail.deliver': { outboxId: string };
  'phone.notify': { userId: string; kind: string; link: string };
}

export type JobName = keyof JobPayloads;

export interface JobContext {
  attempt: number;
  maxAttempts: number;
}

export type Processor<N extends JobName> = (data: JobPayloads[N], context: JobContext) => Promise<void>;
export type Processors = { [N in JobName]: Processor<N> };

export interface JobHandle {
  readonly id: string;
  /** Resolves true when the job finished within `timeoutMs`, false on timeout or failure. */
  waitUntilFinished(timeoutMs: number): Promise<boolean>;
}

export interface JobQueue {
  readonly mode: 'inline' | 'redis';
  /** Rejects with QueueUnavailableError when the job could not be stored (Redis unreachable). */
  enqueue<N extends JobName>(name: N, data: JobPayloads[N], options?: { jobId?: string }): Promise<JobHandle>;
  close(): Promise<void>;
}

/** The job was not queued; the caller must record that instead of leaving work marked as pending. */
export class QueueUnavailableError extends Error {
  constructor(job: JobName, cause: unknown) {
    super(`could not queue ${job}: Redis is unavailable`, { cause });
    this.name = 'QueueUnavailableError';
  }
}

interface Log {
  error(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

/** Which BullMQ queue each job goes to, so heavy work (imaging) never starves e-mail. */
const QUEUE_OF: Readonly<Record<JobName, string>> = {
  'imaging.analyze': 'mipaas-imaging',
  'agents.run': 'mipaas-agents',
  'mail.deliver': 'mipaas-mail',
  'phone.notify': 'mipaas-phone',
};

const ATTEMPTS: Readonly<Record<JobName, number>> = {
  'imaging.analyze': 3,
  'agents.run': 2,
  'mail.deliver': 5,
  'phone.notify': 3,
};

/** In-process queue for development and tests: jobs start on the next tick, failures are logged. */
export class InlineQueue implements JobQueue {
  readonly mode = 'inline';
  private processors: Processors | null = null;
  private readonly running = new Set<Promise<void>>();
  private counter = 0;
  private readonly log: Log;

  constructor(log: Log) {
    this.log = log;
  }


  bind(processors: Processors): void {
    this.processors = processors;
  }


  enqueue<N extends JobName>(name: N, data: JobPayloads[N]): Promise<JobHandle> {
    const processors = this.processors;
    if (!processors) {
      return Promise.reject(new Error('InlineQueue has no processors bound.'));
    }
    const processor = processors[name] as Processor<N>;
    const id = `inline-${(this.counter += 1)}`;
    const done = new Promise<boolean>((resolve) => {
      setImmediate(() => {
        processor(data, { attempt: 1, maxAttempts: 1 })
          .then(() => {
            resolve(true);
          })
          .catch((error: unknown) => {
            this.log.error({ err: error, job: name }, 'job_failed');
            resolve(false);
          });
      });
    });
    const tracked = done.then(() => undefined);
    this.running.add(tracked);
    void tracked.finally(() => this.running.delete(tracked));
    return Promise.resolve({
      id,
      waitUntilFinished: (timeoutMs) => raceTimeout(done, timeoutMs),
    });
  }


  /** Wait for every started job (tests and graceful shutdown). */
  async drain(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.all(this.running);
    }
  }


  async close(): Promise<void> {
    await this.drain();
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${String(timeoutMs)} ms`));
    }, timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}


function raceTimeout(done: Promise<boolean>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    void done.then((finished) => {
      clearTimeout(timer);
      resolve(finished);
    });
  });
}


/**
 * BullMQ on Redis.
 *
 * `producer` adds jobs and must fail fast (`createProducerRedis`); `blocking` is duplicated for the
 * QueueEvents listeners and must wait out outages (`createQueueRedis`). Queues are created up front,
 * while Redis is normally reachable: BullMQ notes that a Queue on a fail-fast connection needs Redis
 * online when it is instantiated. Each add is also bounded by `enqueueTimeoutMs`.
 */
export class RedisQueue implements JobQueue {
  readonly mode = 'redis';
  private readonly queues = new Map<string, Queue>();
  private readonly events = new Map<string, QueueEvents>();
  private readonly blocking: Redis;
  private readonly log: Log;
  private readonly enqueueTimeoutMs: number;

  constructor(producer: Redis, blocking: Redis, log: Log, options: { enqueueTimeoutMs?: number } = {}) {
    this.blocking = blocking;
    this.log = log;
    this.enqueueTimeoutMs = options.enqueueTimeoutMs ?? 5_000;
    for (const name of new Set(Object.values(QUEUE_OF))) {
      const queue = new Queue(name, { connection: producer });
      // BullMQ re-emits the shared client's connection errors on every Queue; the client's own
      // listener (createProducerRedis) already logs each one once, and a failed add rejects.
      queue.on('error', () => undefined);
      this.queues.set(name, queue);
    }
  }


  private queue(name: string): Queue {
    const queue = this.queues.get(name);
    if (!queue) {
      throw new Error(`unknown queue ${name}`);
    }
    return queue;
  }


  private queueEvents(name: string): QueueEvents {
    let events = this.events.get(name);
    if (!events) {
      events = new QueueEvents(name, { connection: this.blocking.duplicate() });
      events.on('error', (error: Error) => {
        this.log.warn({ err: error, queue: name }, 'queue_events_error');
      });
      this.events.set(name, events);
    }
    return events;
  }


  async enqueue<N extends JobName>(
    name: N,
    data: JobPayloads[N],
    options: { jobId?: string } = {},
  ): Promise<JobHandle> {
    const queueName = QUEUE_OF[name];
    let job: Job;
    try {
      job = await withTimeout(
        this.queue(queueName).add(name, data, {
          ...(options.jobId ? { jobId: options.jobId } : {}),
          attempts: ATTEMPTS[name],
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: { age: 3_600, count: 1_000 },
          removeOnFail: { age: 7 * 86_400 },
        }),
        this.enqueueTimeoutMs,
      );
    } catch (error) {
      throw new QueueUnavailableError(name, error);
    }
    return {
      id: job.id ?? '',
      waitUntilFinished: async (timeoutMs) => {
        if (timeoutMs <= 0) {
          return false;
        }
        try {
          await job.waitUntilFinished(this.queueEvents(queueName), timeoutMs);
          return true;
        } catch {
          return false;
        }
      },
    };
  }


  async close(): Promise<void> {
    await Promise.all([...this.events.values()].map((events) => events.close()));
    await Promise.all([...this.queues.values()].map((queue) => queue.close()));
  }
}

/** Start BullMQ workers for every queue (the `worker` process). */
export function startWorkers(
  connection: Redis,
  processors: Processors,
  concurrency: { imaging: number; default: number },
  log: Log,
): Worker[] {
  const byQueue = new Map<string, JobName[]>();
  for (const name of Object.keys(QUEUE_OF) as JobName[]) {
    byQueue.set(QUEUE_OF[name], [...(byQueue.get(QUEUE_OF[name]) ?? []), name]);
  }
  return [...byQueue.keys()].map((queueName) => {
    const worker = new Worker(
      queueName,
      async (job: Job) => {
        const name = job.name as JobName;
        const processor = processors[name] as Processor<JobName>;
        await processor(job.data as JobPayloads[JobName], {
          attempt: job.attemptsMade + 1,
          maxAttempts: job.opts.attempts ?? 1,
        });
      },
      {
        connection: connection.duplicate(),
        concurrency: queueName === QUEUE_OF['imaging.analyze'] ? concurrency.imaging : concurrency.default,
      },
    );
    worker.on('failed', (job, error) => {
      log.warn({ err: error, job: job?.name, attempt: job?.attemptsMade }, 'job_attempt_failed');
    });
    // BullMQ workers guide: without an error listener "your worker may stop processing jobs".
    worker.on('error', (error: Error) => {
      log.warn({ err: error, queue: queueName }, 'worker_error');
    });
    return worker;
  });
}
