# MIPAAS

**Medical Image Processing as a Software Service** — an open clinical imaging, personal health record (EHR), and consent-gated medical AI platform built for patients, verified clinicians, and hospital administrators.

> [!WARNING]
> **Clinical & Regulatory Notice:** MIPAAS is a technical platform and decision-support prototype. No imaging model shipped with this repository has clinical validation evidence or regulatory clearance (e.g., CDSCO, FDA, CE). AI findings, heatmaps, and drafted text must never be used as a standalone medical diagnosis. See [docs/operations/launch-checklist.md](docs/operations/launch-checklist.md).

---

## Key Capabilities

- **Patient Web Portal ([`apps/client`](apps/client/README.md)):**
  - Personal EHR with daily vitals logging, medication schedules and dose adherence tracking, document locker, and chest X-ray screening uploads (DICOM, PNG, JPEG, WebP).
  - Granular **Care Connections** allowing patients to connect with verified doctors via share codes (`DR-...`) or email and control exactly which scopes are shared (`profile`, `vitals`, `medications`, `documents`, `xrays`).
  - Multilingual **Patient Assistant Chat** powered by Groq (`openai/gpt-oss-120b`) or xAI (`grok-4.7`), Sarvam AI voice/translation across 11 Indian languages, and live X-ray update awareness via Redis Streams.
  - Localized UI in **5 languages** (`English`, `हिन्दी`, `বাংলা`, `தமிழ்`, `తెలుగు`), TOTP two-factor authentication with recovery codes, full JSON record export, and self-service account deletion.
- **Doctor Diagnostic Panel ([`apps/desktop`](apps/desktop/README.md)):**
  - Cross-platform **Tauri 2 (Rust + React)** desktop workstation (with a browser-compatible Vite dev mode) where verified clinicians review DICOM/X-ray studies, inspect Grad-CAM attention heatmaps, draft impressions, sign and lock reports, and export self-contained HTML diagnostic reports.
  - Built-in patient care workspace for reviewing shared patient records, answering consultations, and secure messaging.
- **Chest X-Ray Screening Ensemble ([`apps/inference`](apps/inference/README.md)):**
  - Dedicated PyTorch microservice hosting a 3-backbone CheXpert ensemble (`DenseNet-121` + `EfficientNetV2-S` + `RAD-DINO ViT-B/14`, ~114M parameters) with horizontal-flip TTA, per-finding Youden's J thresholds, and DenseNet-121 Grad-CAM overlays.
- **Consent-Gated Clinical AI Agents ([`apps/agents`](apps/agents/README.md)):**
  - Rules-first agents (`report_explainer`, `consult_brief`, `report_draft`, `record_assistant`, `xai_cxr_report`, `voice_translate`, `upload_enhance`) with strict PII minimization, per-patient AI consent enforcement (`users.ai_consent_at`), and automated output safety checks (`CareAgents/guard.py`).
- **Clinical Tools & MCP Server ([`apps/mcp`](apps/mcp/README.md)):**
  - Official TypeScript **Model Context Protocol (MCP)** server exposing deterministic clinical calculators (`NEWS2`, `CKD-EPI 2021 eGFR`, `CHA2DS2-VA`) with cited primary guidelines alongside consent-gated record tools (`patient_timeline`, `prior_comparison`) and agent jobs.
- **Administration & Audit Console (`/admin`):**
  - Doctor credential verification (`doctor_pending` → `doctor`), user/role management, HIPAA-style access audit log (`audit_logs`), AI agent telemetry (`agent_runs`), and email outbox inspection.

---

## Architecture & Services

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

| Service                     | Directory                                                  | Tech Stack                                                    | Default Address                                 |
| --------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------- |
| **API Server & Worker**     | [`apps/server`](apps/server/README.md)                     | Node.js `>=24.11`, TypeScript, Fastify 5, Drizzle ORM, BullMQ | `http://127.0.0.1:8080` _(or `PORT` in `.env`)_ |
| **Web Frontend**            | [`apps/client`](apps/client/README.md)                     | Next.js 16 (App Router, Turbopack), React 19, Tailwind CSS 4  | `http://localhost:3000`                         |
| **Doctor Desktop Panel**    | [`apps/desktop`](apps/desktop/README.md)                   | Tauri 2 (Rust), Vite 6, React 19                              | Native App / `http://localhost:1420`            |
| **Model Inference Service** | [`apps/inference`](apps/inference/README.md)               | Python, Flask, Gunicorn, PyTorch, `timm`, `pydicom`           | `http://127.0.0.1:8300`                         |
| **AI Agents Service**       | [`apps/agents`](apps/agents/README.md)                     | Python, Flask, OpenCV, Groq / xAI / Sarvam AI                 | `http://127.0.0.1:8100`                         |
| **Patient Chat Service**    | [`apps/agents/chat_server.py`](apps/agents/chat_server.py) | Python, Starlette, Uvicorn, MCP Client, Redis Streams         | `http://127.0.0.1:8200`                         |
| **MCP Server**              | [`apps/mcp`](apps/mcp/README.md)                           | Node.js, TypeScript, `@modelcontextprotocol/server`           | `stdio` or `http://127.0.0.1:8400/mcp`          |
| **Database & Cache**        | [`infra/database`](infra/database/README.md)               | PostgreSQL 16 (21 tables), Redis 7 (`noeviction`), Adminer    | `:5432`, `:6379`, `:8088`                       |
| **Production Edge**         | [`infra/deploy`](infra/deploy/docker-compose.yml)          | nginx `1.30-alpine`, Certbot (Let's Encrypt TLS)              | `:80`, `:443`                                   |

---

## Repository Layout

```text
.
├── apps/
│   ├── server/       Fastify REST API, BullMQ background worker, SQL migrations & admin CLI
│   ├── client/       Next.js web application (patient portal, auth, account security, admin)
│   ├── desktop/      Tauri 2 + Rust doctor diagnostic panel
│   ├── inference/    PyTorch model inference service (CheXpert ensemble + Grad-CAM)
│   ├── agents/       CareAgents, XAI review, VoiceAgent, UploadAgent & patient chat server
│   └── mcp/          Model Context Protocol server (clinician & agents toolsets)
├── infra/
│   ├── database/     Development Docker Compose stack (PostgreSQL 16, Redis 7, Adminer)
│   └── deploy/       Production single-host Docker Compose stack (nginx, Certbot, TLS)
├── docs/             Architecture, AI models/agents, launch checklist & technical reports
├── tools/            Shared repository lint/formatting tooling
├── data/             Local runtime upload & voice staging (git-ignored)
└── ml/               Trained model weights such as chexpert_ensemble.pth (git-ignored)
```

---

## Quick Start (Local Development)

### Prerequisites

- **Node.js** `>= 24.11` and `npm`
- **Python** `3.12+`
- **Docker** (for PostgreSQL 16 and Redis 7)
- **Rust toolchain** (optional, required only to run/build the native Tauri desktop shell in `apps/desktop`)

### Unified development startup

After installing the Node workspaces, client and desktop dependencies, and the Python
requirements/virtual environments described below, run from the repository root:

```bash
npm run dev:stack
npm run dev:stack -- --mailpit
npm run dev:stack -- --native-desktop
npm run dev:stack -- --dry-run
```

The runner starts the development data services, applies migrations, starts the API, worker,
inference, agents, chat, web client and browser-mode desktop, and waits for their health/readiness.
Ctrl+C stops its process trees and Docker services it started, preserving existing containers and
volumes. Use `--native-desktop` only with the Rust/Tauri prerequisites installed.
Optional Mailpit catches development email at http://127.0.0.1:8025; it does not send external mail.
Python executables can be selected with `MIPAAS_INFERENCE_PYTHON`, `MIPAAS_AGENTS_PYTHON`,
and `MIPAAS_CHAT_PYTHON` (the usual chat environment is `.venv-mcp`).
Default ports are API 8080, agents 8100, chat 8200, inference 8300, client 3000 and desktop 1420.
The runner uses local development configuration only; it is not a production deployment tool.
Model weights and LLM keys are required only to test the corresponding live AI features.

### 1. Start PostgreSQL and Redis

```bash
docker compose -f infra/database/docker-compose.db.yml up -d
```

- PostgreSQL runs on `127.0.0.1:5432` (`user: mipaas`, `password: mipaas_dev_pass`, `db: mipaas_central`).
- Redis runs on `127.0.0.1:6379`.
- Adminer DB UI is available at `http://127.0.0.1:8088`.

### 2. Install Root Workspaces, Migrate, and Start API + Worker

```bash
npm install
cp apps/server/.env.example apps/server/.env
npm run migrate -w @mipaas/server
npm run dev -w @mipaas/server          # API on http://127.0.0.1:8080
npm run dev:worker -w @mipaas/server   # Background worker (when REDIS_URL is set)
```

### 3. Start the Model Inference Service (`apps/inference`)

Place `chexpert_ensemble.pth` in `ml/` (or set `MIPAAS_CXR_CHECKPOINT`), then:

```bash
cd apps/inference
pip install --extra-index-url https://download.pytorch.org/whl/cpu -r requirements.txt
cp .env.example .env
python -m mipaas_inference.server      # http://127.0.0.1:8300
```

### 4. Start AI Agents & Patient Chat Services (`apps/agents`)

```bash
cd apps/agents
pip install --extra-index-url https://download.pytorch.org/whl/cpu -r requirements.txt
cp .env.example .env                   # Set GROQ_API_KEY / XAI_API_KEY / SARVAM_API_KEY as needed
python server.py                       # Agents service on http://127.0.0.1:8100
```

For the patient portal chat assistant (in a separate virtual environment from repo root):

```bash
python -m venv .venv-mcp
.venv-mcp/Scripts/python -m pip install -r apps/agents/requirements-mcp.txt
.venv-mcp/Scripts/python apps/agents/chat_server.py   # Chat service on http://127.0.0.1:8200
```

### 5. Start Web App (`apps/client`) & Doctor Desktop Panel (`apps/desktop`)

```bash
# Web application
cd apps/client
npm install
npm run dev                            # http://localhost:3000

# Doctor desktop panel (in apps/desktop)
cd ../desktop
npm install
npm run app                            # Launches Tauri desktop window + Vite on http://localhost:1420
```

### 6. Manage Users & Verify Doctors (CLI)

```bash
npm run users -w @mipaas/server -- list
npm run users -w @mipaas/server -- create --email admin@example.org --name "Site Admin" --role admin --verified
npm run users -w @mipaas/server -- pending-doctors
npm run users -w @mipaas/server -- verify-doctor --email dr@clinic.org --by "Site Admin"
```

---

## Model & Evaluation Summary

The Chest X-ray ensemble (`ml/chexpert_ensemble.pth`) evaluates 7 CheXpert targets (`Cardiomegaly`, `Lung Opacity`, `Edema`, `Consolidation`, `Atelectasis`, `Pleural Effusion`, `Support Devices`) using horizontal-flip TTA and per-class Youden's J thresholds. It does **not** assess pneumothorax, nodules, masses, or fractures.

| Benchmark                                         | Metric                                         | Value           | Source                                                           |
| ------------------------------------------------- | ---------------------------------------------- | --------------- | ---------------------------------------------------------------- |
| **CheXpert Tune Split** (`densenet121`)           | 5-Class Competition AUC-ROC                    | `0.8177`        | [`ml/chexpert_ensemble.pth`](docs/ai/chest-xray-model.md)        |
| **CheXpert Tune Split** (`tf_efficientnetv2_s`)   | 5-Class Competition AUC-ROC                    | `0.8287`        | [`ml/chexpert_ensemble.pth`](docs/ai/chest-xray-model.md)        |
| **CheXpert Tune Split** (`rad_dino`)              | 5-Class Competition AUC-ROC                    | `0.8273`        | [`ml/chexpert_ensemble.pth`](docs/ai/chest-xray-model.md)        |
| **Public COVID-19 CXR (`n=78`)**                  | Full Ensemble Lung Opacity / Consolidation AUC | `0.81` / `0.79` | [`docs/ai/chest-xray-model.md`](docs/ai/chest-xray-model.md)     |
| **Care Agents Live Eval** (`openai/gpt-oss-120b`) | Synthetic Suite Pass Rate                      | `9 / 9 (100%)`  | [`apps/agents/evals/run_live.py`](apps/agents/evals/run_live.py) |

Full tables and charts are available in [docs/mipaas-model-auc-roc-and-accuracy-report.pdf](docs/mipaas-model-auc-roc-and-accuracy-report.pdf).

---

## Tests & Quality Checks

```bash
# Node workspaces (apps/server & apps/mcp — uses PGlite in-memory PostgreSQL)
npm run typecheck
npm run lint
npm run format:check
npm test

# Python services
cd apps/inference && pytest -q
cd apps/agents && pytest -q tests

# Desktop UI & Rust checks
cd apps/desktop && npm run build
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
```

---

## Production Deployment

A complete single-host Docker Compose deployment (nginx TLS termination + Certbot, Next.js, Fastify API, BullMQ worker, SQL migration step, PyTorch inference on an isolated internal network, optional AI agents profile, PostgreSQL 16, and Redis 7) is configured in [`infra/deploy/docker-compose.yml`](infra/deploy/docker-compose.yml):

```bash
cp infra/deploy/.env.example infra/deploy/.env
sh infra/deploy/nginx/init-letsencrypt.sh you@example.org
docker compose -f infra/deploy/docker-compose.yml --env-file infra/deploy/.env up -d --build
```

Outside `development`, [`apps/server/src/config/preflight.ts`](apps/server/src/config/preflight.ts) refuses startup if default secrets, dev database passwords, non-HTTPS origins, or missing Redis/SMTP/service keys are configured.

---

## Documentation Index

- [docs/README.md](docs/README.md) — Documentation hub
- [docs/architecture/overview.md](docs/architecture/overview.md) — System design, request lifecycle, queues, security, scaling
- [docs/architecture/project-structure.md](docs/architecture/project-structure.md) — Directory layout, API conventions, environment variables
- [docs/ai/agents.md](docs/ai/agents.md) — AI agents, safety guardrails, consent model, MCP tools
- [docs/ai/chest-xray-model.md](docs/ai/chest-xray-model.md) — CheXpert ensemble design, preprocessing, thresholds, limitations
- [docs/project-technical-reference.md](docs/project-technical-reference.md) — Complete system reference & technical/clinical glossary
- [docs/operations/launch-checklist.md](docs/operations/launch-checklist.md) — Pre-launch regulatory, privacy, and operational checklist

---

## License

Licensed under the [Apache License 2.0](LICENSE).
