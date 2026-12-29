// Escrow adapter for the worker: reads contract state, prepares calls for the
// buyer's wallet to sign, signs merchant calls with the demo merchant key,
// and submits/tracks transactions over Stellar RPC. eventPage reads a stable
// index. readiness checks the deployment. simulate retries a busy preflight
// queue before submission. withSigner queues each shared signer
// within a Worker isolate; separate isolates still contend on Stellar sequences.

import { Api, Server, assembleTransaction } from "@stellar/stellar-sdk/rpc";
import { Spec } from "@stellar/stellar-sdk/contract";
import {
  Account, Address, Asset, BASE_FEE, Contract, Keypair, Networks, Operation, StrKey,
  TransactionBuilder, nativeToScVal, scValToNative, xdr,
} from "@stellar/stellar-sdk/base";
import { contractError, fromUnits, toUnits } from "./shared.js";

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    Object.assign(this, { status, code, extra });
  }
}

/** Methods a buyer-signed transaction may call; anything else is refused. */
const BUYER_METHODS = new Set(["pay", "flag", "clear_hold"]);
const TX_TIMEOUT = 300; // seconds the buyer has to review and sign
const FAUCET_AMOUNT = "1000";
const FAUCET_BELOW = toUnits("100");
const MERCHANT_RETRY = new Set(["TryAgainLater", "txBadSeq"]);
const MERCHANT_ATTEMPTS = 5;
const LEDGER_MS = 3000;
const queues = new Map();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function simulate(rpc, transaction, wait = delay) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rpc.simulateTransaction(transaction);
    } catch (error) {
      if (error.code !== -32004 || !/preflight queue full/i.test(error.message) || attempt >= 3) throw error;
      await wait(500 * 2 ** attempt + Math.random() * 250);
    }
  }
}

export async function withSigner(address, action) {
  const queue = queues.get(address) ?? [];
  const ticket = { expires: Date.now() + 45000 };
  if (queue.length >= 8) throw new HttpError(503, "QueueFull", "Signer busy. Retry in a moment.");
  queues.set(address, queue);
  queue.push(ticket);
  try {
    while (queue[0] !== ticket) {
      if (Date.now() >= ticket.expires) throw new HttpError(503, "QueueTimeout", "Signer busy. Retry in a moment.");
      if (queue[0]?.expires < Date.now()) queue.shift();
      else await delay(150);
    }
    if (Date.now() >= ticket.expires) throw new HttpError(503, "QueueTimeout", "Signer busy. Retry in a moment.");
    for (let attempt = 1; ; attempt++) {
      ticket.expires = Date.now() + 60000;
      try {
        return await action();
      } catch (error) {
        if (!MERCHANT_RETRY.has(error.code) || attempt === MERCHANT_ATTEMPTS) throw error;
        await delay(LEDGER_MS + Math.random() * 1000);
      }
    }
  } finally {
    const index = queue.indexOf(ticket);
    if (index >= 0) queue.splice(index, 1);
    if (!queue.length) queues.delete(address);
  }
}

const hexBytes = (hex) => Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));
const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** Converts SDK natives to JSON-safe values: bigint -> string, bytes -> hex,
 *  unit enum variants (["Paid"]) -> "Paid". */
export function plain(v) {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return toHex(v);
  if (Array.isArray(v)) return v.length === 1 && typeof v[0] === "string" ? v[0] : v.map(plain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

const arg = {
  bytes: (hex) => nativeToScVal(hexBytes(hex), { type: "bytes" }),
  address: (a) => new Address(a).toScVal(),
  i128: (n) => nativeToScVal(BigInt(n), { type: "i128" }),
  u64: (n) => nativeToScVal(BigInt(n), { type: "u64" }),
  u32: (n) => nativeToScVal(Number(n), { type: "u32" }),
  symbol: (name) => xdr.ScVal.scvSymbol(name),
};

export function validateDeployment(methods, config, merchant, sac) {
  const missing = ["get_config", "open_ticket", "event_page", "cancel", "refund"].filter(name => !methods.includes(name));
  if (missing.length) throw new HttpError(503, "OldContract", `Escrow lacks ${missing.join(", ")}. Run scripts/setup-testnet.sh --redeploy and update the deployment settings.`);
  if (config?.merchant !== merchant || config?.sac !== sac) {
    throw new HttpError(503, "Mismatch", "The contract merchant or token does not match this deployment. Check the merchant key, SAC and issuer.");
  }
}

export function escrow(env) {
  for (const k of ["CONTRACT_ID", "SAC_ID", "ASSET_CODE", "ASSET_ISSUER", "MERCHANT_SECRET"]) {
    if (!env[k]) throw new HttpError(503, "NotConfigured", `Server is missing ${k}. Run scripts/setup-testnet.sh.`);
  }
  const passphrase = env.NETWORK_PASSPHRASE || Networks.TESTNET;
  if (passphrase !== Networks.TESTNET) throw new HttpError(503, "TestnetOnly", "This app only supports testnet.");
  const rpc = new Server(env.RPC_URL || "https://soroban-testnet.stellar.org");
  const contract = new Contract(env.CONTRACT_ID);
  const asset = new Asset(env.ASSET_CODE, env.ASSET_ISSUER);
  const merchant = Keypair.fromSecret(env.MERCHANT_SECRET);

  /** Builds and simulates `method`; contract rejections become HttpErrors.
   *  Read-only calls skip the account lookup: simulation ignores sequence. */
  async function prepare(source, method, args, { readOnly = false } = {}) {
    const account = readOnly ? new Account(source, "0") : await rpc.getAccount(source);
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(contract.call(method, ...args))
      .setTimeout(TX_TIMEOUT)
      .build();
    const sim = await simulate(rpc, tx);
    if (Api.isSimulationError(sim)) throw rejection(sim.error);
    return { tx: assembleTransaction(tx, sim).build(), result: sim.result?.retval };
  }

  function rejection(text) {
    const e = contractError(text);
    if (!e) return new HttpError(502, "SimulationFailed", String(text).split("\n")[0]);
    return new HttpError(e.status, e.name, e.message, { rejected: true });
  }

  async function read(method, args) {
    const { result } = await prepare(merchant.publicKey(), method, args, { readOnly: true });
    return result ? scValToNative(result) : undefined;
  }

  async function send(tx) {
    const r = await rpc.sendTransaction(tx);
    if (r.status === "PENDING" || r.status === "DUPLICATE") return r.hash;
    if (r.status === "TRY_AGAIN_LATER") throw new HttpError(503, "TryAgainLater", "The network is busy. Try again in a few seconds.");
    const code = r.errorResult?.result?.type ?? "txFailed";
    throw new HttpError(422, code, `The network refused the transaction (${code}).`);
  }

  async function sendAndWait(tx) {
    const hash = await send(tx);
    const r = await rpc.pollTransaction(hash, { attempts: 30 });
    if (r.status !== Api.GetTransactionStatus.SUCCESS) throw new HttpError(502, "TxFailed", `Transaction ${hash} ${r.status}`);
    return hash;
  }

  /** Signs as the merchant and submits. The network queues one transaction
   *  per account per ledger, so when another merchant call is still pending
   *  (busy queue or stale sequence) it waits about a ledger, re-simulates
   *  and tries again. `settled()` runs before every attempt; when it returns
   *  a value the call already took effect and nothing is sent. */
  async function asMerchant(method, args, settled = async () => null) {
    return withSigner(merchant.publicKey(), async () => {
      const done = await settled();
      if (done) return done;
      const { tx, result } = await prepare(merchant.publicKey(), method, args);
      tx.sign(merchant);
      const hash = await send(tx);
      for (let poll = 0; poll < 6; poll++) {
        await delay(1500);
        const observed = await rpc.getTransaction(hash).catch(() => null);
        if (observed && observed.status !== "NOT_FOUND") break;
      }
      return { hash, result: result && plain(scValToNative(result)) };
    });
  }

  const withRemaining = (id, o) => ({ id, ...o, remaining: String(BigInt(o.paid) - BigInt(o.refunded) - BigInt(o.released)) });

  async function order(id) {
    return withRemaining(id, plain(await read("get_order", [arg.bytes(id)])));
  }

  async function eventPage(event, offset) {
    const page = plain(await read("event_page", [arg.symbol(event), arg.u32(offset)]));
    const orders = page.tickets.map(([id, ticket]) => withRemaining(id, ticket));
    return { event, orders, count: page.count, cancelled: page.cancelled };
  }

  async function assertPayer(id, payer) {
    const o = await order(id);
    if (o.payer !== payer) throw new HttpError(403, "NotPayer", "This order is bound to a different account.");
    return o;
  }

  async function wallet(address) {
    const account = await rpc.getAccountEntry(address).catch(() => null);
    const token = account && (await rpc.getAssetBalance(address, asset, passphrase).catch(() => null))?.balanceEntry;
    return {
      address,
      exists: Boolean(account),
      xlm: account ? String(account.balance) : "0",
      token: token ? token.amount : null,
    };
  }

  return {
    async readiness() {
      const sac = asset.contractId(passphrase);
      if (env.SAC_ID !== sac || (env.ISSUER_SECRET && Keypair.fromSecret(env.ISSUER_SECRET).publicKey() !== asset.issuer)) {
        throw new HttpError(503, "Mismatch", "Check the asset code, SAC and issuer configuration.");
      }
      const wasm = await rpc.getContractWasmByContractId(env.CONTRACT_ID);
      const methods = Spec.fromWasm(wasm).funcs().map(fn => String(fn.name));
      const config = methods.includes("get_config") && await read("get_config", []);
      validateDeployment(methods, config, merchant.publicKey(), sac);
      return { ready: true, contract: env.CONTRACT_ID };
    },
    config: () => ({
      network: "testnet",
      faucetConfigured: Boolean(env.ISSUER_SECRET),
      staffRequired: Boolean(env.STAFF_KEYS),
      passphrase,
      contract: env.CONTRACT_ID,
      sac: env.SAC_ID,
      asset: { code: env.ASSET_CODE, issuer: env.ASSET_ISSUER },
      merchant: merchant.publicKey(),
    }),

    order,
    eventPage,
    cancel: (event, count) => asMerchant("cancel", [arg.symbol(event), arg.u32(count)]),
    wallet,

    /** On-chain history of one order, oldest first, from its `opened_ledger`. */
    async events(id, openedLedger) {
      const order = xdr.ScVal.scvBytes(hexBytes(id)).toXDR("base64");
      const filters = [{ type: "contract", contractIds: [env.CONTRACT_ID], topics: [["*", order]] }];
      const { oldestLedger } = await rpc.getHealth();
      let page = await rpc.getEvents({ startLedger: Math.max(openedLedger, oldestLedger), filters, limit: 100 });
      const events = [...page.events];
      while (page.events.length === 100) {
        page = await rpc.getEvents({ cursor: page.cursor, filters, limit: 100 });
        events.push(...page.events);
      }
      return events.map((e) => ({
        type: scValToNative(e.topic[0]),
        data: plain(scValToNative(e.value)),
        ledger: e.ledger,
        at: e.ledgerClosedAt,
        tx: e.txHash,
      }));
    },

    async open({ event, payer, price, payMinutes, disputeMinutes }) {
      const id = toHex(crypto.getRandomValues(new Uint8Array(32)));
      const payUntil = Math.floor(Date.now() / 1000) + payMinutes * 60;
      const disputeUntil = payUntil + disputeMinutes * 60;
      const { hash } = await asMerchant("open_ticket", [arg.symbol(event),
        arg.bytes(id), arg.address(payer), arg.i128(price), arg.u64(payUntil), arg.u64(disputeUntil),
      ]);
      return { id, hash };
    },

    /** Unsigned `pay` restating the stored terms, for the buyer to verify and sign. */
    async preparePay(id, payer) {
      const o = await assertPayer(id, payer);
      const args = [arg.bytes(id), arg.i128(o.price), arg.address(env.SAC_ID), arg.u64(o.dispute_until)];
      const { tx } = await prepare(payer, "pay", args).catch(async (error) => {
        // `pay` never raises these two itself: they are the token contract's own 10
        // (short balance) and 13 (no trustline), whose numbers overlap the escrow's.
        if (!["DeadlineNotReached", "HoldActive"].includes(error.code)) throw error;
        const { token } = await wallet(payer);
        throw new HttpError(422, "LowBalance", `This wallet needs ${fromUnits(o.price)} ${env.ASSET_CODE} to pay and holds ${fromUnits(token ?? 0)}. Fund it, then try again.`);
      });
      return { xdr: tx.toXDR() };
    },

    async prepareHold(id, payer, { active, version, remaining }) {
      await assertPayer(id, payer);
      const args = active
        ? [arg.bytes(id), arg.u32(version)]
        : [arg.bytes(id), arg.u32(version), arg.i128(remaining)];
      const { tx } = await prepare(payer, active ? "flag" : "clear_hold", args);
      return { xdr: tx.toXDR() };
    },

    /** Refund keyed by the caller's idempotency key. A key that already
     *  executed is answered by the contract's stored receipt and not resent. */
    async refund(id, { amount, version, key }) {
      const request = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${id}:${key}`))));
      const args = [arg.bytes(id), arg.bytes(request), arg.i128(amount), arg.u32(version)];
      const replay = async () => {
        if (!(await read("get_refund", [arg.bytes(id), arg.bytes(request)]))) return null;
        const { result } = await prepare(merchant.publicKey(), "refund", args, { readOnly: true });
        return { replayed: true, receipt: plain(scValToNative(result)) };
      };
      return { request, ...(await asMerchant("refund", args, replay)) };
    },

    release: (id, version) => asMerchant("release", [arg.bytes(id), arg.u32(version)]),
    expire: (id) => asMerchant("expire", [arg.bytes(id)]),

    /** Submits a buyer-signed transaction after checking that it makes a
     *  single buyer call (pay, flag, clear_hold) on this escrow. */
    async submit(envelope) {
      let tx;
      try {
        tx = TransactionBuilder.fromXDR(envelope, passphrase);
      } catch {
        throw new HttpError(400, "BadEnvelope", "Not a transaction for this network.");
      }
      const [op, ...rest] = tx.operations ?? [];
      const allowed = !rest.length && tx.signatures.length > 0 && op?.type === "invokeHostFunction" && isBuyerCall(op.func);
      if (!allowed) throw new HttpError(422, "NotAllowed", "This endpoint only relays buyer escrow calls.");
      return { hash: await send(tx) };
    },

    async status(hash) {
      const r = await rpc.getTransaction(hash);
      const out = { hash, status: r.status, ledger: r.ledger ?? null };
      if (r.status === Api.GetTransactionStatus.SUCCESS && r.returnValue) out.result = plain(scValToNative(r.returnValue));
      if (r.status === Api.GetTransactionStatus.FAILED) {
        out.error = { code: "TxFailed", message: "The transaction failed on-chain; the order is unchanged." };
      }
      return out;
    },

    /** Demo faucet: friendbot XLM, a trustline (signed by the buyer) and
     *  1,000 test tokens from the issuer. Returns `{ sign }` when the buyer
     *  must sign the trustline first. */
    async fund(address, signedTrustline) {
      if (!StrKey.isValidEd25519PublicKey(address)) throw new HttpError(400, "BadAddress", "Not a Stellar account address.");
      let w = await wallet(address);
      if (!w.exists) {
        await rpc.fundAddress(address);
        w = await wallet(address);
      }
      if (w.token === null) {
        if (!signedTrustline) {
          const tx = new TransactionBuilder(await rpc.getAccount(address), { fee: BASE_FEE, networkPassphrase: passphrase })
            .addOperation(Operation.changeTrust({ asset }))
            .setTimeout(TX_TIMEOUT)
            .build();
          return { sign: tx.toXDR() };
        }
        const tx = TransactionBuilder.fromXDR(signedTrustline, passphrase);
        const op = tx.operations[0];
        if (tx.source !== address || tx.operations.length !== 1 || op.type !== "changeTrust" || !op.line.equals(asset)) {
          throw new HttpError(422, "NotAllowed", "Expected a trustline for the demo asset.");
        }
        await sendAndWait(tx);
        w = await wallet(address);
      }
      if (BigInt(w.token ?? 0) < FAUCET_BELOW) {
        if (!env.ISSUER_SECRET) throw new HttpError(503, "NotConfigured", "Server is missing ISSUER_SECRET.");
        const issuer = Keypair.fromSecret(env.ISSUER_SECRET);
        w = await withSigner(issuer.publicKey(), async () => {
          const current = await wallet(address);
          if (current.token === null) throw new HttpError(503, "NotReady", "Trustline is not visible yet. Retry funding.");
          if (BigInt(current.token) >= FAUCET_BELOW) return current;
          const tx = new TransactionBuilder(await rpc.getAccount(issuer.publicKey()), { fee: BASE_FEE, networkPassphrase: passphrase })
            .addOperation(Operation.payment({ destination: address, asset, amount: FAUCET_AMOUNT }))
            .setTimeout(60)
            .build();
          tx.sign(issuer);
          await sendAndWait(tx);
          return wallet(address);
        });
      }
      return { wallet: w };
    },
  };

  function isBuyerCall(func) {
    const call = func.invokeContract;
    return Boolean(call)
      && Address.fromScAddress(call.contractAddress).toString() === env.CONTRACT_ID
      && BUYER_METHODS.has(String(call.functionName));
  }
}
