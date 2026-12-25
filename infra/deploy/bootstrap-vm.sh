#!/usr/bin/env bash
# Shared Linux bootstrap for MIPAAS single-host Docker deployments (Oracle Linux 8/9, Ubuntu 24.04).
# Usage:
#   sudo ./infra/deploy/bootstrap-vm.sh [--open-http-iptables] <domain>
set -euo pipefail

OPEN_HTTP_FIREWALL="${OPEN_HTTP_IPTABLES:-0}"
DOMAIN="health.example.org"
for arg in "$@"; do
  case "${arg}" in
    --open-http-iptables|--open-http-firewall) OPEN_HTTP_FIREWALL=1 ;;
    -*) echo "Unknown option: ${arg}" >&2; exit 2 ;;
    *) DOMAIN="${arg}" ;;
  esac
done

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${REPO_DIR}/infra/deploy/.env"
ML_DIR="${REPO_DIR}/ml"

# shellcheck source=/dev/null
. /etc/os-release
OS_ID="${ID:-unknown}"
OS_FAMILY="debian"
case "${OS_ID} ${ID_LIKE:-}" in
  *ol*|*rhel*|*centos*|*rocky*|*almalinux*|*fedora*) OS_FAMILY="rhel" ;;
esac

install_docker_debian() {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg openssl python3
  install -m 0755 -d /etc/apt/keyrings
  if [ ! -f /etc/apt/keyrings/docker.asc ]; then
    curl -fsSL "https://download.docker.com/linux/${OS_ID}/gpg" -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
  fi
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${OS_ID} ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
}

install_docker_rhel() {
  dnf remove -y podman buildah runc docker docker-client docker-client-latest \
    docker-common docker-latest docker-latest-logrotate docker-logrotate docker-engine || true
  dnf install -y -q dnf-plugins-core ca-certificates curl openssl python3 git policycoreutils-python-utils
  dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo
  dnf install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
}

setup_swap() {
  if [ -f /swapfile ]; then
    return 0
  fi
  local root_fs
  root_fs="$(df -T / | awk 'NR==2 {print $2}')"
  if [ "${root_fs}" = "xfs" ]; then
    dd if=/dev/zero of=/swapfile bs=1M count=4096 status=none
  else
    fallocate -l 4G /swapfile
  fi
  chmod 600 /swapfile
  if command -v semanage >/dev/null 2>&1 && command -v getenforce >/dev/null 2>&1 && [ "$(getenforce)" != "Disabled" ]; then
    semanage fcontext -a -t swap_t '/swapfile' 2>/dev/null || true
    restorecon /swapfile || true
  fi
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
}

open_http_firewall() {
  if [ "${OPEN_HTTP_FIREWALL}" != "1" ]; then
    echo "[3/5] Skipping OS firewall changes (not requested)."
    return 0
  fi
  if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
    echo "[3/5] Opening firewalld TCP ports 80 and 443..."
    firewall-cmd --zone=public --permanent --add-port=80/tcp
    firewall-cmd --zone=public --permanent --add-port=443/tcp
    firewall-cmd --reload
    return 0
  fi
  if [ "${OS_FAMILY}" = "debian" ]; then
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
    return 0
  fi
  echo "[3/5] firewalld is inactive; open ports 80 and 443 in your OS firewall manually."
}

label_selinux_mounts() {
  mkdir -p "${ML_DIR}"
  if command -v getenforce >/dev/null 2>&1 && [ "$(getenforce)" != "Disabled" ]; then
    if command -v semanage >/dev/null 2>&1; then
      semanage fcontext -a -t container_file_t "${ML_DIR}(/.*)?" 2>/dev/null || true
      semanage fcontext -a -t container_file_t "${REPO_DIR}/infra/deploy/nginx/templates(/.*)?" 2>/dev/null || true
      restorecon -R "${ML_DIR}" "${REPO_DIR}/infra/deploy/nginx/templates" || true
    elif command -v chcon >/dev/null 2>&1; then
      chcon -Rt container_file_t "${ML_DIR}" "${REPO_DIR}/infra/deploy/nginx/templates" || true
    fi
  fi
}

echo "[1/5] Installing Docker Engine & Compose plugin (${OS_ID})..."
if [ "${OS_FAMILY}" = "rhel" ]; then
  install_docker_rhel
else
  install_docker_debian
fi
systemctl enable --now docker

echo "[2/5] Configuring 4 GB swap (safety margin for PyTorch CheXpert weights)..."
setup_swap

open_http_firewall

echo "[4/5] Ensuring ML checkpoint directory & SELinux contexts..."
label_selinux_mounts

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
     (If SELinux is enforcing, re-run: sudo restorecon -R ${ML_DIR})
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
