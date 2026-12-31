/**
 * The doctor's studies: upload, worklist, report lifecycle and sharing with a care-linked patient.
 *
 *   - Ownership: a doctor only ever reaches their own studies (getOwned).
 *   - Report lifecycle: draft -> signed. Signed reports are locked (no edits, re-analysis or deletion).
 *   - A study attached to an actively linked patient appears in that patient's portal once signed.
 *   - Patient details come from what the doctor typed or real DICOM tags; nothing is invented.
 */
import { and, asc, count, desc, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import type { Database } from '../../db/client.ts';
import type { Session } from '../../db/session.ts';
import { careLinks, doctorStudies, users, type DoctorStudy, type User } from '../../db/schema/index.ts';
import { clamp, containsPattern, has, text, type Input } from '../../lib/coerce.ts';
import { AppError, invalid, notFound } from '../../lib/errors.ts';
import { iso, parseDay } from '../../lib/time.ts';
import { sha256Hex, sniffType } from '../../lib/uploads.ts';
import { displayName } from '../auth/users.ts';
import {
  getAnalyzer,
  RERUNNABLE,
  resolveAnalyzer,
  SEVERITIES,
  STATUS,
  URGENT_SEVERITIES,
} from '../imaging/analyzers.ts';
import { dicomDemographics } from '../imaging/dicom.ts';
import { notify } from '../notifications/notify.service.ts';
import { findingsOf } from '../patient/ehr.service.ts';

export const SEXES = new Set(['female', 'male', 'other', 'unknown']);
export const FILTERS = ['all', 'draft', 'signed', 'urgent', 'pending', 'failed', 'shared'] as const;
export const MAX_PAGE_SIZE = 100;
export type Availability = Map<string, boolean>;

function canAnalyze(study: DoctorStudy, available: Availability): boolean {
  if (study.reportStatus === 'signed' || study.status === STATUS.processing) {
    return false;
  }
  return available.get(study.analyzerId ?? '') ?? false;
}


export function serializeStudy(
  study: DoctorStudy,
  available: Availability,
  options: { detail?: boolean } = {},
) {
  const analyzer = getAnalyzer(study.analyzerId);
  const out = {
    id: study.id,
    patient_ref: study.patientRef,
    patient_name: study.patientName,
    patient_age: study.patientAge,
    patient_sex: study.patientSex,
    study_date: study.studyDate,
    modality: study.modality,
    analyzer_id: study.analyzerId,
    analyzer_name: analyzer?.display_name ?? null,
    original_filename: study.originalFilename,
    size_bytes: study.sizeBytes,
    status: study.status,
    error: study.error,
    primary_finding: study.primaryFinding,
    severity: study.severity,
    model_name: study.modelName,
    model_version: study.modelVersion,
    analyzed_at: iso(study.analyzedAt),
    has_preview: Boolean(study.previewPath),
    has_heatmap: Boolean(study.heatmapPath),
    has_segmentation_mask: Boolean(study.segmentationMaskPath),
    report_status: study.reportStatus,
    signed_at: iso(study.signedAt),
    signed_by: study.signedBy,
    can_analyze: canAnalyze(study, available),
    patient_user_id: study.patientUserId,
    shared_with_patient_at: iso(study.sharedWithPatientAt),
    created_at: iso(study.createdAt),
    updated_at: iso(study.updatedAt),
  };
  if (!options.detail) {
    return out;
  }
  return {
    ...out,
    clinical_notes: study.clinicalNotes,
    impression: study.impression,
    findings: findingsOf(study.findingsJson),
  };
}


function requireDraft(study: DoctorStudy, message: string): void {
  if (study.reportStatus === 'signed') {
    throw new AppError(message, 409, 'REPORT_SIGNED');
  }
}


/** Column changes for the patient fields present in `data`. */
function patientFields(data: Input): Partial<typeof doctorStudies.$inferInsert> {
  const out: Partial<typeof doctorStudies.$inferInsert> = {};
  if (has(data, 'patient_ref')) {
    out.patientRef = text(data.patient_ref).trim().slice(0, 120) || null;
  }
  if (has(data, 'patient_name')) {
    out.patientName = text(data.patient_name).trim().slice(0, 150) || null;
  }
  if (has(data, 'patient_age')) {
    const raw = text(data.patient_age).trim();
    if (raw === '') {
      out.patientAge = null;
    } else {
      const age = Number(raw);
      if (!Number.isInteger(age)) {
        throw invalid('Age must be a whole number.');
      }
      if (age < 0 || age > 130) {
        throw invalid('Age must be between 0 and 130.');
      }
      out.patientAge = age;
    }
  }
  if (has(data, 'patient_sex')) {
    const sex = text(data.patient_sex).trim().toLowerCase() || null;
    if (sex && !SEXES.has(sex)) {
      throw invalid('Sex must be female, male, other or unknown.');
    }
    out.patientSex = sex;
  }
  if (has(data, 'study_date')) {
    out.studyDate = parseDay(data.study_date, 'study_date');
  }
  if (has(data, 'clinical_notes')) {
    out.clinicalNotes = text(data.clinical_notes).trim().slice(0, 4000) || null;
  }
  return out;
}


// ---------------------------------------------------------------------------------- queries

export async function getOwned(db: Database, ownerId: string, studyId: string): Promise<DoctorStudy> {
  const [study] = await db
    .select()
    .from(doctorStudies)
    .where(and(eq(doctorStudies.id, studyId), eq(doctorStudies.userId, ownerId)));
  if (!study) {
    throw notFound('Study not found.');
  }
  return study;
}


/** Worklist counters in one aggregate query (plus two small group-bys). */
export async function summary(db: Database, ownerId: string) {
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  const urgent = sql.join(
    URGENT_SEVERITIES.map((s) => sql`${s}`),
    sql`, `,
  );
  const [counts] = await db
    .select({
      total: count(),
      drafts: sql<number>`count(*) filter (where ${doctorStudies.reportStatus} = 'draft')`.mapWith(Number),
      signed: sql<number>`count(*) filter (where ${doctorStudies.reportStatus} = 'signed')`.mapWith(Number),
      signedToday:
        sql<number>`count(*) filter (where ${doctorStudies.reportStatus} = 'signed' and ${doctorStudies.signedAt} >= ${todayStart})`.mapWith(
          Number,
        ),
      urgentUnsigned:
        sql<number>`count(*) filter (where ${doctorStudies.reportStatus} = 'draft' and ${doctorStudies.severity} in (${urgent}))`.mapWith(
          Number,
        ),
      pending: sql<number>`count(*) filter (where ${doctorStudies.status} = 'pending')`.mapWith(Number),
      failed: sql<number>`count(*) filter (where ${doctorStudies.status} = 'failed')`.mapWith(Number),
      shared: sql<number>`count(*) filter (where ${doctorStudies.patientUserId} is not null)`.mapWith(Number),
    })
    .from(doctorStudies)
    .where(eq(doctorStudies.userId, ownerId));
  const bySeverity = await db
    .select({ key: doctorStudies.severity, n: count() })
    .from(doctorStudies)
    .where(and(eq(doctorStudies.userId, ownerId), eq(doctorStudies.status, STATUS.completed)))
    .groupBy(doctorStudies.severity);
  const byModality = await db
    .select({ key: doctorStudies.modality, n: count() })
    .from(doctorStudies)
    .where(eq(doctorStudies.userId, ownerId))
    .groupBy(doctorStudies.modality);
  const toMap = (rows: { key: string | null; n: number }[]): Record<string, number> =>
    Object.fromEntries(rows.flatMap((r): [string, number][] => (r.key ? [[r.key, r.n]] : [])));
  return {
    total: counts?.total ?? 0,
    drafts: counts?.drafts ?? 0,
    signed: counts?.signed ?? 0,
    signed_today: counts?.signedToday ?? 0,
    urgent_unsigned: counts?.urgentUnsigned ?? 0,
    pending: counts?.pending ?? 0,
    failed: counts?.failed ?? 0,
    shared: counts?.shared ?? 0,
    by_severity: toMap(bySeverity),
    by_modality: toMap(byModality),
  };
}


export interface StudyQuery {
  filter?: string;
  q?: string;
  modality?: string | null;
  patientUserId?: string | null;
  sort?: string;
  page?: number | null;
  pageSize?: number;
}

/** Studies for the worklist. Without `page` the first 500 are returned (older clients). */
export async function listStudies(
  db: Database,
  ownerId: string,
  options: StudyQuery,
): Promise<{ studies: DoctorStudy[]; total: number }> {
  const filter = options.filter ?? 'all';
  if (!(FILTERS as readonly string[]).includes(filter)) {
    throw new AppError(`filter must be one of: ${FILTERS.join(', ')}.`, 400, 'BAD_FILTER');
  }
  const conditions: (SQL | undefined)[] = [eq(doctorStudies.userId, ownerId)];
  if (filter === 'draft' || filter === 'signed') {
    conditions.push(eq(doctorStudies.reportStatus, filter));
  } else if (filter === 'urgent') {
    conditions.push(inArray(doctorStudies.severity, URGENT_SEVERITIES));
  } else if (filter === 'pending' || filter === 'failed') {
    conditions.push(eq(doctorStudies.status, filter));
  } else if (filter === 'shared') {
    conditions.push(isNotNull(doctorStudies.patientUserId));
  }
  if (options.modality) {
    conditions.push(eq(doctorStudies.modality, options.modality.toUpperCase().slice(0, 30)));
  }
  if (options.patientUserId) {
    conditions.push(eq(doctorStudies.patientUserId, options.patientUserId));
  }
  const term = (options.q ?? '').trim().toLowerCase().slice(0, 100);
  if (term) {
    const pattern = containsPattern(term);
    conditions.push(
      sql`(lower(coalesce(${doctorStudies.patientName}, '')) like ${pattern}
        or lower(coalesce(${doctorStudies.patientRef}, '')) like ${pattern}
        or lower(${doctorStudies.originalFilename}) like ${pattern}
        or lower(coalesce(${doctorStudies.primaryFinding}, '')) like ${pattern})`,
    );
  }
  const where = and(...conditions);
  const [totalRow] = await db.select({ n: count() }).from(doctorStudies).where(where);

  const ranks = [...SEVERITIES].reverse();
  const severityRank = sql`case ${sql.join(
    ranks.map((s, i) => sql`when ${doctorStudies.severity} = ${s} then ${i}`),
    sql` `,
  )} else ${ranks.length} end`;
  const order =
    options.sort === 'severity'
      ? [asc(severityRank), desc(doctorStudies.createdAt)]
      : options.sort === 'oldest'
        ? [asc(doctorStudies.createdAt), desc(doctorStudies.createdAt)]
        : options.sort === 'patient'
          ? [asc(sql`lower(coalesce(${doctorStudies.patientName}, ''))`), desc(doctorStudies.createdAt)]
          : [desc(doctorStudies.createdAt)];

  const base = db
    .select()
    .from(doctorStudies)
    .where(where)
    .orderBy(...order);
  if (options.page === null || options.page === undefined) {
    return { studies: await base.limit(500), total: totalRow?.n ?? 0 };
  }
  const size = clamp(options.pageSize ?? 50, 1, MAX_PAGE_SIZE);
  return {
    studies: await base.offset((Math.max(1, options.page) - 1) * size).limit(size),
    total: totalRow?.n ?? 0,
  };
}


// ---------------------------------------------------------------------------------- commands

/** Validate the upload, store it, and save the study as `processing` (the caller queues the analysis). */
export async function createStudy(
  ctx: AppContext,
  session: Session,
  ownerId: string,
  input: {
    blob: Buffer;
    filename: string;
    fields: Input;
    analyzerId: string | null;
    modality: string | null;
  },
): Promise<DoctorStudy> {
  const sniffed = sniffType(input.blob);
  if (!sniffed || sniffed.contentType === 'application/pdf') {
    throw new AppError('Upload an imaging study (DICOM, PNG, JPG or WEBP).', 415, 'UNSUPPORTED_MEDIA_TYPE');
  }
  const analyzer = resolveAnalyzer(input.blob, { analyzerId: input.analyzerId, modality: input.modality });
  // Real DICOM tags first; anything the doctor typed overrides them.
  const fromDicom = sniffed.contentType === 'application/dicom' ? dicomDemographics(input.blob) : {};
  const typed = patientFields(input.fields);
  const storagePath = await ctx.files.doctors.save(
    ownerId,
    analyzer.modality.toLowerCase(),
    input.blob,
    sniffed.extension,
  );
  try {
    const [study] = await session.db
      .insert(doctorStudies)
      .values({
        userId: ownerId,
        originalFilename: input.filename,
        contentType: sniffed.contentType,
        sizeBytes: input.blob.length,
        sha256: sha256Hex(input.blob),
        storagePath,
        analyzerId: analyzer.id,
        modality: analyzer.modality,
        status: STATUS.processing,
        reportStatus: 'draft',
        patientRef: fromDicom.patientRef ?? null,
        patientName: fromDicom.patientName ?? null,
        patientAge: fromDicom.patientAge ?? null,
        patientSex: fromDicom.patientSex ?? null,
        studyDate: fromDicom.studyDate ?? null,
        ...typed,
      })
      .returning();
    if (!study) {
      throw new Error('insert returned no row');
    }
    return study;
  } catch (error) {
    await ctx.files.doctors.delete(storagePath);
    throw error;
  }
}


/** Put a draft back into `processing` before queueing its analysis again. */
export async function prepareReanalysis(
  ctx: AppContext,
  db: Database,
  study: DoctorStudy,
): Promise<DoctorStudy> {
  requireDraft(study, "This report is signed; its analysis can't change.");
  if (study.status === STATUS.processing) {
    throw new AppError('This study is already being analysed.', 409, 'IN_PROGRESS');
  }
  if (!(await ctx.files.doctors.path(study.storagePath))) {
    throw new AppError('The original file for this study is missing.', 410, 'FILE_MISSING');
  }
  const [updated] = await db
    .update(doctorStudies)
    .set({ status: STATUS.processing, error: null })
    .where(and(eq(doctorStudies.id, study.id), eq(doctorStudies.reportStatus, 'draft')))
    .returning();
  if (!updated) {
    throw new AppError(
      'This study changed while you were working on it. Reload and try again.',
      409,
      'CONFLICT',
    );
  }
  return updated;
}


/** Drafts that are waiting (pending or failed) and whose model is installed now. */
export async function waitingStudies(db: Database, ownerId: string, available: Availability) {
  const rows = await db
    .select()
    .from(doctorStudies)
    .where(
      and(
        eq(doctorStudies.userId, ownerId),
        eq(doctorStudies.reportStatus, 'draft'),
        inArray(doctorStudies.status, RERUNNABLE),
      ),
    )
    .orderBy(asc(doctorStudies.createdAt));
  return { rows, ready: rows.filter((s) => canAnalyze(s, available)) };
}


export async function updateStudy(db: Database, study: DoctorStudy, data: Input): Promise<DoctorStudy> {
  requireDraft(study, 'This report is signed and can no longer be edited.');
  const changes = patientFields(data);
  if (has(data, 'impression')) {
    changes.impression = text(data.impression).trim().slice(0, 8000) || null;
  }
  if (Object.keys(changes).length === 0) {
    return study;
  }
  const [updated] = await db
    .update(doctorStudies)
    .set(changes)
    .where(eq(doctorStudies.id, study.id))
    .returning();
  return updated ?? study;
}


/** Attach the study to a care-linked patient (or detach with an empty id). Drafts only. */
export async function linkPatient(
  db: Database,
  study: DoctorStudy,
  doctorId: string,
  linkId: string | null,
): Promise<DoctorStudy> {
  requireDraft(study, 'This report is signed; its patient can no longer change.');
  if (!linkId) {
    const [updated] = await db
      .update(doctorStudies)
      .set({ patientUserId: null })
      .where(eq(doctorStudies.id, study.id))
      .returning();
    return updated ?? study;
  }
  const [link] = await db
    .select()
    .from(careLinks)
    .where(and(eq(careLinks.id, linkId), eq(careLinks.doctorId, doctorId), eq(careLinks.status, 'active')));
  if (!link) {
    throw notFound('Pick a patient you are connected with.', 'LINK_NOT_FOUND');
  }
  const changes: Partial<typeof doctorStudies.$inferInsert> = { patientUserId: link.patientId };
  if (!study.patientName) {
    const [patient] = await db.select().from(users).where(eq(users.id, link.patientId));
    const name = patient ? [patient.firstName, patient.lastName].filter(Boolean).join(' ') : '';
    if (name) {
      changes.patientName = name;
    }
  }
  const [updated] = await db
    .update(doctorStudies)
    .set(changes)
    .where(eq(doctorStudies.id, study.id))
    .returning();
  return updated ?? study;
}


export async function signStudy(
  ctx: AppContext,
  session: Session,
  study: DoctorStudy,
  signer: User,
): Promise<DoctorStudy> {
  requireDraft(study, 'This report is already signed.');
  if (study.status !== STATUS.completed) {
    throw new AppError('Only analysed studies can be signed.', 409, 'NOT_ANALYSED');
  }
  if (!(study.impression ?? '').trim()) {
    throw invalid('Write your impression before signing.');
  }
  const name = displayName(signer).slice(0, 150);
  const signedAt = new Date();
  const [updated] = await session.db
    .update(doctorStudies)
    .set({
      reportStatus: 'signed',
      signedAt,
      signedBy: name,
      ...(study.patientUserId ? { sharedWithPatientAt: signedAt } : {}),
    })
    // The draft condition makes signing atomic: a concurrent edit or second click cannot slip in.
    .where(and(eq(doctorStudies.id, study.id), eq(doctorStudies.reportStatus, 'draft')))
    .returning();
  if (!updated) {
    throw new AppError('This report is already signed.', 409, 'REPORT_SIGNED');
  }
  if (updated.patientUserId) {
    await notify(
      ctx,
      session,
      updated.patientUserId,
      'report.ready',
      `Dr. ${name} signed a report for you`,
      `${updated.modality ?? 'Imaging'} study${updated.studyDate ? ` from ${updated.studyDate}` : ''}. Open your records to read it.`,
      { link: `/patient/records?report=${updated.id}`, emailCta: 'Read the report' },
    );
  }
  return updated;
}


/** Delete a draft; returns the stored file paths for the caller to remove after the commit. */
export async function deleteStudy(db: Database, study: DoctorStudy): Promise<(string | null)[]> {
  requireDraft(study, "Signed reports are kept and can't be deleted.");
  await db.delete(doctorStudies).where(eq(doctorStudies.id, study.id));
  return [study.storagePath, study.previewPath, study.heatmapPath, study.segmentationMaskPath];
}


export function imageRef(
  study: DoctorStudy,
  kind: string,
): { rel: string | null; contentType: string; name: string; attachment: boolean } {
  if (kind === 'original') {
    return {
      rel: study.storagePath,
      contentType: study.contentType,
      name: study.originalFilename,
      attachment: true,
    };
  }
  if (kind === 'preview' || kind === 'heatmap' || kind === 'mask') {
    return {
      rel:
        kind === 'preview'
          ? study.previewPath
          : kind === 'heatmap'
            ? study.heatmapPath
            : study.segmentationMaskPath,
      contentType: 'image/png',
      name: `study-${kind}.png`,
      attachment: false,
    };
  }
  throw new AppError('kind must be preview, heatmap, mask or original.', 400, 'BAD_KIND');
}


// ---------------------------------------------------------------------------------- patient-facing

export async function sharedReports(db: Database, patientId: string): Promise<DoctorStudy[]> {
  return db
    .select()
    .from(doctorStudies)
    .where(and(eq(doctorStudies.patientUserId, patientId), eq(doctorStudies.reportStatus, 'signed')))
    .orderBy(desc(doctorStudies.signedAt));
}


export async function sharedReport(db: Database, patientId: string, studyId: string): Promise<DoctorStudy> {
  const [study] = await db
    .select()
    .from(doctorStudies)
    .where(
      and(
        eq(doctorStudies.id, studyId),
        eq(doctorStudies.patientUserId, patientId),
        eq(doctorStudies.reportStatus, 'signed'),
      ),
    );
  if (!study) {
    throw notFound('Report not found.');
  }
  return study;
}


export async function serializeForPatient(
  db: Database,
  studies: DoctorStudy[],
  options: { detail?: boolean } = {},
) {
  const doctorIds = [...new Set(studies.map((s) => s.userId))];
  const doctors = doctorIds.length
    ? new Map((await db.select().from(users).where(inArray(users.id, doctorIds))).map((u) => [u.id, u]))
    : new Map<string, User>();
  return studies.map((study) => {
    const doctor = doctors.get(study.userId);
    const out = {
      id: study.id,
      modality: study.modality,
      analyzer_name: getAnalyzer(study.analyzerId)?.display_name ?? null,
      study_date: study.studyDate,
      primary_finding: study.primaryFinding,
      severity: study.severity,
      signed_at: iso(study.signedAt),
      signed_by: study.signedBy,
      doctor: {
        id: doctor?.id ?? null,
        name: doctor ? [doctor.firstName, doctor.lastName].filter(Boolean).join(' ') : study.signedBy,
        organization: doctor?.organization ?? null,
      },
      has_preview: Boolean(study.previewPath),
      has_heatmap: Boolean(study.heatmapPath),
    };
    if (!options.detail) {
      return out;
    }
    return {
      ...out,
      impression: study.impression,
      clinical_notes: study.clinicalNotes,
      findings: findingsOf(study.findingsJson),
      model_name: study.modelName,
      model_version: study.modelVersion,
    };
  });
}
