/**
 * The patient's own health record: profile, daily check-ins, medicines and doses, documents and
 * X-ray serialisation. Every query is scoped by the patient's user id; nothing here is seeded.
 */
import { and, asc, count, desc, eq, gte, lte } from 'drizzle-orm';
import type { Database } from '../../db/client.ts';
import {
  dailyLogs,
  medicationDoses,
  patientDocuments,
  patientMedications,
  patientProfiles,
  xrayStudies,
  type DailyLog,
  type MedicationDose,
  type PatientDocument,
  type PatientMedication,
  type PatientProfile,
  type XrayStudy,
} from '../../db/schema/index.ts';
import { cleanText, has, text, type Input } from '../../lib/coerce.ts';
import { invalid } from '../../lib/errors.ts';
import { parseJson, stringList } from '../../lib/json.ts';
import { addDays, ageOn, dayOf, iso, parseDateTime, parseDay, todayUtc } from '../../lib/time.ts';

// ---------------------------------------------------------------------------------- numbers

/** Python's round(): halves go to the even neighbour, so stored values match the earlier API. */
export function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (Math.abs(diff - 0.5) < 1e-9) {
    return floor % 2 === 0 ? floor : floor + 1;
  }
  return Math.round(value);
}


function round2(value: number): number {
  return Math.round(value * 100) / 100;
}


function numberField(data: Input, key: string, lo: number, hi: number, asInt: boolean): number | null {
  const raw = text(data[key]).trim();
  if (raw === '') {
    return null;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw invalid(`'${key}' must be a number.`);
  }
  if (value < lo || value > hi) {
    throw invalid(`'${key}' must be between ${lo} and ${hi}.`);
  }
  return asInt ? roundHalfEven(value) : round2(value);
}


// ---------------------------------------------------------------------------------- profile

export const SEXES = new Set(['female', 'male', 'intersex', 'prefer_not']);
export const BLOOD_GROUPS = new Set(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']);
export const LANGUAGES = new Set(['en', 'hi', 'bn', 'ta', 'te']);
const PHONE = /^[+0-9 ()-]{6,30}$/u;

export async function getOrCreateProfile(db: Database, userId: string): Promise<PatientProfile> {
  const [existing] = await db.select().from(patientProfiles).where(eq(patientProfiles.userId, userId));
  if (existing) {
    return existing;
  }
  const [created] = await db
    .insert(patientProfiles)
    .values({ userId })
    .onConflictDoNothing({ target: patientProfiles.userId })
    .returning();
  if (created) {
    return created;
  }
  const [row] = await db.select().from(patientProfiles).where(eq(patientProfiles.userId, userId));
  if (!row) {
    throw new Error('patient profile could not be created');
  }
  return row;
}


export function serializeProfile(p: PatientProfile) {
  const completenessFields = [
    p.dateOfBirth,
    p.sex,
    p.bloodGroup,
    p.heightCm,
    p.emergencyContactName,
    p.emergencyContactPhone,
  ];
  const filled = completenessFields.filter((v) => v !== null && v !== '').length;
  return {
    date_of_birth: p.dateOfBirth,
    age: p.dateOfBirth ? ageOn(p.dateOfBirth) : null,
    sex: p.sex,
    blood_group: p.bloodGroup,
    height_cm: p.heightCm,
    phone: p.phone,
    allergies: p.allergies,
    conditions: p.conditions,
    emergency_contact_name: p.emergencyContactName,
    emergency_contact_phone: p.emergencyContactPhone,
    preferred_language: p.preferredLanguage,
    completeness: Math.round((filled / completenessFields.length) * 100) / 100,
    updated_at: iso(p.updatedAt),
  };
}


export async function updateProfile(
  db: Database,
  profile: PatientProfile,
  data: Input,
): Promise<PatientProfile> {
  const changes: Partial<typeof patientProfiles.$inferInsert> = {};
  if (has(data, 'date_of_birth')) {
    const dob = parseDay(data.date_of_birth, 'date_of_birth');
    if (dob && dob > todayUtc()) {
      throw invalid("Date of birth can't be in the future.");
    }
    changes.dateOfBirth = dob;
  }
  if (has(data, 'sex')) {
    const sex = cleanText(data.sex, 20);
    if (sex && !SEXES.has(sex)) {
      throw invalid("Unknown value for 'sex'.");
    }
    changes.sex = sex;
  }
  if (has(data, 'blood_group')) {
    const group = cleanText(data.blood_group, 5)?.toUpperCase() ?? null;
    if (group && !BLOOD_GROUPS.has(group)) {
      throw invalid('Unknown blood group.');
    }
    changes.bloodGroup = group;
  }
  if (has(data, 'height_cm')) {
    changes.heightCm = numberField(data, 'height_cm', 30, 260, false);
  }
  if (has(data, 'preferred_language')) {
    const language = cleanText(data.preferred_language, 10);
    if (language && !LANGUAGES.has(language)) {
      throw invalid('Unsupported language.');
    }
    changes.preferredLanguage = language;
  }
  for (const [key, column] of [
    ['phone', 'phone'],
    ['emergency_contact_phone', 'emergencyContactPhone'],
  ] as const) {
    if (has(data, key)) {
      const phone = cleanText(data[key], 30);
      if (phone && !PHONE.test(phone)) {
        throw invalid(`'${key}' doesn't look like a phone number.`);
      }
      changes[column] = phone;
    }
  }
  if (has(data, 'emergency_contact_name')) {
    changes.emergencyContactName = cleanText(data.emergency_contact_name, 120);
  }
  if (has(data, 'allergies')) {
    changes.allergies = cleanText(data.allergies, 2000);
  }
  if (has(data, 'conditions')) {
    changes.conditions = cleanText(data.conditions, 2000);
  }
  if (Object.keys(changes).length === 0) {
    return profile;
  }
  const [updated] = await db
    .update(patientProfiles)
    .set(changes)
    .where(eq(patientProfiles.id, profile.id))
    .returning();
  return updated ?? profile;
}


// ---------------------------------------------------------------------------------- daily logs

/** key: [min, max, integer?] */
export const LOG_METRICS = {
  systolic: [50, 260, true],
  diastolic: [30, 160, true],
  heart_rate: [25, 250, true],
  glucose: [20, 700, false],
  spo2: [50, 100, true],
  temperature_c: [30, 45, false],
  weight_kg: [1, 400, false],
  sleep_hours: [0, 24, false],
  steps: [0, 150000, true],
  water_ml: [0, 15000, true],
  mood: [1, 5, true],
} as const satisfies Record<string, readonly [number, number, boolean]>;
export type Metric = keyof typeof LOG_METRICS;
export const METRICS = Object.keys(LOG_METRICS) as Metric[];

const COLUMN: Readonly<Record<Metric, keyof DailyLog>> = {
  systolic: 'systolic',
  diastolic: 'diastolic',
  heart_rate: 'heartRate',
  glucose: 'glucose',
  spo2: 'spo2',
  temperature_c: 'temperatureC',
  weight_kg: 'weightKg',
  sleep_hours: 'sleepHours',
  steps: 'steps',
  water_ml: 'waterMl',
  mood: 'mood',
};

export const GLUCOSE_CONTEXTS = new Set(['fasting', 'after_meal', 'random']);
export const SYMPTOMS = new Set([
  'headache',
  'fever',
  'cough',
  'breathlessness',
  'chest_pain',
  'fatigue',
  'dizziness',
  'nausea',
  'body_ache',
  'sore_throat',
  'palpitations',
  'swelling',
  'anxiety',
  'poor_appetite',
]);

export function metricValue(log: DailyLog, metric: Metric): number | null {
  return log[COLUMN[metric]] as number | null;
}


export async function createLog(db: Database, userId: string, data: Input): Promise<DailyLog> {
  const values = Object.fromEntries(
    METRICS.map((m) => [m, numberField(data, m, LOG_METRICS[m][0], LOG_METRICS[m][1], LOG_METRICS[m][2])]),
  ) as Record<Metric, number | null>;
  if ((values.systolic === null) !== (values.diastolic === null)) {
    throw invalid('Enter both systolic and diastolic blood pressure.');
  }
  if (values.systolic !== null && values.diastolic !== null && values.systolic <= values.diastolic) {
    throw invalid('Systolic pressure must be higher than diastolic.');
  }
  const rawSymptoms = data.symptoms ?? [];
  if (!Array.isArray(rawSymptoms) || rawSymptoms.some((s) => typeof s !== 'string' || !SYMPTOMS.has(s))) {
    throw invalid('Unknown symptom.');
  }
  const symptoms = [...new Set(rawSymptoms as string[])].sort();
  const notes = cleanText(data.notes, 2000);
  if (Object.values(values).every((v) => v === null) && symptoms.length === 0 && !notes) {
    throw invalid('Add at least one reading, symptom or note.');
  }
  let glucoseContext = cleanText(data.glucose_context, 20);
  if (values.glucose === null) {
    glucoseContext = null;
  } else if (!glucoseContext || !GLUCOSE_CONTEXTS.has(glucoseContext)) {
    throw invalid('Choose when the glucose reading was taken.');
  }
  let recordedAt = new Date();
  if (text(data.recorded_at).trim()) {
    recordedAt = parseDateTime(data.recorded_at, 'recorded_at') ?? recordedAt;
    if (recordedAt.getTime() > Date.now() + 5 * 60_000) {
      throw invalid("A check-in can't be in the future.");
    }
  }
  const logDate = parseDay(data.log_date, 'log_date') ?? dayOf(recordedAt);
  const [log] = await db
    .insert(dailyLogs)
    .values({
      userId,
      logDate,
      recordedAt,
      systolic: values.systolic,
      diastolic: values.diastolic,
      heartRate: values.heart_rate,
      glucose: values.glucose,
      glucoseContext,
      spo2: values.spo2,
      temperatureC: values.temperature_c,
      weightKg: values.weight_kg,
      sleepHours: values.sleep_hours,
      steps: values.steps,
      waterMl: values.water_ml,
      mood: values.mood,
      symptomsJson: symptoms.length > 0 ? JSON.stringify(symptoms) : null,
      notes,
    })
    .returning();
  if (!log) {
    throw new Error('insert returned no row');
  }
  return log;
}


export function serializeLog(log: DailyLog) {
  const out: Record<string, unknown> = {};
  for (const metric of METRICS) {
    out[metric] = metricValue(log, metric);
  }
  return {
    ...out,
    id: log.id,
    log_date: log.logDate,
    recorded_at: iso(log.recordedAt),
    glucose_context: log.glucoseContext,
    symptoms: stringList(log.symptomsJson),
    notes: log.notes,
  };
}


export async function listLogs(
  db: Database,
  userId: string,
  days: number,
  until: string,
): Promise<DailyLog[]> {
  return db
    .select()
    .from(dailyLogs)
    .where(
      and(
        eq(dailyLogs.userId, userId),
        gte(dailyLogs.logDate, addDays(until, -(days - 1))),
        lte(dailyLogs.logDate, until),
      ),
    )
    .orderBy(desc(dailyLogs.recordedAt));
}


/** Most recent non-empty value per metric (looks back over the last 200 check-ins). */
export async function latestReadings(
  db: Database,
  userId: string,
): Promise<Record<string, Record<string, unknown>>> {
  const logs = await db
    .select()
    .from(dailyLogs)
    .where(eq(dailyLogs.userId, userId))
    .orderBy(desc(dailyLogs.recordedAt))
    .limit(200);
  const wanted = METRICS.filter((m) => m !== 'diastolic');
  const latest: Record<string, Record<string, unknown>> = {};
  for (const log of logs) {
    for (const metric of wanted) {
      const value = metricValue(log, metric);
      if (metric in latest || value === null) {
        continue;
      }
      const entry: Record<string, unknown> = {
        value,
        recorded_at: iso(log.recordedAt),
        log_date: log.logDate,
      };
      if (metric === 'systolic') {
        entry.diastolic = log.diastolic;
      }
      if (metric === 'glucose') {
        entry.context = log.glucoseContext;
      }
      latest[metric] = entry;
    }
    if (Object.keys(latest).length === wanted.length) {
      break;
    }
  }
  return latest;
}


export async function loggingStreak(db: Database, userId: string, today: string): Promise<number> {
  const rows = await db
    .selectDistinct({ day: dailyLogs.logDate })
    .from(dailyLogs)
    .where(
      and(
        eq(dailyLogs.userId, userId),
        lte(dailyLogs.logDate, today),
        gte(dailyLogs.logDate, addDays(today, -365)),
      ),
    );
  const days = new Set(rows.map((r) => r.day));
  let cursor = days.has(today) ? today : addDays(today, -1);
  let streak = 0;
  while (days.has(cursor)) {
    streak += 1;
    cursor = addDays(cursor, -1);
  }
  return streak;
}


// ---------------------------------------------------------------------------------- medicines

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;

function parseTimes(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) {
    throw invalid('Add between 1 and 8 dose times.');
  }
  const times = [...new Set(raw.map((t) => text(t).trim()))].sort();
  if (times.some((t) => !TIME.test(t))) {
    throw invalid('Dose times must look like 08:00.');
  }
  return times;
}


/** Validated column values for a new medicine, or the changed columns of an existing one. */
export function medicationValues(
  data: Input,
  existing: PatientMedication | null,
): Partial<typeof patientMedications.$inferInsert> {
  const creating = existing === null;
  const out: Partial<typeof patientMedications.$inferInsert> = {};
  if (creating || has(data, 'name')) {
    const name = cleanText(data.name, 150);
    if (!name) {
      throw invalid('Enter the medicine name.');
    }
    out.name = name;
  }
  if (creating || has(data, 'times')) {
    out.timesJson = JSON.stringify(parseTimes(data.times));
  }
  for (const [key, column, size] of [
    ['dosage', 'dosage', 100],
    ['instructions', 'instructions', 255],
    ['prescribed_by', 'prescribedBy', 150],
  ] as const) {
    if (creating || has(data, key)) {
      out[column] = cleanText(data[key], size);
    }
  }
  if (creating || has(data, 'start_date')) {
    out.startDate = parseDay(data.start_date, 'start_date');
  }
  if (creating || has(data, 'end_date')) {
    out.endDate = parseDay(data.end_date, 'end_date');
  }
  const start = out.startDate !== undefined ? out.startDate : (existing?.startDate ?? null);
  const end = out.endDate !== undefined ? out.endDate : (existing?.endDate ?? null);
  if (start && end && end < start) {
    throw invalid('End date must be after the start date.');
  }
  if (has(data, 'is_active')) {
    out.isActive = Boolean(data.is_active);
  }
  return out;
}


export function medTimes(med: PatientMedication): string[] {
  return stringList(med.timesJson);
}


export function serializeMedication(med: PatientMedication) {
  return {
    id: med.id,
    name: med.name,
    dosage: med.dosage,
    times: medTimes(med),
    instructions: med.instructions,
    prescribed_by: med.prescribedBy,
    start_date: med.startDate,
    end_date: med.endDate,
    is_active: med.isActive,
    created_at: iso(med.createdAt),
  };
}


function scheduledOn(med: PatientMedication, day: string): boolean {
  if (!med.isActive) {
    return false;
  }
  const firstDay = med.startDate ?? dayOf(med.createdAt);
  return firstDay <= day && (med.endDate === null || day <= med.endDate);
}


export async function listMedications(db: Database, userId: string): Promise<PatientMedication[]> {
  return db
    .select()
    .from(patientMedications)
    .where(eq(patientMedications.userId, userId))
    .orderBy(desc(patientMedications.isActive), asc(patientMedications.name));
}


export async function medicationDay(db: Database, userId: string, day: string) {
  const meds = (
    await db
      .select()
      .from(patientMedications)
      .where(and(eq(patientMedications.userId, userId), eq(patientMedications.isActive, true)))
      .orderBy(asc(patientMedications.name))
  ).filter((m) => scheduledOn(m, day));
  const doses = await db
    .select()
    .from(medicationDoses)
    .where(and(eq(medicationDoses.userId, userId), eq(medicationDoses.doseDate, day)));
  const byKey = new Map(doses.map((d) => [`${d.medicationId}|${d.slot}`, d]));
  return meds.map((med) => ({
    medication: serializeMedication(med),
    doses: medTimes(med).map((slot) => {
      const dose = byKey.get(`${med.id}|${slot}`);
      return { slot, status: dose?.status ?? null, recorded_at: iso(dose?.recordedAt ?? null) };
    }),
  }));
}


export async function recordDose(
  db: Database,
  userId: string,
  med: PatientMedication,
  data: Input,
): Promise<MedicationDose | null> {
  const day = parseDay(data.date, 'date', { required: true }) ?? todayUtc();
  const slot = text(data.slot);
  if (!medTimes(med).includes(slot)) {
    throw invalid("That dose time isn't part of this medicine's schedule.");
  }
  if (day > addDays(todayUtc(), 1)) {
    throw invalid("You can't record a future dose.");
  }
  const status = data.status;
  if (status === null || status === undefined) {
    await db
      .delete(medicationDoses)
      .where(
        and(
          eq(medicationDoses.medicationId, med.id),
          eq(medicationDoses.doseDate, day),
          eq(medicationDoses.slot, slot),
        ),
      );
    return null;
  }
  if (status !== 'taken' && status !== 'skipped') {
    throw invalid("Status must be 'taken' or 'skipped'.");
  }
  const now = new Date();
  // One atomic upsert on uq_dose_med_date_slot: two quick taps cannot create two rows.
  const [dose] = await db
    .insert(medicationDoses)
    .values({ userId, medicationId: med.id, doseDate: day, slot, status, recordedAt: now })
    .onConflictDoUpdate({
      target: [medicationDoses.medicationId, medicationDoses.doseDate, medicationDoses.slot],
      set: { status, recordedAt: now, updatedAt: now },
    })
    .returning();
  return dose ?? null;
}


/** Share of scheduled doses marked taken over the window (null when nothing was scheduled). */
export async function adherence(db: Database, userId: string, until: string, days = 7) {
  const since = addDays(until, -(days - 1));
  const meds = await db.select().from(patientMedications).where(eq(patientMedications.userId, userId));
  let scheduled = 0;
  for (let offset = 0; offset < days; offset += 1) {
    const day = addDays(since, offset);
    for (const med of meds) {
      if (scheduledOn(med, day)) {
        scheduled += medTimes(med).length;
      }
    }
  }
  if (scheduled === 0) {
    return null;
  }
  const [row] = await db
    .select({ n: count() })
    .from(medicationDoses)
    .where(
      and(
        eq(medicationDoses.userId, userId),
        eq(medicationDoses.status, 'taken'),
        gte(medicationDoses.doseDate, since),
        lte(medicationDoses.doseDate, until),
      ),
    );
  const taken = row?.n ?? 0;
  return { taken, scheduled, rate: Math.round(Math.min(taken / scheduled, 1) * 1000) / 1000, days };
}


// ---------------------------------------------------------------------------------- documents and X-rays

export const DOCUMENT_CATEGORIES = new Set([
  'lab_report',
  'prescription',
  'imaging',
  'discharge',
  'vaccination',
  'insurance',
  'other',
]);

export function serializeDocument(doc: PatientDocument) {
  return {
    id: doc.id,
    title: doc.title,
    category: doc.category,
    record_date: doc.recordDate,
    provider: doc.provider,
    notes: doc.notes,
    original_filename: doc.originalFilename,
    content_type: doc.contentType,
    size_bytes: doc.sizeBytes,
    created_at: iso(doc.createdAt),
  };
}


export interface FindingsPayload {
  pathologies?: {
    name: string;
    probability: number | null;
    threshold: number | null;
    positive: boolean;
    description?: string | null;
  }[];
  positive_findings?: string[];
  clinical_summary?: string | null;
  recommended_actions?: string[];
  disclaimer?: string | null;
  measurements?: {
    key: string;
    label: string;
    value: number | string;
    unit?: string | null;
    reference_range?: string | null;
    flag?: 'normal' | 'low' | 'high' | 'critical' | null;
  }[];
  structured_assessment?: {
    system: string;
    category: string;
    label?: string | null;
    notes?: string | null;
  } | null;
}

export function findingsOf(raw: string | null): FindingsPayload | null {
  const parsed = parseJson<FindingsPayload | null>(raw, null);
  return parsed && typeof parsed === 'object' ? parsed : null;
}


export function serializeXray(study: XrayStudy, options: { detail?: boolean } = {}) {
  const findings = findingsOf(study.findingsJson);
  return {
    id: study.id,
    title: study.title,
    taken_on: study.takenOn,
    original_filename: study.originalFilename,
    size_bytes: study.sizeBytes,
    status: study.status,
    error: study.error,
    primary_finding: study.primaryFinding,
    severity: study.severity,
    model_name: study.modelName,
    model_version: study.modelVersion,
    has_preview: Boolean(study.previewPath),
    has_heatmap: Boolean(study.heatmapPath),
    analyzed_at: iso(study.analyzedAt),
    created_at: iso(study.createdAt),
    ...(findings ? { positive_findings: findings.positive_findings ?? [] } : {}),
    ...(findings && options.detail ? { findings } : {}),
  };
}


export async function listXrays(db: Database, userId: string, limit?: number): Promise<XrayStudy[]> {
  const query = db
    .select()
    .from(xrayStudies)
    .where(eq(xrayStudies.userId, userId))
    .orderBy(desc(xrayStudies.createdAt));
  return limit ? query.limit(limit) : query;
}


/** A complete machine-readable copy of the patient's record (files are listed, not embedded). */
export async function exportRecord(db: Database, userId: string) {
  const [profile] = await db.select().from(patientProfiles).where(eq(patientProfiles.userId, userId));
  const logs = await db
    .select()
    .from(dailyLogs)
    .where(eq(dailyLogs.userId, userId))
    .orderBy(asc(dailyLogs.recordedAt));
  const meds = await db
    .select()
    .from(patientMedications)
    .where(eq(patientMedications.userId, userId))
    .orderBy(asc(patientMedications.createdAt));
  const doses = await db
    .select()
    .from(medicationDoses)
    .where(eq(medicationDoses.userId, userId))
    .orderBy(asc(medicationDoses.doseDate));
  const docs = await db
    .select()
    .from(patientDocuments)
    .where(eq(patientDocuments.userId, userId))
    .orderBy(asc(patientDocuments.createdAt));
  const xrays = await db
    .select()
    .from(xrayStudies)
    .where(eq(xrayStudies.userId, userId))
    .orderBy(asc(xrayStudies.createdAt));
  return {
    exported_at: new Date().toISOString(),
    profile: profile ? serializeProfile(profile) : null,
    daily_logs: logs.map(serializeLog),
    medications: meds.map(serializeMedication),
    medication_doses: doses.map((d) => ({
      medication_id: d.medicationId,
      date: d.doseDate,
      slot: d.slot,
      status: d.status,
      recorded_at: iso(d.recordedAt),
    })),
    documents: docs.map(serializeDocument),
    xray_studies: xrays.map((x) => serializeXray(x, { detail: true })),
  };
}
