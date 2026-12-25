// Routing and input validation; none of these requests reach Stellar RPC.
import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk/base";
import worker from "../src/worker.js";

const env = {
  CONTRACT_ID: "CABMCMJTBHMV2P2YDFI6NVR3XGQJSKVRNHBM6EV33KHJZEPRD4QAUNIK",
  SAC_ID: "CA7MVFHFIOGYTMVVJCALDMMEEYWL6XXG53WMJCKUKFGXQT6OTCINSZDO",
  ASSET_CODE: "TUSD7",
  ASSET_ISSUER: "GBWXCPQXWUBWBK3VFJF6OCOQ7XDE766ZBP43JFAAAKE7S6K64P6RGRI4",
  MERCHANT_SECRET: Keypair.random().secret(),
  ASSETS: { fetch: () => new Response("asset") },
};
const ORDER = "ab".repeat(32);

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

test("the relay rejects envelopes that are not buyer escrow calls", async () => {
  assert.equal((await call("POST", "/api/transactions", { xdr: "not-xdr" }))[0], 400);
});
