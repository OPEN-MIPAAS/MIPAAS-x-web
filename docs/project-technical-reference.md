# MIPAAS — Complete Technical Reference & System Guide

**MIPAAS** (*Medical Image Processing as a Software Service*) is a multi-service clinical and consumer health platform built for diagnostic imaging AI screening, patient electronic health records (EHR), verified doctor workflows, consent-gated clinical AI agents, and Model Context Protocol (MCP) tool integration.

---

## 1. What We Have Built

### 1.1 Patient Web Portal (`apps/client`)
- **Personal Health Record (EHR):** Patients log daily vitals, track medications and dose adherence, upload medical documents, and upload chest X-rays.
- **Chest X-Ray AI Screening (`/chest-xray`, `/patient`):** Uploaded DICOM or standard image files (`.dcm`, `.dicom`, `.png`, `.jpg`, `.jpeg`, `.webp`, up to 25 MB) are validated by magic bytes and image structure, analyzed asynchronously by a 3-network CheXpert ensemble, and stored with a PNG preview, severity level, flagged findings, and a Grad-CAM attention heatmap.
- **Care Connections & Consultations (`/patient/care`):** Patients connect with verified doctors via share codes (`DR-...`) or email, choose granular consent scopes (`profile`, `vitals`, `medications`, `documents`, `xrays`), exchange secure messages, request consultations (`video`, `in_person`, `chat`), and receive alerts on out-of-range vitals or flagged X-rays.
- **Multilingual Patient Assistant:** Interactive chat widget powered by Groq or xAI LLMs and MCP tools (`my_health_record`, `xai_cxr_report`, `voice_translate`), aware of live X-ray record updates via Redis Streams.
- **Account Security & Compliance (`/account`, `/login`, `/signup`, `/verify-email`, `/forgot-password`, `/reset-password`):** Email verification, password reset, active device session management, TOTP two-factor authentication (with browser-rendered QR codes and single-use recovery codes), AI consent toggle, full JSON record export (`GET /api/v1/patient/export`), and self-service account deletion.
- **5-Language Support (`src/lib/i18n/`):** English (`en`), Hindi (`hi`), Bengali (`bn`), Tamil (`ta`), and Telugu (`te`), persisted via the `mipaas_lang` cookie.

### 1.2 Doctor Diagnostic Panel (`apps/desktop`)
- **Desktop Application (Tauri 2 + Rust + React):** Verified clinicians (`doctor`, `radiologist`, `admin`) sign in with bearer tokens stored exclusively in Rust memory (with a browser-compatible HTTP fallback added in `src/api.ts`).
- **Diagnostic Worklist & Viewer:** Upload imaging studies, trigger/re-run AI analysis, inspect original previews alongside Grad-CAM heatmaps, edit clinical notes and impressions, sign and lock reports, and export self-contained HTML diagnostic reports with restrictive CSP headers.
- **Care Collaboration:** View shared records of care-linked patients, review patient-uploaded X-rays with urgency levels, respond to consultation requests, chat securely, and receive real-time notifications.
- **AI Assistance for Doctors:**
  - **Pre-Consultation Brief (`consult_brief`):** Summarizes shared patient data ("needs attention" alerts first, vitals trends, medications, imaging, unshared scopes).
  - **AI Report Draft (`report_draft`):** Rules-based draft impression grading findings by threshold margin (`consistent with`, `suspicious for`, `possible`) plus follow-up suggestions.

### 1.3 Administration & Audit Console (`/admin`)
- Overview metrics, doctor credential verification/rejection (`doctor_pending` → `doctor`), user search and role/activation management, HIPAA-style audit log viewer (`audit_logs`), AI agent telemetry (`agent_runs` acceptance/edit/discard rates and guard blocks), and development email outbox viewer.

### 1.4 Model Context Protocol (MCP) Server (`apps/mcp`)
- Official TypeScript MCP SDK server exposing two toolsets:
  - **Clinician toolset (default):** Allows a doctor's external AI assistant to run deterministic clinical calculators (`news2`, `egfr_ckd_epi_2021`, `cha2ds2_va`), read consent-gated patient timelines (`patient_timeline`) and prior comparisons (`prior_comparison`), list worklist/patients without PII, and trigger `consult_brief` / `draft_report` jobs using the doctor's own session token.
  - **Agents toolset (`--toolset agents`):** Operator toolset used by the patient chat server to invoke Python agent endpoints and `upload_image`.

---

## 2. System Architecture & Servers

### 2.1 High-Level Request & Data Flow

```text
  Web Browser / Desktop App                  Doctor's AI Assistant
           │ HTTPS (or HTTP in dev)                   │ MCP (stdio or HTTP :8400)
           ▼                                          ▼
  ┌─────────────────┐                        ┌─────────────────┐
  │ edge (nginx)    │ (Prod only: :80/:443)  │ apps/mcp        │
  └────┬────────┬───┘                        └────────┬────────┘
       │        │                                     │ Bearer token
  /*   │        │ /api/v1/*                           │
       ▼        ▼                                     │
  ┌─────────┐  ┌──────────────────────┐               │
  │ web     │─►│ api (Fastify :8080)  │◄──────────────┘
  │ Next.js │  └──┬───────┬────────┬──┘
  │ (:3000) │     │ SQL   │ Jobs   │ Files
  └────┬────┘     ▼       ▼        ▼
       │     ┌─────────┐ ┌─────┐ ┌──────────┐
       │     │Postgres │ │Redis│ │data/     │
       │     │(:5432)  │ │:6379│ │uploads/  │
       │     └─────────┘ └──┬──┘ └────▲─────┘
       │                    │         │
       │ /api/chat/*        ▼         │
       │            ┌─────────────────┴──┐      ┌──────────────────────┐
       │            │ worker (Node.js)   │─────►│ inference (:8300)    │
       │            │ BullMQ queues      │      │ PyTorch CXR Ensemble │
       ▼            └─────────┬──────────┘      └──────────────────────┘
  ┌───────────────────┐       │                 ┌──────────────────────┐
  │ chat_server :8200 │       └────────────────►│ agents (:8100)       │
  │ (Starlette + MCP) │────────────────────────►│ CareAgents, XAI,     │
  └───────────────────┘                         │ Voice, Upload        │
                                                └──────────────────────┘
```

### 2.2 All Servers & Processes

| Service / Process | Code Location | Runtime & Framework | Default Port / Address | Purpose |
|---|---|---|---|---|
| **Web Frontend (`web`)** | `apps/client/` *(referred to as `apps/frontend` in older docs/CI)* | Node.js, Next.js `16.4.6`, React `19.3.1` | `http://localhost:3000` | Patient EHR portal, auth pages, admin console, marketing homepage; proxies `/api/v1/*` → `:8080` and `/api/chat/*` → `:8200` |
| **API Server (`api`)** | `apps/server/src/main.ts` | Node.js `>=24.11`, TypeScript, Fastify `5.12.8` | `http://127.0.0.1:8080` | Core REST API (`/api/v1/*`), auth/RBAC, CSRF/rate-limiting, PostgreSQL access, job enqueuing |
| **Background Worker (`worker`)** | `apps/server/src/worker.ts` | Node.js, TypeScript, BullMQ `6.7.10` | *(No HTTP port; reads Redis)* | Processes async queues: `mipaas-imaging`, `mipaas-agents`, `mipaas-mail`, `mipaas-phone` |
| **Migration Runner (`migrate`)** | `apps/server/src/cli/migrate.ts` | Node.js, `pg` | *(One-shot CLI)* | Applies numbered SQL migrations (`apps/server/migrations/*.sql`) under a PostgreSQL advisory lock |
| **Model Inference Service (`inference`)** | `apps/inference/mipaas_inference/server.py` | Python, Flask `>=3.0`, Gunicorn `>=22.0`, PyTorch `>=2.2` | `http://127.0.0.1:8300` | Hosts `ml/chexpert_ensemble.pth`; exposes `GET /health`, `GET /v1/analyzers`, `POST /v1/analyzers/<id>/analyze` |
| **AI Agents Service (`agents`)** | `apps/agents/server.py` | Python, Flask `>=3.0` | `http://127.0.0.1:8100` | Runs `CareAgents` (`report_explainer`, `consult_brief`, `report_draft`), `XAI`, `VoiceAgent`, `UploadAgent` |
| **Patient Chat Service (`chat`)** | `apps/agents/chat_server.py` | Python (`.venv-mcp`), Starlette `>=0.47`, Uvicorn `>=0.30` | `http://127.0.0.1:8200` | Patient portal AI chat backend; connects to Groq/xAI Responses API, Redis record streams, and `apps/mcp` |
| **MCP Server (`mcp`)** | `apps/mcp/src/main.ts` | Node.js, TypeScript, `@modelcontextprotocol/server` | `stdio` or `http://127.0.0.1:8400/mcp` | Exposes MIPAAS clinical calculators, record tools, and agents to AI clients via Model Context Protocol |
| **Doctor Desktop Panel (`desktop`)** | `apps/desktop/` (`src-tauri/` + `src/`) | Tauri 2 (Rust) + Vite `6.0.3` + React `19.2.8` | `http://localhost:1420` (Vite UI) / Native App | Clinician workstation for DICOM/X-ray review, Grad-CAM inspection, report signing, and patient care |
| **PostgreSQL (`postgres`)** | `infra/database/docker-compose.db.yml` | `postgres:16-alpine` (Docker) | `127.0.0.1:5432` | Primary relational database (`mipaas_central` in dev, `mipaas` in prod) with 21 tables |
| **Redis (`redis`)** | `infra/database/docker-compose.db.yml` | `redis:7-alpine` (Docker) | `127.0.0.1:6379` | BullMQ job queues, sliding-window rate limits (Lua), and per-patient X-ray event streams (`noeviction`) |
| **Adminer (`adminer`)** | `infra/database/docker-compose.db.yml` | `adminer:latest` (Docker, dev only) | `http://127.0.0.1:8088` | Web GUI for inspecting PostgreSQL tables during development |
| **Edge Proxy & TLS (`edge`, `certbot`)** | `infra/deploy/docker-compose.yml` | `nginx:1.30-alpine` + `certbot:v5.10.0` (Prod only) | `:80` / `:443` | TLS termination, HTTP→HTTPS redirect, rate/connection limits, request ID injection, reverse proxy |

---

## 3. Technology Stack & Packages Used

### 3.1 Backend & Monorepo (`apps/server`, `apps/mcp`, root `package.json`)
- **Runtime & Language:** Node.js (`>=24.11` with native TypeScript type-stripping in dev, `tsc` `~6.0.3` for prod builds)
- **Web Framework:** Fastify `^5.12.8` with `@fastify/cookie`, `@fastify/cors`, `@fastify/multipart`
- **Database & ORM:** `pg` (`^8.23.1`), `drizzle-orm` (`^0.45.4`), plain SQL migrations, `@electric-sql/pglite` (`^0.6.0` WebAssembly PostgreSQL for zero-dependency unit tests)
- **Queues & Cache:** `bullmq` (`^6.7.10`), `ioredis` (`^6.1.0`)
- **Validation & Logging:** `zod` (`^4.6.7`), `pino` (`^10.4.0` structured JSON logging with secret redaction)
- **Medical Imaging Parsing:** `dicom-parser` (`^1.8.21`)
- **Notifications:** `nodemailer` (`^10.6.1`) for SMTP email; Twilio REST support for SMS/WhatsApp (`PHONE_BACKEND=twilio`)
- **MCP SDK:** `@modelcontextprotocol/server` (`^2.4.0`), `@modelcontextprotocol/node` (`^2.1.2`), `@modelcontextprotocol/client` (`^2.4.0`)
- **Code Quality:** ESLint `^10.15.0`, `typescript-eslint`, `eslint-plugin-n`, Prettier `^3.10.1`, custom blank-line formatter (`tools/format-check.js`)

### 3.2 Web Frontend (`apps/client`)
- **Framework:** Next.js `^16.4.6` (App Router, Turbopack, `output: 'standalone'`), React `^19.3.1`
- **Styling & UI:** Tailwind CSS `^4.3.5`, `@base-ui/react` (`^1.9.0`), `shadcn` (`^4.23.0`), `@shadcn/react`, `class-variance-authority`, `tw-animate-css`, `lucide-react` icons
- **Visualizations & Motion:** `recharts` (`^3.10.1` for vitals/analytics charts), `three` (`^0.186.1` / `@types/three` for 3D visuals), `lenis` (`1.3.27` smooth scrolling)

### 3.3 Desktop App (`apps/desktop`)
- **Native Shell (Rust):** Tauri `2`, `tauri-plugin-dialog`, `reqwest` `0.12` (`rustls-tls`, `json`, `multipart`), `serde` / `serde_json`, `thiserror`, `url`, `base64`, `uuid`
- **UI (TypeScript):** React `19.2.8`, Vite `^6.0.3`, `@tauri-apps/api` `^2.1.1`, `@tauri-apps/cli` `^2.1.0`, TypeScript `^5`

### 3.4 AI, Machine Learning & Python Services (`apps/inference`, `apps/agents`)
- **Deep Learning & Vision:** PyTorch (`torch >= 2.2`), `timm >= 1.0`, `numpy >= 1.26`, `pillow >= 10.4`, `pydicom >= 3.0`, `opencv-python-headless >= 4.8`, `scikit-image >= 0.22`
- **Web / ASGI / WSGI Servers:** Flask `>=3.0`, Gunicorn `>=22.0`, Starlette `>=0.47`, Uvicorn `>=0.30`, `python-multipart`, `redis >= 5.1`, `mcp >= 2.3,<3`
- **External AI / Voice Providers:**
  - **Groq** (`api.groq.com/openai/v1/responses`): `openai/gpt-oss-120b` (chat & care agent rewording), `qwen/qwen3.8-27b` (vision review of Grad-CAM maps)
  - **xAI** (`api.x.ai/v1/responses`): `grok-4.7` (with `store: False` and encrypted reasoning)
  - **Sarvam AI** (`api.sarvam.ai`): `mayura:v1` (translation) & `bulbul:v3` (text-to-speech across 11 Indian languages: `en`, `hi`, `bn`, `ta`, `te`, `kn`, `ml`, `mr`, `gu`, `pa`, `od`)

---

## 4. Database Schema (PostgreSQL 16 — 21 Tables)

Schema is managed by `apps/server/migrations/0001_baseline.sql` and `0002_query_indexes.sql`, typed in `apps/server/src/db/schema/`:

| Domain | Tables |
|---|---|
| **Identity (`iam.ts`)** | `users`, `user_sessions`, `auth_tokens`, `mfa_recovery_codes`, `notifications`, `notification_preferences`, `email_outbox`, `audit_logs` |
| **Patient (`patient.ts`)** | `patient_profiles`, `patient_daily_logs`, `patient_medications`, `patient_medication_doses`, `patient_documents`, `patient_xray_studies` |
| **Care (`care.ts`)** | `clinician_profiles`, `care_links`, `care_messages`, `clinician_reviews`, `consult_requests` |
| **Clinical (`clinical.ts`)** | `doctor_studies`, `agent_runs` |

*(Uploaded files—DICOMs, images, PDFs, previews, heatmaps—are never stored in PostgreSQL; they live on disk under `MIPAAS_DATA_DIR` with random filenames and `0600` owner-only permissions.)*

---

## 5. AI Models, Agents & Clinical Tools

### 5.1 CheXpert Chest X-Ray Ensemble (`ml/chexpert_ensemble.pth`, ~456 MB)
- **3 Backbone Networks (~114M total parameters):**
  1. `densenet121` (512 px, `timm`)
  2. `tf_efficientnetv2_s` (512 px, `timm`)
  3. `rad_dino` (`vit_base_patch14_dinov2`, 518 px, classification head over `[CLS, mean(patch tokens)]`)
- **7 Findings Scored:** `Cardiomegaly`, `Lung Opacity`, `Edema`, `Consolidation`, `Atelectasis`, `Pleural Effusion`, `Support Devices` *(non-pathology marker)*.
- **Inference Pipeline:** Applies DICOM modality/VOI LUTs & `MONOCHROME1` inversion → 0.5th–99.5th percentile intensity scaling → ImageNet normalization → Horizontal-flip Test-Time Augmentation (6 forward passes averaged) → per-finding Youden's J threshold comparison → **Grad-CAM** attention heatmap from `densenet121` → deterministic severity (`NORMAL`, `MODERATE`, `HIGH`; `CRITICAL` is never emitted automatically).
- **Important Limitation:** Does **not** assess pneumothorax, nodules, masses, or fractures. Not clinically validated for standalone medical diagnosis.

### 5.2 AI Agents & Deterministic Clinical Tools
- **Care & Chat Agents (`apps/agents/`):**
  - `record_assistant`: Answers patient questions using `my_health_record` (consent-checked).
  - `report_explainer`: Translates signed doctor reports into plain patient language.
  - `consult_brief`: Prepares pre-consultation clinical summaries for doctors.
  - `report_draft`: Rules-only draft impression generator for doctor studies (no LLM step).
  - `xai_cxr_report`, `voice_translate`, `upload_enhance`: Imaging XAI, Sarvam voice/translation, and image pre-processing agents.
- **Safety Guard (`CareAgents/guard.py`):** Verifies that any number `> 12` in LLM output exists in the source data, blocks prescriptive/diagnostic phrasing (`"you have ..."`, dosage instructions, links, false reassurance), and prevents briefs from claiming `"no allergies"` or `"no medicines"` for unshared scopes.
- **Deterministic Doctor Tools (`apps/server/src/modules/clinical-tools/`):**
  - `news2`: National Early Warning Score 2 (Royal College of Physicians, 2017).
  - `egfr_ckd_epi_2021`: Race-free CKD-EPI 2021 eGFR equation + KDIGO 2024 GFR category.
  - `cha2ds2_va`: Atrial fibrillation stroke-risk score (2024 ESC Guidelines).
  - `patient_timeline` & `prior_comparison`: Consent-checked chronological patient events and prior X-ray comparisons.

---

## 6. Security Architecture

| Layer | Implementation |
|---|---|
| **Password Hashing** | `scrypt` (`N=2^15, r=8, p=3`), compatible with legacy Werkzeug hashes (auto-upgraded on login). |
| **Session Tokens** | 256-bit random tokens hashed with SHA-256 in `user_sessions`; sent as HttpOnly `SameSite=Lax` cookies (`__Host-mipaas_session` in prod) or Bearer tokens for Desktop/MCP. |
| **Two-Factor Auth (MFA)** | RFC 6238 TOTP secrets encrypted at rest with **Fernet** (`MFA_ENCRYPTION_KEY`) + single-use recovery codes. |
| **CSRF Protection** | Fetch Metadata (`Sec-Fetch-Site`) + `Origin` allow-list on cookie-authenticated state-changing requests (`csrf-guard.ts`). |
| **Rate Limiting** | Atomic Lua sliding-window counters in Redis (in-memory fallback in dev), plus nginx `limit_req` / `limit_conn`. |
| **Upload Security** | Magic-byte + image structure validation (never trusting extensions), random UUID filenames, path-traversal confinement, `0600` permissions. |
| **Production Preflight** | `apps/server/src/config/preflight.ts` blocks startup in `staging`/`production` if default secrets, dev DB passwords, non-HTTPS origins, or missing Redis/SMTP/service keys are detected. |
| **Network Isolation** | `postgres`, `redis`, and `inference` live on Docker's `internal` network with no outbound internet route; service-to-service HTTP calls require `X-Service-Key` / `X-Agents-Key`. |

---

## 7. Glossary of Technical & Clinical Terms

### Software, Infrastructure & Security Terms
- **API Gateway / Reverse Proxy (`nginx`):** The single public entry point in production that terminates HTTPS/TLS, enforces connection/rate limits, injects `X-Request-ID`, and forwards `/api/v1/*` to Node and `/*` to Next.js.
- **Advisory Lock (PostgreSQL):** A database-level cooperative lock taken by `migrate.ts` so multiple containers starting simultaneously never run the same SQL migration twice.
- **AOF (`appendonly yes`) & `noeviction`:** Redis durability settings required by BullMQ so queued background jobs are written to disk and never dropped when memory fills.
- **Bearer Token:** An authentication token sent in the `Authorization: Bearer <token>` HTTP header (used by the Tauri desktop app and MCP server instead of browser cookies).
- **BullMQ:** A Redis-backed distributed job queue for Node.js supporting retries, exponential backoff, and separate queue concurrency (`mipaas-imaging`, `mipaas-agents`, `mipaas-mail`, `mipaas-phone`).
- **CSP (Content Security Policy) & HSTS:** HTTP security headers restricting which scripts/frames/connections can execute (`CSP`) and forcing browsers to use HTTPS (`Strict-Transport-Security`).
- **CSRF (Cross-Site Request Forgery):** An attack tricking a user's browser into making unwanted state-changing requests; prevented via Fetch Metadata and Origin checks.
- **Drizzle ORM:** A lightweight TypeScript SQL query builder and schema definition library (`apps/server/src/db/schema/`).
- **Fastify:** High-performance Node.js web framework using lifecycle hooks (`onRequest`, `preHandler`, `onSend`) for auth, CSRF, RBAC, rate limits, and security headers.
- **Fernet:** Symmetric authenticated encryption standard (AES-128-CBC + HMAC-SHA256) used to encrypt users' TOTP MFA secrets at rest.
- **Fetch Metadata (`Sec-Fetch-Site`):** Browser-supplied headers telling the server whether a request originated same-origin, same-site, or cross-site.
- **Gunicorn / Uvicorn:** Production Python application servers — Gunicorn (WSGI) serves Flask (`apps/inference`), and Uvicorn (ASGI) serves Starlette (`chat_server.py`).
- **IPC (Inter-Process Communication):** The bridge (`invoke()`) in Tauri allowing the React webview UI to call Rust functions securely without giving the UI direct network or filesystem access.
- **Lua Script (Redis):** Server-side script executed atomically inside Redis to compute sliding-window rate limits without race conditions.
- **Magic Bytes:** Leading bytes of a file (e.g., `DICM` at offset 128 for DICOM, `\x89PNG` for PNG) checked to verify true file type regardless of filename extension.
- **MCP (Model Context Protocol):** Open protocol enabling AI assistants to discover and invoke external tools/resources safely via `stdio` or **Streamable HTTP**.
- **Next.js App Router & Turbopack:** React full-stack framework (`apps/client`) using filesystem routing (`src/app/`), server-side rendering, and Turbopack for fast dev bundling.
- **PGlite:** WebAssembly build of PostgreSQL allowing `apps/server` unit tests to run against real PostgreSQL SQL semantics in memory without an external DB server.
- **Pino:** Fast structured JSON logger for Node.js configured to redact sensitive fields (passwords, tokens, cookies, MFA codes).
- **RBAC (Role-Based Access Control):** Permission model gating endpoints by user role (`patient`, `doctor_pending`, `doctor`, `radiologist`, `admin`, `auditor`).
- **Redis Streams:** Append-only log data structure in Redis (`mipaas:patient:<id>:events`) used to notify the patient chat service of newly added, reviewed, or deleted X-rays.
- **scrypt:** Memory-hard password hashing algorithm resistant to GPU/ASIC brute-force attacks.
- **Tauri 2:** Cross-platform desktop framework pairing a Rust backend (handling networking, TLS, native file dialogs, and in-memory tokens) with a webview UI.
- **TOTP (Time-based One-Time Password, RFC 6238):** 6-digit rotating 30-second verification codes generated by authenticator apps.
- **Unit of Work (`inTransaction` + `afterCommit`):** Pattern ensuring background jobs and Redis events are dispatched *only after* the PostgreSQL transaction commits.
- **Zod:** TypeScript schema validation library used to validate environment variables (`env.ts`) and clinical tool inputs (`clinical-tools/`).

### Machine Learning & Medical / Clinical Terms
- **CheXpert:** Large Stanford chest radiograph dataset defining the 7 target labels predicted by MIPAAS's ensemble model.
- **DenseNet-121 / EfficientNetV2-S / RAD-DINO (ViT-B/14):** The three neural network architectures combined in `chexpert_ensemble.pth` (two Convolutional Neural Networks + one Radiology-pretrained Vision Transformer).
- **DICOM (Digital Imaging and Communications in Medicine):** Standard medical imaging file format (`.dcm`) combining pixel arrays with scanner/window metadata.
- **Grad-CAM (Gradient-weighted Class Activation Mapping):** Explainable AI (XAI) technique visualizing which spatial regions of an X-ray contributed most to a model's prediction.
- **MONOCHROME1:** DICOM photometric interpretation where higher pixel values represent darker areas (inverted relative to standard radiographs; inverted during preprocessing).
- **TTA (Test-Time Augmentation — Horizontal Flip):** Scoring both the original X-ray and its mirrored image and averaging predictions to improve robustness.
- **VOI LUT (Value of Interest Look-Up Table):** DICOM window-center/window-width brightness and contrast mapping set by the imaging modality.
- **Youden's J Statistic ($J = \text{Sensitivity} + \text{Specificity} - 1$):** Method used on the validation split to pick optimal per-finding probability cutoffs stored inside the checkpoint.
- **Clinical Findings:**
  - *Cardiomegaly:* Enlarged heart silhouette.
  - *Lung Opacity:* Area of increased whiteness/density in lung fields.
  - *Pulmonary Edema:* Excess fluid in lung airspaces/interstitium.
  - *Consolidation:* Lung tissue filled with liquid/pus instead of air (often seen in pneumonia).
  - *Atelectasis:* Partial or complete collapse of part of a lung.
  - *Pleural Effusion:* Fluid accumulation in the pleural space around the lungs.
  - *Support Devices:* Medical hardware visible on the film (e.g., pacemaker, tubes, lines—reported for context, not as pathology).
- **Clinical Calculators:**
  - *NEWS2:* National Early Warning Score 2, grading acute illness severity from 7 vital observations (respiratory rate, SpO2, supplemental O2, temperature, systolic BP, pulse, consciousness).
  - *eGFR (CKD-EPI 2021):* Race-free equation estimating kidney glomerular filtration rate from serum creatinine, age, and sex.
  - *CHA₂DS₂-VA:* Score estimating annual ischemic stroke risk in patients with atrial fibrillation.
- **EHR (Electronic Health Record) & PHI (Protected Health Information):** Digital longitudinal health records and identifiable patient medical data governed by privacy/audit controls.
