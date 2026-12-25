/**
 * HTTP API entry point.
 *
 *   npm run dev        development (watches src, loads .env)
 *   npm start          production (compiled dist/)
 *
 * Staging and production refuse to start with an unsafe configuration (config/preflight.ts).
 * Development applies pending migrations at start-up; elsewhere a release runs `npm run migrate`.
 */
import { bootstrap, onShutdown } from './bootstrap.ts';
import { migrate } from './db/migrate.ts';
import { buildApp } from './server.ts';

const runtime = bootstrap('mipaas-api');
const { ctx } = runtime;

if (ctx.config.development) {
  const result = await migrate(ctx.database);
  if (result.applied.length > 0) {
    ctx.log.info({ applied: result.applied }, 'migrations_applied');
  }
}

const app = await buildApp(ctx);
onShutdown(ctx.log, async () => {
  await app.close(); // stop accepting, finish in-flight requests
  await runtime.close();
});

await app.listen({ host: ctx.config.HOST, port: ctx.config.PORT });
