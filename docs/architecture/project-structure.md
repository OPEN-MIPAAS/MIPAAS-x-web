# Project structure

```
.
├── apps/
│   ├── server/       API, background worker and admin CLIs           (Node.js, TypeScript, Fastify)
│   ├── mcp/          MCP server: clinician and agents toolsets       (Node.js, TypeScript)
│   ├── inference/    model service: the imaging models               (Python, PyTorch)
│   ├── agents/       AI agents service and the patient chat service  (Python)
│   ├── frontend/     web app for patients and administrators         (Next.js)
│   └── desktop/      doctor's diagnostic panel                       (Tauri 2, Rust and TypeScript)
├── infra/
│   ├── deploy/       production stack: nginx edge, compose file, TLS bootstrap
│   └── database/     development PostgreSQL, Redis and Adminer
├── tools/            repository tooling (the ESLint blank-line rule, the format check)
├── data/             local runtime data (git-ignored contents)
├── ml/               trained checkpoints (git-ignored)
└── docs/             architecture/, ai/, operations/, product/ (index: docs/README.md)
```

Every app folder has a `README.md` (what it is, how to run and test it). Longer documents live in
`docs/`, one folder per topic, with lower-case hyphenated file names.

The Node apps are npm workspaces sharing one lockfile, one TypeScript base config
(`tsconfig.base.json`), one ESLint config (`eslint.config.js`) and one Prettier config
(`.prettierrc.json`). The web and desktop apps keep their own toolchains.

## Commands (repository root)

| Command                                    | Does                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| `npm install`                              | installs the server and MCP workspaces                                    |
| `npm run dev -w @mipaas/server`            | API with reload; applies pending migrations first                         |
| `npm run dev:worker -w @mipaas/server`     | background worker (needs `REDIS_URL`; without Redis, jobs run in the API) |
| `npm run migrate -w @mipaas/server`        | applies `apps/server/migrations`                                          |
| `npm run users -w @mipaas/server -- <cmd>` | account administration (`infra/database/README.md`)                       |
| `npm run typecheck` / `lint` / `test`      | every workspace                                                           |
| `npm run format` / `format:check`          | Prettier, then the two-blank-lines rule                                   |

## Server (`apps/server/src`)

One codebase, three processes: the HTTP API (`main.ts`), the job worker (`worker.ts`) and the
command-line tools (`cli/`).

| Path                         | Role                                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `main.ts`, `worker.ts`       | process entry points: HTTP server, job worker                                                                   |
| `bootstrap.ts`, `context.ts` | builds the shared context once per process (config, logger, database, Redis, queue, clients), graceful shutdown |
| `server.ts`                  | Fastify instance: plugins, global hooks, error envelope, route registration under `/api/v1`                     |
| `config/`                    | `env.ts` (every setting, validated with zod), `preflight.ts` (refuses unsafe staging/production settings)       |
| `hooks/`                     | one file per request concern (below)                                                                            |
| `modules/<area>/`            | one folder per domain: `*.routes.ts` (HTTP), `*.service.ts` (logic), clients for other services                  |
| `jobs/`                      | queue abstraction (BullMQ on Redis, in-process without it) and job processors                                   |
| `db/`                        | connection pool, unit of work with after-commit tasks, migration runner, Drizzle schema                         |
| `lib/`                       | dependency-free helpers: crypto (passwords, Fernet, TOTP, tokens), errors, files, uploads, HTML escaping        |
| `cli/`                       | `migrate.ts`, `manage-users.ts`                                                                                 |

Hooks (Fastify lifecycle hooks, each concern in its own file and imported where a route needs it):

| Hook                                                    | Stage                    | Does                                                                     |
| ------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------ |
| `request-id.ts`                                         | `genReqId`, `onSend`     | accepts a safe `X-Request-ID` from nginx or makes one; echoes it         |
| `authenticate.ts`                                       | `onRequest` (global)     | resolves the session cookie or bearer token to `request.auth`            |
| `csrf-guard.ts`                                         | `onRequest` (global)     | refuses cross-site state changes that carry the cookie                   |
| `require-user.ts`, `require-patient.ts`, `require-clinician.ts`, `require-permission.ts` | `preHandler` (per route or scope) | role and permission checks; sensitive allows and all denials are audited |
| `rate-limit.ts`                                         | `preHandler` (per route) | sliding-window limits shared through Redis                               |
| `security-headers.ts`                                   | `onSend` (global)        | `nosniff`, frame denial, CSP for JSON, `no-store`, HSTS when live        |

### API conventions

- Every route is under `/api/v1`. Success: `{ success: true, data }`. Failure:
  `{ success: false, error: { code, type, message } }` with a stable code the clients branch on (`unauthenticated`,
  `VERIFICATION_PENDING`, `consent_required`, ...). Services throw `AppError` (`lib/errors.ts`); its message is shown
  to people, so it never carries internal detail, and unexpected errors answer a generic 500.
- Request input is read field by field with `lib/coerce.ts`, which never trusts a field's type (objects and arrays
  are not text); a failed check is a 422 (`VALIDATION_ERROR`). Settings and doctor-tool inputs are zod schemas.
- Work that is slow or talks to another service (imaging analyses, agent runs, e-mail, text messages) is a job: the
  route writes the row, commits, then enqueues the row's id. Job payloads hold ids only, never record data.
- Each module owns its tables' queries; other modules call its service, not its tables.

## Settings

Every setting is in `apps/server/src/config/env.ts`, with development defaults; `apps/server/.env.example` lists the
usual ones and `infra/deploy/.env.example` the production ones. Data paths:

| Variable           | Default                                   |
| ------------------ | ----------------------------------------- |
| `MIPAAS_DATA_DIR`  | `<repo>/data`                             |
| `PATIENT_FILES_DIR`| `<data>/uploads/patients`                 |
| `DOCTOR_FILES_DIR` | `<data>/uploads/doctors`                  |
| `DATABASE_URL`     | the development stack at `127.0.0.1:5432/mipaas_central` |

`FLASK_ENV` is still read when `APP_ENV` is not set, so older deployment files keep working.

## Web app (`apps/frontend/src`)

| Path            | Role                                                                                     |
| --------------- | ---------------------------------------------------------------------------------------- |
| `app/`          | Next.js routes (pages are thin wrappers)                                                 |
| `components/`   | screens and UI, one folder per area (`patient/`, `admin/`, `auth/`, `care/`, `ui/`)      |
| `lib/<area>/`   | API clients and state per area (`auth`, `patient`, `care`, `admin`, `agents`), `i18n/`   |
| `hooks/`        | shared React hooks (`use-polling.ts`: polls while server state is still changing)        |
| `config/api.ts` | API origin and the `/api/v1` prefix; mirrored by the rewrites in `next.config.ts`        |

Env: `NEXT_PUBLIC_API_ORIGIN` (default `http://127.0.0.1:8080`); `API_ORIGIN` for server-side rewrites.

## AI agents

See `docs/ai/agents.md`: the agents (health assistant record access, report explainer, pre-consultation brief,
report draft), consent and minimisation rules, the run log (`agent_runs`), the safety check, and how to add one.
Gateway: `apps/server/src/modules/agents/`; agents: `apps/agents/CareAgents/`. Doctor tools (scores and record
tools with their sources): `apps/server/src/modules/clinical-tools/`. MCP server: `apps/mcp`.

## Running in production

See `docs/operations/launch-checklist.md` for what is and is not ready, and `docs/architecture/overview.md` for the design. In short:
`infra/deploy/` holds a single-host stack (nginx for HTTPS, web, API, worker, model service, PostgreSQL, Redis,
a migration step); the API refuses unsafe settings outside development (`config/preflight.ts`); the schema is
owned by the SQL migrations in `apps/server/migrations`; CI is `.github/workflows/ci.yml`.

## Authentication

| Endpoint                                                                                     | Purpose                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/auth/register`                                                                 | Self sign-up, signs in. `account_type`: `patient` (role `patient`) or `doctor` (role `doctor_pending`; needs `license_number` + `specialty`)                                                          |
| `POST /api/v1/auth/login`                                                                    | E-mail or username + password; `remember` = 30-day cookie. With two-step verification on it returns `{mfa_required, mfa_token}` instead of a session, unless `mfa_code` is sent in the same request |
| `POST /api/v1/auth/mfa/verify`                                                               | `{mfa_token, code}` completes the sign-in (authenticator code or a single-use recovery code)                                                                                                         |
| `GET /api/v1/auth/mfa`, `POST /auth/mfa/setup\|enable\|disable\|recovery-codes`              | Two-step verification (TOTP, RFC 6238). Secrets are encrypted with `MFA_ENCRYPTION_KEY` (Fernet)                                                                                                     |
| `POST /api/v1/auth/verify-email/request\|confirm`                                            | E-mail verification (link valid 24 h). Required before inviting a care connection                                                                                                                    |
| `POST /api/v1/auth/password/forgot\|reset\|change`                                           | Reset by e-mailed link (valid 1 h, signs out every device) or change while signed in (signs out the other devices)                                                                                  |
| `GET /api/v1/auth/sessions`, `DELETE /auth/sessions/<id>`, `POST /auth/sessions/revoke-others` | Signed-in devices                                                                                                                                                                                  |
| `PATCH /api/v1/auth/profile`                                                                 | Name, phone, organisation, locale; doctors also specialty, bio, listing                                                                                                                              |
| `POST /api/v1/auth/logout`                                                                   | Revokes the session                                                                                                                                                                                  |
| `GET /api/v1/auth/session`                                                                   | Current user or `authenticated: false`                                                                                                                                                               |
| `POST /api/v1/audit/events`                                                                  | Records a client-side clinical action for the signed-in user                                                                                                                                         |

- Passwords: scrypt in the Werkzeug format already in `users.password_hash`, so existing accounts keep signing in;
  new hashes use the OWASP-recommended cost (N=2^15, r=8, p=3) and older hashes are upgraded at the next sign-in.
- Sessions: random tokens stored as SHA-256 in `user_sessions` (12 h, or 30 days with "remember me"), sent as an
  HttpOnly `SameSite=Lax` cookie: `__Host-mipaas_session` (Secure) in staging and production, `mipaas_session` in
  development. The desktop app and the MCP server send the same token as a bearer token.
- Cross-site requests that change state are refused (`hooks/csrf-guard.ts`: Fetch Metadata, then the Origin allow-list).
- Limits (`modules/security/rate-limiter.ts`): sign-in 5 failures per identifier and address per 15 min, two-step
  codes per challenge and per account, resets per address and per e-mail, sign-ups per address, and more. Every
  sign-up, sign-in and sign-out is written to `audit_logs`.
- The caller-chosen test identities of the old backend (`X-User-ID`, `X-User-Role`, `MIPAAS_ALLOW_HEADER_AUTH`) no
  longer exist: every request is authenticated by a session.
- Provision or promote users, and verify doctors (they stay `doctor_pending`, with no clinical permissions, until
  verified): `npm run users -w @mipaas/server -- ...` (`infra/database/README.md`).
- E-mail: `modules/mail/mail.service.ts` writes every message to `email_outbox`; `MAIL_BACKEND` (`outbox`, `console`,
  `smtp`) decides delivery, done by the worker. With `outbox`, read the links with `npm run users -w @mipaas/server -- outbox`.
  Links point at `APP_BASE_URL`; every value placed in an e-mail is HTML-escaped.
- Frontend: `src/lib/auth/` (`SessionProvider`, `useSession`, `useAccess`); pages `/login` (with the two-step code step),
  `/signup`, `/forgot-password`, `/reset-password`, `/verify-email`, `/account` (security settings in
  `components/auth/SecurityPanel.tsx`). Browser calls go through the `/api/v1` rewrite so the cookie stays first-party.
  After sign-in users land on `user.home` from the API (`/patient`, `/doctor`, `/admin` or `/account`).
- The two-step setup QR code is drawn in the browser by `src/lib/qr.ts`, so the secret is never sent to an image service.
- Layout conventions worth keeping: `Card` (`components/patient/ui.tsx`) carries `min-w-0` so cards shrink inside grids
  on phones, and a screen whose main action sits bottom-right (the message composer) sets `data-hide-assistant` so the
  floating assistant button steps aside (rule in `components/home/tokens.css`).

## Patient portal (EHR)

API: `modules/patient/patient.routes.ts` (all under `/api/v1/patient/*`, role `patient` only, scoped to the caller's
own rows), logic in `modules/patient/ehr.service.ts`, tables in `db/schema/patient.ts` (`patient_profiles`,
`patient_daily_logs`, `patient_medications`, `patient_medication_doses`, `patient_documents`, `patient_xray_studies`).
Nothing is seeded; every row comes from the patient.

- Uploaded files live under `PATIENT_FILES_DIR`, at most `PATIENT_MAX_UPLOAD_BYTES` (25 MB), checked by content
  (magic bytes and image structure), never by name; files are written with owner-only permissions. Put this
  directory on encrypted storage in production.
- An X-ray upload stores the file and a `processing` row, then queues the analysis (`imaging.analyze`): the worker
  sends the image to the model service (`apps/inference`, the CheXpert ensemble, `docs/ai/chest-xray-model.md`) and
  stores the findings, preview and Grad-CAM map. The request waits up to `ANALYSIS_WAIT_MS` (25 s) for the reading;
  a slower analysis finishes in the background and the X-rays page polls until it is done.
- Adding, deleting or a doctor reviewing an X-ray writes an event to the patient's Redis stream
  (`modules/events/record-events.ts`), so the patient chat knows about it (`docs/ai/agents.md`, "Record updates").
- `GET /api/v1/patient/export` returns the full record as JSON.
- Frontend: `src/app/patient/*` pages, `src/components/patient/*`, client `src/lib/patient/api.ts`.

## Care connections, messaging and notifications

API: `modules/care/care.routes.ts` (notifications and messaging, both roles) plus the care sections of the patient and
doctor routes; logic in `modules/care/care.service.ts` and `modules/notifications/notify.service.ts`; tables in
`db/schema/care.ts`.

- A care link joins one patient and one verified doctor. Either side invites (patients by the doctor's `DR-` share code
  or e-mail), the other accepts, either can end it. The patient chooses the shared scopes (`profile`, `vitals`,
  `medications`, `documents`, `xrays`); the doctor reads only those, and only while the link is active.
- Inside an active link: secure messages, consultation requests (`video`, `in_person`, `chat`) and clinician reviews of
  patient X-rays. Every write notifies the other side; out-of-range vitals and flagged screenings raise alerts for the
  patient and for doctors who share that scope.
- Notifications are stored per user (`GET /api/v1/notifications`, cheap poll at `/notifications/badge`) and copied to
  e-mail according to `/notifications/preferences`.
- Patient side (web): `/patient/care` (`components/patient/views/CareView.tsx`), the bell in
  `components/care/NotificationBell.tsx`, client `src/lib/care/api.ts`.
- Doctor side (desktop app): the Patients, Messages and Consultations sections of `apps/desktop` (see its README). There
  are no doctor care pages on the web: `/doctor` points to the desktop app, and the web paths the server puts in doctor
  notifications (`/doctor/patients`, `/doctor/inbox`, `/doctor/consults`) are mapped to desktop screens by the app. In a
  doctor's notification e-mail those links therefore lead nowhere useful yet.
- The shared record reads vitals up to one day past UTC today, because a log's date is the patient's local day.

## Administration (web)

`/admin` (`components/admin/AdminView.tsx`, client `src/lib/admin/api.ts`, API `modules/admin/admin.routes.ts`).
Administrators land here after sign-in; auditors reach the audit log from a link on `/account`. Tabs: overview counts,
doctor verification (verify or reject with a reason), users (search, role, deactivate, confirm e-mail), audit log
(`audit:read`), and the e-mail outbox. The outbox returns message text only when `MAIL_BACKEND` is `outbox` or
`console`; with `smtp` the text is withheld, because it contains other people's verification and password-reset links.

## Languages

`src/lib/i18n/`: English, हिन्दी, বাংলা, தமிழ், తెలుగు. The choice is stored in the `mipaas_lang` cookie and read by the
root layout, so pages render server-side in that language. Add a language by adding it to `config.ts` and a
`messages/<code>.ts` file typed as `Messages` (the compiler enforces every key). Auth pages, nav, account and the
patient portal are translated; marketing sections, the administration console, account security, care connections and
notifications are English-only (their strings live in `messages/extra.ts`, merged into English only, and other locales
fall back to it).

## Doctor diagnostic panel (desktop)

`apps/desktop` (Tauri 2 + Rust, see its README) is the clinician workspace. It uses `/api/v1/doctor/*`
(`modules/doctor/doctor.routes.ts`, table `doctor_studies`, files under `DOCTOR_FILES_DIR`). Only roles `doctor`,
`radiologist`, `admin`; each doctor sees only their own studies; signed reports are locked. Desktop sign-in sends
`client: "desktop"` to `/auth/login` and receives a bearer token in the body (clinician roles only); the web login
never returns a token. If the doctor has two-step verification on, the app asks for the code and repeats the login
with `mfa_code`. Doctor tools: `GET /api/v1/doctor/tools` lists the scores and record tools with their JSON Schemas
and sources, `POST /api/v1/doctor/tools/<key>/run` runs one.
