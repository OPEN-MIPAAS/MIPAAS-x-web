/**
 * Routes shared by patients and doctors: notifications and secure messaging inside a care link.
 *
 *   GET  /notifications?unread=1&limit=50       GET /notifications/badge (cheap poll)
 *   POST /notifications/:id/read                POST /notifications/read-all
 *   GET  /notifications/preferences             PUT /notifications/preferences
 *   GET  /care/threads                          active links with last message and unread count
 *   GET  /care/:linkId/messages?after=<id>      POST /care/:linkId/messages {body, ref_type?, ref_id?}
 *   POST /care/:linkId/messages/read
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../../context.ts';
import { rateLimit } from '../../hooks/rate-limit.ts';
import { requireUser } from '../../hooks/require-user.ts';
import { body, me, param, query, reader, tx } from '../../http/route-helpers.ts';
import { flag, intParam, text } from '../../lib/coerce.ts';
import { ok } from '../../lib/http.ts';
import * as notifications from '../notifications/notify.service.ts';
import * as care from './care.service.ts';

function viewer(request: FastifyRequest): care.Viewer {
  return me(request).role === 'patient' ? 'patient' : 'doctor';
}


export function careRoutes(ctx: AppContext) {
  return (app: FastifyInstance): void => {
    const signedIn = requireUser({});

    app.get('/notifications', { preHandler: signedIn }, async (request, reply) => {
      const db = reader(ctx, request).db;
      const userId = me(request).id;
      const rows = await notifications.listFor(db, userId, {
        unreadOnly: flag(query(request).unread),
        limit: intParam(query(request).limit, 50),
      });
      return ok(reply, {
        notifications: rows.map(notifications.serializeNotification),
        unread: await notifications.unreadCount(db, userId),
      });
    });

    app.get('/notifications/badge', { preHandler: signedIn }, async (request, reply) => {
      const db = reader(ctx, request).db;
      const userId = me(request).id;
      return ok(reply, {
        notifications: await notifications.unreadCount(db, userId),
        messages: await care.unreadMessages(db, userId, viewer(request)),
      });
    });

    app.post('/notifications/:id/read', { preHandler: signedIn }, async (request, reply) =>
      ok(reply, {
        read: await notifications.markRead(ctx.database.db, me(request).id, param(request, 'id')),
      }),
    );

    app.post('/notifications/read-all', { preHandler: signedIn }, async (request, reply) =>
      ok(reply, { read: await notifications.markRead(ctx.database.db, me(request).id) }),
    );

    app.get('/notifications/preferences', { preHandler: signedIn }, async (request, reply) =>
      ok(reply, {
        preferences: await notifications.preferences(reader(ctx, request).db, me(request).id),
        kinds: notifications.KINDS,
      }),
    );

    app.put('/notifications/preferences', { preHandler: signedIn }, async (request, reply) => {
      const data = body(request);
      const patch = data.preferences ?? data;
      const prefs = await tx(ctx, request, (session) =>
        notifications.updatePreferences(session, me(request).id, patch),
      );
      return ok(reply, { preferences: prefs });
    });

    app.get('/care/threads', { preHandler: signedIn }, async (request, reply) =>
      ok(reply, { threads: await care.threadsFor(reader(ctx, request).db, me(request).id, viewer(request)) }),
    );

    app.get('/care/:linkId/messages', { preHandler: signedIn }, async (request, reply) => {
      const db = reader(ctx, request).db;
      const userId = me(request).id;
      const link = await care.getLink(db, param(request, 'linkId'), userId);
      const rows = await care.listMessages(db, link, text(query(request).after) || null);
      return ok(reply, {
        link: await care.serializeLink(db, link, viewer(request)),
        messages: rows.map((m) => care.serializeMessage(m, userId)),
      });
    });

    app.post(
      '/care/:linkId/messages',
      {
        preHandler: [
          signedIn,
          rateLimit(
            ctx,
            'message',
            (req) => me(req).id,
            "You're sending messages too quickly.",
            'RATE_LIMITED',
          ),
        ],
      },
      async (request, reply) => {
        const data = body(request);
        return tx(ctx, request, async (session) => {
          const sender = me(request);
          const link = await care.getLink(session.db, param(request, 'linkId'), sender.id);
          const message = await care.postMessage(ctx, session, link, sender, text(data.body), {
            type: text(data.ref_type) || null,
            id: text(data.ref_id).slice(0, 64) || null,
          });
          return ok(reply, { message: care.serializeMessage(message, sender.id) }, 201);
        });
      },
    );

    app.post('/care/:linkId/messages/read', { preHandler: signedIn }, async (request, reply) => {
      const db = ctx.database.db;
      const userId = me(request).id;
      const link = await care.getLink(db, param(request, 'linkId'), userId);
      return ok(reply, { read: await care.markThreadRead(db, link, userId) });
    });
  };
}
