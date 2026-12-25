// Browser tests of the real UI bundle with the API mocked at the network
// layer: no testnet, keys or wrangler needed. Run: npm run test:ui
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { chromium } from "playwright";

const PUBLIC = new URL("../../public/", import.meta.url).pathname;
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".map": "application/json" };
const ORDER = "ab".repeat(32);
const PAYER = "GCHKRR55IR2Y3UJOHYOPIJZ6RUTQN6QHP47Z6TRWVPEYMXLQCINNTXKA";
const config = {
  network: "testnet", passphrase: "Test SDF Network ; September 2015",
  contract: "CABMCMJTBHMV2P2YDFI6NVR3XGQJSKVRNHBM6EV33KHJZEPRD4QAUNIK",
  sac: "CA7MVFHFIOGYTMVVJCALDMMEEYWL6XXG53WMJCKUKFGXQT6OTCINSZDO",
  asset: { code: "TUSD7", issuer: "GBWXCPQXWUBWBK3VFJF6OCOQ7XDE766ZBP43JFAAAKE7S6K64P6RGRI4" },
  merchant: "GCDH2VBS2YBXYD7MJFDCLGWWWYU4CU5KDCQBMQA6Y6LVQWU3TLSHLEI7",
};
const order = (id, phase, paid, refunded) => ({
  id, payer: PAYER, price: paid, paid, refunded, released: "0", remaining: String(BigInt(paid) - BigInt(refunded)),
  pay_until: "1700000000", dispute_until: "4000000000", hold: false, version: refunded === "0" ? 1 : 2, phase, opened_ledger: 1,
});
const partial = order(ORDER, "Partial", "1000000000", "700000000");

let server, browser, page, requests;

before(async () => {
  server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    try {
      const body = await readFile(join(PUBLIC, path === "/" ? "index.html" : path));
      res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "text/html" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  }).listen(0);
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.close();
});

/** Routes /api/* to `handlers[METHOD path]`, recording every call. */
async function open(handlers, hash = "") {
  requests = [];
  page = await browser.newPage();
  page.on("dialog", (d) => d.accept());
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const key = `${req.method()} ${new URL(req.url()).pathname.slice(5)}`;
    requests.push({ key, body: req.postDataJSON?.() ?? null });
    const handler = handlers[key] ?? (key === "GET config" ? () => [200, config] : null);
    const [status, json] = handler ? handler(req) : [404, { error: { code: "NoRoute", message: key } }];
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(json) });
  });
  await page.goto(`http://localhost:${server.address().port}/${hash}`);
}

beforeEach(async () => page?.close());

const orderApi = {
  [`GET orders/${ORDER}`]: () => [200, partial],
  [`GET orders/${ORDER}/events`]: () => [200, []],
  "GET orders": () => [200, { orders: [] }],
};

test("an over-limit refund is flagged, then shown as refused by the contract", async () => {
  await open({
    ...orderApi,
    [`POST orders/${ORDER}/refunds`]: () => [422, { error: { code: "OverLimit", message: "The amount is more than is left in escrow for this order.", rejected: true } }],
  }, `#order=${ORDER}`);
  await page.waitForFunction(() => document.querySelector("#l-remaining").textContent.includes("30.00"));
  await page.fill("#refund-amount", "50");
  assert.match(await page.textContent("#refund-hint"), /more than the 30.00 left.*refuse/);
  assert.equal(await page.textContent("#refund-submit"), "Submit anyway");
  await page.click("#refund-submit");
  await page.waitForSelector("#timeline .t-title >> text=refused by the contract");
  assert.match(await page.textContent("#refund-status"), /more than is left/);
  const sent = requests.find((r) => r.key.endsWith("/refunds")).body;
  assert.equal(sent.amount, "500000000");
  assert.equal(sent.expected_version, 2);
  assert.match(sent.idempotency_key, /^[0-9a-f-]{36}$/);
});

test("paying from an exchange stops checkout and opens a held case, with no order", async () => {
  await open({ "GET orders": () => [200, { orders: [] }] });
  await page.check("input[value=exchange]");
  await page.click("#checkout-submit");
  await page.waitForSelector("#held-card:not([hidden])");
  assert.match(await page.textContent("#cases"), /HELD/);
  assert.ok(!requests.some((r) => r.key === "POST orders"));
});

test("event cancellation refunds every live order and reports replays", async () => {
  const second = order("cd".repeat(32), "Paid", "250000000", "0");
  await open({
    "GET orders": () => [200, { orders: [partial, second, order("ef".repeat(32), "Refunded", "100", "100")] }],
    [`POST orders/${ORDER}/refunds`]: () => [200, { replayed: true, request: "11".repeat(32), receipt: {} }],
    [`POST orders/${second.id}/refunds`]: () => [202, { request: "22".repeat(32), hash: "33".repeat(32) }],
    [`GET transactions/${"33".repeat(32)}`]: () => [200, { status: "SUCCESS" }],
  });
  await page.waitForFunction(() => document.querySelector("#batch-run").textContent.includes("2 buyers"));
  assert.equal(await page.textContent("#batch-run"), "Refund 55.00 TUSD7 to 2 buyers");
  await page.click("#batch-run");
  await page.waitForFunction(() => /Last run/.test(document.querySelector("#batch-status").textContent), null, { timeout: 15000 });
  assert.equal(await page.textContent("#batch-status"), "Last run: 1 refunded, 1 already refunded, 0 skipped, 0 failed.");
  const sent = requests.filter((r) => r.key.endsWith("/refunds")).map((r) => [r.key, r.body.amount, r.body.expected_version]);
  assert.deepEqual(sent, [[`POST orders/${ORDER}/refunds`, "300000000", 2], [`POST orders/${second.id}/refunds`, "250000000", 1]]);
});

test("a buyer viewing someone else's order sees who it is bound to", async () => {
  await open(orderApi, `#order=${ORDER}`);
  await page.waitForSelector("#buyer-foreign:not([hidden])");
  assert.match(await page.textContent("#buyer-foreign"), new RegExp(PAYER));
  assert.ok(await page.isHidden("#buyer-hold"));
});
