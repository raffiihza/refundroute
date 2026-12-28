#!/usr/bin/env bash
# Check a clean local build against the published testnet deployment and its receipts.
set -euo pipefail
cd "$(dirname "$0")/../contracts/escrow"
proof=../../app/public/proof.json
stellar contract build
stellar contract fetch --network testnet --id "$(jq -r .contract "$proof")" --out-file target/testnet.wasm
cmp target/testnet.wasm target/wasm32v1-none/release/refundroute_escrow.wasm
echo "$(jq -r .wasm "$proof")  target/testnet.wasm" | sha256sum -c -
node --input-type=module -e 'import {check} from "../../app/public/verify.js"; import fs from "node:fs"; const proof=JSON.parse(fs.readFileSync(process.argv[1])); for (const step of proof.steps) {await check(proof, step);console.log(step.hash, step.title)}' "$proof"
node ../../app/measure.mjs ../../app/public/benchmark.json
