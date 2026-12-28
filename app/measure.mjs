/** Enrich a public benchmark run with Horizon evidence, or recheck it offline from the merchant keys. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Asset, Networks } from "@stellar/stellar-sdk/base";
import { check, invocation } from "./public/verify.js";
import { fromUnits, toUnits } from "./src/shared.js";

const run = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { steps, buyers, event } = run;
const capture = !run.metrics;
const sac = new Asset(run.asset, run.issuer).contractId(Networks.TESTNET);
if (capture) {
  const tx = await (await fetch(`https://horizon-testnet.stellar.org/transactions/${steps[0].hash}`)).json();
  run.merchant = invocation(tx.envelope_xdr).source;
}
assert.equal(new Set(buyers.map(buyer => buyer.payer)).size, 10);
assert.equal(new Set(buyers.map(buyer => buyer.order)).size, buyers.length);
assert.equal(new Set(steps.map(step => step.hash)).size, steps.length);
const cancellation = steps.findIndex(step => step.method === "cancel");
assert.equal(cancellation, buyers.length * 2 + 1);
assert.equal(steps.length, cancellation + buyers.length + 1);
assert.equal(steps[cancellation + 1].request, run.replayRequest);
for (const [index, step] of steps.entries()) {
  await check(run, step, capture);
  if (index) assert.ok(step.ledger > steps[index - 1].ledger);
  if (step.method === "cancel") {
    assert.deepEqual(step.args, [event, buyers.length]);
    continue;
  }
  const buyer = buyers.find(entry => entry.order === step.order);
  assert.equal(step.payer, buyer.payer);
  const units = String(toUnits(buyer.price));
  if (step.method === "open_ticket") assert.deepEqual(step.args.slice(0, 4), [event, buyer.order, buyer.payer, units]);
  else if (step.method === "pay") assert.deepEqual(step.args, [buyer.order, units, sac, steps[index - 1].args[5]]);
  else {
    assert.equal(step.method, "refund");
    assert.deepEqual(step.args.slice(0, 3), [buyer.order, step.request, String(toUnits(step.delta))]);
  }
}
const refunds = steps.filter(step => step.method === "refund");
const duplicates = refunds.length - new Set(refunds.map(step => step.request)).size;
assert.equal(duplicates, 0);
for (const buyer of buyers) {
  const transfers = steps.filter(step => step.order === buyer.order);
  assert.equal(transfers.filter(step => step.method === "pay").length, 1);
  assert.equal(transfers.reduce((sum, step) => sum + step.delta, 0), 0);
  assert.equal(buyer.remaining, "0");
  assert.equal(buyer.before, buyer.after);
}
const fees = transactions => fromUnits(transactions.reduce((sum, step) => sum + BigInt(step.fee), 0n), false);
const metrics = {
  wallets: buyers.length, transactions: steps.length, duplicates,
  returned: refunds.reduce((sum, step) => sum + step.delta, 0),
  cancellationSeconds: (Date.parse(steps.at(-1).at) - Date.parse(steps[cancellation].at)) / 1000,
  cancellationXLM: fees(steps.slice(cancellation)), totalXLM: fees(steps),
};
if (capture) console.log(JSON.stringify({ ...run, metrics }, null, 2));
else {
  assert.deepEqual(metrics, run.metrics);
  console.log("Verified benchmark:", metrics);
}
