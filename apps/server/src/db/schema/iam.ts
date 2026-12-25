/**
 * Identity and access: users, sessions, single-use tokens, MFA recovery codes, notifications,
 * notification preferences, the e-mail outbox and the audit trail.
 */
import { boolean, index, pgTable, text, uniqueIndex, varchar } from 'drizzle-orm/pg-core';
import { baseColumns, utc } from './columns.ts';

export const users = pgTable(
  'users',
  {
    ...baseColumns(),
    username: varchar('username', { length: 100 }).notNull(),
    email: varchar('email', { length: 255 }).notNull(),
    passwordHash: varchar('password_hash', { length: 255 }),
    firstName: varchar('first_name', { length: 100 }),
    lastName: varchar('last_name', { length: 100 }),
    role: varchar('role', { length: 50 }).notNull(),
    department: varchar('department', { length: 100 }),
    organization: varchar('organization', { length: 150 }),
    avatar: varchar('avatar', { length: 500 }),
    phone: varchar('phone', { length: 30 }),
    locale: varchar('locale', { length: 10 }),
    isActive: boolean('is_active')
      .notNull()
      .$defaultFn(() => true),
    isMfaEnabled: boolean('is_mfa_enabled')
      .notNull()
      .$defaultFn(() => false),
    emailVerifiedAt: utc('email_verified_at'),
    phoneVerifiedAt: utc('phone_verified_at'),
    /** TOTP secret, Fernet-encrypted with MFA_ENCRYPTION_KEY (never stored in clear). */
    mfaSecretEnc: text('mfa_secret_enc'),
    mfaEnabledAt: utc('mfa_enabled_at'),
    /** When the patient allowed an outside AI model to process their record (null: not allowed). */
    aiConsentAt: utc('ai_consent_at'),
    passwordChangedAt: utc('password_changed_at'),
    lastLoginAt: utc('last_login_at'),
  },
  (t) => [
    uniqueIndex('ix_users_email').on(t.email),
    uniqueIndex('ix_users_username').on(t.username),
    index('ix_users_role').on(t.role),
  ],
);

export const userSessions = pgTable(
  'user_sessions',
  {
    ...baseColumns(),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 of the bearer token; the token itself is never stored. */
    tokenHash: varchar('token_hash', { length: 255 }).notNull(),
    ipAddress: varchar('ip_address', { length: 50 }),
    userAgent: varchar('user_agent', { length: 255 }),
    client: varchar('client', { length: 20 }),
    lastSeenAt: utc('last_seen_at'),
    expiresAt: utc('expires_at').notNull(),
    isRevoked: boolean('is_revoked')
      .notNull()
      .$defaultFn(() => false),
  },
  (t) => [
    uniqueIndex('ix_user_sessions_token_hash').on(t.tokenHash),
    index('ix_user_sessions_user_id').on(t.userId),
  ],
);

export const authTokens = pgTable(
  'auth_tokens',
  {
    ...baseColumns(),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: varchar('purpose', { length: 30 }).notNull(),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    expiresAt: utc('expires_at').notNull(),
    usedAt: utc('used_at'),
    metaJson: text('meta_json'),
  },
  (t) => [
    uniqueIndex('ix_auth_tokens_token_hash').on(t.tokenHash),
    index('ix_auth_tokens_user_purpose').on(t.userId, t.purpose),
  ],
);

export const mfaRecoveryCodes = pgTable(
  'mfa_recovery_codes',
  {
    ...baseColumns(),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: varchar('code_hash', { length: 64 }).notNull(),
    usedAt: utc('used_at'),
  },
  (t) => [
    index('ix_mfa_recovery_codes_user_id').on(t.userId),
    index('ix_mfa_recovery_codes_code_hash').on(t.codeHash),
  ],
);

export const notifications = pgTable(
  'notifications',
  {
    ...baseColumns(),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: varchar('kind', { length: 40 }).notNull(),
    severity: varchar('severity', { length: 10 }).notNull(),
    title: varchar('title', { length: 200 }).notNull(),
    body: text('body'),
    link: varchar('link', { length: 300 }),
    readAt: utc('read_at'),
    emailedAt: utc('emailed_at'),
  },
  (t) => [
    index('ix_notifications_user_read').on(t.userId, t.readAt),
    index('ix_notifications_kind').on(t.kind),
  ],
);

export const notificationPreferences = pgTable(
  'notification_preferences',
  {
    ...baseColumns(),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    prefsJson: text('prefs_json').notNull(),
  },
  (t) => [uniqueIndex('ix_notification_preferences_user_id').on(t.userId)],
);

export const emailOutbox = pgTable(
  'email_outbox',
  {
    ...baseColumns(),
    userId: varchar('user_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    toAddress: varchar('to_address', { length: 255 }).notNull(),
    subject: varchar('subject', { length: 255 }).notNull(),
    textBody: text('text_body').notNull(),
    htmlBody: text('html_body'),
    kind: varchar('kind', { length: 40 }),
    /** queued, sent, failed, outbox */
    status: varchar('status', { length: 20 }).notNull(),
    error: text('error'),
    sentAt: utc('sent_at'),
  },
  (t) => [index('ix_email_outbox_user_id').on(t.userId), index('ix_email_outbox_kind').on(t.kind)],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    ...baseColumns(),
    userId: varchar('user_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    username: varchar('username', { length: 100 }),
    action: varchar('action', { length: 100 }).notNull(),
    resourceType: varchar('resource_type', { length: 100 }).notNull(),
    resourceId: varchar('resource_id', { length: 100 }),
    status: varchar('status', { length: 50 }).notNull(),
    ipAddress: varchar('ip_address', { length: 50 }),
    userAgent: varchar('user_agent', { length: 255 }),
    detailsJson: text('details_json'),
  },
  (t) => [
    index('ix_audit_logs_action_created').on(t.action, t.createdAt),
    index('ix_audit_logs_resource').on(t.resourceType, t.resourceId),
    index('ix_audit_logs_user_id').on(t.userId),
  ],
);

export type User = typeof users.$inferSelect;
export type UserSession = typeof userSessions.$inferSelect;
export type AuthToken = typeof authTokens.$inferSelect;
export type Notification = typeof notifications.$inferSelect;
export type EmailOutboxRow = typeof emailOutbox.$inferSelect;
export type AuditLog = typeof auditLogs.$inferSelect;
