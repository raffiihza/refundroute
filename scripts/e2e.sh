#!/usr/bin/env bash
# Run the RefundRoute test plan (RR01-RR10) against the testnet deployment in
# app/.dev.vars and record every result. Exits non-zero if any step does not
# behave as expected. Takes about four minutes (one dispute window).
#
#   scripts/setup-testnet.sh && scripts/e2e.sh
#
# Output: evidence/testnet/e2e-<UTC>.md (results with tx links) and .log (raw CLI output).
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export STELLAR_CONFIG_HOME="${STELLAR_CONFIG_HOME:-$ROOT/.stellar}"
export STELLAR_NETWORK=testnet
# shellcheck disable=SC1091
set -a; . "$ROOT/app/.dev.vars"; set +a
ERRORS=(_ NotFound AlreadyExists WrongPhase WrongVersion WrongParameter InvalidAmount OverLimit
  IntentMismatch DeadlinePassed DeadlineNotReached DisputeWindowActive DisputeDeadlineTooSoon
  HoldActive UnsupportedPayer)

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT="$ROOT/evidence/testnet/e2e-$STAMP"
mkdir -p "$(dirname "$OUT")"
PAYER=$(stellar keys address rr-payer)
FAILED=0

{
  echo "# RefundRoute testnet run $STAMP"
  echo
  echo "- Escrow: [\`$CONTRACT_ID\`](https://stellar.expert/explorer/testnet/contract/$CONTRACT_ID)"
  echo "- Token: \`$SAC_ID\` ($ASSET_CODE:$ASSET_ISSUER)"
  echo "- Merchant: \`$MERCHANT_ADDRESS\` · Payer: \`$PAYER\`"
  echo "- Source: https://github.com/$(git -C "$ROOT" remote get-url origin | cut -d/ -f4-5 | sed 's/\.git$//')/commit/$(git -C "$ROOT" rev-parse HEAD)"
  echo "- WASM SHA-256: \`$(sha256sum "$ROOT/contracts/escrow/target/wasm32v1-none/release/refundroute_escrow.wasm" | cut -d' ' -f1)\`"
  echo
  echo "Rejections are simulation results: the contract refused, so nothing was submitted."
  echo
  echo "| Test | Step | Expected | Result | Transaction |"
  echo "|---|---|---|---|---|"
} >"$OUT.md"

# step TEST "description" EXPECT signer fn args...   (EXPECT: ok | <ErrorName>)
step() {
  local test=$1 desc=$2 expect=$3 signer=$4 out code result tx
  shift 4
  out=$(stellar contract invoke --id "$CONTRACT_ID" --source "$signer" "${SEND[@]}" -- "$@" 2>&1)
  local status=$?
  printf '### %s %s\n%s\n\n' "$test" "$desc" "$out" >>"$OUT.log"
  tx=$(grep -oE 'tx/[0-9a-f]{64}' <<<"$out" | tail -1 | cut -c4-)
  code=$(grep -oE 'Error\(Contract, #[0-9]+\)' <<<"$out" | head -1 | grep -oE '[0-9]+')
  if [ "$status" -eq 0 ]; then result=ok; else result=${ERRORS[${code:-0}]:-failed}; fi
  local mark="✅"
  [ "$result" = "$expect" ] || { mark="❌"; FAILED=1; }
  printf '%s %-5s %-58s %s\n' "$mark" "$test" "$desc" "$result" >&2
  printf '| %s | %s | %s | %s %s | %s |\n' "$test" "$desc" "$expect" "$mark" "$result" \
    "${tx:+[\`${tx:0:12}…\`](https://stellar.expert/explorer/testnet/tx/$tx)}" >>"$OUT.md"
  LAST=$out
}
SEND=()
id() { printf '%s' "$1" | sha256sum | cut -c1-64; }
now() { date +%s; }

# RR01-RR05: 100 paid, 70 refunded, 50 rejected, 30 refunded.
O=$(id "o7-$STAMP"); T=$(now)
step RR01 "merchant opens O7 for 100.00, bound to the payer" ok rr-merchant \
  open --order "$O" --payer "$PAYER" --price 1000000000 --pay_until $((T + 600)) --dispute_until $((T + 3600))
step RR02 "pay with a different price" WrongParameter rr-payer \
  pay --order "$O" --expected_price 900000000 --expected_sac "$SAC_ID" --expected_dispute_until $((T + 3600))
step RR01 "payer pays 100.00" ok rr-payer \
  pay --order "$O" --expected_price 1000000000 --expected_sac "$SAC_ID" --expected_dispute_until $((T + 3600))
step RR01 "payer pays again" WrongPhase rr-payer \
  pay --order "$O" --expected_price 1000000000 --expected_sac "$SAC_ID" --expected_dispute_until $((T + 3600))
step RR03 "refund R1: 70.00 at v1" ok rr-merchant \
  refund --order "$O" --request "$(id "r1-$STAMP")" --value 700000000 --expected_version 1
step RR04 "reuse R1 with 30.00" IntentMismatch rr-merchant \
  refund --order "$O" --request "$(id "r1-$STAMP")" --value 300000000 --expected_version 1
step RR05 "refund R2 approved against stale v1" WrongVersion rr-merchant \
  refund --order "$O" --request "$(id "r2-$STAMP")" --value 500000000 --expected_version 1
step RR03 "refund R2: 50.00 at v2 (30.00 left)" OverLimit rr-merchant \
  refund --order "$O" --request "$(id "r2-$STAMP")" --value 500000000 --expected_version 2
step RR03 "refund R3: 30.00 at v2" ok rr-merchant \
  refund --order "$O" --request "$(id "r3-$STAMP")" --value 300000000 --expected_version 2
SEND=(--send=yes)
step RR04 "replay R3 unchanged (stored receipt, no transfer)" ok rr-merchant \
  refund --order "$O" --request "$(id "r3-$STAMP")" --value 300000000 --expected_version 2
SEND=()
step RR03 "merchant release before the dispute deadline" DisputeWindowActive rr-merchant \
  release --order "$O" --expected_version 3
step RR03 "final state" ok rr-merchant get_order --order "$O"
echo "Final O7: \`$(tail -1 <<<"$LAST")\`" >>"$OUT.md.tail"

# RR07: hold blocks release, refunds still reach the payer.
H=$(id "hold-$STAMP"); T=$(now); DISPUTE=$((T + 150))
step RR07 "merchant opens H1 for 50.00, dispute window 150s" ok rr-merchant \
  open --order "$H" --payer "$PAYER" --price 500000000 --pay_until $((T + 60)) --dispute_until $DISPUTE
step RR07 "payer pays 50.00" ok rr-payer \
  pay --order "$H" --expected_price 500000000 --expected_sac "$SAC_ID" --expected_dispute_until $DISPUTE
step RR07 "payer places hold" ok rr-payer flag --order "$H" --expected_version 1
step RR07 "refund 10.00 during the hold" ok rr-merchant \
  refund --order "$H" --request "$(id "h1-$STAMP")" --value 100000000 --expected_version 2
echo "waiting for H1's dispute window to close..." >&2
sleep $((DISPUTE - $(now) + 15))
step RR07 "release after the deadline, hold still active" HoldActive rr-merchant \
  release --order "$H" --expected_version 3
step RR07 "payer clears hold, confirming 40.00 remaining" ok rr-payer \
  clear_hold --order "$H" --expected_version 3 --expected_remaining 400000000
step RR07 "merchant releases 40.00" ok rr-merchant release --order "$H" --expected_version 4

# Payer binding and expiry.
step B1 "open with a contract address as payer" UnsupportedPayer rr-merchant \
  open --order "$(id "vault-$STAMP")" --payer "$SAC_ID" --price 1 --pay_until $(($(now) + 600)) --dispute_until $(($(now) + 900))
E=$(id "exp-$STAMP"); T=$(now)
step B5 "merchant opens E1, pay window 20s" ok rr-merchant \
  open --order "$E" --payer "$PAYER" --price 10000000 --pay_until $((T + 20)) --dispute_until $((T + 600))
sleep 30
step B5 "anyone expires E1 after its pay window" ok rr-payer expire --order "$E"
step B5 "payer tries to pay E1" WrongPhase rr-payer \
  pay --order "$E" --expected_price 10000000 --expected_sac "$SAC_ID" --expected_dispute_until $((T + 600))

# RR10: a direct transfer credits no order and shows up as unallocated.
step RR10 "unallocated before" ok rr-payer get_unallocated
BEFORE=$(tail -1 <<<"$LAST" | tr -d '"')
out=$(stellar contract invoke --id "$SAC_ID" --source rr-payer -- \
  transfer --from "$PAYER" --to "$CONTRACT_ID" --amount 10000000 2>&1)
printf '### RR10 direct transfer\n%s\n\n' "$out" >>"$OUT.log"
tx=$(grep -oE 'tx/[0-9a-f]{64}' <<<"$out" | tail -1 | cut -c4-)
printf '| RR10 | payer sends 1.00 straight to the escrow address | ok | ✅ ok | [`%s…`](https://stellar.expert/explorer/testnet/tx/%s) |\n' "${tx:0:12}" "$tx" >>"$OUT.md"
step RR10 "unallocated after" ok rr-payer get_unallocated
AFTER=$(tail -1 <<<"$LAST" | tr -d '"')
if [ $((AFTER - BEFORE)) -ne 10000000 ]; then FAILED=1; fi
echo "Unallocated balance: $BEFORE → $AFTER base units (+1.00 TUSD7 expected)." >>"$OUT.md.tail"

{ echo; cat "$OUT.md.tail"; } >>"$OUT.md" && rm "$OUT.md.tail"
echo "results: $OUT.md" >&2
exit $FAILED
