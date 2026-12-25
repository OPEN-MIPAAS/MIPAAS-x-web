/**
 * AI agents (rules in agents.service.ts).
 *
 *   GET  /agents                    agents for this account (and the consent state for patients)
 *   GET  /agents/consent            PUT /agents/consent {allow}: may an outside AI model see my record?
 *   POST /agents/:key/runs          {params} -> 202 {run}; poll the run until it has finished
 *   GET  /agents/runs/:id           POST /agents/runs/:id/review {decision, final_text?}
 *   GET  /agents/context/patient    ?section=  the patient's own record, minimised, for the health assistant
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../context.ts';
import { rateLimit } from '../../hooks/rate-limit.ts';
import { requireUser } from '../../hooks/require-user.ts';
import { asInput, text, truthy } from '../../lib/coerce.ts';
import { body, fromAiClient, me, meta, param, query, tx } from '../../http/route-helpers.ts';
import { ok } from '../../lib/http.ts';
import { dayParam } from '../../lib/time.ts';
import { recordAudit } from '../audit/audit.service.ts';
import * as agents from './agents.service.ts';

export function agentsRoutes(ctx: AppContext) {
  return (app: FastifyInstance): void => {
    const signedIn = requireUser();

    app.get('/agents', { preHandler: signedIn }, async (request, reply) => {
      const user = me(request);
      return ok(reply, {
        agents: agents.catalogFor(ctx, user),
        ...(agents.audienceOf(user) === 'patient' ? { consent: agents.consentState(ctx, user) } : {}),
      });
    });

    app.get('/agents/consent', { preHandler: signedIn }, async (request, reply) =>
      ok(reply, agents.consentState(ctx, me(request))),
    );

    app.put('/agents/consent', { preHandler: signedIn }, async (request, reply) => {
      const allow = truthy(body(request).allow);
      return tx(ctx, request, async (session) => {
        const user = await agents.setConsent(session.db, me(request), allow);
        await recordAudit(session, {
          action: allow ? 'agents.consent.grant' : 'agents.consent.withdraw',
          meta: meta(request),
          user,
          resourceType: 'consent',
        });
        return ok(reply, agents.consentState(ctx, user));
      });
    });

    app.post(
      '/agents/:key/runs',
      {
        preHandler: [
          signedIn,
          rateLimit(
            ctx,
            'agent_run',
            (req) => me(req).id,
            "You've used the AI agents a lot in the last hour. Try again later.",
            'RATE_LIMITED',
          ),
        ],
      },
      async (request, reply) => {
        const params = asInput(body(request).params);
        const run = await tx(ctx, request, (session) =>
          agents.startRun(ctx, session, me(request), param(request, 'key'), params, {
            forAiClient: fromAiClient(request),
          }),
        );
        return ok(reply, { run: agents.serializeRun(run) }, 202);
      },
    );

    app.get('/agents/runs/:id', { preHandler: signedIn }, async (request, reply) =>
      ok(reply, {
        run: agents.serializeRun(await agents.getRun(ctx.database.db, me(request), param(request, 'id'))),
      }),
    );

    app.post('/agents/runs/:id/review', { preHandler: signedIn }, async (request, reply) => {
      const data = body(request);
      const run = await agents.reviewRun(
        ctx.database.db,
        me(request),
        param(request, 'id'),
        text(data.decision),
        data.final_text,
      );
      return ok(reply, { run: agents.serializeRun(run) });
    });

    app.get('/agents/context/patient', { preHandler: signedIn }, async (request, reply) => {
      const today = dayParam(query(request).date);
      const section = text(query(request).section) || 'overview';
      const out = await tx(ctx, request, (session) =>
        agents.patientContext(ctx, session, me(request), section, today),
      );
      return ok(reply, out);
    });
  };
}
