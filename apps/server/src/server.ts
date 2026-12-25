/**
 * Build the Fastify application: plugins, request hooks, error handling and the /api/v1 routes.
 *
 * Request lifecycle (one concern per hook, src/hooks):
 *   onRequest   genReqId -> authenticate (session) -> csrfGuard
 *   preHandler  route-level: requireUser / requirePatient / requireClinician / requirePermission / rateLimit
 *   onSend      exposeRequestId -> securityHeaders
 */
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
} from 'fastify';
import type { AppContext } from './context.ts';
import { authenticate } from './hooks/authenticate.ts';
import { csrfGuard } from './hooks/csrf-guard.ts';
import { exposeRequestId, genReqId } from './hooks/request-id.ts';
import { securityHeaders } from './hooks/security-headers.ts';
import { isAppError } from './lib/errors.ts';
import { errorBody } from './lib/http.ts';
import { adminRoutes } from './modules/admin/admin.routes.ts';
import { agentsRoutes } from './modules/agents/agents.routes.ts';
import { authRoutes } from './modules/auth/auth.routes.ts';
import { careRoutes } from './modules/care/care.routes.ts';
import { doctorRoutes } from './modules/doctor/doctor.routes.ts';
import { healthRoutes } from './modules/health/health.routes.ts';
import { patientRoutes } from './modules/patient/patient.routes.ts';

export const API_PREFIX = '/api/v1';

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const { config } = ctx;
  // pino satisfies Fastify's logger interface; typing it as such keeps the instance type standard.
  const logger: FastifyBaseLogger = ctx.log;
  const app = Fastify({
    loggerInstance: logger,
    genReqId,
    logController: new LogController({ requestIdLogLabel: 'request_id', disableRequestLogging: config.test }),
    // Trust exactly TRUST_PROXY hops (nginx: 1), so X-Forwarded-For cannot be spoofed past the proxy.
    trustProxy: config.TRUST_PROXY > 0 ? (_address: string, hop: number) => hop < config.TRUST_PROXY : false,
    bodyLimit: config.MAX_JSON_BYTES,
    // Uploads and the bounded wait for the model take a while; everything else is fast.
    requestTimeout: 300_000,
    // Longer than nginx's upstream keepalive_timeout, so the proxy closes idle connections first.
    keepAliveTimeout: 75_000,
    return503OnClosing: true,
    routerOptions: { maxParamLength: 200, ignoreTrailingSlash: true },
  });
  app.decorate('ctx', ctx);
  app.decorateRequest('auth', null);

  await app.register(cookie);
  await app.register(cors, {
    origin: config.CORS_ORIGINS,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID', 'X-MIPAAS-Client'],
    exposedHeaders: ['X-Request-ID', 'Retry-After'],
    maxAge: 600,
  });
  await app.register(multipart, { limits: { fileSize: config.PATIENT_MAX_UPLOAD_BYTES, files: 1 } });

  // An empty JSON body is an empty object (clients post without a body); malformed JSON is a 400.
  // The default parser keeps its prototype-poisoning protection.
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: config.MAX_JSON_BYTES },
    (request, payload, done) => {
      const text = typeof payload === 'string' ? payload : payload.toString('utf8');
      if (text.trim() === '') {
        done(null, {});
        return;
      }
      void parseJson(request, text, done);
    },
  );

  app.addHook('onRequest', authenticate(ctx));
  app.addHook('onRequest', csrfGuard([...config.CORS_ORIGINS, config.APP_BASE_URL]));
  app.addHook('onSend', exposeRequestId);
  app.addHook('onSend', securityHeaders({ hsts: config.live }));

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (isAppError(error)) {
      return reply.code(error.status).send(errorBody(error.message, error.status, error.code));
    }
    const status = error.statusCode ?? 500;
    if (status < 500) {
      const message =
        error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE'
          ? 'Unsupported content type.'
          : error.code === 'FST_ERR_CTP_BODY_TOO_LARGE'
            ? 'The request body is too large.'
            : error.code === 'FST_REQ_FILE_TOO_LARGE'
              ? `Files must be ${Math.floor(config.PATIENT_MAX_UPLOAD_BYTES / (1024 * 1024))} MB or smaller.`
              : error.message;
      return reply.code(status).send(errorBody(message, status));
    }
    request.log.error({ err: error }, 'unhandled_exception');
    // Never expose internals outside development.
    const message = config.development
      ? `${error.name}: ${error.message}`
      : 'An internal error occurred. Please try again.';
    return reply.code(500).send(errorBody(message, 500));
  });

  app.setNotFoundHandler((_request, reply) => reply.code(404).send(errorBody('Resource not found', 404)));

  await app.register(
    async (api) => {
      healthRoutes(ctx)(api);
      authRoutes(ctx)(api);
      careRoutes(ctx)(api);
      // Its own scope, so the patient-only hook covers the patient routes and nothing else.
      await api.register((scope, _options, done) => {
        patientRoutes(ctx)(scope);
        done();
      });
      doctorRoutes(ctx)(api);
      agentsRoutes(ctx)(api);
      adminRoutes(ctx)(api);
    },
    { prefix: API_PREFIX },
  );
  return app;
}
