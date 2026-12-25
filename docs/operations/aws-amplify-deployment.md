# Deploying the MIPAAS Web App on AWS Amplify Hosting ($0 Basic Plan)

This guide walks through deploying the **MIPAAS Next.js frontend (`apps/client`)** on **AWS Amplify Hosting** without paying for EC2, and explains how to connect it to a MIPAAS backend.

---

## 1. What AWS Amplify Runs vs. What Runs Externally

| Service                                                      | Runs on AWS Amplify? | Where It Runs                                                                                |
| ------------------------------------------------------------ | -------------------- | -------------------------------------------------------------------------------------------- |
| **Web Portal (`apps/client`, Next.js 16 SSR)**               | Yes (`WEB_COMPUTE`)  | AWS Amplify Hosting (**Basic Plan: $0/mo**, pauses cleanly at free quota limits)             |
| **API & Worker (`apps/server`)**                             | No                   | External Node.js 24 host or local PC + HTTPS tunnel                                          |
| **Databases (`postgres`, `redis`)**                          | No                   | Local Docker (`infra/database/docker-compose.db.yml`) or managed free DB/Redis               |
| **AI Inference (`apps/inference`, `chexpert_ensemble.pth`)** | No                   | Local Python 3.12 / container host with 1.5+ GB RAM                                          |
| **Patient Assistant (`apps/agents` + `chat_server.py`)**     | No                   | Local Python 3.12 + Node 24 (`@mipaas/mcp`)                                                  |
| **Desktop Panel (`apps/desktop`)**                           | No                   | Built natively on Windows/macOS/Linux (`npm run bundle`) pointed directly at the API backend |

> **Important:** Deploying **only** `apps/client` to AWS Amplify gives you the live Next.js site (`/login`, `/signup`, dashboards), but login, file uploads, AI X-ray readings, and assistant chat require `API_ORIGIN` (and `MIPAAS_CHAT_ORIGIN` for patient chat) to point at a running MIPAAS backend over **HTTPS**.

### Amplify Platform Limits to Keep in Mind

- **6 MB request payload limit:** Amplify SSR (`WEB_COMPUTE`) rejects request bodies over **6 MB**. Because browser uploads pass through `/api/v1/*` (`next.config.ts`), set `PATIENT_MAX_UPLOAD_BYTES=6291456` (6 MB) on your backend if files are uploaded through Amplify.
- **30 s / 60 s timeouts:** Amplify reverse-proxy rewrites time out at **30 s** (`504 Gateway Timeout`) and SSR compute caps at **60 s** (middleware **10 s**), so synchronous calls over `/api/v1/*` and `/api/chat/*` must finish within that window.
- **Free quota cap (no surprise bill):** On the **AWS Amplify Basic ($0/mo)** plan (5 vCPU-hours, 400 GB-hours, 100 GB transfer, 1M requests/month), Amplify pauses at the limit instead of billing overages.

---

## 2. Step-by-Step: Deploy `apps/client` on AWS Amplify

### Step 1 — Push the Amplify Config to GitHub

AWS Amplify builds directly from GitHub (`https://github.com/OPEN-MIPAAS/MIPAAS-x-web`). Verify that the root [amplify.yml](../../amplify.yml) and [apps/client/next.config.ts](../../apps/client/next.config.ts) changes are pushed to your `main` branch.

### Step 2 — Connect the Repository in AWS Amplify Console

1. Sign in to the [AWS Amplify Console](https://console.aws.amazon.com/amplify/).
2. Click **Create new app** (or **Deploy an app**) → select **GitHub** → **Next**.
3. Authorize GitHub access for `OPEN-MIPAAS/MIPAAS-x-web` (all repositories or selected repository).
4. Choose **Repository**: `OPEN-MIPAAS/MIPAAS-x-web` and **Branch**: `main` → **Next**.

### Step 3 — Configure Monorepo Settings (`apps/client`)

1. Check **My app is a monorepo**.
2. Set **Monorepo root directory** (`AMPLIFY_MONOREPO_APP_ROOT`) to:
   ```text
   apps/client
   ```
3. Confirm Amplify picks up the repository's root `amplify.yml` (under **Build settings**, Framework should show **Next.js - SSR**, platform `WEB_COMPUTE`).

### Step 4 — Add Environment Variables (Optional on First Deploy, Required for Login)

Under **App settings** → **Advanced settings** (or **Hosting → Environment variables**):

- For a **UI-only first deploy** (to verify the frontend builds and get your live `*.amplifyapp.com` URL): leave defaults or click **Next** and **Save and deploy**.
- Once you have a live HTTPS backend URL, add:

| Variable                 | Value                                       | Purpose                                   |
| ------------------------ | ------------------------------------------- | ----------------------------------------- |
| `API_ORIGIN`             | `https://your-api-url` (no trailing slash)  | Server-side `/api/v1/*` proxy destination |
| `NEXT_PUBLIC_API_ORIGIN` | `https://your-api-url` (no trailing slash)  | Keeps client config in sync               |
| `MIPAAS_CHAT_ORIGIN`     | `https://your-chat-url` (no trailing slash) | Optional `/api/chat/*` assistant target   |

> **Note:** `apps/client/next.config.ts` compiles `API_ORIGIN` and `MIPAAS_CHAT_ORIGIN` into Next.js rewrite rules at **build time**. Whenever you add or update those variables in Amplify Console, trigger **Redeploy this version** in **Hosting → Deployments**.

### Step 5 — Deploy and Verify the Live URL

1. Click **Save and deploy**.
2. Wait for **Provision → Build → Deploy** to finish (first build runs `nvm install 24`, `npm ci`, and `npm run build` in `apps/client`).
3. Open your live Amplify URL (`https://main.<app-id>.amplifyapp.com/login`) to confirm the app loads over HTTPS.

---

## 3. Connect a Free Backend (Without Paying for EC2)

To make sign-in, X-ray screening, and database features work while keeping **$0 AWS spend**, run the backend stack on your own Windows/Linux machine (Docker `postgres` + `redis` + `apps/server` + `apps/inference` + `apps/agents`) and expose it over a free HTTPS tunnel (for example, **Cloudflare Quick Tunnel**):

1. Start your local database and MIPAAS services (`8080` API, and optionally `8200` patient chat).
2. Configure the backend's origin & upload cap for Amplify in your local `apps/server/.env`:
   ```env
   APP_BASE_URL=https://main.<app-id>.amplifyapp.com
   CORS_ORIGINS=https://main.<app-id>.amplifyapp.com
   TRUST_PROXY=1
   PATIENT_MAX_UPLOAD_BYTES=6291456
   ```
   _(If running with `NODE_ENV=production`, also set real SMTP, Redis, `SECRET_KEY`, `MFA_ENCRYPTION_KEY`, and non-default `DATABASE_URL` as required by [apps/server/src/config/preflight.ts](../../apps/server/src/config/preflight.ts). For local testing behind the tunnel, development mode starts cleanly without SMTP.)_
3. Open free HTTPS tunnels to your local ports:
   ```powershell
   cloudflared tunnel --url http://127.0.0.1:8080
   # Optional, for patient assistant chat:
   cloudflared tunnel --url http://127.0.0.1:8200
   ```
4. Copy the generated `https://....trycloudflare.com` URL(s) into **Amplify Console → Hosting → Environment variables** (`API_ORIGIN`, `NEXT_PUBLIC_API_ORIGIN`, and optionally `MIPAAS_CHAT_ORIGIN`), then click **Redeploy this version** in Amplify.

### Desktop App (`apps/desktop`)

Because `apps/desktop` uses bearer tokens natively (`Authorization: Bearer`), build it pointed directly at your **backend HTTPS URL** rather than the Amplify frontend URL:

```powershell
$env:MIPAAS_SERVER_URL = "https://your-api-url"
npm --prefix apps/desktop run bundle
```
