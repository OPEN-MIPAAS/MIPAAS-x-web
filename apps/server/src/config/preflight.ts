/**
 * Start-up checks for staging and production.
 *
 * Development is forgiving on purpose (default secret, e-mails kept in the outbox, in-process
 * queue and rate limits). None of that is acceptable once real health records are involved, so
 * outside development the server refuses to start until every item here is configured. Each
 * problem is phrased as what to set, because the person reading it is deploying.
 */
import { parseFernetKey } from '../lib/crypto/fernet.ts';
import { DEVELOPMENT_SECRET, type Config } from './env.ts';

const WEAK_SECRETS = new Set(['', DEVELOPMENT_SECRET, 'change-me-in-production', 'changeme', 'secret']);
const DEV_DB_PASSWORDS = new Set(['mipaas_dev_pass', 'postgres', 'password', '']);

function isHttps(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' && url.host !== '';
  } catch {
    return false;
  }
}


function dbPassword(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).password);
  } catch {
    return null;
  }
}


export function productionProblems(config: Config): string[] {
  const problems: string[] = [];
  if (WEAK_SECRETS.has(config.SECRET_KEY) || config.SECRET_KEY.length < 32) {
    problems.push('SECRET_KEY: set a random value of at least 32 characters.');
  }
  if (!config.MFA_ENCRYPTION_KEY) {
    problems.push(
      'MFA_ENCRYPTION_KEY: set a Fernet key (see .env.example). Without it, two-step secrets are tied to ' +
        'SECRET_KEY and rotating that locks users out.',
    );
  } else {
    try {
      parseFernetKey(config.MFA_ENCRYPTION_KEY);
    } catch {
      problems.push('MFA_ENCRYPTION_KEY: not a valid Fernet key.');
    }
  }
  if (!/^postgres(?:ql)?:\/\//u.test(config.DATABASE_URL)) {
    problems.push('DATABASE_URL: set the PostgreSQL connection string.');
  } else if (DEV_DB_PASSWORDS.has(dbPassword(config.DATABASE_URL) ?? '')) {
    problems.push('DATABASE_URL: still uses the development database password.');
  }
  if (!isHttps(config.APP_BASE_URL)) {
    problems.push('APP_BASE_URL: set the public https:// address of the web app (used in e-mailed links).');
  }
  if (config.CORS_ORIGINS.length === 0 || !config.CORS_ORIGINS.every(isHttps)) {
    problems.push('CORS_ORIGINS: list the https:// origins that may call the API.');
  }
  if (config.MAIL_BACKEND !== 'smtp' || !config.SMTP_HOST) {
    problems.push(
      'MAIL_BACKEND=smtp and SMTP_HOST: without real delivery nobody can confirm their e-mail or reset a password.',
    );
  }
  if (config.MAIL_FROM.trim().replace(/>$/u, '').endsWith('.local')) {
    problems.push('MAIL_FROM: set a sender address on a domain you control.');
  }
  if (config.agentsUrl && config.AGENTS_SERVICE_KEY.length < 32) {
    problems.push(
      'AGENTS_SERVICE_KEY: set a random value of at least 32 characters (the same value on the agents service), ' +
        'or leave AGENTS_URL empty to run without AI agents.',
    );
  }
  if (config.inferenceUrl && config.INFERENCE_SERVICE_KEY.length < 32) {
    problems.push(
      'INFERENCE_SERVICE_KEY: set a random value of at least 32 characters (the same value on the inference service).',
    );
  }
  if (!config.REDIS_URL) {
    problems.push(
      'REDIS_URL: background jobs and rate limits need Redis; without it work is lost on restart and every ' +
        'extra instance multiplies the sign-in attempts an attacker gets.',
    );
  }
  if (config.TRUST_PROXY < 1) {
    problems.push('TRUST_PROXY: set to the number of reverse proxies in front of the API (1 behind nginx).');
  }
  return problems;
}


export function assertProductionReady(config: Config): void {
  if (!config.live) {
    return;
  }
  const problems = productionProblems(config);
  if (problems.length > 0) {
    throw new Error(
      `MIPAAS refuses to start outside development with this configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`,
    );
  }
}
