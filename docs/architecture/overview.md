# MIPAAS architecture

How the system is built, why, and how it grows. Paths are relative to the repository root; the code is
the source of truth when this page and the code disagree.

**What it does.** Patients keep a health record (vitals, medicines, documents, chest X-rays) and share
parts of it with doctors they choose. Every uploaded X-ray is screened by a model. Doctors work in a
desktop panel: imaging studies, AI screening, reports, patients' shared records, messages and
consultations. AI agents and deterministic clinical tools prepare work for a person to check.

**Design rules.**

1. Slow or failure-prone work (models, language models, e-mail, SMS) never runs inside an HTTP request
   or a database transaction: it is a job.
2. Every process that serves requests is stateless; state lives in PostgreSQL (records), Redis (queues,
   rate-limit windows, short-lived events) and the uploads volume (files).
3. Every dependency is created once per process and passed explicitly (`AppContext`), so tests build
   their own and nothing hides in module state.
4. Each request concern is one hook in one file, attached where a route needs it.
5. A model's output is only ever what a real model produced; nothing invents findings or sample data.

## 1. Components

```
                        browsers, desktop app                          doctor's AI assistant
                                │ HTTPS                                         │ MCP (stdio or local HTTP)
                       ┌────────▼────────┐                             ┌────────▼────────┐
                       │ edge: nginx     │                             │ apps/mcp        │
                       │ TLS · limits ·  │                             │ (doctor's own   │
                       │ request id      │                             │  machine)       │
                       └──┬───────────┬──┘                             └────────┬────────┘
              /api/v1/*   │           │  /*                                     │ HTTPS, doctor's token
                 ┌────────▼───┐   ┌───▼────┐                                    │
                 │ api (Node) │◄──┤ web    │◄───────────────────────────────────┘ (through nginx)
                 │ × N        │   │ Next.js│
                 └─┬───┬───┬──┘   └────────┘
       SQL         │   │   │ jobs (ids only)
          ┌────────▼┐  │  ┌▼─────────┐        ┌──────────────┐     ┌───────────────┐
          │postgres │  │  │ redis    │◄──────►│ worker (Node)│────►│ inference     │  PyTorch,
          │         │◄─┼──┤ AOF,     │        │ × N          │     │ (model service│  internal
          └─────────┘  │  │noeviction│        └─┬──────┬─────┘     └───────────────┘  network only
                       │  └──────────┘          │      │
                 files │                        │      └──► agents service ──► LLM provider
          ┌────────────▼┐                       │           (apps/agents)       (consented data only)
          │ uploads     │◄──────────────────────┘
          │ volume      │                       └──► SMTP, Twilio
          └─────────────┘
```

| Service     | Code             | Role                                                                                        | Scales                      |
| ----------- | ---------------- | ------------------------------------------------------------------------------------------- | --------------------------- |
| `edge`      | `infra/deploy/nginx` | TLS termination, HTTP to HTTPS, per-address limits, request id, unknown host names refused | one per host                |
| `web`       | `apps/frontend`  | Next.js: patient portal, sign-in, administration                                            | stateless, replicas         |
| `api`       | `apps/server`       | Fastify: every `/api/v1` route; queues jobs                                                 | stateless, replicas         |
| `worker`    | `apps/server` (`dist/worker.js`) | runs jobs: imaging analyses, agent runs, e-mail, text messages                 | replicas, per-queue concurrency |
| `migrate`   | `apps/server` (`dist/cli/migrate.js`) | applies SQL migrations, then exits; `api` and `worker` wait for it        | one-shot                    |
| `inference` | `apps/inference` | model service: the CheXpert ensemble behind `POST /v1/analyzers/<id>/analyze`              | replicas or a GPU host      |
| `agents`    | `apps/agents`    | AI agents: rules first, optional language-model wording, safety check                       | replicas                    |
| `postgres`  |                  | the record: 21 tables (`infra/database/README.md`)                                          | vertical, then managed      |
| `redis`     |                  | BullMQ queues, rate-limit windows, record events                                            | vertical, then managed      |
| desktop     | `apps/desktop`   | Tauri app for verified doctors; talks to `/api/v1` with a bearer token                      | client                      |
| MCP server  | `apps/mcp`       | runs on the doctor's machine; exposes the doctor's tools to their AI assistant              | client                      |

Networks: `internal` (no route out) holds PostgreSQL, Redis and the model service; `public` holds what
must reach the internet or be reached by nginx. Only nginx publishes ports.

## 2. Inside the server (`apps/server`)

```
src/
  main.ts, worker.ts        entry points          bootstrap.ts   builds AppContext, shutdown
  server.ts                 Fastify app           context.ts     AppContext
  config/                   env.ts (zod), preflight.ts (refuses unsafe staging/production settings)
  hooks/                    one request concern per file
  modules/<area>/           *.routes.ts → *.service.ts → db; clients for other services
  jobs/                     queue.ts (InlineQueue | RedisQueue), processors.ts
  db/                       client.ts (pool), session.ts (unit of work), migrate.ts, schema/
  lib/                      crypto, errors, coerce, files, uploads, html, time (no app imports)
```

Layers only call downwards: routes parse the request and call services; services own the queries for
their tables and call other modules' services, never their tables; `lib/` imports nothing from the app.

**AppContext** (`src/context.ts`), one per process:

| Member                | Type                                | Notes                                                                    |
| --------------------- | ----------------------------------- | ------------------------------------------------------------------------ |
| `config`, `log`       | `Config`, pino `Logger`             | validated settings; JSON logs with `request_id`, secrets redacted        |
| `database`            | `DatabaseHandle`                    | `pg` pool (UTC, statement timeout), Drizzle `db`, `ping()`               |
| `redis`               | `Redis \| null`                     | fail-fast connection for rate limits and record events                   |
| `queue`               | `JobQueue`                          | `RedisQueue` (BullMQ) with `REDIS_URL`, else `InlineQueue` (in-process)   |
| `limiter`             | `RateLimiter`                       | sliding window, one atomic Lua script in Redis; in-memory without Redis  |
| `events`              | `RecordEvents`                      | per-patient Redis streams for the chat service (ids and status only)     |
| `mailer`, `phone`     | `Mailer`, `PhoneService`            | write the outbox row / message, then queue delivery                       |
| `inference`, `agents` | `InferenceClient`, `AgentsClient`   | HTTP clients with service keys and timeouts                              |
| `files`               | `{ patients, doctors }: FileStore`  | random names, owner-only permissions, paths confined to the root         |

**Unit of work** (`src/db/session.ts`): `inTransaction(db, log, work)` gives `work` a `Session` whose
`afterCommit(task)` runs only after COMMIT. Jobs are queued and record events published from there,
so a worker never sees a row that was rolled back.

### Request path

| Step | Where                                  | What happens                                                                                     |
| ---- | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 1    | nginx                                  | TLS; per-address `limit_req` (auth paths 30/min, API 30/s with bursts) and `limit_conn`; sets `X-Request-ID`, `X-Forwarded-For` |
| 2    | `genReqId` (`hooks/request-id.ts`)     | keeps a well-formed incoming id, else makes one; every log line carries it                      |
| 3    | `onRequest`: `authenticate.ts`         | session cookie or bearer token → SHA-256 → `user_sessions` → `request.auth`                     |
| 4    | `onRequest`: `csrf-guard.ts`           | a cookie-authenticated state change must be same-origin (Fetch Metadata, then Origin allow-list) |
| 5    | body parser                            | JSON up to `MAX_JSON_BYTES` (1 MiB); multipart limited per route (one file, its size, field and part counts) |
| 6    | `preHandler`: `require-*.ts`, `rate-limit.ts` | role and permission (denials audited); per-identity limits                                |
| 7    | handler                                | coerces input field by field, calls a service, which uses a transaction when it writes          |
| 8    | `onSend`: `request-id.ts`, `security-headers.ts` | echoes the id; `nosniff`, frame denial, `no-store`, CSP for JSON, HSTS when live      |
| 9    | error handler (`server.ts`)            | `AppError` → its status and stable code; anything else → generic 500, details only in the log  |

Response envelope: `{ success: true, data }` or `{ success: false, error: { code, type, message } }`.

## 3. Key flows

**Chest X-ray upload (patient).**

```
web ──POST /patient/xrays──► api: size limit, magic bytes + image structure, save file (0600)
                                  insert row status=processing (transaction), audit
                                  enqueue imaging.analyze {target, id}
                                  wait ≤ ANALYSIS_WAIT_MS (25 s) for the job
worker ◄── job ──────────────── redis
worker: read file → inference POST /v1/analyzers/chest_xray/analyze (X-Service-Key)
        store preview + Grad-CAM, UPDATE … WHERE status='processing' (idempotent), alerts, commit
        after commit: event xray.added → patient's Redis stream (chat service)
api ──201 {xray}──► web       completed when the job finished in time, else processing
web: usePolling (2 s, backing off to 30 s, paused while the tab is hidden) until it settles
```

A job is retried three times (exponential backoff from 5 s); the last failure marks the study failed with
a message for its owner. If the job cannot be queued at all (Redis unreachable), the API marks the study
failed at once and still answers 201, so nothing shows "processing" without a job behind it.

**Agent run (doctor's pre-consultation brief).** `POST /agents/consult_brief/runs` checks the catalogue,
the audience and the doctor's rights over the care link, stores the run and queues `agents.run`, then
answers 202. The worker rebuilds the input under the doctor's current rights (a link ended in between is
respected), removes identifiers, applies the patient's AI consent, calls the agents service and records
the result and whether a language model saw data. The desktop polls `GET /agents/runs/<id>`; the doctor
accepts, edits or discards, which is recorded too (`docs/ai/agents.md`).

**Doctor tool through an AI assistant.** The MCP server calls `POST /doctor/tools/<key>/run` with the
doctor's own token and `X-MIPAAS-Client: mcp`. The API validates the input against the tool's zod schema,
checks the care link, and for a record tool refuses with `409 consent_required` unless the patient allowed
AI processing. Calculators return the primary source they implement with every result. Every run is
audited.

**Sign-in.** `POST /auth/login` is limited per identifier and address. With two-step verification it
returns a short-lived challenge; `POST /auth/mfa/verify` accepts a TOTP or a single-use recovery code,
limited per challenge and per account. A successful sign-in creates a session (random 256-bit token,
stored as SHA-256), upgrades an old password hash, and sets the cookie; the desktop app gets the token in
the body instead.

## 4. Data

- **Schema:** 21 tables in four areas: identity, patient, care, clinical (`infra/database/README.md`). Ids
  are random UUIDs made by the application; timestamps are UTC. Every patient-owned query filters by the
  owner; doctors read patient data only through an active care link and its scopes.
- **Migrations:** plain SQL in `apps/server/migrations`, applied in order under an advisory lock and recorded
  in `schema_migrations`. The baseline reproduces the earlier backend's schema with `IF NOT EXISTS`, so an
  existing database upgrades in place.
- **Indexes** follow the queries: case-insensitive e-mail and username look-ups, per-owner lists newest
  first, partial indexes for unread messages and notifications (`0002_query_indexes.sql`).
- **Connections:** each process holds a pool of `DATABASE_POOL_SIZE` (10) with a 15 s statement timeout.
  Processes × pool size must stay under PostgreSQL's `max_connections` (100 by default): add PgBouncer
  before running more than about eight API and worker processes.
- **Files** live on the uploads volume under `PATIENT_FILES_DIR` and `DOCTOR_FILES_DIR`, never in the
  database; only derived results (findings, preview, attention map) are stored.
- **Redis** holds no record data: job payloads and record events carry ids and status only.

## 5. Jobs

| Job               | Queue            | Attempts | Started by                          | Idempotent because                                     |
| ----------------- | ---------------- | -------- | ----------------------------------- | ------------------------------------------------------ |
| `imaging.analyze` | `mipaas-imaging` | 3        | X-ray upload, doctor study, re-run  | result written only `WHERE status='processing'`        |
| `agents.run`      | `mipaas-agents`  | 2        | `POST /agents/<key>/runs`           | job id `agent-<run id>`; the run row records the state |
| `mail.deliver`    | `mipaas-mail`    | 5        | every e-mail (outbox row first)     | job id `mail-<outbox id>`; sent rows are skipped       |
| `phone.notify`    | `mipaas-phone`   | 3        | notifications with a verified phone | best effort                                            |

- Separate queues, so a burst of imaging never delays a password-reset e-mail; imaging concurrency is set
  apart (`WORKER_CONCURRENCY_IMAGING`, default 2; others `WORKER_CONCURRENCY_DEFAULT`, 4).
- Backoff is exponential from 5 s. Completed jobs are kept an hour, failed ones a week.
- Adding a job fails fast (a dedicated connection without an offline queue, and a 5 s bound) with
  `QueueUnavailableError`; callers record the failure. The worker re-queues e-mail left `queued` for
  more than 10 minutes every 5 minutes, so mail written during a Redis outage is still sent.
- Redis runs with append-only persistence and `maxmemory-policy noeviction`, as BullMQ requires
  ("Going to production"); jobs survive a restart, and a worker that dies mid-job has the job retried.
- Without `REDIS_URL` (development, tests) the same processors run in the API process.

## 6. Security

| Threat                              | Control                                                                                         | Reference                                       |
| ----------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Password guessing, stuffing         | limits per identifier and address and per account (Redis, shared by every instance); nginx limits per address; audit of every sign-in | OWASP Authentication Cheat Sheet |
| Stolen password database            | scrypt N=2^15, r=8, p=3; older hashes upgraded at sign-in                                       | OWASP Password Storage Cheat Sheet              |
| Session theft                       | 256-bit random tokens stored as SHA-256; `__Host-` cookie, HttpOnly, Secure, SameSite=Lax; per-device revocation | OWASP Session Management Cheat Sheet; RFC 6265bis cookie prefixes |
| Cross-site request forgery          | Fetch Metadata (`Sec-Fetch-Site`) and Origin allow-list on every cookie-authenticated change   | OWASP CSRF Prevention Cheat Sheet               |
| Account takeover                    | TOTP two-step verification, secrets encrypted with Fernet; single-use recovery codes            | RFC 6238; Fernet specification                  |
| Malicious uploads                   | size limits, type by content (magic bytes, image structure) never by name, random file names, owner-only permissions, paths confined to the root | OWASP File Upload Cheat Sheet |
| Injection                           | parameterised queries only (Drizzle), escaped `LIKE` patterns, HTML-escaped e-mail content      | OWASP SQL Injection Prevention Cheat Sheet      |
| Browser attacks                     | `nosniff`, frame denial, restrictive CSP on JSON, `no-store` on API responses                   | OWASP HTTP Headers Cheat Sheet                  |
| Transport                           | TLS 1.2 and 1.3 only (Mozilla "intermediate"), HSTS two years, HTTP redirected                  | Mozilla Server Side TLS guidelines              |
| Host-header and scanning traffic    | unknown host names get no answer (444); unknown TLS names are refused (`ssl_reject_handshake`)  | nginx `ngx_http_ssl_module`                     |
| Secrets in logs                     | API logs redact authorization, cookies, passwords, tokens and codes; nginx logs no query strings or Referer | OWASP Logging Cheat Sheet          |
| Over-sharing with AI                | minimised inputs, per-patient consent, safety check on model text, every run logged             | `docs/ai/agents.md`                                |
| Lateral movement                    | database, Redis and models on a network with no route out; service keys of 32+ characters; every application container runs as a non-root user | |
| Unsafe deployment                   | the API refuses to start in staging or production with default secrets, the dev database password, plain-HTTP origins, no SMTP, no Redis or no proxy setting | `apps/server/src/config/preflight.ts` |
| Vulnerable dependencies             | `npm audit` of production dependencies in CI                                                   |                                                 |
| MCP-specific                        | the clinician toolset holds no privileges (doctor's token); local HTTP has DNS-rebinding protection and requires a token; the agents toolset uploads only files that are images by content | MCP specification, security best practices |

## 7. Failure behaviour

| When this fails      | What users see                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------- |
| model service        | analyses retry, then the study is marked failed with a message; doctors can re-run                          |
| worker               | uploads answer "processing" after 25 s; jobs wait in Redis and finish when a worker returns                 |
| Redis                | new analyses and agent runs are marked failed at once; e-mail waits in the outbox; rate limits fall back to per-process memory; the chat stops hearing record events |
| agents service       | agent runs fail after their retry; everything else works                                                    |
| language model       | agents answer from their rules; the model's text is never required                                         |
| PostgreSQL           | `/api/v1/ready` answers 503; requests that need the database fail with a 500; the pool reconnects           |
| nginx                | everything: it is the single entry point of the one-host stack                                             |

Timeouts are layered so that the outermost waits longest: nginx 300 s for `/api/v1`, Fastify request
300 s, model call 180 s, agents call 150 s, statement 15 s, adding a job 5 s. The API's keep-alive (75 s)
outlasts nginx's upstream keep-alive (60 s), so nginx never reuses a connection the API is closing.

## 8. Scaling

The one-host stack is the starting point. What to change, in order, as load grows:

1. **More API or worker processes on the host:** `docker compose ... up -d --scale api=3 --scale worker=2`,
   then `docker compose exec edge nginx -s reload` (nginx resolves `api` to every replica at load).
   Nothing else changes: sessions, limits and jobs are already shared.
2. **Model capacity:** the model service is the slowest part (one chest X-ray took about 12 s from upload
   to reading on a laptop CPU in testing; each worker holds a 1.5 GB copy of the model). Raise
   `INFERENCE_WORKERS` and `WORKER_CONCURRENCY_IMAGING` together, or move the service to a GPU host
   (`INFERENCE_URL`).
3. **A second host:** move the uploads volume to object storage (`FileStore` in `lib/files.ts` is the only
   code that touches uploaded files), and PostgreSQL and Redis to managed services with backups,
   persistence and failover. Put PgBouncer in front of PostgreSQL.
4. **Observability before it is needed:** ship the JSON logs (API and nginx share `request_id`), alert on
   `/api/v1/ready`, failed and waiting jobs, and audit denials; add tracing (OpenTelemetry) when there is
   more than one host.

## 9. Decisions

| Decision                                   | Why                                                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Node.js and TypeScript for the API         | one language with the web and desktop clients; Node runs the TypeScript sources directly in development (type stripping), `tsc` builds production |
| Fastify                                    | its hook lifecycle maps one-to-one onto the request concerns above; encapsulated plugins scope hooks to route groups |
| BullMQ on Redis                            | durable jobs with retries, backoff and per-queue concurrency, without another broker to run            |
| Drizzle and plain SQL migrations           | typed queries without hiding SQL; migrations are reviewable files applied exactly once                 |
| A separate Python model service            | PyTorch stays in Python; the API stays small and starts fast; models scale on their own hardware        |
| nginx at the edge                          | TLS, limits and buffering in front of Node, with a configuration that is tested in CI (`nginx -t`)     |
| The official MCP TypeScript SDK            | one MCP server for both toolsets, following the specification's transport and security guidance        |
