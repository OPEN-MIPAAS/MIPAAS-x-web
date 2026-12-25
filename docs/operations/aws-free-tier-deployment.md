# Deploying MIPAAS on AWS Free Plan ($200 Credits)

This guide covers deploying **all MIPAAS services** (`edge` nginx + TLS, `web` Next.js, `api` Fastify, `worker` BullMQ, `migrate`, `inference` PyTorch CheXpert ensemble, `agents`, `chat`, `postgres`, `redis`) onto Amazon EC2 using the **AWS Free Account Plan**, plus building the **Doctor Desktop Panel** installer pointed at your live AWS endpoint.

---

## 1. AWS Free Account Plan & Instance Sizing

Under AWS's credit-based **Free Account Plan**, new accounts receive **$100 in instant credits** plus up to **$100 in earnable onboarding credits** (up to **$200 total**, capped for 6 months with zero unexpected out-of-pocket billing on the Free Plan).

| Component                                                | Memory Footprint | Notes                                     |
| -------------------------------------------------------- | ---------------- | ----------------------------------------- |
| `postgres` + `redis` + `api` + `worker` + `web` + `edge` | ~1.0 – 1.3 GB    | Core EHR, auth, queues, portal            |
| `inference` (`INFERENCE_WORKERS=1`)                      | ~1.5 GB          | Loads `ml/chexpert_ensemble.pth` (456 MB) |
| `agents` (`AGENTS_WORKERS=1`) + `chat`                   | ~1.5 – 1.8 GB    | CareAgents + XAI ensemble + Starlette/MCP |

> **Important:** `t3.micro` (1 GB RAM) is only enough if you run without local PyTorch (`inference` & `agents`). To run **all** services cleanly on one host using your **$100–$200 AWS Free Credits**:
>
> - **Recommended:** **`t3.large`** (2 vCPU, **8 GB RAM**, 30 GB `gp3` EBS — covered within the Free Plan's 30 GB EBS limit and ~$60/month against your $200 credits).
> - **Minimum with swap:** **`t3.medium`** (2 vCPU, **4 GB RAM** + 4 GB swap configured by `aws-ec2-bootstrap.sh`, ~$30/month against credits).

### Why Single-Host EC2 Instead of AWS Amplify Hosting?

While AWS Amplify Hosting (`WEB_COMPUTE`) supports Next.js (`15.5.15+` / `16.2+` recommended) and also qualifies for AWS Free Account Plan credits, it only hosts the `apps/client` web tier — not Fastify + BullMQ (`apps/server`), PostgreSQL 16, Redis 7, PyTorch (`apps/inference`), Python/MCP (`apps/agents` + `chat_server.py`), or `apps/desktop`. Running `apps/client` on Amplify in front of an EC2 backend also collides with MIPAAS's same-origin session architecture (`__Host-mipaas_session` with `SameSite=Lax` and `csrfGuard` over `/api/v1/*` and `/api/chat/*`):

- **6 MB SSR payload cap vs. 25 MiB uploads:** Amplify SSR compute caps request bodies at **6 MB**, whereas `apps/server/src/config/env.ts` configures `PATIENT_MAX_UPLOAD_BYTES` at **25 MiB** (`25 * 1024 * 1024`) for X-ray and document uploads.
- **30 s / 60 s timeout vs. 600 s proxy timeout:** Amplify enforces a **30 s** reverse-proxy timeout and **60 s** SSR compute limit (`10 s` middleware), whereas `apps/client/next.config.ts` sets `experimental.proxyTimeout: 600_000` (10 min) for X-ray and assistant chat turns.

Keeping `web` behind nginx on EC2 preserves full 25 MiB uploads, 300–600 s proxy timeouts, and single-origin cookies with no extra configuration.

---

## 2. Launch the EC2 Instance

1. Open **AWS Console → EC2 → Launch instance**.
2. **AMI:** Ubuntu Server **24.04 LTS** (64-bit x86).
3. **Instance type:** `t3.large` (or `t3.medium` with 4 GB swap).
4. **Storage:** **30 GB `gp3`** root volume.
5. **Security Group (Inbound rules):**
   - `SSH (22)` from **My IP**
   - `HTTP (80)` from **0.0.0.0/0** (required for Let's Encrypt HTTP-01 challenge + HTTPS redirect)
   - `HTTPS (443)` from **0.0.0.0/0**
6. Allocate an **Elastic IP** in EC2 and associate it with your instance, then create a DNS **A record** (e.g., `health.yourdomain.com` → Elastic IP).

---

## 3. Bootstrap & Deploy All Services

SSH into your EC2 instance and run:

```bash
git clone https://github.com/OPEN-MIPAAS/MIPAAS-x-web.git
cd MIPAAS-x-web
chmod +x infra/deploy/aws-ec2-bootstrap.sh
sudo ./infra/deploy/aws-ec2-bootstrap.sh health.yourdomain.com
```

### Upload the Model Checkpoint

From your local Windows machine (`E:\PROJECTS\MIPAAS`), copy the 456 MB checkpoint (excluded from git) to EC2:

```powershell
scp -i path\to\key.pem ml\chexpert_ensemble.pth ubuntu@<EC2-PUBLIC-IP>:~/MIPAAS-x-web/ml/chexpert_ensemble.pth
```

### Configure SMTP & AI Keys

Edit `infra/deploy/.env` on EC2 and fill in:

- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` (e.g., Amazon SES SMTP credentials or Brevo/Resend/Postmark — required by `preflight.ts` outside development)
- `GROQ_API_KEY` / `SARVAM_API_KEY` (if enabling AI wording and patient voice/chat)

### Issue TLS Certificate & Start the Full Stack

```bash
cd ~/MIPAAS-x-web
sudo sh infra/deploy/nginx/init-letsencrypt.sh admin@yourdomain.com
sudo docker compose -f infra/deploy/docker-compose.yml --env-file infra/deploy/.env --profile agents up -d --build
```

Verify all services are healthy:

```bash
sudo docker compose -f infra/deploy/docker-compose.yml --env-file infra/deploy/.env --profile agents ps
curl -fsS "https://health.yourdomain.com/api/v1/health?deep=1"
```

---

## 4. Create the First Admin & Verify Doctors

```bash
sudo docker compose -f infra/deploy/docker-compose.yml --env-file infra/deploy/.env run --rm api \
  node dist/cli/manage-users.js create --role admin --email admin@yourdomain.com --name "Site Admin" --verified
```

Sign in at `https://health.yourdomain.com/admin` to verify registered doctors (`doctor_pending` → `doctor`).

---

## 5. Build the Doctor Desktop Panel Installer (`apps/desktop`)

On Windows (from `E:\PROJECTS\MIPAAS\apps\desktop`), bundle the `.msi` / `.exe` installer pointed at your live AWS URL:

```powershell
$env:MIPAAS_SERVER_URL = "https://health.yourdomain.com"
npm install
npm run bundle
```

Installers are output to `apps/desktop/src-tauri/target/release/bundle/`. Verified doctors can also change the server address directly on the desktop sign-in screen to `https://health.yourdomain.com`.

---

## 6. Post-Launch Checklist

Review [docs/operations/launch-checklist.md](launch-checklist.md) before serving real patients (clinical validation, CDSCO/regulatory clearance, privacy policy `/privacy` & `/terms`, encrypted EBS snapshots / `pg_dump` backups, and vendor DPAs).
