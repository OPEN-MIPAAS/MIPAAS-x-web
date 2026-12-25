-- Indexes for the queries the API runs on every page load. Each one replaces a sequential scan
-- or a sort the baseline indexes could not serve.

-- Sign-in looks accounts up by lower(email) or lower(username).
CREATE INDEX IF NOT EXISTS ix_users_email_lower ON users (lower(email));
CREATE INDEX IF NOT EXISTS ix_users_username_lower ON users (lower(username));

-- Newest-first lists in the patient portal.
CREATE INDEX IF NOT EXISTS ix_patient_xray_studies_user_created ON patient_xray_studies (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_patient_documents_user_created ON patient_documents (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_patient_daily_logs_user_recorded ON patient_daily_logs (user_id, recorded_at DESC);

-- Unread counters (badge poll, message threads) only ever look at unread rows.
CREATE INDEX IF NOT EXISTS ix_care_messages_unread ON care_messages (link_id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_notifications_unread ON notifications (user_id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_notifications_user_created ON notifications (user_id, created_at DESC);

-- Device list, agent runs, consultations, doctor worklist filters, audit and outbox pages.
CREATE INDEX IF NOT EXISTS ix_user_sessions_user_created ON user_sessions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_agent_runs_actor_created ON agent_runs (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_consults_patient_status ON consult_requests (patient_id, status);
CREATE INDEX IF NOT EXISTS ix_doctor_studies_owner_report ON doctor_studies (user_id, report_status);
CREATE INDEX IF NOT EXISTS ix_audit_logs_created ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS ix_email_outbox_status_created ON email_outbox (status, created_at);
