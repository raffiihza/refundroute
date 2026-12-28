import assert from "node:assert/strict";
import test from "node:test";
import proof from "../public/proof.json" with { type: "json" };
import { verifyCall } from "../public/verify.js";

test("proof identifies the exact refund call, including its replay target", () => {
  const step = proof.steps[4];
  const call = { ...step, contract: proof.contract, source: proof.merchant };
  verifyCall(proof, step, call);
  for (const change of [{ method: "pay" }, { contract: "other" }, { hash: "other" }, { source: step.payer },
    { args: [step.args[0], "wrong request", ...step.args.slice(2)] }]) {
    assert.throws(() => verifyCall(proof, step, { ...call, ...change }), /invocation/);
  }
  assert.throws(() => verifyCall(proof, { ...step, replayOf: proof.steps[2].hash }, call), /Replay/);
});
