/**
 * Administration (role admin; permissions users:manage and audit:read).
 *
 *   GET   /admin/overview                    counts for the dashboard
 *   GET   /admin/users?q=&role=&page=&page_size=      PATCH /admin/users/:id {role?, is_active?, email_verified?}
 *   GET   /admin/doctors/pending             POST /admin/doctors/:id/verify {note?}   POST /admin/doctors/:id/reject {reason}
 *   GET   /admin/audit?action=&user=&status=&page=     the audit trail (audit:read)
 *   GET   /admin/outbox?status=&page=        e-mails the platform produced
 *   GET   /admin/agents?days=30              per AI agent: runs, failures, model use, withheld text, reviews
 *   GET   /database/stats                    row counts per table (users:manage)
 */
import {
  and,
  count,
  desc,
  eq,
  getTableName,
  gte,
  inArray,
  is,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../../context.ts';
import {
  auditLogs,
  careLinks,
  clinicianProfiles,
  consultRequests,
  doctorStudies,
  emailOutbox,
  users,
  xrayStudies,
} from '../../db/schema/index.ts';
import * as schema from '../../db/schema/index.ts';
import { requirePermission } from '../../hooks/require-permission.ts';
import { body, me, meta, param, query, reader, tx } from '../../http/route-helpers.ts';
import { clamp, cleanText, containsPattern, has, intParam, text, truthy } from '../../lib/coerce.ts';
import { fail, ok } from '../../lib/http.ts';
import { parseJson } from '../../lib/json.ts';
import { iso } from '../../lib/time.ts';
import { recordAudit } from '../audit/audit.service.ts';
import * as accounts from '../auth/accounts.service.ts';
import { revokeAllSessions } from '../auth/sessions.service.ts';
import { findUser, serializeClinician, serializeUser } from '../auth/users.ts';
import * as agents from '../agents/agents.service.ts';
import { isRole } from '../rbac/rbac.ts';

function page(request: FastifyRequest): { page: number; size: number } {
  return {
    page: Math.max(1, intParam(query(request).page, 1)),
    size: clamp(intParam(query(request).page_size, 25), 1, 100),
  };
}


export function adminRoutes(ctx: AppContext) {
  return (app: FastifyInstance): void => {
    const manageUsers = requirePermission(ctx, 'users:manage');
    const readAudit = requirePermission(ctx, 'audit:read');

    const userRow = async (db: typeof ctx.database.db, user: typeof users.$inferSelect) => ({
      ...(await serializeUser(db, user)),
      is_active: user.isActive,
    });

    app.get('/admin/overview', { preHandler: manageUsers }, async (request, reply) => {
      const db = reader(ctx, request).db;
      const week = new Date(Date.now() - 7 * 86_400_000);
      const day = new Date(Date.now() - 86_400_000);
      const countOf = async (table: PgTable, where?: SQL): Promise<number> =>
        (await db.select({ n: count() }).from(table).where(where))[0]?.n ?? 0;
      const [
        byRole,
        newUsers,
        unverified,
        mfa,
        verified,
        linksActive,
        linksPending,
        consultsOpen,
        xrays,
        xrays7d,
        studies,
        signed,
        events24h,
        denied24h,
        mailFailed,
        mailQueued,
      ] = await Promise.all([
        db.select({ role: users.role, n: count() }).from(users).groupBy(users.role),
        countOf(users, gte(users.createdAt, week)),
        countOf(users, isNull(users.emailVerifiedAt)),
        countOf(users, eq(users.isMfaEnabled, true)),
        countOf(clinicianProfiles, isNotNull(clinicianProfiles.verifiedAt)),
        countOf(careLinks, eq(careLinks.status, 'active')),
        countOf(careLinks, eq(careLinks.status, 'pending')),
        countOf(consultRequests, inArray(consultRequests.status, ['requested', 'scheduled'])),
        countOf(xrayStudies),
        countOf(xrayStudies, gte(xrayStudies.createdAt, week)),
        countOf(doctorStudies),
        countOf(doctorStudies, eq(doctorStudies.reportStatus, 'signed')),
        countOf(auditLogs, gte(auditLogs.createdAt, day)),
        countOf(auditLogs, and(gte(auditLogs.createdAt, day), ne(auditLogs.status, 'success'))),
        countOf(emailOutbox, eq(emailOutbox.status, 'failed')),
        countOf(emailOutbox, eq(emailOutbox.status, 'queued')),
      ]);
      const roles = Object.fromEntries(byRole.map((r) => [r.role, r.n]));
      return ok(reply, {
        users: {
          total: byRole.reduce((sum, r) => sum + r.n, 0),
          by_role: roles,
          new_7d: newUsers,
          unverified_email: unverified,
          mfa_enabled: mfa,
        },
        doctors: { pending: roles.doctor_pending ?? 0, verified },
        care: { links_active: linksActive, links_pending: linksPending, consults_open: consultsOpen },
        imaging: {
          patient_xrays: xrays,
          patient_xrays_7d: xrays7d,
          doctor_studies: studies,
          signed_reports: signed,
        },
        audit: { events_24h: events24h, denied_24h: denied24h },
        mail: { failed: mailFailed, queued: mailQueued },
      });
    });

    app.get('/admin/users', { preHandler: manageUsers }, async (request, reply) => {
      const { page: pageNo, size } = page(request);
      const term = text(query(request).q).trim().toLowerCase().slice(0, 100);
      const role = text(query(request).role).trim();
      const pattern = containsPattern(term);
      const where = and(
        term
          ? or(
              sql`lower(${users.email}) like ${pattern}`,
              sql`lower(${users.username}) like ${pattern}`,
              sql`lower(coalesce(${users.firstName}, '')) like ${pattern}`,
              sql`lower(coalesce(${users.lastName}, '')) like ${pattern}`,
              sql`lower(coalesce(${users.organization}, '')) like ${pattern}`,
            )
          : undefined,
        isRole(role) ? eq(users.role, role) : undefined,
      );
      const db = reader(ctx, request).db;
      const [totalRow] = await db.select({ n: count() }).from(users).where(where);
      const rows = await db
        .select()
        .from(users)
        .where(where)
        .orderBy(desc(users.createdAt))
        .offset((pageNo - 1) * size)
        .limit(size);
      return ok(reply, {
        users: await Promise.all(rows.map((u) => userRow(db, u))),
        total: totalRow?.n ?? 0,
        page: pageNo,
        page_size: size,
      });
    });

    app.patch('/admin/users/:id', { preHandler: manageUsers }, async (request, reply) => {
      const data = body(request);
      return tx(ctx, request, async (session) => {
        const user = await findUser(session.db, param(request, 'id'));
        if (!user) {
          return fail(reply, 'User not found.', 404);
        }
        const actor = me(request);
        const changes: Partial<typeof users.$inferInsert> = {};
        const log: Record<string, [unknown, unknown]> = {};
        let revoke = false;
        if (has(data, 'role')) {
          const role = text(data.role);
          if (!isRole(role)) {
            return fail(reply, 'Unknown role.', 422);
          }
          if (user.id === actor.id && role !== 'admin') {
            return fail(reply, "You can't remove your own administrator role.", 409);
          }
          if (user.role !== role) {
            log.role = [user.role, role];
            changes.role = role;
            revoke = true;
          }
        }
        if (has(data, 'is_active')) {
          const active = truthy(data.is_active);
          if (user.id === actor.id && !active) {
            return fail(reply, "You can't deactivate your own account.", 409);
          }
          if (user.isActive !== active) {
            log.is_active = [user.isActive, active];
            changes.isActive = active;
            revoke ||= !active;
          }
        }
        if (truthy(data.email_verified) && user.emailVerifiedAt === null) {
          changes.emailVerifiedAt = new Date();
          log.email_verified = [false, true];
        }
        let updated = user;
        if (Object.keys(changes).length > 0) {
          [updated = user] = await session.db
            .update(users)
            .set(changes)
            .where(eq(users.id, user.id))
            .returning();
          if (revoke) {
            await revokeAllSessions(session.db, user.id); // permissions changed: sign in again
          }
          await recordAudit(session, {
            action: 'admin.user.update',
            meta: meta(request),
            user: actor,
            resourceType: 'user',
            resourceId: user.id,
            details: log,
          });
        }
        return ok(reply, { user: await userRow(session.db, updated) });
      });
    });

    app.get('/admin/doctors/pending', { preHandler: manageUsers }, async (request, reply) => {
      const db = reader(ctx, request).db;
      const rows = await accounts.pendingDoctors(db);
      return ok(reply, {
        doctors: await Promise.all(
          rows.map(async ({ user, profile }) => ({
            ...(await userRow(db, user)),
            clinician: serializeClinician(profile),
          })),
        ),
      });
    });

    app.post('/admin/doctors/:id/verify', { preHandler: manageUsers }, async (request, reply) =>
      tx(ctx, request, async (session) => {
        const user = await findUser(session.db, param(request, 'id'));
        if (!user) {
          return fail(reply, 'User not found.', 404);
        }
        const actor = me(request);
        await accounts.verifyDoctor(ctx, session, user, actor.email, cleanText(body(request).note, 500));
        await recordAudit(session, {
          action: 'admin.doctor.verify',
          meta: meta(request),
          user: actor,
          resourceType: 'user',
          resourceId: user.id,
        });
        return ok(reply, { user: await userRow(session.db, (await findUser(session.db, user.id)) ?? user) });
      }),
    );

    app.post('/admin/doctors/:id/reject', { preHandler: manageUsers }, async (request, reply) =>
      tx(ctx, request, async (session) => {
        const user = await findUser(session.db, param(request, 'id'));
        if (!user) {
          return fail(reply, 'User not found.', 404);
        }
        const actor = me(request);
        const reason = text(body(request).reason);
        await accounts.rejectDoctor(ctx, session, user, actor.email, reason);
        await recordAudit(session, {
          action: 'admin.doctor.reject',
          meta: meta(request),
          user: actor,
          resourceType: 'user',
          resourceId: user.id,
          details: { reason },
        });
        return ok(reply, { user: await userRow(session.db, user) });
      }),
    );

    app.get('/admin/audit', { preHandler: readAudit }, async (request, reply) => {
      const { page: pageNo, size } = page(request);
      const action = text(query(request).action).trim().slice(0, 100);
      const who = text(query(request).user).trim().toLowerCase().slice(0, 100);
      const status = text(query(request).status).trim().slice(0, 50);
      const where = and(
        action
          ? sql`${auditLogs.action} like ${`${action.replace(/[\\%_]/gu, (c) => `\\${c}`)}%`}`
          : undefined,
        who ? sql`lower(coalesce(${auditLogs.username}, '')) like ${containsPattern(who)}` : undefined,
        status ? eq(auditLogs.status, status) : undefined,
      );
      const db = reader(ctx, request).db;
      const [totalRow] = await db.select({ n: count() }).from(auditLogs).where(where);
      const rows = await db
        .select()
        .from(auditLogs)
        .where(where)
        .orderBy(desc(auditLogs.createdAt))
        .offset((pageNo - 1) * size)
        .limit(size);
      return ok(reply, {
        events: rows.map((r) => ({
          id: r.id,
          timestamp: iso(r.createdAt),
          user_id: r.userId,
          username: r.username,
          action: r.action,
          resource_type: r.resourceType,
          resource_id: r.resourceId,
          status: r.status,
          ip_address: r.ipAddress,
          user_agent: r.userAgent,
          details: parseJson<unknown>(r.detailsJson, r.detailsJson ? { unreadable: true } : null),
        })),
        total: totalRow?.n ?? 0,
        page: pageNo,
        page_size: size,
      });
    });

    app.get('/admin/agents', { preHandler: manageUsers }, async (request, reply) => {
      const days = clamp(intParam(query(request).days, 30), 1, 365);
      const db = reader(ctx, request).db;
      const [consented] = await db.select({ n: count() }).from(users).where(isNotNull(users.aiConsentAt));
      return ok(reply, {
        days,
        agents: await agents.stats(ctx, db, days),
        service_configured: ctx.agents.configured,
        consented_patients: consented?.n ?? 0,
      });
    });

    app.get('/admin/outbox', { preHandler: manageUsers }, async (request, reply) => {
      const { page: pageNo, size } = page(request);
      const status = text(query(request).status).trim().slice(0, 20);
      // Bodies contain live verification and reset links for other people's accounts: readable only in
      // the development inbox modes. With real SMTP delivery an administrator sees who was mailed and
      // whether it worked, not the content.
      const showBodies = ctx.config.MAIL_BACKEND !== 'smtp';
      const where = status ? eq(emailOutbox.status, status) : undefined;
      const db = reader(ctx, request).db;
      const [totalRow] = await db.select({ n: count() }).from(emailOutbox).where(where);
      const rows = await db
        .select()
        .from(emailOutbox)
        .where(where)
        .orderBy(desc(emailOutbox.createdAt))
        .offset((pageNo - 1) * size)
        .limit(size);
      return ok(reply, {
        emails: rows.map((r) => ({
          id: r.id,
          to: r.toAddress,
          subject: r.subject,
          kind: r.kind,
          status: r.status,
          error: r.error,
          text: showBodies ? r.textBody : null,
          created_at: iso(r.createdAt),
          sent_at: iso(r.sentAt),
        })),
        total: totalRow?.n ?? 0,
        page: pageNo,
        page_size: size,
        bodies_visible: showBodies,
      });
    });

    app.get('/database/stats', { preHandler: manageUsers }, async (request, reply) => {
      const db = reader(ctx, request).db;
      const tables = Object.values(schema).filter((value) => is(value, PgTable));
      const counts = await Promise.all(
        tables.map(
          async (table) =>
            [getTableName(table), (await db.select({ n: count() }).from(table))[0]?.n ?? 0] as const,
        ),
      );
      return ok(reply, {
        dialect: 'postgresql',
        total_tables: counts.length,
        tables: Object.fromEntries(counts),
      });
    });
  };
}
