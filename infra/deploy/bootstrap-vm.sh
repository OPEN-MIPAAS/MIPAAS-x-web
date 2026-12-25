#!/usr/bin/env bash
# Shared Ubuntu 24.04 bootstrap for MIPAAS single-host Docker deployments (EC2, Oracle Cloud, etc.).
# Usage:
#   sudo ./infra/deploy/bootstrap-vm.sh [--open-http-iptables] <domain>
set -euo pipefail

OPEN_HTTP_IPTABLES="${OPEN_HTTP_IPTABLES:-0}"
DOMAIN="health.example.org"
for arg in "$@"; do
  case "${arg}" in
    --open-http-iptables) OPEN_HTTP_IPTABLES=1 ;;
    -*) echo "Unknown option: ${arg}" >&2; exit 2 ;;
    *) DOMAIN="${arg}" ;;
  esac
done

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${REPO_DIR}/infra/deploy/.env"
ML_DIR="${REPO_DIR}/ml"

echo "[1/5] Installing Docker Engine & Compose plugin..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg openssl python3
install -m 0755 -d /etc/apt/keyrings
if [ ! -f /etc/apt/keyrings/docker.asc ]; then
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
fi
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update -qq
apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker

echo "[2/5] Configuring 4 GB swap (safety margin for PyTorch CheXpert weights)..."
if [ ! -f /swapfile ]; then
  fallocate -l 4G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

if [ "${OPEN_HTTP_IPTABLES}" = "1" ]; then
  echo "[3/5] Opening OS iptables TCP ports 80 and 443 and persisting rules..."
  for port in 80 443; do
    if ! iptables -S INPUT | grep -qE -- "--dport ${port} .*ACCEPT"; then
      iptables -I INPUT 1 -m state --state NEW -p tcp --dport "${port}" -j ACCEPT
    fi
  done
  echo "iptables-persistent iptables-persistent/autosave_v4 boolean true" | debconf-set-selections
  echo "iptables-persistent iptables-persistent/autosave_v6 boolean true" | debconf-set-selections
  apt-get install -y -qq iptables-persistent
  netfilter-persistent save
else
  echo "[3/5] Skipping OS iptables changes (not requested)."
fi

echo "[4/5] Ensuring ML checkpoint directory exists at ${ML_DIR}..."
mkdir -p "${ML_DIR}"

echo "[5/5] Generating ${ENV_FILE} (if not already present)..."
if [ ! -f "${ENV_FILE}" ]; then
  SECRET_KEY="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')"
  MFA_KEY="$(python3 -c 'import base64, os; print(base64.urlsafe_b64encode(os.urandom(32)).decode())')"
  PG_PASS="$(openssl rand -hex 24)"
  INF_KEY="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')"
  AGT_KEY="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')"

  cat > "${ENV_FILE}" <<EOF
MIPAAS_DOMAIN=${DOMAIN}
SECRET_KEY=${SECRET_KEY}
MFA_ENCRYPTION_KEY=${MFA_KEY}
POSTGRES_PASSWORD=${PG_PASS}
INFERENCE_SERVICE_KEY=${INF_KEY}

MAIL_FROM=MIPAAS <no-reply@${DOMAIN}>
SMTP_HOST=
SMTP_PORT=587
SMTP_USER=
SMTP_PASSWORD=

PHONE_BACKEND=off
MIPAAS_ML_HOST_DIR=${ML_DIR}
INFERENCE_WORKERS=1
WORKER_CONCURRENCY_IMAGING=1

AGENTS_URL=http://agents:8100
AGENTS_SERVICE_KEY=${AGT_KEY}
AGENTS_WORKERS=1
AGENT_LLM_PROVIDER=groq
CHAT_PROVIDER=groq
GROQ_API_KEY=
SARVAM_API_KEY=
AGENTS_LLM_NOTICE=Groq Inc. (United States)
EOF
  chmod 600 "${ENV_FILE}"
  echo "Created ${ENV_FILE} — edit SMTP_* and API keys before launching."
else
  echo "${ENV_FILE} already exists; keeping existing values."
fi

cat <<NEXT

Bootstrap complete. Next steps:
  1. Upload ml/chexpert_ensemble.pth to ${ML_DIR}/chexpert_ensemble.pth
  2. Edit ${ENV_FILE} and fill SMTP_HOST, SMTP_USER, SMTP_PASSWORD (and GROQ_API_KEY / SARVAM_API_KEY if using agents/chat).
  3. Point DNS A-record for ${DOMAIN} to this host's public IP.
  4. Bootstrap Let's Encrypt TLS:
       cd ${REPO_DIR}
       sudo sh infra/deploy/nginx/init-letsencrypt.sh admin@${DOMAIN}
  5. Start the full stack:
       sudo docker compose -f infra/deploy/docker-compose.yml --env-file infra/deploy/.env --profile agents up -d --build
  6. Create the initial admin account:
       sudo docker compose -f infra/deploy/docker-compose.yml --env-file infra/deploy/.env run --rm api node dist/cli/manage-users.js create --role admin --email admin@${DOMAIN} --name "Site Admin" --verified
NEXT
