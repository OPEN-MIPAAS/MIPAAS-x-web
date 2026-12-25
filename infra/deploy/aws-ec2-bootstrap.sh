#!/usr/bin/env bash
# Bootstrap an Ubuntu 24.04 EC2 instance (AWS Free Plan / $200 credits) for MIPAAS.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bash "${SCRIPT_DIR}/bootstrap-vm.sh" "$@"
