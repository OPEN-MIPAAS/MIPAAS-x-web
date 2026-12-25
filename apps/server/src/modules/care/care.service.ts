/**
 * Care: the consented doctor <-> patient relationship and everything inside it (shared record,
 * secure messages, clinician reviews, consultations, alerts).
 *
 * Rules enforced here, independent of HTTP:
 *   - a care link joins exactly one patient and one verified doctor; either side invites, the
 *     other accepts, either side can end it;
 *   - a doctor reads only the scopes the patient shared, and only while the link is active;
 *   - every write notifies the other party.
 * List serialisers load related rows in batches, so a page costs a fixed number of queries
 * however many links it shows.
 */
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import type { Database } from '../../db/client.ts';
import type { Session } from '../../db/session.ts';
import {
  CARE_SCOPES,
  CONSULT_MODES,
  careLinks,
  careMessages,
  clinicianProfiles,
  clinicianReviews,
  consultRequests,
  doctorStudies,
  patientDocuments,
  patientProfiles,
  users,
  xrayStudies,
  type CareLink,
  type CareMessage,
  type CareScope,
  type ClinicianProfile,
  type ClinicianReview,
  type ConsultRequest,
  type DailyLog,
  type PatientDocument,
  type PatientProfile,
  type User,
  type XrayStudy,
} from '../../db/schema/index.ts';
import { clamp, containsPattern, text } from '../../lib/coerce.ts';
import { AppError, invalid, notFound } from '../../lib/errors.ts';
import { stringList } from '../../lib/json.ts';
import { addDays, iso, parseDateTime, todayUtc } from '../../lib/time.ts';
import { ALL_CONSULT_MODES, displayName } from '../auth/users.ts';
import { notify } from '../notifications/notify.service.ts';
import * as ehr from '../patient/ehr.service.ts';

export const DOCTOR_ROLE_VALUES = ['doctor', 'radiologist'];
export const MAX_MESSAGE = 4000;
export type Viewer = 'patient' | 'doctor';
const OPEN_CONSULTS = ['requested', 'scheduled'];

export function scopesOf(link: CareLink): CareScope[] {
  return stringList(link.scopesJson).filter((s): s is CareScope =>
    (CARE_SCOPES as readonly string[]).includes(s),
  );
}


function cleanScopes(raw: unknown): CareScope[] {
  if (raw === null || raw === undefined) {
    return [...CARE_SCOPES];
  }
  if (!Array.isArray(raw)) {
    throw invalid('scopes must be a list.');
  }
  const scopes = CARE_SCOPES.filter((s) => raw.includes(s));
  if (scopes.length === 0) {
    throw invalid('Share at least one part of your record.');
  }
  return scopes;
}


// ---------------------------------------------------------------------------------- serialisation

export function doctorCard(user: User, profile: ClinicianProfile | null) {
  return {
    id: user.id,
    name: displayName(user),
    organization: user.organization,
    specialty: profile?.specialty ?? null,
    bio: profile?.bio ?? null,
    years_experience: profile?.yearsExperience ?? null,
    share_code: profile?.shareCode ?? null,
    verified: Boolean(profile?.verifiedAt),
    consult_modes: profile?.consultModesJson ? stringList(profile.consultModesJson) : ALL_CONSULT_MODES,
  };
}


export function patientCard(user: User, profile: PatientProfile | null) {
  return {
    id: user.id,
    name: displayName(user),
    email: user.email,
    age: profile ? ehr.serializeProfile(profile).age : null,
    sex: profile?.sex ?? null,
  };
}


async function usersById(db: Database, ids: string[]): Promise<Map<string, User>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    return new Map();
  }
  const rows = await db.select().from(users).where(inArray(users.id, unique));
  return new Map(rows.map((u) => [u.id, u]));
}


export async function serializeLinks(db: Database, links: CareLink[], viewer: Viewer) {
  const otherIds = links.map((l) => (viewer === 'patient' ? l.doctorId : l.patientId));
  const people = await usersById(db, otherIds);
  const ids = [...new Set(otherIds)];
  const doctorProfiles =
    viewer === 'patient' && ids.length > 0
      ? new Map(
          (await db.select().from(clinicianProfiles).where(inArray(clinicianProfiles.userId, ids))).map(
            (p) => [p.userId, p],
          ),
        )
      : new Map<string, ClinicianProfile>();
  const patientProfileMap =
    viewer === 'doctor' && ids.length > 0
      ? new Map(
          (await db.select().from(patientProfiles).where(inArray(patientProfiles.userId, ids))).map((p) => [
            p.userId,
            p,
          ]),
        )
      : new Map<string, PatientProfile>();

  return links.map((link) => {
    const base = {
      id: link.id,
      status: link.status,
      requested_by: link.requestedBy,
      scopes: scopesOf(link),
      message: link.message,
      created_at: iso(link.createdAt),
      accepted_at: iso(link.acceptedAt),
      ended_at: iso(link.endedAt),
      ended_by: link.endedBy,
    };
    if (viewer === 'patient') {
      const doctor = people.get(link.doctorId);
      return {
        ...base,
        doctor: doctor ? doctorCard(doctor, doctorProfiles.get(link.doctorId) ?? null) : null,
      };
    }
    const patient = people.get(link.patientId);
    return {
      ...base,
      patient: patient ? patientCard(patient, patientProfileMap.get(link.patientId) ?? null) : null,
    };
  });
}


export async function serializeLink(db: Database, link: CareLink, viewer: Viewer) {
  const [out] = await serializeLinks(db, [link], viewer);
  return out;
}


export function serializeMessage(m: CareMessage, viewerId: string) {
  return {
    id: m.id,
    link_id: m.linkId,
    sender_id: m.senderId,
    mine: m.senderId === viewerId,
    body: m.body,
    ref_type: m.refType,
    ref_id: m.refId,
    read_at: iso(m.readAt),
    created_at: iso(m.createdAt),
  };
}


export function serializeReview(r: ClinicianReview) {
  return {
    id: r.id,
    link_id: r.linkId,
    doctor_id: r.doctorId,
    doctor_name: r.doctorName,
    target_type: r.targetType,
    target_id: r.targetId,
    impression: r.impression,
    recommendation: r.recommendation,
    urgency: r.urgency,
    created_at: iso(r.createdAt),
  };
}


export async function serializeConsults(db: Database, consults: ConsultRequest[], viewer: Viewer) {
  const people = await usersById(
    db,
    consults.map((c) => (viewer === 'patient' ? c.doctorId : c.patientId)),
  );
  return consults.map((c) => {
    const other = people.get(viewer === 'patient' ? c.doctorId : c.patientId);
    return {
      id: c.id,
      link_id: c.linkId,
      status: c.status,
      mode: c.mode,
      reason: c.reason,
      preferred_at: iso(c.preferredAt),
      scheduled_at: iso(c.scheduledAt),
      doctor_note: c.doctorNote,
      responded_at: iso(c.respondedAt),
      completed_at: iso(c.completedAt),
      created_at: iso(c.createdAt),
      [viewer === 'patient' ? 'doctor' : 'patient']: { id: other?.id ?? null, name: displayName(other) },
    };
  });
}


export async function serializeConsult(db: Database, consult: ConsultRequest, viewer: Viewer) {
  const [out] = await serializeConsults(db, [consult], viewer);
  return out;
}


// ---------------------------------------------------------------------------------- directory

export async function doctorDirectory(db: Database, term: string, limit = 50) {
  const q = term.trim().toLowerCase().slice(0, 100);
  const pattern = containsPattern(q);
  const rows = await db
    .select({ user: users, profile: clinicianProfiles })
    .from(users)
    .innerJoin(clinicianProfiles, eq(clinicianProfiles.userId, users.id))
    .where(
      and(
        eq(users.isActive, true),
        inArray(users.role, DOCTOR_ROLE_VALUES),
        isNotNull(clinicianProfiles.verifiedAt),
        eq(clinicianProfiles.listed, true),
        q
          ? or(
              sql`lower(coalesce(${users.firstName}, '')) like ${pattern}`,
              sql`lower(coalesce(${users.lastName}, '')) like ${pattern}`,
              sql`lower(coalesce(${users.organization}, '')) like ${pattern}`,
              sql`lower(${clinicianProfiles.specialty}) like ${pattern}`,
            )
          : undefined,
      ),
    )
    .orderBy(asc(users.lastName), asc(users.firstName))
    .limit(clamp(limit, 1, 100));
  return rows.map((r) => doctorCard(r.user, r.profile));
}


export async function findDoctor(db: Database, options: { email?: unknown; code?: unknown }): Promise<User> {
  let code = text(options.code).trim().toUpperCase();
  const email = text(options.email).trim().toLowerCase();
  let user: User | undefined;
  if (code) {
    if (!code.startsWith('DR-')) {
      code = `DR-${code}`;
    }
    const [row] = await db
      .select({ user: users })
      .from(clinicianProfiles)
      .innerJoin(users, eq(users.id, clinicianProfiles.userId))
      .where(eq(clinicianProfiles.shareCode, code));
    user = row?.user;
  } else if (email) {
    [user] = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${email}`)
      .limit(1);
  } else {
    throw invalid("Enter the doctor's e-mail address or share code.");
  }
  if (!user?.isActive || !DOCTOR_ROLE_VALUES.includes(user.role)) {
    throw notFound('No verified doctor matches that.', 'DOCTOR_NOT_FOUND');
  }
  return user;
}


// ---------------------------------------------------------------------------------- links

export async function getLink(db: Database, linkId: string, userId: string): Promise<CareLink> {
  const [link] = await db
    .select()
    .from(careLinks)
    .where(
      and(eq(careLinks.id, linkId), or(eq(careLinks.patientId, userId), eq(careLinks.doctorId, userId))),
    );
  if (!link) {
    throw notFound();
  }
  return link;
}


export function requireActive(link: CareLink): void {
  if (link.status !== 'active') {
    throw new AppError("This care connection isn't active.", 409, 'LINK_INACTIVE');
  }
}


export function requireScope(link: CareLink, scope: CareScope): void {
  requireActive(link);
  if (!scopesOf(link).includes(scope)) {
    throw new AppError(`The patient hasn't shared their ${scope}.`, 403, 'SCOPE_NOT_SHARED');
  }
}


async function existingLink(db: Database, patientId: string, doctorId: string): Promise<CareLink | null> {
  const [link] = await db
    .select()
    .from(careLinks)
    .where(and(eq(careLinks.patientId, patientId), eq(careLinks.doctorId, doctorId)));
  return link ?? null;
}


/** Create or reopen the link for this pair as a pending invitation. */
async function upsertInvitation(
  db: Database,
  patientId: string,
  doctorId: string,
  values: { requestedBy: Viewer; scopes: CareScope[]; message: string | null },
): Promise<CareLink> {
  const existing = await existingLink(db, patientId, doctorId);
  if (existing && (existing.status === 'pending' || existing.status === 'active')) {
    throw new AppError("You're already connected or an invitation is waiting.", 409, 'LINK_EXISTS');
  }
  const fields = {
    status: 'pending',
    requestedBy: values.requestedBy,
    scopesJson: JSON.stringify(values.scopes),
    message: values.message,
    acceptedAt: null,
    endedAt: null,
    endedBy: null,
  };
  const [link] = existing
    ? await db.update(careLinks).set(fields).where(eq(careLinks.id, existing.id)).returning()
    : await db
        .insert(careLinks)
        .values({ patientId, doctorId, ...fields })
        .returning();
  if (!link) {
    throw new Error('care link write returned no row');
  }
  return link;
}


export async function patientInvite(
  ctx: AppContext,
  session: Session,
  patient: User,
  doctor: User,
  options: { scopes: unknown; message: unknown },
): Promise<CareLink> {
  if (patient.id === doctor.id) {
    throw invalid("You can't connect with yourself.");
  }
  const message = text(options.message).trim().slice(0, 500) || null;
  const link = await upsertInvitation(session.db, patient.id, doctor.id, {
    requestedBy: 'patient',
    scopes: cleanScopes(options.scopes),
    message,
  });
  await notify(
    ctx,
    session,
    doctor.id,
    'care.invite',
    `${displayName(patient)} wants to share their health record with you`,
    message ?? 'Open your patient list to accept or decline.',
    { link: '/doctor/patients', emailCta: 'Review the request' },
  );
  return link;
}


export async function doctorInvite(
  ctx: AppContext,
  session: Session,
  doctor: User,
  patientEmail: string,
  messageRaw: unknown,
): Promise<CareLink> {
  const email = patientEmail.trim().toLowerCase();
  const [patient] = await session.db
    .select()
    .from(users)
    .where(sql`lower(${users.email}) = ${email}`)
    .limit(1);
  if (!patient?.isActive || patient.role !== 'patient') {
    throw notFound(
      'No patient account uses that e-mail. Ask them to create one on MIPAAS first.',
      'PATIENT_NOT_FOUND',
    );
  }
  const link = await upsertInvitation(session.db, patient.id, doctor.id, {
    requestedBy: 'doctor',
    scopes: [...CARE_SCOPES],
    message: text(messageRaw).trim().slice(0, 500) || null,
  });
  await notify(
    ctx,
    session,
    patient.id,
    'care.invite',
    `Dr. ${displayName(doctor)} would like to connect with you`,
    'Accept to share the parts of your record you choose; you can stop sharing at any time.',
    { link: '/patient/care', emailCta: 'Review the request' },
  );
  return link;
}


export async function respond(
  ctx: AppContext,
  session: Session,
  link: CareLink,
  actor: User,
  accept: boolean,
  scopes?: unknown,
): Promise<CareLink> {
  const actorRole: Viewer = actor.id === link.patientId ? 'patient' : 'doctor';
  if (link.status !== 'pending') {
    throw new AppError('This invitation was already answered.', 409, 'NOT_PENDING');
  }
  if (link.requestedBy === actorRole) {
    throw new AppError('Only the invited side can answer.', 403, 'VALIDATION_ERROR');
  }
  const now = new Date();
  const changes: Partial<typeof careLinks.$inferInsert> = accept
    ? {
        status: 'active',
        acceptedAt: now,
        ...(actorRole === 'patient' && scopes !== undefined && scopes !== null
          ? { scopesJson: JSON.stringify(cleanScopes(scopes)) }
          : {}),
      }
    : { status: 'declined', endedAt: now, endedBy: actorRole };
  const [updated] = await session.db
    .update(careLinks)
    .set(changes)
    .where(eq(careLinks.id, link.id))
    .returning();
  await notify(
    ctx,
    session,
    actorRole === 'patient' ? link.doctorId : link.patientId,
    accept ? 'care.accepted' : 'care.invite',
    `${displayName(actor)} ${accept ? 'accepted' : 'declined'} your care connection`,
    accept ? 'You can now message each other and share the record.' : 'No record was shared.',
    { link: actorRole === 'patient' ? '/doctor/patients' : '/patient/care' },
  );
  return updated ?? link;
}


export async function endLink(
  ctx: AppContext,
  session: Session,
  link: CareLink,
  actor: User,
): Promise<CareLink> {
  const actorRole: Viewer = actor.id === link.patientId ? 'patient' : 'doctor';
  if (link.status !== 'pending' && link.status !== 'active') {
    return link;
  }
  const [updated] = await session.db
    .update(careLinks)
    .set({ status: 'revoked', endedAt: new Date(), endedBy: actorRole })
    .where(eq(careLinks.id, link.id))
    .returning();
  await notify(
    ctx,
    session,
    actorRole === 'patient' ? link.doctorId : link.patientId,
    'care.accepted',
    `${displayName(actor)} ended your care connection`,
    'Shared record access and messaging have stopped.',
    { link: actorRole === 'patient' ? '/doctor/patients' : '/patient/care' },
  );
  return updated ?? link;
}


export async function updateScopes(db: Database, link: CareLink, scopes: unknown): Promise<CareLink> {
  const [updated] = await db
    .update(careLinks)
    .set({ scopesJson: JSON.stringify(cleanScopes(scopes)) })
    .where(eq(careLinks.id, link.id))
    .returning();
  return updated ?? link;
}


export async function linksFor(
  db: Database,
  userId: string,
  role: Viewer,
  statuses?: readonly string[],
): Promise<CareLink[]> {
  const column = role === 'patient' ? careLinks.patientId : careLinks.doctorId;
  return db
    .select()
    .from(careLinks)
    .where(and(eq(column, userId), statuses ? inArray(careLinks.status, [...statuses]) : undefined))
    .orderBy(desc(careLinks.createdAt));
}


export async function activeLinkBetween(
  db: Database,
  patientId: string,
  doctorId: string,
): Promise<CareLink | null> {
  const link = await existingLink(db, patientId, doctorId);
  return link?.status === 'active' ? link : null;
}


// ---------------------------------------------------------------------------------- messages

export async function listMessages(
  db: Database,
  link: CareLink,
  afterId: string | null,
  limit = 100,
): Promise<CareMessage[]> {
  let after: Date | null = null;
  if (afterId) {
    const [anchor] = await db
      .select({ createdAt: careMessages.createdAt })
      .from(careMessages)
      .where(and(eq(careMessages.id, afterId), eq(careMessages.linkId, link.id)));
    after = anchor?.createdAt ?? null;
  }
  return db
    .select()
    .from(careMessages)
    .where(
      and(eq(careMessages.linkId, link.id), after ? sql`${careMessages.createdAt} > ${after}` : undefined),
    )
    .orderBy(asc(careMessages.createdAt))
    .limit(clamp(limit, 1, 500));
}


export async function postMessage(
  ctx: AppContext,
  session: Session,
  link: CareLink,
  sender: User,
  bodyRaw: string,
  ref: { type: string | null; id: string | null },
): Promise<CareMessage> {
  requireActive(link);
  const messageBody = bodyRaw.trim();
  if (!messageBody) {
    throw invalid('Type a message.');
  }
  if (messageBody.length > MAX_MESSAGE) {
    throw invalid(`Messages can be up to ${MAX_MESSAGE} characters.`);
  }
  if (ref.type && !['xray_study', 'document', 'doctor_study', 'consult'].includes(ref.type)) {
    throw invalid('Unknown reference type.');
  }
  const [message] = await session.db
    .insert(careMessages)
    .values({ linkId: link.id, senderId: sender.id, body: messageBody, refType: ref.type, refId: ref.id })
    .returning();
  if (!message) {
    throw new Error('insert returned no row');
  }
  const fromPatient = sender.id === link.patientId;
  await notify(
    ctx,
    session,
    fromPatient ? link.doctorId : link.patientId,
    'care.message',
    `New message from ${fromPatient ? '' : 'Dr. '}${displayName(sender)}`,
    messageBody.length > 140 ? `${messageBody.slice(0, 140)}...` : messageBody,
    { link: fromPatient ? `/doctor/inbox?link=${link.id}` : `/patient/care?tab=messages&link=${link.id}` },
  );
  return message;
}


export async function markThreadRead(db: Database, link: CareLink, readerId: string): Promise<number> {
  const rows = await db
    .update(careMessages)
    .set({ readAt: new Date() })
    .where(
      and(eq(careMessages.linkId, link.id), ne(careMessages.senderId, readerId), isNull(careMessages.readAt)),
    )
    .returning({ id: careMessages.id });
  return rows.length;
}


export async function unreadMessages(db: Database, userId: string, role: Viewer): Promise<number> {
  const column = role === 'patient' ? careLinks.patientId : careLinks.doctorId;
  const [row] = await db
    .select({ n: count() })
    .from(careMessages)
    .innerJoin(careLinks, eq(careLinks.id, careMessages.linkId))
    .where(and(eq(column, userId), ne(careMessages.senderId, userId), isNull(careMessages.readAt)));
  return row?.n ?? 0;
}


/** Unread messages per link for one reader (a single grouped query). */
export async function unreadByLink(
  db: Database,
  linkIds: string[],
  readerId: string,
): Promise<Map<string, number>> {
  if (linkIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .select({ linkId: careMessages.linkId, n: count() })
    .from(careMessages)
    .where(
      and(
        inArray(careMessages.linkId, linkIds),
        ne(careMessages.senderId, readerId),
        isNull(careMessages.readAt),
      ),
    )
    .groupBy(careMessages.linkId);
  return new Map(rows.map((r) => [r.linkId, r.n]));
}


export async function unreadForLink(db: Database, link: CareLink, readerId: string): Promise<number> {
  return (await unreadByLink(db, [link.id], readerId)).get(link.id) ?? 0;
}


/** Active links with their last message and unread count, newest activity first. */
export async function threadsFor(db: Database, userId: string, role: Viewer) {
  const links = await linksFor(db, userId, role, ['active']);
  if (links.length === 0) {
    return [];
  }
  const ids = links.map((l) => l.id);
  const lastMessages = await db
    .selectDistinctOn([careMessages.linkId])
    .from(careMessages)
    .where(inArray(careMessages.linkId, ids))
    .orderBy(careMessages.linkId, desc(careMessages.createdAt));
  const lastByLink = new Map(lastMessages.map((m) => [m.linkId, m]));
  const unread = await unreadByLink(db, ids, userId);
  const serialized = await serializeLinks(db, links, role);
  const threads = links.map((link, index) => {
    const last = lastByLink.get(link.id);
    return {
      link: serialized[index],
      last_message: last ? serializeMessage(last, userId) : null,
      unread: unread.get(link.id) ?? 0,
    };
  });
  const activity = (t: (typeof threads)[number]): string =>
    t.last_message?.created_at ?? t.link?.created_at ?? '';
  return threads.sort((a, b) => activity(b).localeCompare(activity(a)));
}


// ---------------------------------------------------------------------------------- shared record

/** What the doctor may see of the patient's record, by scope. */
export async function sharedRecord(db: Database, link: CareLink, days = 30) {
  requireActive(link);
  const scopes = scopesOf(link);
  const pid = link.patientId;
  const [patient] = await db.select().from(users).where(eq(users.id, pid));
  const [profile] = await db.select().from(patientProfiles).where(eq(patientProfiles.userId, pid));
  const out: Record<string, unknown> = {
    link: await serializeLink(db, link, 'doctor'),
    scopes,
    patient: patient ? patientCard(patient, profile ?? null) : null,
  };
  if (scopes.includes('profile')) {
    out.profile = profile ? ehr.serializeProfile(profile) : null;
  }
  if (scopes.includes('vitals')) {
    // log_date is the patient's local day, which can be one day ahead of UTC.
    const today = todayUtc();
    const tomorrow = addDays(today, 1);
    const logs = await ehr.listLogs(db, pid, days + 1, tomorrow);
    const streakUntil = logs.some((x) => x.logDate === tomorrow) ? tomorrow : today;
    out.vitals = {
      latest: await ehr.latestReadings(db, pid),
      logs: logs.map(ehr.serializeLog),
      days,
      streak_days: await ehr.loggingStreak(db, pid, streakUntil),
    };
  }
  if (scopes.includes('medications')) {
    const meds = await ehr.listMedications(db, pid);
    out.medications = {
      items: meds.map(ehr.serializeMedication),
      adherence_7d: await ehr.adherence(db, pid, todayUtc(), 7),
      adherence_30d: await ehr.adherence(db, pid, todayUtc(), 30),
    };
  }
  if (scopes.includes('documents')) {
    const docs = await db
      .select()
      .from(patientDocuments)
      .where(eq(patientDocuments.userId, pid))
      .orderBy(desc(patientDocuments.createdAt));
    out.documents = docs.map(ehr.serializeDocument);
  }
  if (scopes.includes('xrays')) {
    const xrays = await ehr.listXrays(db, pid);
    const reviews = await db
      .select()
      .from(clinicianReviews)
      .where(and(eq(clinicianReviews.linkId, link.id), eq(clinicianReviews.targetType, 'xray_study')))
      .orderBy(asc(clinicianReviews.createdAt));
    const byTarget = new Map(reviews.map((r) => [r.targetId, serializeReview(r)]));
    out.xrays = xrays.map((x) => ({
      ...ehr.serializeXray(x, { detail: true }),
      my_review: byTarget.get(x.id) ?? null,
    }));
  }
  const reports = await db
    .select()
    .from(doctorStudies)
    .where(and(eq(doctorStudies.userId, link.doctorId), eq(doctorStudies.patientUserId, pid)))
    .orderBy(desc(doctorStudies.createdAt));
  out.reports = reports.map((s) => ({
    id: s.id,
    modality: s.modality,
    primary_finding: s.primaryFinding,
    severity: s.severity,
    report_status: s.reportStatus,
    signed_at: iso(s.signedAt),
    study_date: s.studyDate,
  }));
  return out;
}


export async function patientXray(db: Database, link: CareLink, xrayId: string): Promise<XrayStudy> {
  requireScope(link, 'xrays');
  const [study] = await db
    .select()
    .from(xrayStudies)
    .where(and(eq(xrayStudies.id, xrayId), eq(xrayStudies.userId, link.patientId)));
  if (!study) {
    throw notFound();
  }
  return study;
}


export async function patientDocument(db: Database, link: CareLink, docId: string): Promise<PatientDocument> {
  requireScope(link, 'documents');
  const [doc] = await db
    .select()
    .from(patientDocuments)
    .where(and(eq(patientDocuments.id, docId), eq(patientDocuments.userId, link.patientId)));
  if (!doc) {
    throw notFound();
  }
  return doc;
}


// ---------------------------------------------------------------------------------- reviews

export async function createReview(
  ctx: AppContext,
  session: Session,
  link: CareLink,
  doctor: User,
  study: XrayStudy,
  input: { impression: string; recommendation: unknown; urgency: string },
): Promise<ClinicianReview> {
  requireScope(link, 'xrays');
  const impression = input.impression.trim();
  if (impression.length < 3) {
    throw invalid('Write your impression.');
  }
  if (!['routine', 'soon', 'urgent'].includes(input.urgency)) {
    throw invalid('urgency must be routine, soon or urgent.');
  }
  const [review] = await session.db
    .insert(clinicianReviews)
    .values({
      linkId: link.id,
      doctorId: doctor.id,
      patientId: link.patientId,
      targetType: 'xray_study',
      targetId: study.id,
      impression: impression.slice(0, 8000),
      recommendation: text(input.recommendation).trim().slice(0, 4000) || null,
      urgency: input.urgency,
      doctorName: displayName(doctor),
    })
    .returning();
  if (!review) {
    throw new Error('insert returned no row');
  }
  session.afterCommit(() =>
    ctx.events.publish(link.patientId, 'xray.reviewed', { study_id: study.id, urgency: input.urgency }),
  );
  await notify(
    ctx,
    session,
    link.patientId,
    'care.review',
    `Dr. ${displayName(doctor)} reviewed your X-ray`,
    impression.length > 160 ? `${impression.slice(0, 160)}...` : impression,
    {
      link: `/patient/xrays?id=${study.id}`,
      severity: input.urgency === 'urgent' ? 'warning' : 'info',
      emailCta: 'Read the review',
    },
  );
  return review;
}


export async function reviewsFor(
  db: Database,
  targetType: string,
  targetId: string,
): Promise<ClinicianReview[]> {
  return db
    .select()
    .from(clinicianReviews)
    .where(and(eq(clinicianReviews.targetType, targetType), eq(clinicianReviews.targetId, targetId)))
    .orderBy(desc(clinicianReviews.createdAt));
}


/** Ids of the patient's items that have at least one clinician review. */
export async function reviewedTargets(
  db: Database,
  patientId: string,
  targetType = 'xray_study',
): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ id: clinicianReviews.targetId })
    .from(clinicianReviews)
    .where(and(eq(clinicianReviews.patientId, patientId), eq(clinicianReviews.targetType, targetType)));
  return new Set(rows.map((r) => r.id));
}


// ---------------------------------------------------------------------------------- consultations

export async function requestConsult(
  ctx: AppContext,
  session: Session,
  link: CareLink,
  patient: User,
  input: { reason: string; mode: string; preferredAt: unknown },
): Promise<ConsultRequest> {
  requireActive(link);
  const reason = input.reason.trim();
  if (reason.length < 3) {
    throw invalid('Tell the doctor what the consultation is about.');
  }
  if (!(CONSULT_MODES as readonly string[]).includes(input.mode)) {
    throw invalid('mode must be video, in_person or chat.');
  }
  const [open] = await session.db
    .select({ n: count() })
    .from(consultRequests)
    .where(and(eq(consultRequests.linkId, link.id), inArray(consultRequests.status, OPEN_CONSULTS)));
  if ((open?.n ?? 0) >= 5) {
    throw new AppError(
      'You already have several open consultation requests with this doctor.',
      409,
      'VALIDATION_ERROR',
    );
  }
  const [consult] = await session.db
    .insert(consultRequests)
    .values({
      linkId: link.id,
      patientId: link.patientId,
      doctorId: link.doctorId,
      status: 'requested',
      mode: input.mode,
      reason: reason.slice(0, 4000),
      preferredAt: parseDateTime(input.preferredAt, 'preferred_at'),
    })
    .returning();
  if (!consult) {
    throw new Error('insert returned no row');
  }
  await notify(
    ctx,
    session,
    link.doctorId,
    'consult.update',
    `${displayName(patient)} requested a consultation`,
    reason.slice(0, 160),
    {
      link: '/doctor/consults',
      emailCta: 'See the request',
    },
  );
  return consult;
}


export async function respondConsult(
  ctx: AppContext,
  session: Session,
  consult: ConsultRequest,
  doctor: User,
  input: { action: string; scheduledAt: unknown; note: unknown },
): Promise<ConsultRequest> {
  if (consult.doctorId !== doctor.id) {
    throw notFound();
  }
  const note = text(input.note).trim().slice(0, 2000) || null;
  const now = new Date();
  let changes: Partial<typeof consultRequests.$inferInsert>;
  let title: string;
  let messageBody: string;
  if (input.action === 'schedule') {
    const when = parseDateTime(input.scheduledAt, 'scheduled_at');
    if (!when) {
      throw invalid('Pick a date and time.');
    }
    if (when.getTime() < now.getTime() - 3600_000) {
      throw invalid('That time is in the past.');
    }
    if (!OPEN_CONSULTS.includes(consult.status)) {
      throw new AppError('This request is closed.', 409, 'VALIDATION_ERROR');
    }
    changes = { status: 'scheduled', scheduledAt: when, respondedAt: now };
    // No clock time: the server doesn't know the patient's time zone; the app shows local time.
    title = 'Your consultation is scheduled';
    messageBody = note ?? 'Open your consultations to see the date and time.';
  } else if (input.action === 'decline') {
    if (!OPEN_CONSULTS.includes(consult.status)) {
      throw new AppError('This request is closed.', 409, 'VALIDATION_ERROR');
    }
    changes = { status: 'declined', respondedAt: now };
    title = 'Your consultation request was declined';
    messageBody = note ?? "The doctor can't take this consultation.";
  } else if (input.action === 'complete') {
    if (consult.status !== 'scheduled') {
      throw new AppError('Only scheduled consultations can be completed.', 409, 'VALIDATION_ERROR');
    }
    changes = { status: 'completed', completedAt: now };
    title = 'Your consultation is complete';
    messageBody = note ?? 'Thanks for attending.';
  } else {
    throw invalid('action must be schedule, decline or complete.');
  }
  const [updated] = await session.db
    .update(consultRequests)
    .set({ ...changes, doctorNote: note })
    .where(eq(consultRequests.id, consult.id))
    .returning();
  await notify(ctx, session, consult.patientId, 'consult.update', title, messageBody, {
    link: '/patient/care?tab=consults',
    emailCta: 'Open consultations',
  });
  return updated ?? consult;
}


export async function cancelConsult(
  ctx: AppContext,
  session: Session,
  consult: ConsultRequest,
  patient: User,
): Promise<ConsultRequest> {
  if (consult.patientId !== patient.id) {
    throw notFound();
  }
  if (!OPEN_CONSULTS.includes(consult.status)) {
    throw new AppError('This request is closed.', 409, 'VALIDATION_ERROR');
  }
  const [updated] = await session.db
    .update(consultRequests)
    .set({ status: 'cancelled', completedAt: new Date() })
    .where(eq(consultRequests.id, consult.id))
    .returning();
  await notify(
    ctx,
    session,
    consult.doctorId,
    'consult.update',
    `${displayName(patient)} cancelled a consultation`,
    consult.reason.slice(0, 160),
    {
      link: '/doctor/consults',
    },
  );
  return updated ?? consult;
}


export async function listConsults(
  db: Database,
  userId: string,
  role: Viewer,
  options: { status?: string | null; upcoming?: boolean } = {},
): Promise<ConsultRequest[]> {
  const column = role === 'patient' ? consultRequests.patientId : consultRequests.doctorId;
  if (options.upcoming) {
    return db
      .select()
      .from(consultRequests)
      .where(
        and(
          eq(column, userId),
          eq(consultRequests.status, 'scheduled'),
          gte(consultRequests.scheduledAt, new Date(Date.now() - 3600_000)),
        ),
      )
      .orderBy(asc(consultRequests.scheduledAt))
      .limit(200);
  }
  return db
    .select()
    .from(consultRequests)
    .where(and(eq(column, userId), options.status ? eq(consultRequests.status, options.status) : undefined))
    .orderBy(desc(consultRequests.createdAt))
    .limit(200);
}


export async function getConsult(db: Database, consultId: string, userId: string): Promise<ConsultRequest> {
  const [consult] = await db
    .select()
    .from(consultRequests)
    .where(
      and(
        eq(consultRequests.id, consultId),
        or(eq(consultRequests.patientId, userId), eq(consultRequests.doctorId, userId)),
      ),
    );
  if (!consult) {
    throw notFound();
  }
  return consult;
}


// ---------------------------------------------------------------------------------- alerts

/** Readings outside safe self-monitoring ranges (the same thresholds the patient app labels). */
export function vitalsAlerts(log: DailyLog): string[] {
  const alerts: string[] = [];
  if (log.systolic !== null && log.diastolic !== null && (log.systolic >= 180 || log.diastolic >= 120)) {
    alerts.push(`Blood pressure ${log.systolic}/${log.diastolic} mmHg is dangerously high`);
  }
  if (log.heartRate !== null && (log.heartRate >= 130 || log.heartRate < 40)) {
    alerts.push(`Heart rate ${log.heartRate} bpm is outside the safe range`);
  }
  if (log.glucose !== null && (log.glucose < 54 || log.glucose >= 300)) {
    alerts.push(`Blood glucose ${log.glucose} mg/dL is outside the safe range`);
  }
  if (log.spo2 !== null && log.spo2 < 90) {
    alerts.push(`Oxygen saturation ${log.spo2}% is low`);
  }
  if (log.temperatureC !== null && (log.temperatureC >= 39.5 || log.temperatureC < 35)) {
    alerts.push(`Temperature ${log.temperatureC} C is outside the safe range`);
  }
  return alerts;
}


export async function alertOnVitals(
  ctx: AppContext,
  session: Session,
  patient: User,
  log: DailyLog,
): Promise<void> {
  const alerts = vitalsAlerts(log);
  if (alerts.length === 0) {
    return;
  }
  await notify(
    ctx,
    session,
    patient.id,
    'vitals.alert',
    'A reading needs attention',
    `${alerts.join('; ')}. Please contact a doctor or emergency services (112) if you feel unwell.`,
    { link: '/patient/log', severity: 'critical' },
  );
  for (const link of await linksFor(session.db, patient.id, 'patient', ['active'])) {
    if (scopesOf(link).includes('vitals')) {
      await notify(
        ctx,
        session,
        link.doctorId,
        'vitals.alert',
        `${displayName(patient)} logged a reading that needs attention`,
        alerts.join('; '),
        {
          link: `/doctor/patients/${link.id}`,
          severity: 'critical',
        },
      );
    }
  }
}


/** Tell the patient (and doctors who share X-rays) when an AI screening flags something. */
export async function alertOnScreening(
  ctx: AppContext,
  session: Session,
  patient: User,
  study: XrayStudy,
): Promise<void> {
  if (study.status !== 'completed') {
    return;
  }
  const urgent = study.severity === 'HIGH' || study.severity === 'CRITICAL';
  await notify(
    ctx,
    session,
    patient.id,
    'screening.result',
    'Your X-ray screening is ready',
    urgent
      ? 'The AI flagged findings a doctor should review.'
      : 'No major concerns were flagged. Share it with your doctor at your next visit.',
    { link: `/patient/xrays?id=${study.id}`, severity: urgent ? 'warning' : 'info', email: urgent },
  );
  if (!urgent) {
    return;
  }
  for (const link of await linksFor(session.db, patient.id, 'patient', ['active'])) {
    if (scopesOf(link).includes('xrays')) {
      await notify(
        ctx,
        session,
        link.doctorId,
        'screening.result',
        `AI flagged ${displayName(patient)}'s chest X-ray as ${study.severity ?? 'urgent'}`,
        `Main finding: ${study.primaryFinding ?? 'see findings'}.`,
        { link: `/doctor/patients/${link.id}?xray=${study.id}`, severity: 'warning' },
      );
    }
  }
}
