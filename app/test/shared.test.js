import assert from "node:assert/strict";
import test from "node:test";
import { contractError, fromUnits, toUnits } from "../src/shared.js";

test("toUnits converts decimal text exactly", () => {
  assert.equal(toUnits("100"), 1_000_000_000n);
  assert.equal(toUnits("70.5"), 705_000_000n);
  assert.equal(toUnits("0.0000001"), 1n);
  assert.equal(toUnits(" 30. "), 300_000_000n);
  assert.equal(toUnits("17014118346046923173168730371588.4105727"), 2n ** 127n - 1n);
});

test("toUnits rejects anything that is not a plain amount", () => {
  for (const bad of ["", "-1", "1e3", "1.00000001", "abc", "1,000", ".5"]) {
    assert.throws(() => toUnits(bad), RangeError, bad);
  }
});

test("fromUnits formats with grouping and at least two decimals", () => {
  assert.equal(fromUnits(1_000_000_000n), "100.00");
  assert.equal(fromUnits("705000000"), "70.50");
  assert.equal(fromUnits(1n), "0.0000001");
  assert.equal(fromUnits(10_000_000_000_000n), "1,000,000.00");
  assert.equal(fromUnits(10_000_000_000_000n, false), "1000000.00");
  assert.equal(fromUnits(-5_000_000n), "-0.50");
});

test("fromUnits and toUnits round-trip", () => {
  for (const n of [0n, 1n, 99n, 123_456_789n, 2n ** 100n]) assert.equal(toUnits(fromUnits(n, false)), n);
});

test("contractError maps codes to names and HTTP statuses", () => {
  const e = contractError("HostError: Error(Contract, #7)\nmore");
  assert.deepEqual([e.code, e.name, e.status], [7, "OverLimit", 422]);
  assert.equal(contractError("Error(Contract, #4)").status, 409);
  assert.equal(contractError("Error(Contract, #99)").name, "Error99");
  assert.equal(contractError("Error(Auth, InvalidAction)"), null);
});
