// RefundRoute HTTP API (Cloudflare Worker). Serves the UI from ./public and
// a JSON API under /api. Merchant calls are signed here with the demo
// merchant key; buyer calls are returned unsigned, signed in the browser,
// and relayed through POST /api/transactions.
//
//   GET  /api/config                         network, contract, token, merchant
//   GET  /api/wallets/:address               XLM and token balance
//   POST /api/wallets/:address/fund          testnet faucet {signed?} -> {sign} | {wallet}
//   POST /api/orders                         merchant opens {payer, price, pay_minutes, dispute_minutes}
//                                            (amounts are base-unit strings, 7 decimals)
//   GET  /api/orders                         orders opened in about the last two days, newest first
//   GET  /api/orders/:id                     contract state
//   GET  /api/orders/:id/events              on-chain history
//   POST /api/orders/:id/pay                 buyer tx to sign {payer}
//   POST /api/orders/:id/hold                buyer tx to sign {payer, active, expected_version, expected_remaining}
//   POST /api/orders/:id/refunds             merchant refund {amount, expected_version, idempotency_key}
//   POST /api/orders/:id/release             merchant release {expected_version}
//   POST /api/orders/:id/expire              close an unpaid order after its pay window
//   POST /api/transactions                   relay a buyer-signed tx {xdr}
//   GET  /api/transactions/:hash             PENDING / NOT_FOUND / SUCCESS / FAILED
//
// Errors: {error: {code, message, rejected?}}. `rejected` means the contract
// refused in simulation and nothing was submitted. 202 = submitted, not final.

import { StrKey } from "@stellar/stellar-sdk/base";
import { HttpError, escrow } from "./escrow.js";

const ORDER = "([0-9a-f]{64})";
const ACCOUNT = "(G[A-Z2-7]{55})";

const routes = [
  ["GET", "config", (e) => e.config()],
  ["GET", `wallets/${ACCOUNT}`, (e, [a]) => e.wallet(a)],
  ["POST", `wallets/${ACCOUNT}/fund`, (e, [a], b) => e.fund(a, b.signed)],
  ["POST", "orders", (e, _, b) => accepted(e.open({
    payer: account(b.payer),
    price: units(b.price),
    payMinutes: minutes(b.pay_minutes),
    disputeMinutes: minutes(b.dispute_minutes),
  }))],
  ["GET", "orders", async (e) => ({ orders: await e.recentOrders() })],
  ["GET", `orders/${ORDER}`, (e, [id]) => e.order(id)],
  ["GET", `orders/${ORDER}/events`, async (e, [id]) => e.events(id, (await e.order(id)).opened_ledger)],
  ["POST", `orders/${ORDER}/pay`, (e, [id], b) => e.preparePay(id, account(b.payer))],
  ["POST", `orders/${ORDER}/hold`, (e, [id], b) => e.prepareHold(id, account(b.payer), {
    active: Boolean(b.active),
    version: version(b.expected_version),
    remaining: b.active ? 0n : units(b.expected_remaining),
  })],
  ["POST", `orders/${ORDER}/refunds`, async (e, [id], b) => {
    const r = await e.refund(id, { amount: units(b.amount), version: version(b.expected_version), key: idempotencyKey(b.idempotency_key) });
    return r.replayed ? r : accepted(r);
  }],
  ["POST", `orders/${ORDER}/release`, (e, [id], b) => accepted(e.release(id, version(b.expected_version)))],
  ["POST", `orders/${ORDER}/expire`, (e, [id]) => accepted(e.expire(id))],
  ["POST", "transactions", (e, _, b) => accepted(e.submit(String(b.xdr ?? "")))],
  ["GET", "transactions/([0-9a-f]{64})", (e, [hash]) => e.status(hash)],
].map(([method, path, handler]) => [method, new RegExp(`^/api/${path}$`), handler]);

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      const route = routes.find(([m, re]) => m === request.method && re.test(pathname));
      if (!route) throw new HttpError(404, "NoRoute", `No route for ${request.method} ${pathname}`);
      const [, re, handler] = route;
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
      const result = await handler(escrow(env), re.exec(pathname).slice(1), body);
      return result instanceof Accepted ? json(await result.value, 202) : json(result);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: { code: e.code, message: e.message, ...e.extra } }, e.status);
      if (e instanceof RangeError) return json({ error: { code: "BadRequest", message: e.message } }, 400);
      console.error(e);
      return json({ error: { code: "Upstream", message: "Stellar RPC request failed. Try again." } }, 502);
    }
  },
};

class Accepted {
  constructor(value) { this.value = value; }
}
const accepted = (value) => new Accepted(value);

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

function account(v) {
  if (typeof v !== "string" || !StrKey.isValidEd25519PublicKey(v)) throw new RangeError("payer must be a Stellar account (G…)");
  return v;
}

/** Amounts travel as base-unit integer strings (1 TUSD7 = "10000000"). */
function units(v) {
  if (typeof v !== "string" || !/^\d{1,38}$/.test(v) || BigInt(v) === 0n) {
    throw new RangeError("Amounts are positive base-unit integer strings");
  }
  return BigInt(v);
}

function minutes(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 10_080) throw new RangeError("Windows are whole minutes between 1 and 10080");
  return n;
}

function version(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new RangeError("expected_version must be the order version you reviewed");
  return n;
}

function idempotencyKey(v) {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(v)) throw new RangeError("idempotency_key must be 8-64 URL-safe characters");
  return v;
}
