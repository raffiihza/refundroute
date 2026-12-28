// Code shared by the worker, the browser and the tests: exact amount
// conversion and the escrow contract's error catalogue.

export const DECIMALS = 7;
const SCALE = 10n ** BigInt(DECIMALS);

/** "70.5" -> 705000000n. Rejects signs, exponents and excess precision. */
export function toUnits(text) {
  const m = /^(\d+)(?:\.(\d*))?$/.exec(String(text).trim());
  if (!m || (m[2] ?? "").length > DECIMALS) {
    throw new RangeError(`Enter an amount with up to ${DECIMALS} decimals`);
  }
  return BigInt(m[1]) * SCALE + BigInt((m[2] ?? "").padEnd(DECIMALS, "0"));
}

/** 705000000n -> "70.50": at least two decimals, trailing zeros trimmed,
 *  thousands grouped unless `group` is false (for input fields). */
export function fromUnits(units, group = true) {
  const n = BigInt(units);
  const sign = n < 0n ? "-" : "";
  const abs = n < 0n ? -n : n;
  const frac = String(abs % SCALE).padStart(DECIMALS, "0").replace(/0+$/, "").padEnd(2, "0");
  const whole = group ? (abs / SCALE).toLocaleString("en-US") : String(abs / SCALE);
  return `${sign}${whole}.${frac}`;
}

/** Contract error codes (see contracts/escrow/src/lib.rs) with the HTTP
 *  status the API maps them to and the sentence the UI shows. */
export const CONTRACT_ERRORS = {
  1: ["NotFound", 404, "No order with this id exists in the escrow."],
  2: ["AlreadyExists", 409, "An order with this id already exists."],
  3: ["WrongPhase", 422, "The order is not in a state that allows this action."],
  4: ["WrongVersion", 409, "The order changed since you loaded it. Review the new state and approve again."],
  5: ["WrongParameter", 422, "The terms you confirmed do not match the order on-chain."],
  6: ["InvalidAmount", 422, "The amount must be greater than zero."],
  7: ["OverLimit", 422, "The amount is more than is left in escrow for this order."],
  8: ["IntentMismatch", 409, "This refund request id was already used with different terms."],
  9: ["DeadlinePassed", 422, "The deadline for this action has passed."],
  10: ["DeadlineNotReached", 422, "The pay window is still open."],
  11: ["DisputeWindowActive", 422, "The buyer's dispute window is still open."],
  12: ["DisputeDeadlineTooSoon", 422, "The dispute window must end after the pay window."],
  13: ["HoldActive", 422, "The buyer has frozen payout while a dispute is open."],
  14: ["UnsupportedPayer", 422, "Only a Stellar account the buyer controls (G…) can pay into escrow."],
  15: ["Cancelled", 409, "This event was cancelled. Only refunds are available."],
};

/** Finds `Error(Contract, #n)` in RPC/simulation output. */
export function contractError(text) {
  const m = /Error\(Contract, #(\d+)\)/.exec(String(text));
  if (!m) return null;
  const [name, status, message] = CONTRACT_ERRORS[m[1]] ?? [`Error${m[1]}`, 422, "The contract rejected this call."];
  return { code: Number(m[1]), name, status, message };
}
