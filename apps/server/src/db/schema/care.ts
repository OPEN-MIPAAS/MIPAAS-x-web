/**
 * Doctor <-> patient connections and what happens inside them.
 *
 *   care_links         a consented relationship between one patient and one verified doctor,
 *                      with the record scopes the patient shares
 *   care_messages      secure messages inside an active link
 *   clinician_reviews  a doctor's written review of something in the record (a patient X-ray)
 *   consult_requests   consultations the patient asks for and the doctor schedules
 */
import { index, pgTable, text, unique, varchar } from 'drizzle-orm/pg-core';
import { baseColumns, utc } from './columns.ts';
import { users } from './iam.ts';

export const LINK_STATUSES = ['pending', 'active', 'declined', 'revoked'] as const;
export const CARE_SCOPES = ['profile', 'vitals', 'medications', 'documents', 'xrays'] as const;
export const CONSULT_STATUSES = ['requested', 'scheduled', 'declined', 'completed', 'cancelled'] as const;
export const CONSULT_MODES = ['video', 'in_person', 'chat'] as const;

export type CareScope = (typeof CARE_SCOPES)[number];
export type ConsultMode = (typeof CONSULT_MODES)[number];

const person = (name: string) =>
  varchar(name, { length: 64 })
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' });


export const careLinks = pgTable(
  'care_links',
  {
    ...baseColumns(),
    patientId: person('patient_id'),
    doctorId: person('doctor_id'),
    status: varchar('status', { length: 12 }).notNull(),
    /** Who sent the invitation ("patient" or "doctor"); the other side must accept. */
    requestedBy: varchar('requested_by', { length: 10 }).notNull(),
    scopesJson: text('scopes_json').notNull(),
    message: varchar('message', { length: 500 }),
    acceptedAt: utc('accepted_at'),
    endedAt: utc('ended_at'),
    endedBy: varchar('ended_by', { length: 10 }),
  },
  (t) => [
    unique('uq_care_link_pair').on(t.patientId, t.doctorId),
    index('ix_care_links_doctor_status').on(t.doctorId, t.status),
    index('ix_care_links_patient_status').on(t.patientId, t.status),
  ],
);

export const careMessages = pgTable(
  'care_messages',
  {
    ...baseColumns(),
    linkId: varchar('link_id', { length: 64 })
      .notNull()
      .references(() => careLinks.id, { onDelete: 'cascade' }),
    senderId: varchar('sender_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    body: text('body').notNull(),
    /** Optional pointer: xray_study, document, doctor_study, consult. */
    refType: varchar('ref_type', { length: 20 }),
    refId: varchar('ref_id', { length: 64 }),
    readAt: utc('read_at'),
  },
  (t) => [index('ix_care_messages_link_created').on(t.linkId, t.createdAt)],
);

export const clinicianReviews = pgTable(
  'clinician_reviews',
  {
    ...baseColumns(),
    linkId: varchar('link_id', { length: 64 })
      .notNull()
      .references(() => careLinks.id, { onDelete: 'cascade' }),
    doctorId: varchar('doctor_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    patientId: person('patient_id'),
    targetType: varchar('target_type', { length: 20 }).notNull(),
    targetId: varchar('target_id', { length: 64 }).notNull(),
    impression: text('impression').notNull(),
    recommendation: text('recommendation'),
    /** routine, soon, urgent */
    urgency: varchar('urgency', { length: 12 }).notNull(),
    doctorName: varchar('doctor_name', { length: 150 }),
  },
  (t) => [index('ix_clinician_reviews_target').on(t.targetType, t.targetId)],
);

export const consultRequests = pgTable(
  'consult_requests',
  {
    ...baseColumns(),
    linkId: varchar('link_id', { length: 64 })
      .notNull()
      .references(() => careLinks.id, { onDelete: 'cascade' }),
    patientId: person('patient_id'),
    doctorId: person('doctor_id'),
    status: varchar('status', { length: 12 }).notNull(),
    mode: varchar('mode', { length: 12 }).notNull(),
    reason: text('reason').notNull(),
    preferredAt: utc('preferred_at'),
    scheduledAt: utc('scheduled_at'),
    doctorNote: text('doctor_note'),
    respondedAt: utc('responded_at'),
    completedAt: utc('completed_at'),
  },
  (t) => [index('ix_consults_doctor_status').on(t.doctorId, t.status)],
);

export type CareLink = typeof careLinks.$inferSelect;
export type CareMessage = typeof careMessages.$inferSelect;
export type ClinicianReview = typeof clinicianReviews.$inferSelect;
export type ConsultRequest = typeof consultRequests.$inferSelect;
