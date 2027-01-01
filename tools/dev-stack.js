/**
 * Start the local MIPAAS development stack. No installation, credential creation, or
 * production deployment is performed. Dependencies and Python environments must exist first.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'node:net';
import { parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '..');
const windows = process.platform === 'win32';
const npm = process.env.npm_execpath;
const children = new Map();
const persistentChildren = new Set();
const statuses = new Map();
const startedDocker = new Set();
const compose = ['compose', '-f', 'infra/database/docker-compose.db.yml'];
let stopping = false;
let failed = false;
const colors = [36, 33, 35, 32, 34, 37];

function localEnv(path) {
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
}


function port(value, fallback) {
  const result = Number(value ?? fallback);
  if (!Number.isInteger(result) || result < 1 || result > 65535) {
    throw new Error(`Invalid service port: ${result}`);
  }
  return result;
}


function pythonFor(directory, override, shared = '.venv') {
  if (override) {
    return override;
  }
  for (const base of [resolve(root, directory, shared), resolve(root, shared)]) {
    const interpreter = resolve(base, windows ? 'Scripts/python.exe' : 'bin/python');
    if (existsSync(interpreter)) {
      return interpreter;
    }
  }
  return windows ? 'python' : 'python3';
}


export function config() {
  const api = { ...localEnv(resolve(root, 'apps/server/.env')), ...process.env };
  const agents = { ...localEnv(resolve(root, 'apps/agents/.env')), ...process.env };
  const inference = { ...localEnv(resolve(root, 'apps/inference/.env')), ...process.env };
  const apiPort = port(api.PORT, 8080);
  const agentPort = port(agents.AGENTS_PORT, 8100);
  const chatPort = port(agents.CHAT_PORT, 8200);
  const inferencePort = port(inference.INFERENCE_PORT, 8300);
  const webPort = port(process.env.MIPAAS_WEB_PORT, 3000);
  if (new Set([apiPort, agentPort, chatPort, inferencePort, webPort, 1420]).size !== 6) {
    throw new Error('Development service ports must be distinct.');
  }
  const origin = (number) => `http://127.0.0.1:${number}`;
  const redis = api.REDIS_URL || 'redis://127.0.0.1:6379/0';
  const db = api.DATABASE_URL || 'postgresql://mipaas:mipaas_dev_pass@127.0.0.1:5432/mipaas_central';
  // Never run development migrations against a remote database or production settings.
  for (const url of [db, redis]) {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) {
      throw new Error('dev:stack only supports local development database and Redis addresses.');
    }
  }
  if (api.APP_ENV && api.APP_ENV !== 'development') {
    throw new Error('dev:stack requires APP_ENV=development.');
  }
  const shared = {
    PORT: String(apiPort),
    REDIS_URL: redis,
    MIPAAS_BACKEND_URL: origin(apiPort),
    MIPAAS_API_URL: origin(apiPort),
    MIPAAS_SERVER_URL: origin(apiPort),
    VITE_MIPAAS_SERVER_URL: origin(apiPort),
    API_ORIGIN: origin(apiPort),
    NEXT_PUBLIC_API_ORIGIN: origin(apiPort),
    MIPAAS_CHAT_ORIGIN: origin(chatPort),
    AGENTS_URL: origin(agentPort),
    MIPAAS_AGENTS_URL: origin(agentPort),
    INFERENCE_URL: origin(inferencePort),
    AGENTS_SERVICE_KEY: api.AGENTS_SERVICE_KEY || agents.AGENTS_SERVICE_KEY || '',
    INFERENCE_SERVICE_KEY: api.INFERENCE_SERVICE_KEY || inference.INFERENCE_SERVICE_KEY || '',
    AGENTS_PORT: String(agentPort),
    CHAT_PORT: String(chatPort),
    INFERENCE_PORT: String(inferencePort),
  };
  const apiEnv = {
    ...api,
    ...shared,
    APP_ENV: 'development',
    HOST: '127.0.0.1',
    DATABASE_URL: db,
    APP_BASE_URL: `http://localhost:${webPort}`,
    CORS_ORIGINS: `http://localhost:${webPort},http://127.0.0.1:${webPort},http://localhost:1420,http://127.0.0.1:1420`,
  };
  return {
    apiPort,
    agentPort,
    chatPort,
    inferencePort,
    webPort,
    apiEnv,
    agentEnv: { ...agents, ...shared, MIPAAS_NODE: process.execPath },
    inferenceEnv: { ...inference, ...shared },
    webEnv: { ...process.env, ...shared },
  };
}


function log(name, chunk) {
  const index = [...statuses.keys()].indexOf(name);
  const prefix = process.stdout.isTTY
    ? `\x1b[${colors[Math.max(0, index) % colors.length]}m[${name}]\x1b[0m`
    : `[${name}]`;
  for (const line of String(chunk).trimEnd().split('\n')) {
    if (line) {
      console.log(`${prefix} ${line}`);
    }
  }
}


function start(name, command, args, cwd, env, persistent = true) {
  if (stopping) {
    throw new Error('Startup cancelled.');
  }
  statuses.set(name, 'starting');
  const child = spawn(command, args, {
    cwd,
    env,
    detached: !windows,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.set(name, child);
  if (persistent) {
    persistentChildren.add(child);
  }
  let workerLog = '';
  child.stdout.on('data', (chunk) => {
    log(name, chunk);
    if (name === 'worker') {
      workerLog = (workerLog + String(chunk)).slice(-4096);
      if (workerLog.includes('worker_started')) {
        statuses.set(name, 'ready');
      }
    }
  });
  child.stderr.on('data', (chunk) => log(name, chunk));
  child.on('error', (error) => {
    statuses.set(name, 'failed');
    log(name, error.message);
    if (persistent) {
      void shutdown(1);
    }
  });
  child.on('exit', (code, signal) => {
    if (!stopping && persistent) {
      statuses.set(name, 'exited');
      log(name, `Exited (${code ?? signal ?? 'unknown'}).`);
      void shutdown(1);
    }
  });
  return child;
}


function run(name, command, args, cwd, env) {
  return new Promise((accept, reject) => {
    const child = start(name, command, args, cwd, env, false);
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) {
        statuses.set(name, 'done');
        accept();
      } else {
        reject(new Error(`${name} failed (exit ${code}).`));
      }
    });
  });
}


async function waitFor(name, url, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  while (!stopping && Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok) {
        statuses.set(name, 'ready');
        return;
      }
    } catch {
      // Service is still starting.
    }
    await delay(500);
  }
  throw new Error(`${name} did not become ready at ${url}.`);
}


function assertFreePort(number) {
  return new Promise((accept, reject) => {
    const server = createServer();
    server.once('error', () =>
      reject(new Error(`Port ${number} is already occupied; stop the conflicting service first.`)),
    );
    server.listen(number, '127.0.0.1', () => server.close(accept));
  });
}


function signalChild(child, signal) {
  if (!child.pid) {
    return;
  }
  try {
    if (windows) {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      // Taskkill targets this runner's process tree, not every process on a shared port.
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])], {
        stdio: 'ignore',
      });
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    // The child may already have exited.
  }
}


async function shutdown(code) {
  failed ||= code !== 0;
  if (stopping) {
    return;
  }
  stopping = true;
  console.log('\nStopping services started by this runner...');
  const active = [...children.values()]
    .reverse()
    .filter((child) => persistentChildren.has(child) || (child.exitCode === null && child.signalCode === null));
  for (const child of active) {
    signalChild(child, 'SIGTERM');
  }
  await delay(2000);
  for (const child of active) {
    signalChild(child, 'SIGKILL');
  }
  if (startedDocker.size) {
    const result = spawnSync('docker', [...compose, 'stop', ...startedDocker], {
      cwd: root,
      stdio: 'inherit',
    });
    failed ||= result.status !== 0;
  }
  process.exitCode = failed ? 1 : 0;
}


async function main() {
  const flags = new Set(process.argv.slice(2));
  if (flags.has('--help')) {
    console.log('npm run dev:stack -- [--mailpit] [--native-desktop] [--dry-run]');
    return;
  }
  const c = config();
  const dockerServices = ['postgres', 'redis', 'adminer', ...(flags.has('--mailpit') ? ['mailpit'] : [])];
  if (flags.has('--mailpit')) {
    Object.assign(c.apiEnv, {
      MAIL_BACKEND: 'smtp',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1025',
      SMTP_TLS: 'false',
    });
  }
  const url = (p, route = '') => `http://127.0.0.1:${p}${route}`;
  const services = [
    [
      'api',
      process.execPath,
      ['--env-file-if-exists=.env', 'src/main.ts'],
      'apps/server',
      c.apiEnv,
      url(c.apiPort, '/api/v1/ready'),
    ],
    ['worker', process.execPath, ['--env-file-if-exists=.env', 'src/worker.ts'], 'apps/server', c.apiEnv, null],
    [
      'inference',
      pythonFor('apps/inference', process.env.MIPAAS_INFERENCE_PYTHON),
      ['-m', 'mipaas_inference.server'],
      'apps/inference',
      c.inferenceEnv,
      url(c.inferencePort, '/health'),
    ],
    [
      'agents',
      pythonFor('apps/agents', process.env.MIPAAS_AGENTS_PYTHON),
      ['server.py'],
      'apps/agents',
      c.agentEnv,
      url(c.agentPort, '/health'),
    ],
    [
      'chat',
      pythonFor('apps/agents', process.env.MIPAAS_CHAT_PYTHON, '.venv-mcp'),
      ['chat_server.py'],
      'apps/agents',
      c.agentEnv,
      url(c.chatPort, '/health'),
    ],
    [
      'client',
      process.execPath,
      [npm, 'run', 'dev', '--', '--port', String(c.webPort), '--hostname', '127.0.0.1'],
      'apps/client',
      c.webEnv,
      url(c.webPort),
    ],
    [
      'desktop',
      process.execPath,
      [npm, 'run', flags.has('--native-desktop') ? 'app' : 'dev'],
      'apps/desktop',
      c.webEnv,
      'http://localhost:1420',
    ],
  ];
  if (flags.has('--dry-run')) {
    console.table(
      services.map(([service, , , , , health]) => ({ service, health: health ?? 'worker_started log' })),
    );
    console.log(`Docker: ${dockerServices.join(', ')}`);
    return;
  }
  if (!npm) {
    throw new Error('Run this through npm run dev:stack.');
  }
  for (const number of [c.apiPort, c.agentPort, c.chatPort, c.inferencePort, c.webPort, 1420]) {
    await assertFreePort(number);
  }
  const running = spawnSync('docker', [...compose, 'ps', '--status', 'running', '--services'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (running.status !== 0) {
    throw new Error('Docker Compose is unavailable; start Docker and try again.');
  }
  const existing = new Set(running.stdout.trim().split(/\s+/u));
  for (const service of dockerServices) {
    if (!existing.has(service)) {
      startedDocker.add(service);
    }
  }
  await run(
    'docker',
    'docker',
    [...compose, 'up', '-d', '--wait', '--wait-timeout', '120', ...dockerServices],
    root,
    process.env,
  );
  statuses.set('postgres', 'ready');
  statuses.set('redis', 'ready');
  await waitFor('adminer', url(8088));
  if (flags.has('--mailpit')) {
    await waitFor('mailpit', url(8025));
  }
  await run('migrate', process.execPath, [npm, 'run', 'migrate', '-w', '@mipaas/server'], root, c.apiEnv);
  for (const [name, command, args, directory, env, health] of services) {
    start(name, command, args, resolve(root, directory), env);
    if (health) {
      await waitFor(name, health);
    } else {
      const deadline = Date.now() + 120_000;
      while (!stopping && statuses.get(name) !== 'ready' && Date.now() < deadline) {
        await delay(500);
      }
      if (statuses.get(name) !== 'ready') {
        throw new Error('Worker did not report startup.');
      }
    }
  }
  console.table([...statuses].map(([service, status]) => ({ service, status })));
  console.log('MIPAAS development stack ready. Ctrl+C stops services started by this runner.');
}


if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  try {
    await main();
  } catch (error) {
    if (!stopping) {
      console.error(error.message);
      await shutdown(1);
    }
  }
}
