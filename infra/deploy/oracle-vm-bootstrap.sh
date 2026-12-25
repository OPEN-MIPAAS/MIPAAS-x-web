#!/usr/bin/env bash
# Bootstrap an Oracle Cloud Always Free (VM.Standard.A1.Flex Ubuntu 24.04 ARM64) host for MIPAAS.
# Installs Docker CE (arm64), 4 GB swap, opens OS iptables 80/443, and generates infra/deploy/.env.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bash "${SCRIPT_DIR}/bootstrap-vm.sh" --open-http-iptables "$@"
