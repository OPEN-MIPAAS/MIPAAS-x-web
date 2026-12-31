/**
 * The patient-owned health record and the clinician profile.
 *
 * Every patient row belongs to one users.id and is created only from that patient's own input.
 * Uploaded files live under PATIENT_FILES_DIR; rows keep their relative path, size and SHA-256.
 */
import {
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  pgTable,
  text,
  unique,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';
import { baseColumns, utc } from './columns.ts';
import { users } from './iam.ts';

const owner = () =>
  varchar('user_id', { length: 64 })
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' });


const day = (name: string) => date(name, { mode: 'string' });


export const clinicianProfiles = pgTable(
  'clinician_profiles',
  {
    ...baseColumns(),
    userId: owner(),
    licenseNumber: varchar('license_number', { length: 100 }).notNull(),
    specialty: varchar('specialty', { length: 120 }).notNull(),
    verifiedAt: utc('verified_at'),
    verifiedBy: varchar('verified_by', { length: 255 }),
    rejectedAt: utc('rejected_at'),
    rejectionReason: varchar('rejection_reason', { length: 500 }),
    /** Code patients type to connect with this doctor, e.g. "DR-7K3M2Q". */
    shareCode: varchar('share_code', { length: 12 }),
    listed: boolean('listed'),
    bio: text('bio'),
    yearsExperience: integer('years_experience'),
    consultModesJson: text('consult_modes_json'),
  },
  (t) => [
    uniqueIndex('ix_clinician_profiles_user_id').on(t.userId),
    uniqueIndex('ix_clinician_profiles_share_code').on(t.shareCode),
  ],
);

export const patientProfiles = pgTable(
  'patient_profiles',
  {
    ...baseColumns(),
    userId: owner(),
    dateOfBirth: day('date_of_birth'),
    sex: varchar('sex', { length: 20 }),
    bloodGroup: varchar('blood_group', { length: 5 }),
    heightCm: doublePrecision('height_cm'),
    phone: varchar('phone', { length: 30 }),
    allergies: text('allergies'),
    conditions: text('conditions'),
    emergencyContactName: varchar('emergency_contact_name', { length: 120 }),
    emergencyContactPhone: varchar('emergency_contact_phone', { length: 30 }),
    preferredLanguage: varchar('preferred_language', { length: 10 }),
  },
  (t) => [uniqueIndex('ix_patient_profiles_user_id').on(t.userId)],
);

export const dailyLogs = pgTable(
  'patient_daily_logs',
  {
    ...baseColumns(),
    userId: owner(),
    /** The patient's local calendar day. */
    logDate: day('log_date').notNull(),
    recordedAt: utc('recorded_at').notNull(),
    systolic: integer('systolic'),
    diastolic: integer('diastolic'),
    heartRate: integer('heart_rate'),
    glucose: doublePrecision('glucose'),
    glucoseContext: varchar('glucose_context', { length: 20 }),
    spo2: integer('spo2'),
    temperatureC: doublePrecision('temperature_c'),
    weightKg: doublePrecision('weight_kg'),
    sleepHours: doublePrecision('sleep_hours'),
    steps: integer('steps'),
    waterMl: integer('water_ml'),
    mood: integer('mood'),
    symptomsJson: text('symptoms_json'),
    notes: text('notes'),
  },
  (t) => [index('ix_patient_daily_logs_user_date').on(t.userId, t.logDate)],
);

export const patientMedications = pgTable(
  'patient_medications',
  {
    ...baseColumns(),
    userId: owner(),
    name: varchar('name', { length: 150 }).notNull(),
    dosage: varchar('dosage', { length: 100 }),
    /** JSON list of "HH:MM". */
    timesJson: text('times_json').notNull(),
    instructions: varchar('instructions', { length: 255 }),
    prescribedBy: varchar('prescribed_by', { length: 150 }),
    startDate: day('start_date'),
    endDate: day('end_date'),
    isActive: boolean('is_active')
      .notNull()
      .$defaultFn(() => true),
  },
  (t) => [index('ix_patient_medications_user_id').on(t.userId)],
);

export const medicationDoses = pgTable(
  'patient_medication_doses',
  {
    ...baseColumns(),
    userId: owner(),
    medicationId: varchar('medication_id', { length: 64 })
      .notNull()
      .references(() => patientMedications.id, { onDelete: 'cascade' }),
    doseDate: day('dose_date').notNull(),
    slot: varchar('slot', { length: 5 }).notNull(),
    /** taken, skipped */
    status: varchar('status', { length: 10 }).notNull(),
    recordedAt: utc('recorded_at').notNull(),
  },
  (t) => [
    unique('uq_dose_med_date_slot').on(t.medicationId, t.doseDate, t.slot),
    index('ix_patient_medication_doses_user_id').on(t.userId),
  ],
);

export const patientDocuments = pgTable(
  'patient_documents',
  {
    ...baseColumns(),
    userId: owner(),
    title: varchar('title', { length: 200 }).notNull(),
    category: varchar('category', { length: 30 }).notNull(),
    recordDate: day('record_date'),
    provider: varchar('provider', { length: 150 }),
    notes: text('notes'),
    originalFilename: varchar('original_filename', { length: 255 }).notNull(),
    contentType: varchar('content_type', { length: 100 }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    storagePath: varchar('storage_path', { length: 500 }).notNull(),
  },
  (t) => [index('ix_patient_documents_user_id').on(t.userId)],
);

export const xrayStudies = pgTable(
  'patient_xray_studies',
  {
    ...baseColumns(),
    userId: owner(),
    title: varchar('title', { length: 200 }),
    takenOn: day('taken_on'),
    originalFilename: varchar('original_filename', { length: 255 }).notNull(),
    contentType: varchar('content_type', { length: 100 }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    storagePath: varchar('storage_path', { length: 500 }).notNull(),
    previewPath: varchar('preview_path', { length: 500 }),
    heatmapPath: varchar('heatmap_path', { length: 500 }),
    /** processing, completed, failed */
    status: varchar('status', { length: 20 }).notNull(),
    error: text('error'),
    primaryFinding: varchar('primary_finding', { length: 100 }),
    severity: varchar('severity', { length: 20 }),
    modelName: varchar('model_name', { length: 100 }),
    modelVersion: varchar('model_version', { length: 80 }),
    findingsJson: text('findings_json'),
    analyzedAt: utc('analyzed_at'),
  },
  (t) => [index('ix_patient_xray_studies_user_id').on(t.userId)],
);

export type ClinicianProfile = typeof clinicianProfiles.$inferSelect;
export type PatientProfile = typeof patientProfiles.$inferSelect;
export type DailyLog = typeof dailyLogs.$inferSelect;
export type PatientMedication = typeof patientMedications.$inferSelect;
export type MedicationDose = typeof medicationDoses.$inferSelect;
export type PatientDocument = typeof patientDocuments.$inferSelect;
export type XrayStudy = typeof xrayStudies.$inferSelect;
