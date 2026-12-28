// The proof browser, benchmark and CLI check typed contract invocations and both transfer endpoints.
import { Address, Networks, TransactionBuilder, scValToNative } from "@stellar/stellar-sdk/base";

const types = {
  open: ["scvBytes", "scvAddress", "scvI128", "scvU64", "scvU64"],
  open_ticket: ["scvSymbol", "scvBytes", "scvAddress", "scvI128", "scvU64", "scvU64"],
  pay: ["scvBytes", "scvI128", "scvAddress", "scvU64"],
  refund: ["scvBytes", "scvBytes", "scvI128", "scvU32"],
  cancel: ["scvSymbol", "scvU32"],
};
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

export function invocation(envelope) {
  const tx = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
  const [operation] = tx.operations;
  const call = operation?.type === "invokeHostFunction" && operation.func.invokeContract;
  if (tx.operations.length !== 1 || !call || operation.source) throw new Error("Expected one contract invocation");
  const method = String(call.functionName);
  if (JSON.stringify(types[method]) !== JSON.stringify(call.args.map(arg => arg.type))) throw new Error("Unexpected invocation signature");
  const args = call.args.map(arg => {
    const value = scValToNative(arg);
    if (value instanceof Uint8Array) return hex(value);
    return typeof value === "bigint" ? String(value) : value;
  });
  return { hash: hex(tx.hash()), source: tx.source, contract: Address.fromScAddress(call.contractAddress).toString(), method, args };
}

export function verifyCall(proof, step, call) {
  if (call.hash !== step.hash || call.source !== (step.method === "pay" ? step.payer : proof.merchant) ||
      call.contract !== proof.contract || call.method !== step.method || JSON.stringify(call.args) !== JSON.stringify(step.args)) {
    throw new Error("Contract invocation differs");
  }
  if (step.method === "refund" && step.delta === 0) {
    const original = proof.steps.find(row => row.hash === step.replayOf);
    if (original?.method !== "refund" || original.delta <= 0 || original.payer !== step.payer || original.ledger >= step.ledger ||
        JSON.stringify(original.args) !== JSON.stringify(call.args)) throw new Error("Replay differs from the original refund");
  }
}

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`Horizon ${response.status}`);
  return response.json();
}

export async function check(proof, step, capture = false) {
  const url = `https://horizon-testnet.stellar.org/transactions/${step.hash}`;
  const [tx, effects] = await Promise.all([get(url), get(`${url}/effects?limit=200`)]);
  const call = invocation(tx.envelope_xdr);
  if (capture) Object.assign(step, { args: call.args, ledger: tx.ledger, at: tx.created_at, fee: tx.fee_charged });
  if (!tx.successful || tx.hash !== step.hash || tx.ledger !== step.ledger || tx.fee_charged !== step.fee || tx.created_at !== step.at) throw new Error("Ledger details differ");
  verifyCall(proof, step, call);
  if (step.method === "refund" && step.delta === 0) await check(proof, proof.steps.find(row => row.hash === step.replayOf));
  const records = effects._embedded.records;
  if (step.delta === 0) {
    if (records.length) throw new Error("Unexpected ledger effects");
    return;
  }
  const credit = step.delta > 0;
  const account = records.find(record => record.type === (credit ? "account_credited" : "account_debited"));
  const contract = records.find(record => record.type === (credit ? "contract_debited" : "contract_credited"));
  if (records.length !== 2 || account?.account !== step.payer || contract?.contract !== proof.contract ||
      records.some(record => record.asset_code !== proof.asset || record.asset_issuer !== proof.issuer || record.amount !== Math.abs(step.delta).toFixed(7))) {
    throw new Error("Transfer differs from the recorded receipt");
  }
}
