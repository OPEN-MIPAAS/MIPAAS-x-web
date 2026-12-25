# MIPAAS database

PostgreSQL 16 holds every record; Redis holds only queues, rate-limit windows and short-lived record
events. The API (`apps/server`) is the only service that connects to PostgreSQL.

## Layout

```
infra/database/docker-compose.db.yml   development stack: PostgreSQL, Redis, Adminer (all on 127.0.0.1)
apps/server/migrations/                plain SQL migrations, applied in file-name order
apps/server/src/db/schema/             Drizzle table definitions (iam, patient, care, clinical)
apps/server/src/db/migrate.ts          the migration runner
apps/server/src/cli/manage-users.ts    account administration from the command line
```

## Development

```bash
docker compose -f infra/database/docker-compose.db.yml up -d
cp apps/server/.env.example apps/server/.env      # DATABASE_URL already points at this stack
npm run migrate -w @mipaas/server
```

- PostgreSQL: `127.0.0.1:5432`, user `mipaas`, password `mipaas_dev_pass`, database `mipaas_central`
- Redis: `127.0.0.1:6379` (`REDIS_URL=redis://127.0.0.1:6379/0`; optional in development)
- Adminer: http://127.0.0.1:8088, server `postgres`

The development API (`npm run dev -w @mipaas/server`) also applies pending migrations at start-up.

## Migrations

- One `.sql` file per change, named `NNNN_description.sql`, never edited after it has shipped.
- The runner takes a PostgreSQL advisory lock, so several API or migrate containers starting at once
  apply each file exactly once; each file runs in its own transaction and is recorded in
  `schema_migrations`.
- `0001_baseline.sql` recreates the schema the earlier Python backend left (Alembic head) with
  `IF NOT EXISTS`, so it is safe on an existing production database and creates everything on a new
  one. `0002_query_indexes.sql` adds the indexes the API's queries use.
- In production the `migrate` service runs `node dist/cli/migrate.js` and the API and worker start only
  after it succeeds.

## Tables

| Area     | Tables                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Identity | `users`, `user_sessions` (hashed tokens), `auth_tokens` (hashed e-mail and reset links), `mfa_recovery_codes`, `notifications`, `notification_preferences`, `email_outbox`, `audit_logs` |
| Patient  | `patient_profiles`, `patient_daily_logs`, `patient_medications`, `patient_medication_doses`, `patient_documents`, `patient_xray_studies`                                |
| Care     | `clinician_profiles`, `care_links` (consent scopes), `care_messages`, `clinician_reviews`, `consult_requests`                                                           |
| Clinical | `doctor_studies`, `agent_runs`                                                                                                                                           |

Uploaded files (X-rays, documents, previews) live on disk under `MIPAAS_DATA_DIR`, not in the database.

## Accounts from the command line

```bash
npm run users -w @mipaas/server -- list [--role doctor]
npm run users -w @mipaas/server -- create --email a@example.org --name "Ada Lovelace" --role admin
npm run users -w @mipaas/server -- pending-doctors
npm run users -w @mipaas/server -- verify-doctor --email dr@clinic.example [--note "..."]
npm run users -w @mipaas/server -- outbox [--limit 10]    # e-mails kept in the database (MAIL_BACKEND=outbox)
```

Other commands: `set-role`, `set-password`, `activate`, `deactivate`, `verify-email`, `disable-mfa`,
`reject-doctor --reason "..."`, all by `--email`. Every change is written to `audit_logs` with the
operator from `--by` (default: the OS user). In a production container:
`docker compose ... run --rm api node dist/cli/manage-users.js <command>`.
