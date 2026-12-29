// Browser test wallet or connected extension. Before signing,
// it decodes the transaction and refuses unless it makes exactly the call the
// UI showed the buyer (contract, method, arguments, source account).

import { Address, Keypair, Networks, TransactionBuilder, scValToNative } from "@stellar/stellar-sdk/base";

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

export async function connect() {
  // CommonJS package: a dynamic import exposes its API only as `default`.
  const { default: extension } = await import("@stellar/varial-sdk");
  // requestAccess never settles without the extension; isConnected times out.
  if (!(await extension.isConnected()).isConnected) throw new Error("Install the Varial or Freighter extension, then reload this page.");
  const { address, error } = await extension.requestAccess();
  if (error || !address) throw new Error(error?.message || "Unlock Varial / Freighter and allow access.");
  return { publicKey: () => address, async signEnvelope(envelope, networkPassphrase) {
    const network = await extension.getNetwork();
    if (networkPassphrase !== Networks.TESTNET || network.networkPassphrase !== networkPassphrase) throw new Error("Switch the extension to Stellar testnet.");
    const signed = await extension.signTransaction(envelope, { address, networkPassphrase });
    if (signed.error || signed.signerAddress !== address) throw new Error(signed.error?.message || "Check your connected account.");
    return signed.signedTxXdr;
  }};
}

export function signSetup(kp, envelope, passphrase, asset) {
  const tx = TransactionBuilder.fromXDR(envelope, passphrase);
  const [operation] = tx.operations;
  if (tx.source !== kp.publicKey() || tx.operations.length !== 1 || operation.type !== "changeTrust" || operation.source ||
      operation.line.code !== asset.code || operation.line.issuer !== asset.issuer) throw new Error("Unexpected trustline transaction");
  if (kp.signEnvelope) return kp.signEnvelope(envelope, passphrase);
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
  if (kp.signEnvelope) return kp.signEnvelope(envelope, passphrase);
  tx.sign(kp);
  return tx.toXDR();
}

/** Maximum network fee of an envelope, in stroops. */
export const maxFee = (envelope, passphrase) => TransactionBuilder.fromXDR(envelope, passphrase).fee;

function normalize(v) {
  if (v instanceof Uint8Array) return Array.from(v, (b) => b.toString(16).padStart(2, "0")).join("");
  return String(v);
}
