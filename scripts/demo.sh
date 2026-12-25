#!/usr/bin/env bash
# One command from a fresh clone to the running demo at http://localhost:8787.
# First run provisions testnet (keys, token, escrow) via setup-testnet.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$ROOT/app/.dev.vars" ] || "$ROOT/scripts/setup-testnet.sh"
cd "$ROOT/app"
[ -d node_modules ] || npm ci
exec npm run dev
