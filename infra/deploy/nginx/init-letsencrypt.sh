#!/bin/sh
# One-time TLS bootstrap for a new host (run from the repository root after filling infra/deploy/.env).
#
#   sh infra/deploy/nginx/init-letsencrypt.sh admin@example.org
#
# nginx cannot start its HTTPS server without a certificate, and Let's Encrypt cannot issue one
# without nginx answering the HTTP-01 challenge. So: start nginx with a throw-away self-signed
# certificate, ask certbot for the real one over webroot, then reload nginx. The `certbot` service
# renews from then on, and `edge` reloads itself every six hours to pick renewals up.
set -eu

EMAIL="${1:?usage: init-letsencrypt.sh <contact e-mail>}"
COMPOSE="docker compose -f infra/deploy/docker-compose.yml --env-file infra/deploy/.env"
DOMAIN="$(grep -E '^MIPAAS_DOMAIN=' infra/deploy/.env | cut -d= -f2-)"
LIVE="/etc/letsencrypt/live/${DOMAIN}"

echo "Temporary certificate for ${DOMAIN}"
$COMPOSE run --rm --entrypoint sh certbot -c \
  "mkdir -p '${LIVE}' && openssl req -x509 -nodes -newkey rsa:2048 -days 1 -subj '/CN=localhost' \
   -keyout '${LIVE}/privkey.pem' -out '${LIVE}/fullchain.pem'"

echo "Starting nginx"
$COMPOSE up -d edge

echo "Requesting the Let's Encrypt certificate"
$COMPOSE run --rm --entrypoint sh certbot -c \
  "rm -rf '${LIVE}' '/etc/letsencrypt/archive/${DOMAIN}' '/etc/letsencrypt/renewal/${DOMAIN}.conf'"
$COMPOSE run --rm certbot certonly --webroot -w /var/www/certbot \
  -d "${DOMAIN}" --email "${EMAIL}" --agree-tos --no-eff-email --rsa-key-size 4096

$COMPOSE exec edge nginx -s reload
echo "Done: https://${DOMAIN}"
