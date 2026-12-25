/**
 * Patient portal (EHR). Every route needs a patient account and only touches that patient's rows.
 *
 * Record
 *   GET    /patient/overview?date=           GET|PUT /patient/profile
 *   GET    /patient/logs?days=&date=          POST /patient/logs        DELETE /patient/logs/:id
 *   GET    /patient/medications               POST /patient/medications PATCH|DELETE /patient/medications/:id
 *   GET    /patient/medications/day?date=     POST /patient/medications/:id/doses
 *   GET    /patient/documents                 POST /patient/documents (multipart)
 *   GET    /patient/documents/:id/file        DELETE /patient/documents/:id
 *   GET    /patient/xrays                     POST /patient/xrays (multipart; queues the AI screening)
 *   GET    /patient/xrays/:id                 GET /patient/xrays/:id/image?kind=original|preview|heatmap
 *   DELETE /patient/xrays/:id                 GET /patient/export
 * Care team
 *   GET    /patient/doctors?q=                GET /patient/care-team?status=
 *   POST   /patient/care-team/invite          POST /patient/care-team/:id/respond
 *   PATCH  /patient/care-team/:id             DELETE /patient/care-team/:id
 *   GET    /patient/consults                  POST /patient/consults    POST /patient/consults/:id/cancel
 *   GET    /patient/reports                   GET /patient/reports/:id  GET /patient/reports/:id/image?kind=
 */
import { and, count, desc, eq, type SQL } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../../context.ts';
import type { Database } from '../../db/client.ts';
import type { Session } from '../../db/session.ts';
import {
  dailyLogs,
  doctorStudies,
  patientDocuments,
  patientMedications,
  xrayStudies,
  type PatientDocument,
  type PatientMedication,
  type XrayStudy,
} from '../../db/schema/index.ts';
import { rateLimit } from '../../hooks/rate-limit.ts';
import { requirePatient } from '../../hooks/require-patient.ts';
import { body, me, meta, param, query, reader, sendStoredFile, tx } from '../../http/route-helpers.ts';
import { clamp, intParam, text, truthy } from '../../lib/coerce.ts';
import { AppError, invalid, notFound } from '../../lib/errors.ts';
import { fail, ok } from '../../lib/http.ts';
import { dayParam, parseDay } from '../../lib/time.ts';
import { readMultipart, requireFile, safeFilename, sha256Hex, sniffType } from '../../lib/uploads.ts';
import { recordAudit } from '../audit/audit.service.ts';
import { requireVerifiedEmail } from '../auth/accounts.service.ts';
import * as care from '../care/care.service.ts';
import * as panel from '../doctor/panel.service.ts';
import { getAnalyzer } from '../imaging/analyzers.ts';
import { queueAnalysis } from '../imaging/analysis.service.ts';
import { unreadCount } from '../notifications/notify.service.ts';
import * as ehr from './ehr.service.ts';

type PatientTable =
  typeof dailyLogs | typeof patientMedications | typeof patientDocuments | typeof xrayStudies;

export function patientRoutes(ctx: AppContext) {
  return (app: FastifyInstance): void => {
    const audit = (
      session: Session,
      request: FastifyRequest,
      action: string,
      resourceType: string,
      resourceId?: string | null,
      details?: Record<string, unknown>,
    ) =>
      recordAudit(session, {
        action,
        meta: meta(request),
        user: me(request),
        resourceType,
        resourceId: resourceId ?? null,
        details: details ?? null,
      });

    /** The patient's own row, or 404 (another patient's id looks exactly like a missing one). */
    async function firstOrNotFound<Row>(rows: Promise<Row[]>): Promise<Row> {
      const [row] = await rows;
      if (!row) {
        throw notFound();
      }
      return row;
    }

    const ownedLog = (db: Database, id: string, userId: string) =>
      firstOrNotFound(
        db
          .select()
          .from(dailyLogs)
          .where(and(eq(dailyLogs.id, id), eq(dailyLogs.userId, userId))),
      );
    const ownedMedication = (db: Database, id: string, userId: string) =>
      firstOrNotFound(
        db
          .select()
          .from(patientMedications)
          .where(and(eq(patientMedications.id, id), eq(patientMedications.userId, userId))),
      );
    const ownedDocument = (db: Database, id: string, userId: string) =>
      firstOrNotFound(
        db
          .select()
          .from(patientDocuments)
          .where(and(eq(patientDocuments.id, id), eq(patientDocuments.userId, userId))),
      );
    const ownedXray = (db: Database, id: string, userId: string) =>
      firstOrNotFound(
        db
          .select()
          .from(xrayStudies)
          .where(and(eq(xrayStudies.id, id), eq(xrayStudies.userId, userId))),
      );

    app.addHook('preHandler', requirePatient);

    // ------------------------------------------------------------------------- overview and profile

    app.get('/patient/overview', async (request, reply) => {
      const day = dayParam(query(request).date);
      const db = reader(ctx, request).db;
      const user = me(request);
      const uid = user.id;
      const countOf = async (
        table: PatientTable | typeof doctorStudies,
        where: SQL | undefined,
      ): Promise<number> => (await db.select({ n: count() }).from(table).where(where))[0]?.n ?? 0;

      // Independent reads run concurrently: the page costs the slowest query, not the sum of them.
      const [
        profile,
        medsToday,
        latestXrays,
        latest,
        adherence7d,
        streak,
        active,
        pending,
        upcoming,
        counts,
      ] = await Promise.all([
        ehr.getOrCreateProfile(db, uid),
        ehr.medicationDay(db, uid, day),
        ehr.listXrays(db, uid, 1),
        ehr.latestReadings(db, uid),
        ehr.adherence(db, uid, day, 7),
        ehr.loggingStreak(db, uid, day),
        care.linksFor(db, uid, 'patient', ['active']),
        care.linksFor(db, uid, 'patient', ['pending']),
        care.listConsults(db, uid, 'patient', { upcoming: true }),
        Promise.all([
          countOf(dailyLogs, and(eq(dailyLogs.userId, uid), eq(dailyLogs.logDate, day))),
          countOf(dailyLogs, eq(dailyLogs.userId, uid)),
          countOf(
            patientMedications,
            and(eq(patientMedications.userId, uid), eq(patientMedications.isActive, true)),
          ),
          countOf(patientDocuments, eq(patientDocuments.userId, uid)),
          countOf(xrayStudies, eq(xrayStudies.userId, uid)),
          countOf(
            doctorStudies,
            and(eq(doctorStudies.patientUserId, uid), eq(doctorStudies.reportStatus, 'signed')),
          ),
        ]),
      ]);
      const [checkIns, logs, medications, documents, xrays, reports] = counts;
      const slots = medsToday.flatMap((m) => m.doses);
      const invitations = pending.filter((l) => l.requestedBy === 'doctor');
      const [doctorLinks, pendingInvites, unreadMessages, unreadNotifications, nextConsult] =
        await Promise.all([
          care.serializeLinks(db, active, 'patient'),
          care.serializeLinks(db, invitations, 'patient'),
          care.unreadMessages(db, uid, 'patient'),
          unreadCount(db, uid),
          upcoming[0] ? care.serializeConsult(db, upcoming[0], 'patient') : Promise.resolve(null),
        ]);
      return ok(reply, {
        date: day,
        profile: ehr.serializeProfile(profile),
        latest,
        today: {
          check_ins: checkIns,
          doses_scheduled: slots.length,
          doses_taken: slots.filter((s) => s.status === 'taken').length,
        },
        medications_today: medsToday,
        adherence_7d: adherence7d,
        streak_days: streak,
        latest_xray: latestXrays[0] ? ehr.serializeXray(latestXrays[0]) : null,
        counts: { logs, medications, documents, xrays },
        care: {
          doctors: doctorLinks.map((l) => ('doctor' in l ? l.doctor : null)),
          pending_invites: pendingInvites,
          unread_messages: unreadMessages,
          unread_notifications: unreadNotifications,
          next_consult: nextConsult,
          reports,
        },
        email_verified: user.emailVerifiedAt !== null,
      });
    });

    app.get('/patient/profile', async (request, reply) =>
      ok(reply, {
        profile: ehr.serializeProfile(await ehr.getOrCreateProfile(reader(ctx, request).db, me(request).id)),
      }),
    );

    app.put('/patient/profile', async (request, reply) => {
      const data = body(request);
      return tx(ctx, request, async (session) => {
        const profile = await ehr.updateProfile(
          session.db,
          await ehr.getOrCreateProfile(session.db, me(request).id),
          data,
        );
        await audit(session, request, 'ehr.profile.update', 'patient_profile', profile.id, {
          fields: Object.keys(data).sort().slice(0, 20),
        });
        return ok(reply, { profile: ehr.serializeProfile(profile) });
      });
    });

    // ------------------------------------------------------------------------- daily logs

    app.get('/patient/logs', async (request, reply) => {
      const days = clamp(intParam(query(request).days, 30), 1, 366);
      const until = dayParam(query(request).date);
      const logs = await ehr.listLogs(reader(ctx, request).db, me(request).id, days, until);
      return ok(reply, { logs: logs.map(ehr.serializeLog), days, until });
    });

    app.post('/patient/logs', async (request, reply) =>
      tx(ctx, request, async (session) => {
        const user = me(request);
        const log = await ehr.createLog(session.db, user.id, body(request));
        await audit(session, request, 'ehr.log.create', 'daily_log', log.id);
        await care.alertOnVitals(ctx, session, user, log);
        return ok(reply, { log: ehr.serializeLog(log), alerts: care.vitalsAlerts(log) }, 201);
      }),
    );

    app.delete('/patient/logs/:id', async (request, reply) =>
      tx(ctx, request, async (session) => {
        const log = await ownedLog(session.db, param(request, 'id'), me(request).id);
        await session.db.delete(dailyLogs).where(eq(dailyLogs.id, log.id));
        await audit(session, request, 'ehr.log.delete', 'daily_log', log.id);
        return ok(reply, { deleted: true });
      }),
    );

    // ------------------------------------------------------------------------- medicines

    app.get('/patient/medications', async (request, reply) =>
      ok(reply, {
        medications: (await ehr.listMedications(reader(ctx, request).db, me(request).id)).map(
          ehr.serializeMedication,
        ),
      }),
    );

    app.post('/patient/medications', async (request, reply) =>
      tx(ctx, request, async (session) => {
        const values = ehr.medicationValues(body(request), null);
        const [med] = await session.db
          .insert(patientMedications)
          .values({ userId: me(request).id, isActive: true, timesJson: '[]', name: '', ...values })
          .returning();
        if (!med) {
          throw new Error('insert returned no row');
        }
        await audit(session, request, 'ehr.medication.create', 'medication', med.id);
        return ok(reply, { medication: ehr.serializeMedication(med) }, 201);
      }),
    );

    app.patch('/patient/medications/:id', async (request, reply) =>
      tx(ctx, request, async (session) => {
        const existing: PatientMedication = await ownedMedication(
          session.db,
          param(request, 'id'),
          me(request).id,
        );
        const changes = ehr.medicationValues(body(request), existing);
        const [med] = Object.keys(changes).length
          ? await session.db
              .update(patientMedications)
              .set(changes)
              .where(eq(patientMedications.id, existing.id))
              .returning()
          : [existing];
        await audit(session, request, 'ehr.medication.update', 'medication', existing.id);
        return ok(reply, { medication: ehr.serializeMedication(med ?? existing) });
      }),
    );

    app.delete('/patient/medications/:id', async (request, reply) =>
      tx(ctx, request, async (session) => {
        const med = await ownedMedication(session.db, param(request, 'id'), me(request).id);
        await session.db.delete(patientMedications).where(eq(patientMedications.id, med.id));
        await audit(session, request, 'ehr.medication.delete', 'medication', med.id);
        return ok(reply, { deleted: true });
      }),
    );

    app.get('/patient/medications/day', async (request, reply) => {
      const day = dayParam(query(request).date);
      const db = reader(ctx, request).db;
      const uid = me(request).id;
      return ok(reply, {
        date: day,
        items: await ehr.medicationDay(db, uid, day),
        adherence_7d: await ehr.adherence(db, uid, day, 7),
        adherence_30d: await ehr.adherence(db, uid, day, 30),
      });
    });

    app.post('/patient/medications/:id/doses', async (request, reply) => {
      const data = body(request);
      return tx(ctx, request, async (session) => {
        const uid = me(request).id;
        const med = await ownedMedication(session.db, param(request, 'id'), uid);
        const dose = await ehr.recordDose(session.db, uid, med, data);
        await audit(session, request, 'ehr.dose.record', 'medication', med.id, {
          slot: data.slot ?? null,
          status: data.status ?? null,
        });
        return ok(reply, { status: dose?.status ?? null });
      });
    });

    // ------------------------------------------------------------------------- documents

    app.get('/patient/documents', async (request, reply) => {
      const docs = await reader(ctx, request)
        .db.select()
        .from(patientDocuments)
        .where(eq(patientDocuments.userId, me(request).id))
        .orderBy(desc(patientDocuments.createdAt));
      return ok(reply, { documents: docs.map(ehr.serializeDocument) });
    });

    app.post(
      '/patient/documents',
      {
        preHandler: rateLimit(
          ctx,
          'upload',
          (req) => me(req).id,
          'Too many uploads. Try again later.',
          'RATE_LIMITED',
        ),
      },
      async (request, reply) => {
        const form = await readMultipart(request, ctx.config.PATIENT_MAX_UPLOAD_BYTES);
        const file = requireFile(form);
        const sniffed = sniffType(file.blob);
        if (!sniffed) {
          throw new AppError('Upload a PDF, JPG, PNG, WEBP or DICOM file.', 415, 'UNSUPPORTED_MEDIA_TYPE');
        }
        const category = form.fields.category ?? 'other';
        if (!ehr.DOCUMENT_CATEGORIES.has(category)) {
          throw invalid('Choose a category.');
        }
        const filename = safeFilename(file.filename);
        const title =
          (form.fields.title ?? '').trim().slice(0, 200) || filename.replace(/\.[^.]*$/u, '') || filename;
        const recordDate = parseDay(form.fields.record_date, 'record_date');
        const uid = me(request).id;
        const rel = await ctx.files.patients.save(uid, 'documents', file.blob, sniffed.extension);
        try {
          return await tx(ctx, request, async (session) => {
            const [doc] = await session.db
              .insert(patientDocuments)
              .values({
                userId: uid,
                title,
                category,
                recordDate,
                provider: (form.fields.provider ?? '').trim().slice(0, 150) || null,
                notes: (form.fields.notes ?? '').trim().slice(0, 2000) || null,
                originalFilename: filename,
                contentType: sniffed.contentType,
                sizeBytes: file.blob.length,
                sha256: sha256Hex(file.blob),
                storagePath: rel,
              })
              .returning();
            if (!doc) {
              throw new Error('insert returned no row');
            }
            await audit(session, request, 'ehr.document.upload', 'document', doc.id, {
              category,
              bytes: file.blob.length,
            });
            return ok(reply, { document: ehr.serializeDocument(doc) }, 201);
          });
        } catch (error) {
          await ctx.files.patients.delete(rel);
          throw error;
        }
      },
    );

    app.get('/patient/documents/:id/file', async (request, reply) => {
      const doc: PatientDocument = await tx(ctx, request, async (session) => {
        const row = await ownedDocument(session.db, param(request, 'id'), me(request).id);
        await audit(session, request, 'ehr.document.download', 'document', row.id);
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
    });

    app.delete('/patient/documents/:id', async (request, reply) => {
      const rel = await tx(ctx, request, async (session) => {
        const doc = await ownedDocument(session.db, param(request, 'id'), me(request).id);
        await session.db.delete(patientDocuments).where(eq(patientDocuments.id, doc.id));
        await audit(session, request, 'ehr.document.delete', 'document', doc.id);
        return doc.storagePath;
      });
      await ctx.files.patients.delete(rel);
      return ok(reply, { deleted: true });
    });

    // ------------------------------------------------------------------------- X-rays

    app.get('/patient/xrays', async (request, reply) => {
      const db = reader(ctx, request).db;
      const uid = me(request).id;
      const studies = await ehr.listXrays(db, uid);
      const reviewed = await care.reviewedTargets(db, uid);
      return ok(reply, {
        xrays: studies.map((s) => ({ ...ehr.serializeXray(s), reviewed: reviewed.has(s.id) })),
      });
    });

    app.post(
      '/patient/xrays',
      {
        preHandler: rateLimit(
          ctx,
          'upload',
          (req) => me(req).id,
          'Too many uploads. Try again later.',
          'RATE_LIMITED',
        ),
      },
      async (request, reply) => {
        const form = await readMultipart(request, ctx.config.PATIENT_MAX_UPLOAD_BYTES);
        const file = requireFile(form);
        const filename = safeFilename(file.filename);
        const sniffed = sniffType(file.blob);
        const analyzer = getAnalyzer('chest_xray');
        const rejected = analyzer
          ? analyzer.rejects(file.blob)
          : 'Chest X-ray screening is not configured on this server.';
        if (!sniffed || sniffed.contentType === 'application/pdf' || rejected) {
          throw new AppError(
            rejected || 'Upload a chest X-ray as DICOM (.dcm), JPG, PNG or WEBP.',
            415,
            'UNSUPPORTED_MEDIA_TYPE',
          );
        }
        const takenOn = parseDay(form.fields.taken_on, 'taken_on');
        const uid = me(request).id;
        const rel = await ctx.files.patients.save(uid, 'xray', file.blob, sniffed.extension);
        let study: XrayStudy;
        try {
          study = await tx(ctx, request, async (session) => {
            const [row] = await session.db
              .insert(xrayStudies)
              .values({
                userId: uid,
                title: (form.fields.title ?? '').trim().slice(0, 200) || null,
                takenOn,
                originalFilename: filename,
                contentType: sniffed.contentType,
                sizeBytes: file.blob.length,
                sha256: sha256Hex(file.blob),
                storagePath: rel,
                status: 'processing',
              })
              .returning();
            if (!row) {
              throw new Error('insert returned no row');
            }
            await audit(session, request, 'ehr.xray.upload', 'xray_study', row.id, {
              status: row.status,
              bytes: file.blob.length,
            });
            return row;
          });
        } catch (error) {
          await ctx.files.patients.delete(rel);
          throw error;
        }
        // The model runs in the worker; most uploads finish within the wait and answer with the result.
        await queueAnalysis(ctx, 'patient_xray', study.id);
        const [fresh] = await ctx.database.db.select().from(xrayStudies).where(eq(xrayStudies.id, study.id));
        request.log.info(
          { study_id: study.id, status: fresh?.status ?? study.status },
          'patient_xray_uploaded',
        );
        return ok(reply, { xray: ehr.serializeXray(fresh ?? study, { detail: true }) }, 201);
      },
    );

    app.get('/patient/xrays/:id', async (request, reply) => {
      const db = reader(ctx, request).db;
      const study = await ownedXray(db, param(request, 'id'), me(request).id);
      return ok(reply, {
        xray: {
          ...ehr.serializeXray(study, { detail: true }),
          reviews: (await care.reviewsFor(db, 'xray_study', study.id)).map(care.serializeReview),
        },
      });
    });

    app.get('/patient/xrays/:id/image', async (request, reply) => {
      const kind = text(query(request).kind) || 'preview';
      const study = await ownedXray(reader(ctx, request).db, param(request, 'id'), me(request).id);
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

    app.delete('/patient/xrays/:id', async (request, reply) => {
      const uid = me(request).id;
      const rels = await tx(ctx, request, async (session) => {
        const study = await ownedXray(session.db, param(request, 'id'), uid);
        await session.db.delete(xrayStudies).where(eq(xrayStudies.id, study.id));
        await audit(session, request, 'ehr.xray.delete', 'xray_study', study.id);
        session.afterCommit(() => ctx.events.publish(uid, 'xray.deleted', { study_id: study.id }));
        return [study.storagePath, study.previewPath, study.heatmapPath];
      });
      await ctx.files.patients.delete(...rels);
      return ok(reply, { deleted: true });
    });

    // ------------------------------------------------------------------------- export

    app.get('/patient/export', async (request, reply) => {
      const uid = me(request).id;
      const payload = await tx(ctx, request, async (session) => {
        const record = await ehr.exportRecord(session.db, uid);
        const links = await care.linksFor(session.db, uid, 'patient');
        const reports = await panel.sharedReports(session.db, uid);
        await audit(session, request, 'ehr.export', 'patient_record', uid);
        return {
          ...record,
          care_team: await care.serializeLinks(session.db, links, 'patient'),
          shared_reports: await panel.serializeForPatient(session.db, reports, { detail: true }),
        };
      });
      return reply
        .header('content-type', 'application/json; charset=utf-8')
        .header('content-disposition', 'attachment; filename=mipaas-health-record.json')
        .header('cache-control', 'private, no-store')
        .send(JSON.stringify(payload, null, 2));
    });

    // ------------------------------------------------------------------------- care team

    app.get('/patient/doctors', async (request, reply) =>
      ok(reply, { doctors: await care.doctorDirectory(reader(ctx, request).db, text(query(request).q)) }),
    );

    app.get('/patient/care-team', async (request, reply) => {
      const status = text(query(request).status) || 'all';
      const statuses = status === 'active' ? ['active'] : status === 'pending' ? ['pending'] : undefined;
      const db = reader(ctx, request).db;
      const user = me(request);
      const links = await care.linksFor(db, user.id, 'patient', statuses);
      return ok(reply, {
        links: await care.serializeLinks(db, links, 'patient'),
        email_verified: user.emailVerifiedAt !== null,
      });
    });

    app.post(
      '/patient/care-team/invite',
      {
        preHandler: rateLimit(
          ctx,
          'care_invite',
          (req) => me(req).id,
          'Too many invitations. Try again later.',
          'RATE_LIMITED',
        ),
      },
      async (request, reply) => {
        const data = body(request);
        return tx(ctx, request, async (session) => {
          const user = me(request);
          requireVerifiedEmail(user);
          const doctor = await care.findDoctor(session.db, {
            email: data.doctor_email,
            code: data.doctor_code,
          });
          const link = await care.patientInvite(ctx, session, user, doctor, {
            scopes: data.scopes,
            message: data.message,
          });
          await audit(session, request, 'care.invite', 'care_link', link.id, { by: 'patient' });
          return ok(reply, { link: await care.serializeLink(session.db, link, 'patient') }, 201);
        });
      },
    );

    app.post('/patient/care-team/:id/respond', async (request, reply) => {
      const data = body(request);
      return tx(ctx, request, async (session) => {
        const user = me(request);
        const link = await care.respond(
          ctx,
          session,
          await care.getLink(session.db, param(request, 'id'), user.id),
          user,
          truthy(data.accept),
          data.scopes,
        );
        await audit(session, request, 'care.respond', 'care_link', link.id, { accept: truthy(data.accept) });
        return ok(reply, { link: await care.serializeLink(session.db, link, 'patient') });
      });
    });

    app.patch('/patient/care-team/:id', async (request, reply) => {
      const data = body(request);
      return tx(ctx, request, async (session) => {
        const link = await care.updateScopes(
          session.db,
          await care.getLink(session.db, param(request, 'id'), me(request).id),
          data.scopes,
        );
        await audit(session, request, 'care.scopes', 'care_link', link.id, { scopes: care.scopesOf(link) });
        return ok(reply, { link: await care.serializeLink(session.db, link, 'patient') });
      });
    });

    app.delete('/patient/care-team/:id', async (request, reply) =>
      tx(ctx, request, async (session) => {
        const user = me(request);
        const link = await care.endLink(
          ctx,
          session,
          await care.getLink(session.db, param(request, 'id'), user.id),
          user,
        );
        await audit(session, request, 'care.end', 'care_link', link.id);
        return ok(reply, { link: await care.serializeLink(session.db, link, 'patient') });
      }),
    );

    // ------------------------------------------------------------------------- consultations

    app.get('/patient/consults', async (request, reply) => {
      const db = reader(ctx, request).db;
      const rows = await care.listConsults(db, me(request).id, 'patient', {
        status: text(query(request).status) || null,
      });
      return ok(reply, { consults: await care.serializeConsults(db, rows, 'patient') });
    });

    app.post('/patient/consults', async (request, reply) => {
      const data = body(request);
      return tx(ctx, request, async (session) => {
        const user = me(request);
        const link = await care.getLink(session.db, text(data.link_id), user.id);
        const consult = await care.requestConsult(ctx, session, link, user, {
          reason: text(data.reason),
          mode: text(data.mode) || 'video',
          preferredAt: data.preferred_at,
        });
        await audit(session, request, 'consult.request', 'consult', consult.id, { mode: consult.mode });
        return ok(reply, { consult: await care.serializeConsult(session.db, consult, 'patient') }, 201);
      });
    });

    app.post('/patient/consults/:id/cancel', async (request, reply) =>
      tx(ctx, request, async (session) => {
        const user = me(request);
        const consult = await care.cancelConsult(
          ctx,
          session,
          await care.getConsult(session.db, param(request, 'id'), user.id),
          user,
        );
        await audit(session, request, 'consult.cancel', 'consult', consult.id);
        return ok(reply, { consult: await care.serializeConsult(session.db, consult, 'patient') });
      }),
    );

    // ------------------------------------------------------------------------- reports from doctors

    app.get('/patient/reports', async (request, reply) => {
      const db = reader(ctx, request).db;
      return ok(reply, {
        reports: await panel.serializeForPatient(db, await panel.sharedReports(db, me(request).id)),
      });
    });

    app.get('/patient/reports/:id', async (request, reply) =>
      tx(ctx, request, async (session) => {
        const study = await panel.sharedReport(session.db, me(request).id, param(request, 'id'));
        await audit(session, request, 'ehr.report.view', 'doctor_study', study.id);
        const [report] = await panel.serializeForPatient(session.db, [study], { detail: true });
        return ok(reply, { report });
      }),
    );

    app.get('/patient/reports/:id/image', async (request, reply) => {
      const kind = text(query(request).kind) || 'preview';
      if (kind !== 'preview' && kind !== 'heatmap') {
        return fail(reply, 'kind must be preview or heatmap.', 400);
      }
      const study = await panel.sharedReport(reader(ctx, request).db, me(request).id, param(request, 'id'));
      return sendStoredFile(
        reply,
        ctx.files.doctors,
        kind === 'preview' ? study.previewPath : study.heatmapPath,
        'image/png',
        `report-${kind}.png`,
        false,
      );
    });
  };
}
