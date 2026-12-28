// RefundRoute HTTP API (Cloudflare Worker). Serves the UI from ./public and
// a JSON API under /api. Merchant calls are signed here with the demo
// merchant key; buyer calls are returned unsigned, signed in the browser,
// and relayed through POST /api/transactions.
//
//   GET  /api/config                         network, contract, token, merchant
//   GET  /api/readiness                      check deployed ABI, merchant and asset
//   GET  /api/wallets/:address               XLM and token balance
//   POST /api/wallets/:address/fund          testnet faucet {signed?} -> {sign} | {wallet}
//   POST /api/orders                         merchant opens {event,payer,price,pay_minutes,dispute_minutes}
//                                            (amounts are base-unit strings, 7 decimals)
//   GET  /api/orders?event=...&offset=...    page of 20 tickets for one event
//   POST /api/events/:event/cancel           stop checkout and merchant payouts {count}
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
  ["GET", "readiness", service => service.readiness()],
  ["GET", `wallets/${ACCOUNT}`, (e, [a]) => e.wallet(a)],
  ["POST", `wallets/${ACCOUNT}/fund`, (e, [a], b) => e.fund(a, b.signed)],
  ["POST", "orders", (e, _, b) => accepted(e.open({
    event: eventName(b.event),
    payer: account(b.payer),
    price: units(b.price),
    payMinutes: minutes(b.pay_minutes),
    disputeMinutes: minutes(b.dispute_minutes),
  }))],
  ["GET", "orders", (escrow, _, query) => escrow.eventPage(eventName(query.event), version(query.offset ?? 0))],
  ["POST", "events/([A-Za-z0-9_]{1,32})/cancel", (escrow, [event], body) => accepted(escrow.cancel(event, version(body.count)))],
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
    const { pathname, searchParams } = new URL(request.url);
    if (!pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      const route = routes.find(([m, re]) => m === request.method && re.test(pathname));
      if (!route) throw new HttpError(404, "NoRoute", `No route for ${request.method} ${pathname}`);
      const [, re, handler] = route;
      if (request.method === "POST" && env.STAFF_KEYS) authorize(request, pathname, env.STAFF_KEYS);
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : Object.fromEntries(searchParams);
      const deployments = JSON.parse(env.ASSET_ROUTES || "[]");
      const code = request.headers.get("X-RefundRoute-Asset") || env.ASSET_CODE;
      const selected = deployments.find(route => route.code === code);
      if (code !== env.ASSET_CODE && !selected) throw new RangeError("Unknown asset");
      const deployment = code === env.ASSET_CODE ? env : {
        ...env, ASSET_CODE: code, CONTRACT_ID: selected.contract, SAC_ID: selected.sac,
      };
      const result = await handler(escrow(deployment), re.exec(pathname).slice(1), body);
      if (pathname === "/api/config") result.assets = [env.ASSET_CODE, ...deployments.map(route => route.code)];
      return result instanceof Accepted ? json(await result.value, 202) : json(result);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: { code: e.code, message: e.message, ...e.extra } }, e.status);
      if (e instanceof RangeError) return json({ error: { code: "BadRequest", message: e.message } }, 400);
      console.error(e);
      return json({ error: { code: "Upstream", message: "Stellar RPC request failed. Try again." } }, 502);
    }
  },
};

function eventName(value = "orbit_fest") {
  if (typeof value !== "string" || !/^[A-Za-z0-9_]{1,32}$/.test(value)) throw new RangeError("Use 1–32 letters, digits or underscores for the event ID.");
  return value;
}

function authorize(request, path, settings) {
  const permission = path === "/api/orders" ? "sales" : path.endsWith("/refunds") ? "refunds"
    : /\/(release|cancel|expire)$/.test(path) ? "manager" : null;
  if (!permission) return;
  const header = request.headers.get("Authorization");
  const allowed = JSON.parse(settings).some(({ token, role }) =>
    typeof token === "string" && token.length >= 32 && header === `Bearer ${token}` && (role === "manager" || role === permission));
  if (!allowed) throw new HttpError(403, "StaffRequired", `A ${permission} staff key is required.`);
}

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
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError("Expected an unsigned 32-bit integer");
  return n;
}

function idempotencyKey(v) {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(v)) throw new RangeError("idempotency_key must be 8-64 URL-safe characters");
  return v;
}
