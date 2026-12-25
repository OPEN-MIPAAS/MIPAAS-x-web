-- Baseline: the schema as left by the Python API's Alembic history (revisions 0001-0003), limited
-- to the tables the product uses. Every statement is IF NOT EXISTS, so on a database Alembic
-- already built this file changes nothing; on an empty database it builds the same schema with
-- the same index names. Unused legacy tables in older databases are left untouched.

CREATE TABLE IF NOT EXISTS users (
  username varchar(100) NOT NULL,
  email varchar(255) NOT NULL,
  password_hash varchar(255),
  first_name varchar(100),
  last_name varchar(100),
  role varchar(50) NOT NULL,
  department varchar(100),
  organization varchar(150),
  avatar varchar(500),
  phone varchar(30),
  locale varchar(10),
  is_active boolean NOT NULL,
  is_mfa_enabled boolean NOT NULL,
  email_verified_at timestamp with time zone,
  mfa_secret_enc text,
  mfa_enabled_at timestamp with time zone,
  password_changed_at timestamp with time zone,
  last_login_at timestamp with time zone,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_consent_at timestamp with time zone;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified_at timestamp with time zone;
CREATE UNIQUE INDEX IF NOT EXISTS ix_users_email ON users (email);
CREATE UNIQUE INDEX IF NOT EXISTS ix_users_username ON users (username);
CREATE INDEX IF NOT EXISTS ix_users_role ON users (role);

CREATE TABLE IF NOT EXISTS audit_logs (
  user_id varchar(64) REFERENCES users (id) ON DELETE SET NULL,
  username varchar(100),
  action varchar(100) NOT NULL,
  resource_type varchar(100) NOT NULL,
  resource_id varchar(100),
  status varchar(50) NOT NULL,
  ip_address varchar(50),
  user_agent varchar(255),
  details_json text,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_audit_logs_action ON audit_logs (action);
CREATE INDEX IF NOT EXISTS ix_audit_logs_action_created ON audit_logs (action, created_at);
CREATE INDEX IF NOT EXISTS ix_audit_logs_resource ON audit_logs (resource_type, resource_id);
CREATE INDEX IF NOT EXISTS ix_audit_logs_resource_id ON audit_logs (resource_id);
CREATE INDEX IF NOT EXISTS ix_audit_logs_resource_type ON audit_logs (resource_type);
CREATE INDEX IF NOT EXISTS ix_audit_logs_user_id ON audit_logs (user_id);

CREATE TABLE IF NOT EXISTS auth_tokens (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose varchar(30) NOT NULL,
  token_hash varchar(64) NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  used_at timestamp with time zone,
  meta_json text,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_auth_tokens_purpose ON auth_tokens (purpose);
CREATE UNIQUE INDEX IF NOT EXISTS ix_auth_tokens_token_hash ON auth_tokens (token_hash);
CREATE INDEX IF NOT EXISTS ix_auth_tokens_user_id ON auth_tokens (user_id);
CREATE INDEX IF NOT EXISTS ix_auth_tokens_user_purpose ON auth_tokens (user_id, purpose);

CREATE TABLE IF NOT EXISTS care_links (
  patient_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  doctor_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  status varchar(12) NOT NULL,
  requested_by varchar(10) NOT NULL,
  scopes_json text NOT NULL,
  message varchar(500),
  accepted_at timestamp with time zone,
  ended_at timestamp with time zone,
  ended_by varchar(10),
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT uq_care_link_pair UNIQUE (patient_id, doctor_id)
);
CREATE INDEX IF NOT EXISTS ix_care_links_doctor_id ON care_links (doctor_id);
CREATE INDEX IF NOT EXISTS ix_care_links_doctor_status ON care_links (doctor_id, status);
CREATE INDEX IF NOT EXISTS ix_care_links_patient_id ON care_links (patient_id);
CREATE INDEX IF NOT EXISTS ix_care_links_patient_status ON care_links (patient_id, status);
CREATE INDEX IF NOT EXISTS ix_care_links_status ON care_links (status);

CREATE TABLE IF NOT EXISTS clinician_profiles (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  license_number varchar(100) NOT NULL,
  specialty varchar(120) NOT NULL,
  verified_at timestamp with time zone,
  verified_by varchar(255),
  rejected_at timestamp with time zone,
  rejection_reason varchar(500),
  share_code varchar(12),
  listed boolean,
  bio text,
  years_experience integer,
  consult_modes_json text,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_clinician_profiles_share_code ON clinician_profiles (share_code);
CREATE UNIQUE INDEX IF NOT EXISTS ix_clinician_profiles_user_id ON clinician_profiles (user_id);

CREATE TABLE IF NOT EXISTS doctor_studies (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  patient_ref varchar(120),
  patient_name varchar(150),
  patient_age integer,
  patient_sex varchar(20),
  clinical_notes text,
  study_date date,
  original_filename varchar(255) NOT NULL,
  content_type varchar(100) NOT NULL,
  size_bytes integer NOT NULL,
  sha256 varchar(64) NOT NULL,
  storage_path varchar(500) NOT NULL,
  preview_path varchar(500),
  heatmap_path varchar(500),
  analyzer_id varchar(60),
  modality varchar(30),
  status varchar(20) NOT NULL,
  error text,
  primary_finding varchar(100),
  severity varchar(20),
  model_name varchar(100),
  findings_json text,
  analyzed_at timestamp with time zone,
  patient_user_id varchar(64) REFERENCES users (id) ON DELETE SET NULL,
  shared_with_patient_at timestamp with time zone,
  impression text,
  report_status varchar(10) NOT NULL,
  signed_at timestamp with time zone,
  signed_by varchar(150),
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_doctor_studies_analyzer_id ON doctor_studies (analyzer_id);
CREATE INDEX IF NOT EXISTS ix_doctor_studies_owner_created ON doctor_studies (user_id, created_at);
CREATE INDEX IF NOT EXISTS ix_doctor_studies_patient_user_id ON doctor_studies (patient_user_id);
CREATE INDEX IF NOT EXISTS ix_doctor_studies_report_status ON doctor_studies (report_status);
CREATE INDEX IF NOT EXISTS ix_doctor_studies_severity ON doctor_studies (severity);
CREATE INDEX IF NOT EXISTS ix_doctor_studies_user_id ON doctor_studies (user_id);

CREATE TABLE IF NOT EXISTS email_outbox (
  user_id varchar(64) REFERENCES users (id) ON DELETE SET NULL,
  to_address varchar(255) NOT NULL,
  subject varchar(255) NOT NULL,
  text_body text NOT NULL,
  html_body text,
  kind varchar(40),
  status varchar(20) NOT NULL,
  error text,
  sent_at timestamp with time zone,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_email_outbox_kind ON email_outbox (kind);
CREATE INDEX IF NOT EXISTS ix_email_outbox_to_address ON email_outbox (to_address);
CREATE INDEX IF NOT EXISTS ix_email_outbox_user_id ON email_outbox (user_id);

CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash varchar(64) NOT NULL,
  used_at timestamp with time zone,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_mfa_recovery_codes_code_hash ON mfa_recovery_codes (code_hash);
CREATE INDEX IF NOT EXISTS ix_mfa_recovery_codes_user_id ON mfa_recovery_codes (user_id);

CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  prefs_json text NOT NULL,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_notification_preferences_user_id ON notification_preferences (user_id);

CREATE TABLE IF NOT EXISTS notifications (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind varchar(40) NOT NULL,
  severity varchar(10) NOT NULL,
  title varchar(200) NOT NULL,
  body text,
  link varchar(300),
  read_at timestamp with time zone,
  emailed_at timestamp with time zone,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_notifications_kind ON notifications (kind);
CREATE INDEX IF NOT EXISTS ix_notifications_user_id ON notifications (user_id);
CREATE INDEX IF NOT EXISTS ix_notifications_user_read ON notifications (user_id, read_at);

CREATE TABLE IF NOT EXISTS patient_daily_logs (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  log_date date NOT NULL,
  recorded_at timestamp with time zone NOT NULL,
  systolic integer,
  diastolic integer,
  heart_rate integer,
  glucose double precision,
  glucose_context varchar(20),
  spo2 integer,
  temperature_c double precision,
  weight_kg double precision,
  sleep_hours double precision,
  steps integer,
  water_ml integer,
  mood integer,
  symptoms_json text,
  notes text,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_patient_daily_logs_user_date ON patient_daily_logs (user_id, log_date);
CREATE INDEX IF NOT EXISTS ix_patient_daily_logs_user_id ON patient_daily_logs (user_id);

CREATE TABLE IF NOT EXISTS patient_documents (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title varchar(200) NOT NULL,
  category varchar(30) NOT NULL,
  record_date date,
  provider varchar(150),
  notes text,
  original_filename varchar(255) NOT NULL,
  content_type varchar(100) NOT NULL,
  size_bytes integer NOT NULL,
  sha256 varchar(64) NOT NULL,
  storage_path varchar(500) NOT NULL,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_patient_documents_category ON patient_documents (category);
CREATE INDEX IF NOT EXISTS ix_patient_documents_user_id ON patient_documents (user_id);

CREATE TABLE IF NOT EXISTS patient_medications (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name varchar(150) NOT NULL,
  dosage varchar(100),
  times_json text NOT NULL,
  instructions varchar(255),
  prescribed_by varchar(150),
  start_date date,
  end_date date,
  is_active boolean NOT NULL,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_patient_medications_user_id ON patient_medications (user_id);

CREATE TABLE IF NOT EXISTS patient_profiles (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  date_of_birth date,
  sex varchar(20),
  blood_group varchar(5),
  height_cm double precision,
  phone varchar(30),
  allergies text,
  conditions text,
  emergency_contact_name varchar(120),
  emergency_contact_phone varchar(30),
  preferred_language varchar(10),
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_patient_profiles_user_id ON patient_profiles (user_id);

CREATE TABLE IF NOT EXISTS patient_xray_studies (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title varchar(200),
  taken_on date,
  original_filename varchar(255) NOT NULL,
  content_type varchar(100) NOT NULL,
  size_bytes integer NOT NULL,
  sha256 varchar(64) NOT NULL,
  storage_path varchar(500) NOT NULL,
  preview_path varchar(500),
  heatmap_path varchar(500),
  status varchar(20) NOT NULL,
  error text,
  primary_finding varchar(100),
  severity varchar(20),
  model_name varchar(100),
  findings_json text,
  analyzed_at timestamp with time zone,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_patient_xray_studies_user_id ON patient_xray_studies (user_id);

CREATE TABLE IF NOT EXISTS user_sessions (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash varchar(255) NOT NULL,
  ip_address varchar(50),
  user_agent varchar(255),
  client varchar(20),
  last_seen_at timestamp with time zone,
  expires_at timestamp with time zone NOT NULL,
  is_revoked boolean NOT NULL,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_user_sessions_token_hash ON user_sessions (token_hash);
CREATE INDEX IF NOT EXISTS ix_user_sessions_user_id ON user_sessions (user_id);

CREATE TABLE IF NOT EXISTS care_messages (
  link_id varchar(64) NOT NULL REFERENCES care_links (id) ON DELETE CASCADE,
  sender_id varchar(64) REFERENCES users (id) ON DELETE SET NULL,
  body text NOT NULL,
  ref_type varchar(20),
  ref_id varchar(64),
  read_at timestamp with time zone,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_care_messages_link_created ON care_messages (link_id, created_at);
CREATE INDEX IF NOT EXISTS ix_care_messages_link_id ON care_messages (link_id);
CREATE INDEX IF NOT EXISTS ix_care_messages_sender_id ON care_messages (sender_id);

CREATE TABLE IF NOT EXISTS clinician_reviews (
  link_id varchar(64) NOT NULL REFERENCES care_links (id) ON DELETE CASCADE,
  doctor_id varchar(64) REFERENCES users (id) ON DELETE SET NULL,
  patient_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  target_type varchar(20) NOT NULL,
  target_id varchar(64) NOT NULL,
  impression text NOT NULL,
  recommendation text,
  urgency varchar(12) NOT NULL,
  doctor_name varchar(150),
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_clinician_reviews_doctor_id ON clinician_reviews (doctor_id);
CREATE INDEX IF NOT EXISTS ix_clinician_reviews_link_id ON clinician_reviews (link_id);
CREATE INDEX IF NOT EXISTS ix_clinician_reviews_patient_id ON clinician_reviews (patient_id);
CREATE INDEX IF NOT EXISTS ix_clinician_reviews_target ON clinician_reviews (target_type, target_id);
CREATE INDEX IF NOT EXISTS ix_clinician_reviews_target_id ON clinician_reviews (target_id);

CREATE TABLE IF NOT EXISTS consult_requests (
  link_id varchar(64) NOT NULL REFERENCES care_links (id) ON DELETE CASCADE,
  patient_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  doctor_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  status varchar(12) NOT NULL,
  mode varchar(12) NOT NULL,
  reason text NOT NULL,
  preferred_at timestamp with time zone,
  scheduled_at timestamp with time zone,
  doctor_note text,
  responded_at timestamp with time zone,
  completed_at timestamp with time zone,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_consult_requests_doctor_id ON consult_requests (doctor_id);
CREATE INDEX IF NOT EXISTS ix_consult_requests_link_id ON consult_requests (link_id);
CREATE INDEX IF NOT EXISTS ix_consult_requests_patient_id ON consult_requests (patient_id);
CREATE INDEX IF NOT EXISTS ix_consult_requests_status ON consult_requests (status);
CREATE INDEX IF NOT EXISTS ix_consults_doctor_status ON consult_requests (doctor_id, status);

CREATE TABLE IF NOT EXISTS patient_medication_doses (
  user_id varchar(64) NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  medication_id varchar(64) NOT NULL REFERENCES patient_medications (id) ON DELETE CASCADE,
  dose_date date NOT NULL,
  slot varchar(5) NOT NULL,
  status varchar(10) NOT NULL,
  recorded_at timestamp with time zone NOT NULL,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT uq_dose_med_date_slot UNIQUE (medication_id, dose_date, slot)
);
CREATE INDEX IF NOT EXISTS ix_patient_medication_doses_medication_id ON patient_medication_doses (medication_id);
CREATE INDEX IF NOT EXISTS ix_patient_medication_doses_user_id ON patient_medication_doses (user_id);

CREATE TABLE IF NOT EXISTS agent_runs (
  agent varchar(40) NOT NULL,
  version varchar(20) NOT NULL,
  actor_id varchar(64) REFERENCES users (id) ON DELETE SET NULL,
  subject_id varchar(64) REFERENCES users (id) ON DELETE CASCADE,
  status varchar(12) NOT NULL,
  params_json text,
  output_json text,
  error varchar(300),
  duration_ms integer,
  llm_used boolean NOT NULL,
  llm_model varchar(80),
  guard varchar(200),
  review_decision varchar(12),
  reviewed_at timestamp with time zone,
  final_text text,
  id varchar(64) NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_agent_runs_actor_id ON agent_runs (actor_id);
CREATE INDEX IF NOT EXISTS ix_agent_runs_agent ON agent_runs (agent);
CREATE INDEX IF NOT EXISTS ix_agent_runs_agent_created ON agent_runs (agent, created_at);
CREATE INDEX IF NOT EXISTS ix_agent_runs_subject_id ON agent_runs (subject_id);
