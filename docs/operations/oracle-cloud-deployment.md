# Deploying All MIPAAS Services on Oracle Cloud Always Free ($0 Forever)

This guide covers deploying **all MIPAAS services** (`edge` nginx + TLS, `web` Next.js, `api` Fastify, `worker` BullMQ, `migrate`, `inference` PyTorch CheXpert ensemble, `agents`, `chat`, `postgres`, `redis`) onto **Oracle Cloud Infrastructure (OCI) Always Free** with **$0 monthly cost**, no 6-month expiry, and full **25 MiB** uploads / **600 s** proxy timeouts.

---

## 1. Always Free Compute & Memory Fit

Under Oracle Cloud's **Always Free** allocation, Ampere ARM compute (`VM.Standard.A1.Flex`) includes up to **2 OCPUs**, **12 GB RAM**, and **200 GB** of Block Storage across your tenancy at $0/month:

| Component                                                | Memory Footprint | Notes                                     |
| -------------------------------------------------------- | ---------------- | ----------------------------------------- |
| `postgres` + `redis` + `api` + `worker` + `web` + `edge` | ~1.0 – 1.3 GB    | Core EHR, auth, queues, portal            |
| `inference` (`INFERENCE_WORKERS=1`)                      | ~1.5 GB          | Loads `ml/chexpert_ensemble.pth` (456 MB) |
| `agents` (`AGENTS_WORKERS=1`) + `chat`                   | ~1.5 – 1.8 GB    | CareAgents + XAI ensemble + Starlette/MCP |

Total footprint is **~4.0 – 4.6 GB RAM** (with a 4 GB swapfile added as safety margin), leaving over half of the **12 GB RAM** Always Free allowance spare.

---

## 2. Step-by-Step: Provision the Always Free VM

1. Sign in to the [Oracle Cloud Console](https://cloud.oracle.com/) (a card is required during registration for identity verification; staying within the **2 OCPU / 12 GB RAM / 200 GB** Always Free quota incurs **$0**).
2. Open **Compute → Instances → Create instance**:
   - **Image:** **Oracle Linux 8 / 9** (`aarch64` / ARM64, OCI default) — or Canonical Ubuntu 24.04 (`aarch64`).
   - **Shape:** **Ampere → `VM.Standard.A1.Flex`** with **2 OCPUs** and **12 GB RAM** (look for the **Always Free-eligible** badge). _(If AD-1 reports "Out of host capacity" for `2 OCPU / 12 GB`, changing from Ubuntu to Oracle Linux alone will not free capacity: try another Availability Domain, leave Fault Domain unselected, start with `1 OCPU / 6 GB RAM`, or upgrade OCI to Pay As You Go while staying inside your Home Region's 2 OCPU / 12 GB Always Free quota at $0/month.)_
   - **Networking:** Ensure **Assign a public IPv4 address** is selected.
   - **Add SSH keys:** Download/save the generated private key (`ssh-key-*.key`), or paste your existing public key.
   - **Boot volume:** Default (~47–50 GB is well inside the 200 GB Always Free storage pool).
3. Copy the instance's **Public IPv4 address**.

---

## 3. Open the OCI Cloud Firewall (Ports 80 & 443)

By default, OCI blocks incoming HTTP/HTTPS traffic even before it reaches the OS:

1. On your instance page, under **Primary VNIC**, click the **Subnet** link.
2. Click the attached **Security List** (e.g. `Default Security List for ...`).
3. Click **Add Ingress Rules** and add two rules:
   - Rule 1: Source Type **CIDR**, Source CIDR `0.0.0.0/0`, IP Protocol **TCP**, Destination Port Range `80`
   - Rule 2: Source Type **CIDR**, Source CIDR `0.0.0.0/0`, IP Protocol **TCP**, Destination Port Range `443`

---

## 4. Point a Free Domain Name at Your Public IP

Let's Encrypt TLS (`init-letsencrypt.sh`) requires a domain name pointing to your VM's IP:

- **With your own domain:** Create an `A` record (e.g. `health.yourdomain.com` → `<OCI-PUBLIC-IP>`).
- **Without a domain (free):** Create a free subdomain on [DuckDNS](https://www.duckdns.org/) (e.g. `mipaas-app.duckdns.org` → `<OCI-PUBLIC-IP>`). _(`duckdns.org` is on the Public Suffix List, so Let's Encrypt treats each subdomain independently instead of sharing a global rate limit pool like `sslip.io`.)_

---

## 5. Bootstrap Oracle Linux (or Ubuntu), Firewall, & Secrets

OCI images block ports 80 and 443 inside the OS firewall (`firewalld` on Oracle Linux, `iptables` on Ubuntu), and Oracle Linux uses an XFS root filesystem + SELinux (`enforcing`). The repository's [oracle-vm-bootstrap.sh](../../infra/deploy/oracle-vm-bootstrap.sh) script handles both **Oracle Linux 8/9** (`dnf`, Docker RHEL repo, XFS `dd` swap + `swap_t`, `firewall-cmd` 80/443, `container_file_t` bind-mount labels) and **Ubuntu 24.04** automatically:

```bash
# Oracle Linux uses user "opc"; Ubuntu uses user "ubuntu"
ssh -i path/to/ssh-key.key opc@<OCI-PUBLIC-IP>
sudo dnf install -y git   # (skip if git is already installed)
git clone https://github.com/OPEN-MIPAAS/MIPAAS-x-web.git
cd MIPAAS-x-web
chmod +x infra/deploy/oracle-vm-bootstrap.sh infra/deploy/bootstrap-vm.sh
sudo ./infra/deploy/oracle-vm-bootstrap.sh your-subdomain.duckdns.org
```

_(Note: verify your git remote branch is synced with the latest bootstrap script commit if cloning fresh.)_

---

## 6. Upload Model Weights & Configure `.env`

From your local Windows machine (`E:\PROJECTS\MIPAAS`), copy the trained CheXpert checkpoint (adjust `opc` to `ubuntu` if using Ubuntu):

```powershell
scp -i path\to\ssh-key.key ml\chexpert_ensemble.pth opc@<OCI-PUBLIC-IP>:~/MIPAAS-x-web/ml/chexpert_ensemble.pth
```

On an **Oracle Linux** VM with SELinux enforcing, refresh the SELinux file label on `ml/` after copying the checkpoint:

```bash
sudo restorecon -R ~/MIPAAS-x-web/ml
```

On the Oracle VM, edit `infra/deploy/.env` (`nano infra/deploy/.env`) and fill in:

- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` (e.g. Brevo/Resend/Gmail app SMTP or Amazon SES — required by `preflight.ts` outside development)
- Optional for CareAgents & patient assistant chat: `GROQ_API_KEY` (and `SARVAM_API_KEY`)

---

## 7. Issue TLS Certificate & Start All Services

```bash
cd ~/MIPAAS-x-web
sudo sh infra/deploy/nginx/init-letsencrypt.sh admin@yourdomain.com
sudo docker compose -f infra/deploy/docker-compose.yml --env-file infra/deploy/.env --profile agents up -d --build
```

_(The first ARM64 `docker compose build` installs Node/Python packages natively and takes several minutes.)_

Verify every container is healthy:

```bash
sudo docker compose -f infra/deploy/docker-compose.yml --env-file infra/deploy/.env --profile agents ps
curl -fsS "https://your-subdomain.duckdns.org/api/v1/health?deep=1"
```

Create the initial verified administrator account:

```bash
sudo docker compose -f infra/deploy/docker-compose.yml --env-file infra/deploy/.env run --rm api \
  node dist/cli/manage-users.js create --role admin --email admin@yourdomain.com --name "Site Admin" --verified
```

Sign in at `https://your-subdomain.duckdns.org/admin` to verify registered doctors.

---

## 8. Build the Doctor Desktop Panel (`apps/desktop`)

On Windows (`E:\PROJECTS\MIPAAS\apps\desktop`), bundle the desktop installer pointed at your live Oracle Cloud URL:

```powershell
$env:MIPAAS_SERVER_URL = "https://your-subdomain.duckdns.org"
npm install
npm run bundle
```
