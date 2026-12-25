// Browser test wallet: a testnet keypair kept in localStorage. Before signing,
// it decodes the transaction and refuses unless it makes exactly the call the
// UI showed the buyer (contract, method, arguments, source account).

import { Address, Keypair, TransactionBuilder, scValToNative } from "@stellar/stellar-sdk/base";

const KEY = "rr.wallet";

export function load() {
  const secret = localStorage.getItem(KEY);
  return secret ? Keypair.fromSecret(secret) : null;
}

export function create() {
  const kp = Keypair.random();
  localStorage.setItem(KEY, kp.secret());
  return kp;
}

export function forget() {
  localStorage.removeItem(KEY);
}

/** Signs a trustline/faucet transaction from our own server without call checks. */
export function signSetup(kp, envelope, passphrase) {
  const tx = TransactionBuilder.fromXDR(envelope, passphrase);
  if (tx.source !== kp.publicKey()) throw new Error("Transaction is not for this wallet");
  tx.sign(kp);
  return tx.toXDR();
}

/**
 * Signs `envelope` only if it is a single call `contract.method(...args)`
 * from this wallet. `args` are the values the buyer saw, compared after
 * decoding (bigint/number/string/hex bytes).
 * Returns the signed envelope.
 */
export function signCall(kp, envelope, passphrase, { contract, method, args }) {
  const tx = TransactionBuilder.fromXDR(envelope, passphrase);
  const [op, ...rest] = tx.operations;
  const call = op?.type === "invokeHostFunction" ? op.func.invokeContract : null;
  const problems = [];
  if (rest.length || !call) problems.push("not a single contract call");
  else {
    if (tx.source !== kp.publicKey()) problems.push("source account");
    if (Address.fromScAddress(call.contractAddress).toString() !== contract) problems.push("contract");
    if (String(call.functionName) !== method) problems.push("method");
    const got = call.args.map((a) => normalize(scValToNative(a)));
    const want = args.map(normalize);
    if (got.length !== want.length || got.some((v, i) => v !== want[i])) problems.push("arguments");
  }
  if (problems.length) throw new Error(`Refused to sign: transaction differs from what was shown (${problems.join(", ")})`);
  tx.sign(kp);
  return tx.toXDR();
}

/** Maximum network fee of an envelope, in stroops. */
export const maxFee = (envelope, passphrase) => TransactionBuilder.fromXDR(envelope, passphrase).fee;

function normalize(v) {
  if (v instanceof Uint8Array) return Array.from(v, (b) => b.toString(16).padStart(2, "0")).join("");
  return String(v);
}
