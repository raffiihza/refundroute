// Routing and input validation; none of these requests reach Stellar RPC.
import assert from "node:assert/strict";
import test from "node:test";
import { Account, Keypair, SorobanDataBuilder, nativeToScVal } from "@stellar/stellar-sdk/base";
import { Server } from "@stellar/stellar-sdk/rpc";
import worker from "../src/worker.js";
import { simulate, validateDeployment, withSigner } from "../src/escrow.js";

const env = {
  CONTRACT_ID: "CABMCMJTBHMV2P2YDFI6NVR3XGQJSKVRNHBM6EV33KHJZEPRD4QAUNIK",
  SAC_ID: "CA7MVFHFIOGYTMVVJCALDMMEEYWL6XXG53WMJCKUKFGXQT6OTCINSZDO",
  ASSET_CODE: "TUSD7",
  ASSET_ISSUER: "GBWXCPQXWUBWBK3VFJF6OCOQ7XDE766ZBP43JFAAAKE7S6K64P6RGRI4",
  MERCHANT_SECRET: Keypair.random().secret(),
  ASSETS: { fetch: () => new Response("asset") },
};
const ORDER = "ab".repeat(32);

test("only full preflight queues retry, with bounded backoff before submission", async () => {
  const full = { code: -32004, message: "preflight queue full; retry later" };
  const delays = [];
  const wait = ms => delays.push(ms);
  const rpc = { simulateTransaction: async transaction => {
    if (delays.length < 2) throw full;
    return transaction;
  } };
  assert.equal(await simulate(rpc, "test", wait), "test");
  assert.equal(delays.length, 2);
  assert.ok(delays[0] < delays[1]);
  delays.length = 0;
  await assert.rejects(simulate({ simulateTransaction: async () => { throw full; } }, "test", wait), full);
  assert.equal(delays.length, 3);
  await assert.rejects(simulate({ simulateTransaction: async () => { throw new Error("offline"); } }, "test", wait), /offline/);
  assert.equal(delays.length, 3);
});

test("shared signer runs in order, releases on failure and never blocks another account", async () => {
  const gate = Promise.withResolvers();
  const calls = [];
  const first = withSigner("merchant", () => gate.promise);
  const second = withSigner("merchant", () => calls.push("second"));
  const third = withSigner("merchant", () => calls.push("third"));
  await withSigner("issuer", () => calls.push("issuer"));
  assert.deepEqual(calls, ["issuer"]);
  gate.reject(new Error("cancelled"));
  await assert.rejects(first, /cancelled/);
  await Promise.all([second, third]);
  assert.deepEqual(calls, ["issuer", "second", "third"]);
});

test("readiness rejects pre-event contracts, wrong merchant and token before checkout", async () => {
  const methods = ["open_ticket", "event_page", "cancel", "get_config", "refund"];
  const config = { merchant: "merchant", sac: "token" };
  validateDeployment(methods, config, "merchant", "token");
  assert.throws(() => validateDeployment(methods.slice(1), config, "merchant", "token"), /redeploy/);
  assert.throws(() => validateDeployment(methods, config, "other", "token"), /merchant/);
  assert.throws(() => validateDeployment(methods, config, "merchant", "other"), /SAC/);
  const mismatch = { ...env, SAC_ID: env.CONTRACT_ID };
  assert.equal((await call("GET", "/api/readiness", undefined, mismatch))[1].error.code, "Mismatch");
});

test("optional staff roles restrict merchant actions without blocking buyer routes", async () => {
  const token = "sales".repeat(8);
  const settings = { ...env, STAFF_KEYS: JSON.stringify([{ role: "sales", token }]) };
  const post = path => worker.fetch(new Request(`http://x/api/${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}` } }), settings);
  assert.equal((await post("orders")).status, 400);
  assert.equal((await post(`orders/${ORDER}/refunds`)).status, 403);
  assert.equal((await post("events/orbit/cancel")).status, 403);
  assert.equal((await post(`orders/${ORDER}/pay`)).status, 400);
  assert.equal((await call("POST", "/api/orders", {}, settings))[0], 403);
  assert.equal((await call("GET", "/api/orders?event=bad%20event"))[0], 400);
});

test("only configured asset routes can select another escrow", async () => {
  const routes = [{ code: "EUR7", sac: env.SAC_ID, contract: env.SAC_ID }];
  const config = code => worker.fetch(new Request("http://x/api/config", { headers: { "X-RefundRoute-Asset": code } }), { ...env, ASSET_ROUTES: JSON.stringify(routes) });
  assert.equal((await config("unknown")).status, 400);
  const result = await (await config("EUR7")).json();
  assert.equal(result.asset.code, "EUR7");
  assert.equal(result.contract, routes[0].contract);
  assert.deepEqual(result.assets, ["TUSD7", "EUR7"]);
});

async function call(method, path, body, e = env) {
  const res = await worker.fetch(new Request(`http://x${path}`, {
    method, body: body && JSON.stringify(body), headers: { "content-type": "application/json" },
  }), e);
  return [res.status, res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text()];
}

test("non-API paths are served from static assets", async () => {
  assert.deepEqual(await call("GET", "/"), [200, "asset"]);
});

test("config exposes only public deployment data", async () => {
  const [status, body] = await call("GET", "/api/config");
  assert.equal(status, 200);
  assert.equal(body.contract, env.CONTRACT_ID);
  assert.equal(body.faucetConfigured, false);
  const issuer = Keypair.random().secret();
  const [, configured] = await call("GET", "/api/config", undefined, { ...env, ISSUER_SECRET: issuer });
  assert.equal(configured.faucetConfigured, true);
  assert.ok(!JSON.stringify(configured).includes(issuer));
  assert.equal(body.merchant, Keypair.fromSecret(env.MERCHANT_SECRET).publicKey());
  assert.ok(!JSON.stringify(body).includes(env.MERCHANT_SECRET));
});

test("missing configuration is a 503 naming the setup script", async () => {
  const [status, body] = await call("GET", "/api/config", undefined, { ...env, CONTRACT_ID: "" });
  assert.equal(status, 503);
  assert.match(body.error.message, /setup-testnet/);
});

test("unknown routes and malformed ids are 404", async () => {
  assert.equal((await call("GET", "/api/nope"))[0], 404);
  assert.equal((await call("GET", "/api/orders/xyz"))[0], 404);
  assert.equal((await call("DELETE", `/api/orders/${ORDER}`))[0], 404);
});

test("opening an order validates payer, price and windows", async () => {
  const payer = Keypair.random().publicKey();
  const ok = { payer, price: "1000000000", pay_minutes: 2, dispute_minutes: 3 };
  for (const bad of [{ payer: env.CONTRACT_ID }, { price: "10.5" }, { price: "0" }, { pay_minutes: 0 }, { dispute_minutes: 1.5 }]) {
    const [status, body] = await call("POST", "/api/orders", { ...ok, ...bad });
    assert.equal(status, 400, JSON.stringify(bad));
    assert.equal(body.error.code, "BadRequest");
  }
});

test("refunds require an idempotency key and the reviewed version", async () => {
  const ok = { amount: "700000000", expected_version: 1, idempotency_key: "key-12345" };
  for (const bad of [{ idempotency_key: "short" }, { idempotency_key: undefined }, { expected_version: -1 }, { amount: "-1" }]) {
    assert.equal((await call("POST", `/api/orders/${ORDER}/refunds`, { ...ok, ...bad }))[0], 400, JSON.stringify(bad));
  }
});

test("a payment the wallet cannot cover says so, and other refusals keep their own reason", async (t) => {
  const payer = Keypair.random().publicKey();
  const stored = { payer, price: 50_000_000_000n, paid: 0n, refunded: 0n, released: 0n, pay_until: 1n, dispute_until: 2n };
  let refuse;
  t.mock.method(Server.prototype, "getAccount", async (id) => new Account(id, "0"));
  t.mock.method(Server.prototype, "getAccountEntry", async () => ({ balance: 100_000_000n }));
  t.mock.method(Server.prototype, "getAssetBalance", async () => ({ balanceEntry: { amount: "10000000000" } }));
  t.mock.method(Server.prototype, "simulateTransaction", async (tx) =>
    tx.source === payer ? refuse()
      : { _parsed: true, transactionData: new SorobanDataBuilder(), result: { auth: [], retval: nativeToScVal(stored) } });
  const pay = async () => (await call("POST", `/api/orders/${ORDER}/pay`, { payer }))[1].error;
  const contract = (code) => () => ({ error: `HostError: Error(Contract, #${code})` });
  for (const code of [10, 13]) { // the token's own numbers for a short balance and a missing trustline
    refuse = contract(code);
    assert.deepEqual(await pay(), { code: "LowBalance", message: "This wallet needs 5,000.00 TUSD7 to pay and holds 1,000.00. Fund it, then try again." });
  }
  refuse = contract(9);
  assert.equal((await pay()).code, "DeadlinePassed");
  refuse = contract(15);
  assert.equal((await pay()).code, "Cancelled");
  refuse = () => { throw new Error("offline"); };
  assert.equal((await pay()).code, "Upstream");
});

test("the relay rejects envelopes that are not buyer escrow calls", async () => {
  assert.equal((await call("POST", "/api/transactions", { xdr: "not-xdr" }))[0], 400);
});
