/**
 * Doctor workstation (web and desktop). Verified clinicians only (doctor, radiologist, admin); each
 * doctor sees only their own studies and their own care-linked patients. Signing locks a report.
 *
 * Studies
 *   GET    /doctor/analyzers                  GET /doctor/summary          GET /doctor/dashboard
 *   GET    /doctor/studies?filter=&q=&modality=&sort=&page=&page_size=
 *   POST   /doctor/studies                    multipart upload; analysed in the background
 *   POST   /doctor/studies/analyze            analyse every waiting draft whose model is installed now
 *   GET    /doctor/studies/:id                PATCH /doctor/studies/:id    DELETE /doctor/studies/:id
 *   POST   /doctor/studies/:id/analyze        POST /doctor/studies/:id/sign
 *   GET    /doctor/studies/:id/image?kind=preview|heatmap|original
 * Patients (care links)
 *   GET    /doctor/profile                    GET /doctor/patients?status=
 *   POST   /doctor/patients/invite            POST /doctor/patients/:link/respond   DELETE /doctor/patients/:link
 *   GET    /doctor/patients/:link/record?days=
 *   GET    /doctor/patients/:link/xrays/:id/image?kind=      GET /doctor/patients/:link/documents/:id/file
 *   POST   /doctor/patients/:link/xrays/:id/review
 * Consultations
 *   GET    /doctor/consults?status=&upcoming=1               POST /doctor/consults/:id/respond
 * Clinical tools
 *   GET    /doctor/tools                      calculators and record tools, with JSON Schemas
 *   POST   /doctor/tools/:key/run             run one (patient data needs the patient's AI consent
 *                                             when the caller is an AI assistant: X-MIPAAS-Client: mcp)
 */
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../../context.ts';
import type { Session } from '../../db/session.ts';
import { users } from '../../db/schema/index.ts';
import { rateLimit } from '../../hooks/rate-limit.ts';
import { requireClinician } from '../../hooks/require-clinician.ts';
import {
  body,
  fromAiClient,
  me,
  meta,
  param,
  query,
  reader,
  sendStoredFile,
  tx,
} from '../../http/route-helpers.ts';
import { clamp, flag, has, intParam, optionalInt, text, truthy, type Input } from '../../lib/coerce.ts';
import { AppError, notFound } from '../../lib/errors.ts';
import { ok } from '../../lib/http.ts';
import { readMultipart, requireFile, safeFilename } from '../../lib/uploads.ts';
import { recordAudit } from '../audit/audit.service.ts';
import { ensureShareCode, requireVerifiedEmail } from '../auth/accounts.service.ts';
import { clinicianProfile, serializeUser } from '../auth/users.ts';
import * as care from '../care/care.service.ts';
import { findTool, toolCatalog } from '../clinical-tools/registry.ts';
import { describeAnalyzers } from '../imaging/analyzers.ts';
import { queueAnalysis } from '../imaging/analysis.service.ts';
import { dicomMetadata } from '../imaging/dicom.ts';
import { unreadCount } from '../notifications/notify.service.ts';
import * as panel from './panel.service.ts';

const RESERVED_FIELDS = new Set(['file', 'analyzer', 'modality', 'patient_link_id']);

export function doctorRoutes(ctx: AppContext) {
  return (app: FastifyInstance): void => {
    const clinician = requireClinician();
    const canCreate = requireClinician('jobs:create', "You don't have permission to upload studies.");
    const canAnalyse = requireClinician('jobs:create', "You don't have permission to run analyses.");
    const canSign = requireClinician('reports:sign', "You don't have permission to sign reports.");
    const canReview = requireClinician('reports:sign', "You don't have permission to write reviews.");
    const canReadPhi = requireClinician('phi:read', "You don't have permission to read patient records.");

    const audit = (
      session: Session,
      request: FastifyRequest,
      action: string,
      resourceId: string | null,
      details?: Record<string, unknown>,
      resourceType = 'doctor_study',
    ) =>
      recordAudit(session, {
        action,
        meta: meta(request),
        user: me(request),
        resourceType,
        resourceId,
        details: details ?? null,
      });

    // ------------------------------------------------------------------------- catalogue and summary

    app.get('/doctor/analyzers', { preHandler: clinician }, async (_request, reply) =>
      ok(reply, { analyzers: await describeAnalyzers(ctx) }),
    );

    app.get('/doctor/summary', { preHandler: clinician }, async (request, reply) =>
      ok(reply, await panel.summary(reader(ctx, request).db, me(request).id)),
    );

    app.get('/doctor/dashboard', { preHandler: clinician }, async (request, reply) => {
      const db = reader(ctx, request).db;
      const uid = me(request).id;
      const [
        available,
        summary,
        urgent,
        recent,
        active,
        pending,
        requested,
        upcoming,
        unreadMessages,
        unreadNotes,
        analyzers,
      ] = await Promise.all([
        ctx.inference.availability(),
        panel.summary(db, uid),
        panel.listStudies(db, uid, { filter: 'urgent', sort: 'newest', page: 1, pageSize: 8 }),
        panel.listStudies(db, uid, { filter: 'all', sort: 'newest', page: 1, pageSize: 8 }),
        care.linksFor(db, uid, 'doctor', ['active']),
        care.linksFor(db, uid, 'doctor', ['pending']),
        care.listConsults(db, uid, 'doctor', { status: 'requested' }),
        care.listConsults(db, uid, 'doctor', { upcoming: true }),
        care.unreadMessages(db, uid, 'doctor'),
        unreadCount(db, uid),
        describeAnalyzers(ctx),
      ]);
      return ok(reply, {
        summary,
        urgent: urgent.studies
          .filter((s) => s.reportStatus === 'draft')
          .map((s) => panel.serializeStudy(s, available)),
        recent: recent.studies.map((s) => panel.serializeStudy(s, available)),
        patients: {
          active: active.length,
          pending_invites: await care.serializeLinks(
            db,
            pending.filter((l) => l.requestedBy === 'patient'),
            'doctor',
          ),
        },
        consults: {
          requested: await care.serializeConsults(db, requested.slice(0, 8), 'doctor'),
          upcoming: await care.serializeConsults(db, upcoming.slice(0, 8), 'doctor'),
        },
        inbox: { unread_messages: unreadMessages, unread_notifications: unreadNotes },
        analyzers,
      });
    });

    app.get('/doctor/profile', { preHandler: clinician }, async (request, reply) =>
      tx(ctx, request, async (session) => {
        const user = me(request);
        const profile = await clinicianProfile(session.db, user.id);
        if (profile?.verifiedAt) {
          await ensureShareCode(session.db, profile);
        }
        return ok(reply, { user: await serializeUser(session.db, user) });
      }),
    );

    // ------------------------------------------------------------------------- studies

    app.get('/doctor/studies', { preHandler: clinician }, async (request, reply) => {
      const q = query(request);
      const page = optionalInt(q.page);
      const pageSize = intParam(q.page_size, 50) || 50;
      const db = reader(ctx, request).db;
      const [{ studies, total }, available] = await Promise.all([
        panel.listStudies(db, me(request).id, {
          filter: text(q.filter) || 'all',
          q: text(q.q),
          modality: text(q.modality) || null,
          patientUserId: text(q.patient) || null,
          sort: text(q.sort) || 'newest',
          page,
          pageSize,
        }),
        ctx.inference.availability(),
      ]);
      return ok(reply, {
        studies: studies.map((s) => panel.serializeStudy(s, available)),
        total,
        page: page ?? 1,
        page_size: page ? clamp(pageSize, 1, panel.MAX_PAGE_SIZE) : studies.length,
      });
    });

    app.post(
      '/doctor/studies',
      {
        preHandler: [
          canCreate,
          rateLimit(ctx, 'upload', (req) => me(req).id, 'Too many uploads. Try again later.', 'RATE_LIMITED'),
        ],
      },
      async (request, reply) => {
        const form = await readMultipart(request, ctx.config.PATIENT_MAX_UPLOAD_BYTES);
        const file = requireFile(form);
        const fields: Input = Object.fromEntries(
          Object.entries(form.fields).filter(([k]) => !RESERVED_FIELDS.has(k)),
        );
        const uid = me(request).id;
        const study = await tx(ctx, request, async (session) => {
          let created = await panel.createStudy(ctx, session, uid, {
            blob: file.blob,
            filename: safeFilename(file.filename),
            fields,
            analyzerId: form.fields.analyzer ?? null,
            modality: form.fields.modality ?? null,
          });
          if (form.fields.patient_link_id) {
            created = await panel.linkPatient(session.db, created, uid, form.fields.patient_link_id);
          }
          await audit(session, request, 'doctor.study.upload', created.id, {
            analyzer: created.analyzerId,
            status: created.status,
          });
          return created;
        });
        await queueAnalysis(ctx, 'doctor_study', study.id);
        const fresh = await panel.getOwned(ctx.database.db, uid, study.id);
        request.log.info(
          { study_id: study.id, analyzer: fresh.analyzerId, status: fresh.status },
          'doctor_study_uploaded',
        );
        return ok(
          reply,
          { study: panel.serializeStudy(fresh, await ctx.inference.availability(), { detail: true }) },
          201,
        );
      },
    );

    app.post('/doctor/studies/analyze', { preHandler: canAnalyse }, async (request, reply) => {
      const uid = me(request).id;
      const available = await ctx.inference.availability();
      const { rows, ready } = await panel.waitingStudies(ctx.database.db, uid, available);
      const batch = ready.slice(0, 20);
      const queued = await tx(ctx, request, async (session) => {
        const prepared = [];
        for (const study of batch) {
          try {
            prepared.push(await panel.prepareReanalysis(ctx, session.db, study));
          } catch {
            // missing file or a concurrent change: counted as skipped below
          }
        }
        if (prepared.length > 0) {
          await audit(session, request, 'doctor.study.analyze_waiting', null, { queued: prepared.length });
        }
        return prepared;
      });
      await Promise.all(queued.map((s) => queueAnalysis(ctx, 'doctor_study', s.id)));
      const after = await Promise.all(queued.map((s) => panel.getOwned(ctx.database.db, uid, s.id)));
      const results: Record<string, number> = {};
      for (const s of after) {
        results[s.status] = (results[s.status] ?? 0) + 1;
      }
      if (batch.length > queued.length) {
        results.skipped = batch.length - queued.length;
      }
      return ok(reply, {
        attempted: batch.length,
        waiting: rows.length - batch.length,
        results,
        studies: after.map((s) => panel.serializeStudy(s, available)),
      });
    });

    app.get('/doctor/studies/:id', { preHandler: clinician }, async (request, reply) =>
      tx(ctx, request, async (session) => {
        const uid = me(request).id;
        const study = await panel.getOwned(session.db, uid, param(request, 'id'));
        await audit(session, request, 'doctor.study.view', study.id);
        const out: Record<string, unknown> = panel.serializeStudy(study, await ctx.inference.availability(), {
          detail: true,
        });
        if (study.contentType === 'application/dicom') {
          const blob = await ctx.files.doctors.read(study.storagePath);
          out.dicom_metadata = blob ? dicomMetadata(blob) : null;
        } else {
          out.dicom_metadata = null;
        }
        if (study.patientUserId) {
          const link = await care.activeLinkBetween(session.db, study.patientUserId, uid);
          out.patient_link = link ? await care.serializeLink(session.db, link, 'doctor') : null;
        }
        return ok(reply, { study: out });
      }),
    );

    app.patch('/doctor/studies/:id', { preHandler: clinician }, async (request, reply) => {
      const data = body(request);
      return tx(ctx, request, async (session) => {
        const uid = me(request).id;
        let study = await panel.updateStudy(
          session.db,
          await panel.getOwned(session.db, uid, param(request, 'id')),
          data,
        );
        if (has(data, 'patient_link_id')) {
          study = await panel.linkPatient(session.db, study, uid, text(data.patient_link_id) || null);
        }
        await audit(session, request, 'doctor.study.update', study.id, {
          fields: Object.keys(data).sort().slice(0, 20),
        });
        return ok(reply, {
          study: panel.serializeStudy(study, await ctx.inference.availability(), { detail: true }),
        });
      });
    });

    app.post('/doctor/studies/:id/analyze', { preHandler: canAnalyse }, async (request, reply) => {
      const uid = me(request).id;
      const study = await tx(ctx, request, async (session) => {
        const prepared = await panel.prepareReanalysis(
          ctx,
          session.db,
          await panel.getOwned(session.db, uid, param(request, 'id')),
        );
        await audit(session, request, 'doctor.study.analyze', prepared.id, { status: prepared.status });
        return prepared;
      });
      await queueAnalysis(ctx, 'doctor_study', study.id);
      const fresh = await panel.getOwned(ctx.database.db, uid, study.id);
      return ok(reply, {
        study: panel.serializeStudy(fresh, await ctx.inference.availability(), { detail: true }),
      });
    });

    app.post('/doctor/studies/:id/sign', { preHandler: canSign }, async (request, reply) =>
      tx(ctx, request, async (session) => {
        const user = me(request);
        const study = await panel.signStudy(
          ctx,
          session,
          await panel.getOwned(session.db, user.id, param(request, 'id')),
          user,
        );
        await audit(session, request, 'doctor.report.sign', study.id, {
          severity: study.severity,
          shared: Boolean(study.patientUserId),
        });
        return ok(reply, {
          study: panel.serializeStudy(study, await ctx.inference.availability(), { detail: true }),
        });
      }),
    );

    app.get('/doctor/studies/:id/image', { preHandler: clinician }, async (request, reply) => {
      const study = await panel.getOwned(reader(ctx, request).db, me(request).id, param(request, 'id'));
      const ref = panel.imageRef(study, text(query(request).kind) || 'preview');
      return sendStoredFile(reply, ctx.files.doctors, ref.rel, ref.contentType, ref.name, ref.attachment);
    });

    app.delete('/doctor/studies/:id', { preHandler: clinician }, async (request, reply) => {
      const rels = await tx(ctx, request, async (session) => {
        const study = await panel.getOwned(session.db, me(request).id, param(request, 'id'));
        const files = await panel.deleteStudy(session.db, study);
        await audit(session, request, 'doctor.study.delete', study.id);
        return files;
      });
      await ctx.files.doctors.delete(...rels);
      return ok(reply, { deleted: true });
    });

    // ------------------------------------------------------------------------- patients

    app.get('/doctor/patients', { preHandler: clinician }, async (request, reply) => {
      const status = text(query(request).status) || 'active';
      const statuses =
        status === 'pending'
          ? ['pending']
          : status === 'all'
            ? undefined
            : status === 'ended'
              ? ['declined', 'revoked']
              : ['active'];
      const db = reader(ctx, request).db;
      const uid = me(request).id;
      const links = await care.linksFor(db, uid, 'doctor', statuses);
      const [serialized, unread] = await Promise.all([
        care.serializeLinks(db, links, 'doctor'),
        care.unreadByLink(
          db,
          links.filter((l) => l.status === 'active').map((l) => l.id),
          uid,
        ),
      ]);
      return ok(reply, {
        patients: serialized.map((item, i) =>
          links[i]?.status === 'active' ? { ...item, unread_messages: unread.get(item.id) ?? 0 } : item,
        ),
      });
    });

    app.post(
      '/doctor/patients/invite',
      {
        preHandler: [
          clinician,
          rateLimit(
            ctx,
            'care_invite',
            (req) => me(req).id,
            'Too many invitations. Try again later.',
            'RATE_LIMITED',
          ),
        ],
      },
      async (request, reply) => {
        const data = body(request);
        return tx(ctx, request, async (session) => {
          const user = me(request);
          requireVerifiedEmail(user);
          const link = await care.doctorInvite(ctx, session, user, text(data.email), data.message);
          await audit(session, request, 'care.invite', link.id, { by: 'doctor' }, 'care_link');
          return ok(reply, { link: await care.serializeLink(session.db, link, 'doctor') }, 201);
        });
      },
    );

    app.post('/doctor/patients/:link/respond', { preHandler: clinician }, async (request, reply) => {
      const accept = truthy(body(request).accept);
      return tx(ctx, request, async (session) => {
        const user = me(request);
        const link = await care.respond(
          ctx,
          session,
          await care.getLink(session.db, param(request, 'link'), user.id),
          user,
          accept,
        );
        await audit(session, request, 'care.respond', link.id, { accept }, 'care_link');
        return ok(reply, { link: await care.serializeLink(session.db, link, 'doctor') });
      });
    });

    app.delete('/doctor/patients/:link', { preHandler: clinician }, async (request, reply) =>
      tx(ctx, request, async (session) => {
        const user = me(request);
        const link = await care.endLink(
          ctx,
          session,
          await care.getLink(session.db, param(request, 'link'), user.id),
          user,
        );
        await audit(session, request, 'care.end', link.id, undefined, 'care_link');
        return ok(reply, { link: await care.serializeLink(session.db, link, 'doctor') });
      }),
    );

    app.get('/doctor/patients/:link/record', { preHandler: canReadPhi }, async (request, reply) => {
      const days = clamp(intParam(query(request).days, 30) || 30, 7, 366);
      return tx(ctx, request, async (session) => {
        const link = await care.getLink(session.db, param(request, 'link'), me(request).id);
        const record = await care.sharedRecord(session.db, link, days);
        await audit(session, request, 'care.record.view', link.id, { scopes: record.scopes }, 'care_link');
        return ok(reply, record);
      });
    });

    app.get('/doctor/patients/:link/xrays/:id/image', { preHandler: canReadPhi }, async (request, reply) => {
      const kind = text(query(request).kind) || 'preview';
      const db = reader(ctx, request).db;
      const study = await care.patientXray(
        db,
        await care.getLink(db, param(request, 'link'), me(request).id),
        param(request, 'id'),
      );
      const rel =
        kind === 'original'
          ? study.storagePath
          : kind === 'preview'
            ? study.previewPath
            : kind === 'heatmap'
              ? study.heatmapPath
              : null;
      return sendStoredFile(
        reply,
        ctx.files.patients,
        rel,
        kind === 'original' ? study.contentType : 'image/png',
        kind === 'original' ? study.originalFilename : `xray-${kind}.png`,
        kind === 'original',
      );
    });

    app.get(
      '/doctor/patients/:link/documents/:id/file',
      { preHandler: canReadPhi },
      async (request, reply) => {
        const doc = await tx(ctx, request, async (session) => {
          const row = await care.patientDocument(
            session.db,
            await care.getLink(session.db, param(request, 'link'), me(request).id),
            param(request, 'id'),
          );
          await audit(session, request, 'care.document.view', row.id, undefined, 'document');
          return row;
        });
        const inline = text(query(request).download) !== '1' && doc.contentType !== 'application/dicom';
        return sendStoredFile(
          reply,
          ctx.files.patients,
          doc.storagePath,
          doc.contentType,
          doc.originalFilename,
          !inline,
        );
      },
    );

    app.post('/doctor/patients/:link/xrays/:id/review', { preHandler: canReview }, async (request, reply) => {
      const data = body(request);
      return tx(ctx, request, async (session) => {
        const user = me(request);
        const link = await care.getLink(session.db, param(request, 'link'), user.id);
        const study = await care.patientXray(session.db, link, param(request, 'id'));
        const review = await care.createReview(ctx, session, link, user, study, {
          impression: text(data.impression),
          recommendation: data.recommendation,
          urgency: text(data.urgency) || 'routine',
        });
        await audit(
          session,
          request,
          'care.review',
          review.id,
          { xray: study.id, urgency: review.urgency },
          'review',
        );
        return ok(reply, { review: care.serializeReview(review) }, 201);
      });
    });

    // ------------------------------------------------------------------------- consultations

    app.get('/doctor/consults', { preHandler: clinician }, async (request, reply) => {
      const db = reader(ctx, request).db;
      const rows = await care.listConsults(db, me(request).id, 'doctor', {
        status: text(query(request).status) || null,
        upcoming: flag(query(request).upcoming),
      });
      return ok(reply, { consults: await care.serializeConsults(db, rows, 'doctor') });
    });

    app.post('/doctor/consults/:id/respond', { preHandler: clinician }, async (request, reply) => {
      const data = body(request);
      return tx(ctx, request, async (session) => {
        const user = me(request);
        const consult = await care.respondConsult(
          ctx,
          session,
          await care.getConsult(session.db, param(request, 'id'), user.id),
          user,
          {
            action: text(data.action),
            scheduledAt: data.scheduled_at,
            note: data.note,
          },
        );
        await audit(
          session,
          request,
          'consult.respond',
          consult.id,
          { action: text(data.action) },
          'consult',
        );
        return ok(reply, { consult: await care.serializeConsult(session.db, consult, 'doctor') });
      });
    });

    // ------------------------------------------------------------------------- clinical tools

    app.get('/doctor/tools', { preHandler: clinician }, async (_request, reply) =>
      ok(reply, { tools: toolCatalog() }),
    );

    app.post(
      '/doctor/tools/:key/run',
      {
        preHandler: [
          clinician,
          rateLimit(
            ctx,
            'clinical_tool',
            (req) => me(req).id,
            'Too many tool runs. Try again later.',
            'RATE_LIMITED',
          ),
        ],
      },
      async (request, reply) => {
        const tool = findTool(param(request, 'key'));
        if (!tool) {
          throw notFound('Unknown tool.', 'unknown_tool');
        }
        const parsed = tool.input.safeParse(request.body ?? {});
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          const field = issue?.path.join('.') ?? '';
          throw new AppError(
            `${field ? `'${field}': ` : ''}${issue?.message ?? 'Invalid input.'}`,
            422,
            'VALIDATION_ERROR',
          );
        }
        const doctor = me(request);
        return tx(ctx, request, async (session) => {
          const run = await tool.run(ctx, session.db, doctor, parsed.data);
          if (run.subjectId && fromAiClient(request)) {
            // An AI assistant is a model outside MIPAAS: the patient's AI consent applies.
            const [subject] = await session.db
              .select({ at: users.aiConsentAt })
              .from(users)
              .where(eq(users.id, run.subjectId));
            if (!subject?.at) {
              throw new AppError(
                "This patient hasn't allowed AI processing of their record, so it can't be sent to an AI assistant.",
                409,
                'consent_required',
              );
            }
          }
          await audit(
            session,
            request,
            'doctor.tool.run',
            run.subjectId,
            { tool: tool.key, client: fromAiClient(request) ? 'mcp' : 'app', ...run.audit },
            'clinical_tool',
          );
          return ok(reply, { tool: tool.key, result: run.result });
        });
      },
    );
  };
}
