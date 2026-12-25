/**
 * The application context: every long-lived dependency, created once per process and passed
 * explicitly to the services that need it (no module-level singletons, so tests build their own).
 */
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { Config } from './config/env.ts';
import type { DatabaseHandle } from './db/client.ts';
import type { JobQueue } from './jobs/queue.ts';
import { FileStore } from './lib/files.ts';
import { createAgentsClient, type AgentsClient } from './modules/agents/agents.client.ts';
import { createRecordEvents, type RecordEvents } from './modules/events/record-events.ts';
import { createInferenceClient, type InferenceClient } from './modules/imaging/inference.client.ts';
import { createMailer, type Mailer } from './modules/mail/mail.service.ts';
import { createPhoneService, type PhoneService } from './modules/messaging/phone.service.ts';
import { createRateLimiter, type RateLimiter } from './modules/security/rate-limiter.ts';

export interface AppContext {
  config: Config;
  log: Logger;
  database: DatabaseHandle;
  redis: Redis | null;
  queue: JobQueue;
  limiter: RateLimiter;
  events: RecordEvents;
  mailer: Mailer;
  phone: PhoneService;
  inference: InferenceClient;
  agents: AgentsClient;
  files: { patients: FileStore; doctors: FileStore };
}

export interface ContextParts {
  config: Config;
  log: Logger;
  database: DatabaseHandle;
  redis: Redis | null;
  queue: JobQueue;
  inference?: InferenceClient;
  agents?: AgentsClient;
}

export function createContext(parts: ContextParts): AppContext {
  const { config, log, redis, queue } = parts;
  return {
    ...parts,
    limiter: createRateLimiter(redis, (error) => {
      log.warn({ err: error }, 'rate_limiter_redis_error');
    }),
    events: createRecordEvents(redis, log),
    mailer: createMailer(config, queue, log),
    phone: createPhoneService(config, log),
    inference:
      parts.inference ??
      createInferenceClient(config.inferenceUrl, config.INFERENCE_SERVICE_KEY, config.INFERENCE_TIMEOUT_MS),
    agents:
      parts.agents ??
      createAgentsClient(
        config.agentsUrl,
        config.AGENTS_SERVICE_KEY,
        config.AGENTS_TIMEOUT_MS,
        config.development,
      ),
    files: {
      patients: new FileStore(config.patientFilesDir, log),
      doctors: new FileStore(config.doctorFilesDir, log),
    },
  };
}
