/**
 * Configuration, read once from the environment and validated (zod). Every setting has a safe
 * development default; staging and production must pass the preflight checks (preflight.ts)
 * before the server listens.
 *
 * Files: `node --env-file-if-exists=.env` loads apps/server/.env in development (see .env.example).
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const API_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
export const REPO_ROOT = resolve(API_ROOT, '..', '..');

const DEV_DATABASE_URL = 'postgresql://mipaas:mipaas_dev_pass@127.0.0.1:5432/mipaas_central';
const DEV_SECRET = 'dev-secret-key-change-in-production';

const list = (fallback = ''): z.ZodType<string[]> =>
  z
    .string()
    .default(fallback)
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    );


const bool = (fallback: boolean): z.ZodType<boolean> =>
  z
    .string()
    .optional()
    .transform((value) =>
      value === undefined ? fallback : ['1', 'true', 'yes', 'on'].includes(value.toLowerCase()),
    );


const int = (fallback: number, min = 0): z.ZodType<number> =>
  z.coerce.number().int().min(min).default(fallback);


const schema = z.object({
  APP_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: int(8080, 1),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  MIPAAS_VERSION: z.string().default('1.0.0'),
  APP_NAME: z.string().default('MIPAAS'),

  SECRET_KEY: z.string().default(DEV_SECRET),
  MFA_ENCRYPTION_KEY: z.string().default(''),

  DATABASE_URL: z.string().default(DEV_DATABASE_URL),
  DATABASE_POOL_SIZE: int(10, 1),
  DATABASE_STATEMENT_TIMEOUT_MS: int(15_000, 100),
  REDIS_URL: z.string().default(''),

  APP_BASE_URL: z.string().default('http://localhost:3000'),
  CORS_ORIGINS: list('http://localhost:3000,http://localhost:1420,http://127.0.0.1:1420'),
  /** Reverse proxies in front of the API (nginx: 1). 0 trusts no X-Forwarded-* header. */
  TRUST_PROXY: int(0),

  MAIL_BACKEND: z.enum(['outbox', 'console', 'smtp']).default('outbox'),
  MAIL_FROM: z.string().default('MIPAAS <no-reply@mipaas.local>'),
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: int(587, 1),
  SMTP_USER: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  SMTP_TLS: bool(true),

  PHONE_BACKEND: z.enum(['off', 'console', 'twilio']).default('off'),
  PHONE_CHANNEL: z.enum(['sms', 'whatsapp']).catch('sms').default('sms'),
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  TWILIO_VERIFY_SERVICE_SID: z.string().default(''),
  TWILIO_MESSAGING_SERVICE_SID: z.string().default(''),
  TWILIO_SMS_FROM: z.string().default(''),
  TWILIO_WHATSAPP_FROM: z.string().default(''),

  MIPAAS_DATA_DIR: z.string().default(resolve(REPO_ROOT, 'data')),
  PATIENT_FILES_DIR: z.string().default(''),
  DOCTOR_FILES_DIR: z.string().default(''),
  PATIENT_MAX_UPLOAD_BYTES: int(25 * 1024 * 1024, 1024),
  MAX_JSON_BYTES: int(1024 * 1024, 1024),

  INFERENCE_URL: z.string().default(''),
  INFERENCE_SERVICE_KEY: z.string().default(''),
  INFERENCE_TIMEOUT_MS: int(180_000, 1000),
  /** How long an upload request waits for the model before answering "processing". */
  ANALYSIS_WAIT_MS: int(25_000, 0),

  AGENTS_URL: z.string().optional(),
  AGENTS_SERVICE_KEY: z.string().default(''),
  AGENTS_DISABLED: list(),
  AGENTS_LLM_NOTICE: z.string().default(''),
  AGENTS_TIMEOUT_MS: int(150_000, 1000),

  WORKER_CONCURRENCY_IMAGING: int(2, 1),
  WORKER_CONCURRENCY_DEFAULT: int(4, 1),
});

export type Env = z.infer<typeof schema>;

export interface Config extends Env {
  live: boolean;
  development: boolean;
  test: boolean;
  patientFilesDir: string;
  doctorFilesDir: string;
  agentsUrl: string | null;
  inferenceUrl: string | null;
}

function appEnv(source: NodeJS.ProcessEnv): string | undefined {
  // FLASK_ENV is still accepted so existing deployment files keep working.
  return source.APP_ENV ?? source.FLASK_ENV ?? (source.NODE_ENV === 'test' ? 'test' : undefined);
}


export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse({ ...source, APP_ENV: appEnv(source) });
  if (!parsed.success) {
    const lines = parsed.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
  }
  const env = parsed.data;
  const development = env.APP_ENV === 'development';
  const uploads = resolve(env.MIPAAS_DATA_DIR, 'uploads');
  // In development the local agents and inference services are used without configuration.
  const agentsUrl = (env.AGENTS_URL ?? (development ? 'http://127.0.0.1:8100' : '')).replace(/\/+$/u, '');
  const inferenceUrl = (env.INFERENCE_URL || (development ? 'http://127.0.0.1:8300' : '')).replace(
    /\/+$/u,
    '',
  );
  return {
    ...env,
    live: env.APP_ENV === 'staging' || env.APP_ENV === 'production',
    development,
    test: env.APP_ENV === 'test',
    patientFilesDir: resolve(env.PATIENT_FILES_DIR || resolve(uploads, 'patients')),
    doctorFilesDir: resolve(env.DOCTOR_FILES_DIR || resolve(uploads, 'doctors')),
    agentsUrl: agentsUrl || null,
    inferenceUrl: inferenceUrl || null,
  };
}


export const DEVELOPMENT_SECRET = DEV_SECRET;
