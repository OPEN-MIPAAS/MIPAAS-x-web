/**
 * Health and readiness.
 *
 *   GET /health           liveness: 200 while the process runs
 *   GET /health?deep=1    + database, installed models, mail, queue and rate-limit backends
 *   GET /ready            readiness: 503 until the database answers (load balancers, nginx)
 *   GET /database/status  reachability only (no credentials or error text)
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../context.ts';
import { query } from '../../http/route-helpers.ts';
import { flag } from '../../lib/coerce.ts';
import { describeAnalyzers } from '../imaging/analyzers.ts';

export function healthRoutes(ctx: AppContext) {
  return (app: FastifyInstance): void => {
    const databaseUp = async (): Promise<number | null> => {
      try {
        return await ctx.database.ping();
      } catch {
        return null;
      }
    };

    app.get('/health', async (request, reply) => {
      const payload: Record<string, unknown> = {
        status: 'healthy',
        service: 'mipaas-api',
        version: ctx.config.MIPAAS_VERSION,
        time: new Date().toISOString(),
      };
      if (flag(query(request).deep)) {
        const latency = await databaseUp();
        payload.database = { status: latency === null ? 'unhealthy' : 'healthy', latency_ms: latency };
        payload.models = (await describeAnalyzers(ctx)).map((a) => ({
          id: a.id,
          name: a.display_name,
          modality: a.modality,
          available: a.available,
        }));
        payload.mail_backend = ctx.config.MAIL_BACKEND;
        payload.queue = ctx.queue.mode;
        payload.rate_limiter = ctx.limiter.backend;
        if (latency === null) {
          payload.status = 'degraded';
        }
      }
      return reply.send(payload);
    });

    app.get('/ready', async (_request, reply) => {
      const latency = await databaseUp();
      return reply
        .code(latency === null ? 503 : 200)
        .send({ ready: latency !== null, database: latency === null ? 'unhealthy' : 'healthy' });
    });

    app.get('/database/status', async (_request, reply) => {
      const connected = (await databaseUp()) !== null;
      return reply
        .code(connected ? 200 : 503)
        .send({ status: connected ? 'healthy' : 'unhealthy', connected });
    });
  };
}
