#!/usr/bin/env bash
# Usage: bash deploy/cluster/node.sh check|install|status|upgrade|rollback|unit-user|unit-system /path/to/n1
set -euo pipefail
umask 077
exec python3 -IB "$(cd -- "$(dirname -- "$0")" && pwd)/node-manager.py" "$@"
