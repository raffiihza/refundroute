#!/usr/bin/env bash
# Provision a complete RefundRoute deployment on Stellar testnet.
#
#   scripts/setup-testnet.sh            reuse keys and contract when present
#   scripts/setup-testnet.sh --redeploy deploy a fresh escrow contract
#
# Creates (or reuses) three friendbot-funded identities in $STELLAR_CONFIG_HOME
# (default .stellar/, gitignored): rr-issuer, rr-merchant, rr-payer. Issues the
# TUSD7 test asset, wraps it in its Stellar Asset Contract, builds and deploys
# the escrow, then writes app/.dev.vars: public IDs plus the merchant and
# issuer secrets the demo server signs with. Testnet only.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export STELLAR_CONFIG_HOME="${STELLAR_CONFIG_HOME:-$ROOT/.stellar}"
export STELLAR_NETWORK=testnet
VARS="$ROOT/app/.dev.vars"
CODE=TUSD7

say() { printf '\033[1m==> %s\033[0m\n' "$*" >&2; }
addr() { stellar keys address "$1"; }
var() { [ -f "$VARS" ] && sed -n "s/^$1=//p" "$VARS" || true; }

command -v stellar >/dev/null || { echo "stellar CLI not found: https://developers.stellar.org/docs/tools/cli" >&2; exit 1; }
mkdir -p "$STELLAR_CONFIG_HOME"

for name in rr-issuer rr-merchant rr-payer; do
  if stellar keys address "$name" >/dev/null 2>&1; then
    stellar keys fund "$name" >/dev/null 2>&1 || true
  else
    say "creating $name"
    stellar keys generate "$name" --fund >/dev/null
  fi
done
ISSUER=$(addr rr-issuer)
MERCHANT=$(addr rr-merchant)
PAYER=$(addr rr-payer)
ASSET="$CODE:$ISSUER"

say "trustlines for $ASSET"
for name in rr-merchant rr-payer; do
  stellar tx new change-trust --source "$name" --line "$ASSET" >/dev/null
done
say "issuing 10,000 $CODE to rr-payer (CLI demo payer)"
stellar tx new payment --source rr-issuer --destination "$PAYER" --asset "$ASSET" \
  --amount 100000000000 >/dev/null

SAC=$(stellar contract id asset --asset "$ASSET")
if ! stellar contract info interface --id "$SAC" >/dev/null 2>&1; then
  say "deploying Stellar Asset Contract"
  stellar contract asset deploy --asset "$ASSET" --source rr-issuer >/dev/null
fi

CONTRACT=$(var CONTRACT_ID)
if [ "${1:-}" = "--redeploy" ] || [ -z "$CONTRACT" ] || [ "$(var MERCHANT_ADDRESS)" != "$MERCHANT" ]; then
  say "building and deploying escrow"
  (cd "$ROOT/contracts/escrow" && stellar contract build >/dev/null)
  CONTRACT=$(stellar contract deploy --source rr-merchant \
    --wasm "$ROOT/contracts/escrow/target/wasm32v1-none/release/refundroute_escrow.wasm" \
    -- --merchant "$MERCHANT" --sac "$SAC")
fi

umask 077
cat >"$VARS" <<EOF
# Written by scripts/setup-testnet.sh. Testnet only; never commit.
CONTRACT_ID=$CONTRACT
SAC_ID=$SAC
ASSET_CODE=$CODE
ASSET_ISSUER=$ISSUER
MERCHANT_ADDRESS=$MERCHANT
MERCHANT_SECRET=$(stellar keys secret rr-merchant)
ISSUER_SECRET=$(stellar keys secret rr-issuer)
EOF

say "done"
cat <<EOF
  escrow    $CONTRACT
  token     $SAC ($ASSET)
  merchant  $MERCHANT
  payer     $PAYER (CLI demo payer for scripts/e2e.sh)
  config    $VARS
Next: cd app && npm ci && npm run dev
EOF
