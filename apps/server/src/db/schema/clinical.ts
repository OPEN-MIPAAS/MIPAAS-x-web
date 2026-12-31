/**
 * The doctor's imaging studies and the AI agent run log.
 */
import { boolean, date, index, integer, pgTable, text, varchar } from 'drizzle-orm/pg-core';
import { baseColumns, utc } from './columns.ts';
import { users } from './iam.ts';

/** An imaging study a verified doctor uploaded, its AI result and the doctor's own report. */
export const doctorStudies = pgTable(
  'doctor_studies',
  {
    ...baseColumns(),
    /** The doctor who owns the study. */
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    patientRef: varchar('patient_ref', { length: 120 }),
    patientName: varchar('patient_name', { length: 150 }),
    patientAge: integer('patient_age'),
    patientSex: varchar('patient_sex', { length: 20 }),
    clinicalNotes: text('clinical_notes'),
    studyDate: date('study_date', { mode: 'string' }),
    originalFilename: varchar('original_filename', { length: 255 }).notNull(),
    contentType: varchar('content_type', { length: 100 }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    storagePath: varchar('storage_path', { length: 500 }).notNull(),
    previewPath: varchar('preview_path', { length: 500 }),
    heatmapPath: varchar('heatmap_path', { length: 500 }),
    segmentationMaskPath: varchar('segmentation_mask_path', { length: 500 }),
    analyzerId: varchar('analyzer_id', { length: 60 }),
    modality: varchar('modality', { length: 30 }),
    /** processing, pending (no model installed), completed, failed */
    status: varchar('status', { length: 20 }).notNull(),
    error: text('error'),
    primaryFinding: varchar('primary_finding', { length: 100 }),
    severity: varchar('severity', { length: 20 }),
    modelName: varchar('model_name', { length: 100 }),
    modelVersion: varchar('model_version', { length: 80 }),
    findingsJson: text('findings_json'),
    analyzedAt: utc('analyzed_at'),
    /** A care-linked patient sees the report in their portal once it is signed. */
    patientUserId: varchar('patient_user_id', { length: 64 }).references(() => users.id, {
      onDelete: 'set null',
    }),
    sharedWithPatientAt: utc('shared_with_patient_at'),
    impression: text('impression'),
    /** draft, signed */
    reportStatus: varchar('report_status', { length: 10 }).notNull(),
    signedAt: utc('signed_at'),
    signedBy: varchar('signed_by', { length: 150 }),
  },
  (t) => [
    index('ix_doctor_studies_owner_created').on(t.userId, t.createdAt),
    index('ix_doctor_studies_patient_user_id').on(t.patientUserId),
  ],
);

/**
 * One row per agent run: what was asked (ids only), what came back, whether an outside model saw
 * data, whether the safety check withheld its text, and what the person did with the result.
 * Rows about a patient are deleted with the patient's account (subject_id cascades).
 */
export const agentRuns = pgTable(
  'agent_runs',
  {
    ...baseColumns(),
    agent: varchar('agent', { length: 40 }).notNull(),
    version: varchar('version', { length: 20 }).notNull(),
    actorId: varchar('actor_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    subjectId: varchar('subject_id', { length: 64 }).references(() => users.id, { onDelete: 'cascade' }),
    /** queued, running, succeeded, failed */
    status: varchar('status', { length: 12 }).notNull(),
    paramsJson: text('params_json'),
    outputJson: text('output_json'),
    error: varchar('error', { length: 300 }),
    durationMs: integer('duration_ms'),
    llmUsed: boolean('llm_used')
      .notNull()
      .$defaultFn(() => false),
    llmModel: varchar('llm_model', { length: 80 }),
    guard: varchar('guard', { length: 200 }),
    reviewDecision: varchar('review_decision', { length: 12 }),
    reviewedAt: utc('reviewed_at'),
    finalText: text('final_text'),
  },
  (t) => [index('ix_agent_runs_agent_created').on(t.agent, t.createdAt)],
);

export type DoctorStudy = typeof doctorStudies.$inferSelect;
export type AgentRun = typeof agentRuns.$inferSelect;
