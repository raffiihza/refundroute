// Browser tests of the real UI bundle with the API mocked at the network
// layer: no testnet, keys or wrangler needed. Run: npm run test:ui
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { chromium } from "playwright";
import { Account, Asset, Contract, Operation, TransactionBuilder, nativeToScVal } from "@stellar/stellar-sdk/base";

const PUBLIC = new URL("../../public/", import.meta.url).pathname;
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".map": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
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

/** Routes /api/* to `handlers[METHOD path]`, recording every call. `init` is addInitScript(script, arg). */
async function open(handlers, hash = "#app", init) {
  requests = [];
  page = await browser.newPage();
  if (init) await page.addInitScript(...init);
  page.on("dialog", (d) => d.accept());
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const key = `${req.method()} ${new URL(req.url()).pathname.slice(5)}`;
    requests.push({ key, body: req.postDataJSON?.() ?? null });
    const defaults = { "GET config": () => [200, config], "GET readiness": () => [200, { ready: true, contract: config.contract }] };
    const handler = handlers[key] ?? defaults[key];
    const [status, json] = handler ? handler(req) : [404, { error: { code: "NoRoute", message: key } }];
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(json) });
  });
  await page.goto(`http://localhost:${server.address().port}/${hash}`);
}

beforeEach(async () => page?.close());

test("tour and recorded receipts survive a different live deployment without querying it", async () => {
  await open({}, "");
  await page.click('.judge-links a[href$="#tour"]');
  await page.click("#pause");
  assert.equal(await page.textContent("#tour-left"), "60 TUSD7");
  for (let step = 1; step < 6; step++) await page.click("#next");
  assert.equal(await page.textContent("#tour-left"), "0 TUSD7");
  await page.click("#inspect");
  assert.equal(await page.getAttribute("#retry", "aria-pressed"), "true");
  assert.ok(await page.isHidden("#tour"));
  await page.click("#receipt");
  await page.waitForSelector("#receipt");
  assert.match(await page.textContent("#state"), /not a live balance/);
  assert.equal(new URL(page.url()).searchParams.get("source"), "recorded");
  assert.ok(await page.isVisible("#qr"));
  const receipt = await page.locator("#download").evaluate(async link => (await fetch(link.href)).json());
  assert.equal(receipt.source, "recorded");
  assert.equal(receipt.order.paid, "1000000000");
  assert.equal(receipt.order.refunded, receipt.order.paid);
  assert.equal(receipt.events.length, 5);
  assert.deepEqual(requests, []);
});

const orderApi = {
  [`GET orders/${ORDER}`]: () => [200, partial],
  [`GET orders/${ORDER}/events`]: () => [200, []],
  "GET orders": () => [200, { orders: [] }],
};

test("the landing page opens the app on mobile without losing the saved order", async () => {
  await open(orderApi, "");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.ok(await page.isVisible("#home"));
  assert.equal(requests.length, 0);
  assert.equal(await page.getAttribute(".foot a", "href"), "https://github.com/raffiihza/refundroute");
  await page.evaluate((id) => localStorage.setItem("rr.order", JSON.stringify(id)), ORDER);
  await page.click(".actions a");
  await page.waitForSelector("#ledger");
  assert.ok(page.url().endsWith(`#order=${ORDER}`));
  await page.click('[data-jump="merchant-h"]');
  assert.equal(await page.evaluate(() => document.activeElement.id), "merchant-h");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.click(".brand");
  await page.waitForSelector("#home");
  assert.ok(await page.isHidden("#app"));
});

test("Run demo starts the guided flow, and shows funding errors in the app", async () => {
  await open(orderApi, "");
  await page.click("#try-demo");
  await page.waitForSelector("#demo-text >> text=Stopped:");
  assert.ok(requests.some(({ key }) => key.startsWith("POST wallets/") && key.endsWith("/fund")));
  await page.click("#demo-stop");
  assert.ok(await page.isHidden("#demo-bar"));
});

/** Stands in for the Varial / Freighter content script, which answers window messages. */
function extension({ address, passphrase }) {
  const reply = {
    REQUEST_CONNECTION_STATUS: () => ({ isConnected: true }),
    REQUEST_ACCESS: () => ({ publicKey: address }),
    REQUEST_NETWORK_DETAILS: () => ({ networkDetails: { network: "TESTNET", networkPassphrase: passphrase } }),
    SUBMIT_TRANSACTION: ({ transactionXdr }) => ({ signedTransaction: `signed:${transactionXdr}`, signerAddress: address }),
  };
  addEventListener("message", ({ data }) => {
    if (data?.source !== "FREIGHTER_EXTERNAL_MSG_REQUEST") return;
    postMessage({ source: "FREIGHTER_EXTERNAL_MSG_RESPONSE", messagedId: data.messageId, ...reply[data.type](data) }, location.origin);
  });
}

test("Connect uses the browser extension's account and signs the trustline with it", async () => {
  await open({}, "#app", [extension, { address: PAYER, passphrase: config.passphrase }]);
  let signed;
  await page.route("**/api/wallets/*/fund", route => {
    ({ signed } = route.request().postDataJSON());
    if (signed) return route.fulfill({ json: { wallet: { token: "10000000000", xlm: "100000000" } } });
    const tx = new TransactionBuilder(new Account(PAYER, "0"), { fee: "100", networkPassphrase: config.passphrase })
      .addOperation(Operation.changeTrust({ asset: new Asset(config.asset.code, config.asset.issuer) })).setTimeout(60).build();
    return route.fulfill({ json: { sign: tx.toXDR() } });
  });
  await page.click("#wallet-connect");
  await page.waitForSelector(`#wallet-address >> text=${PAYER}`);
  await page.click("#wallet-topup");
  await page.waitForSelector("#wallet-status >> text=Wallet ready.");
  assert.match(signed, /^signed:/);
});

test("Connect explains a missing extension instead of hanging", async () => {
  await open({});
  await page.click("#wallet-connect");
  await page.waitForSelector("#wallet-status >> text=Install the Varial or Freighter extension");
  assert.ok(await page.isEnabled("#wallet-create"));
});

test("checkout waits for a funded wallet and a price it can pay", async () => {
  const wallet = (token) => ({ address: PAYER, exists: true, xlm: "100000000", token });
  await open({
    [`GET wallets/${PAYER}`]: () => [200, wallet("0")],
    [`POST wallets/${PAYER}/fund`]: () => [200, { wallet: wallet("10000000000") }],
  }, "#app", [extension, { address: PAYER, passphrase: config.passphrase }]);
  await page.click("#wallet-connect");
  await page.waitForSelector("#checkout-submit >> text=Fund your wallet first");
  assert.ok(await page.isDisabled("#checkout-submit"));
  assert.equal(await page.textContent("#wallet-tag"), "Needs funding");
  await page.click("#wallet-topup");
  await page.waitForSelector("#checkout-submit:enabled");
  await page.fill("#checkout-price", "1000.01");
  await page.click("#checkout-submit");
  assert.match(await page.textContent("#checkout-status"), /holds 1,000\.00 TUSD7/);
  assert.ok(!requests.some(({ key }) => key === "POST orders"));
});

test("a payment prepared too long ago is prepared again before signing", async () => {
  const unpaid = { ...order(ORDER, "Open", "0", "0"), price: "1000000000", pay_until: "4000000000" };
  const xdr = new TransactionBuilder(new Account(PAYER, "0"), { fee: "100", networkPassphrase: config.passphrase })
    .addOperation(new Contract(config.contract).call("pay",
      nativeToScVal(Buffer.from(ORDER, "hex"), { type: "bytes" }), nativeToScVal(1_000_000_000n, { type: "i128" }),
      nativeToScVal(config.sac, { type: "address" }), nativeToScVal(4_000_000_000n, { type: "u64" })))
    .setTimeout(300).build().toXDR();
  await open({
    ...orderApi,
    [`GET orders/${ORDER}`]: () => [200, unpaid],
    [`GET wallets/${PAYER}`]: () => [200, { address: PAYER, exists: true, xlm: "100000000", token: "10000000000" }],
    [`POST orders/${ORDER}/pay`]: () => [200, { xdr }],
    "POST transactions": () => [422, { error: { code: "Stop", message: "Stopped by the test." } }],
  }, "#app", [extension, { address: PAYER, passphrase: config.passphrase }]);
  await page.clock.install();
  await page.click("#wallet-connect");
  await page.waitForSelector("#checkout-submit:enabled");
  await page.evaluate((id) => { location.hash = `order=${id}`; }, ORDER);
  await page.waitForSelector("#buyer-terms >> text=up to");
  await page.clock.fastForward(250_000);
  await page.click("#pay-submit");
  await page.waitForSelector("#buyer-status >> text=Stopped by the test.");
  assert.equal(requests.filter(({ key }) => key === `POST orders/${ORDER}/pay`).length, 2);
});

test("a malformed order id is explained", async () => {
  await open({});
  await page.fill("#lookup-id", "abc123");
  await page.press("#lookup-id", "Enter");
  await page.waitForSelector("#lookup-status >> text=Enter the full 64-character order id.");
});

test("the primary event guide pauses between steps and retains Activity after closing", async () => {
  await open(orderApi, "");
  await page.setViewportSize({ width: 360, height: 800 });
  await page.clock.install();
  await page.route("**/api/wallets/*/fund", route => {
    const request = route.request();
    if (request.postDataJSON().signed) return route.fulfill({ json: { wallet: { token: "10000000000" } } });
    const account = new Account(request.url().split("/").at(-2), "0");
    const asset = new Asset(config.asset.code, config.asset.issuer);
    const tx = new TransactionBuilder(account, { fee: "100", networkPassphrase: config.passphrase })
      .addOperation(Operation.changeTrust({ asset })).setTimeout(60).build();
    return route.fulfill({ json: { sign: tx.toXDR() } });
  });
  await page.click("#try-live");
  await page.waitForSelector("#demo-next:enabled");
  await page.click("#demo-pause");
  await page.clock.fastForward(10000);
  assert.equal(await page.textContent("#demo-step"), "Step 1 of 12");
  assert.equal(await page.textContent("#demo-countdown"), "Paused");
  assert.ok(await page.isVisible(".demo-progress img"));
  assert.match(await page.textContent("#timeline"), /Buyer 1 · wallet funded/);
  assert.equal(await page.textContent("#guide-paid"), "0");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.click("#demo-stop");
  await page.click('#demo-stop:has-text("Close")');
  assert.ok(await page.isHidden("#live-demo"));
  assert.ok(!requests.some(request => request.key === "POST orders"));
  await page.reload();
  await page.waitForSelector("#timeline >> text=Demo stopped");
  assert.match(await page.textContent("#timeline"), /Buyer 1 · wallet funded/);
  await page.fill("#event-id", "other_event");
  await page.click("#event-switch");
  assert.doesNotMatch(await page.textContent("#timeline"), /wallet funded/);
});

test("demo results stay readable, can pause, and advance only once", async () => {
  await open(orderApi);
  await page.clock.install();
  await page.route("**/api/wallets/*/fund", (route) => route.fulfill({
    json: { wallet: { token: "10000000000", xlm: "10000000" } },
  }));
  await page.click("#demo-start");
  await page.waitForSelector("#demo-next:enabled");
  const countdown = page.locator("#demo-countdown");
  assert.equal(await countdown.textContent(), "Auto next in 6 seconds");
  await page.clock.fastForward(5000);
  assert.equal(await countdown.textContent(), "Auto next in 1 second");
  assert.match(await page.textContent("#demo-text"), /wallet is ready/);
  await page.click("#demo-pause");
  await page.clock.fastForward(10000);
  assert.equal(await countdown.textContent(), "Paused");
  assert.equal(await page.textContent("#demo-step"), "Step 1 of 7");
  assert.equal(await page.textContent("#demo-pause"), "Resume");
  await page.click("#demo-pause");
  assert.equal(await countdown.textContent(), "Auto next in 6 seconds");
  await page.click("#demo-pause");
  await page.click("#demo-next");
  await page.waitForSelector("#demo-text >> text=Stopped:");
  assert.equal(await countdown.textContent(), "");
  await page.clock.fastForward(10000);
  assert.equal(requests.filter(({ key }) => key === "POST orders").length, 1);
});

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
  let settled = false;
  const second = order("cd".repeat(32), "Paid", "250000000", "0");
  await open({
    "GET orders": request => {
      const event = new URL(request.url()).searchParams.get("event");
      const orders = [partial, second, order("ef".repeat(32), "Refunded", "100", "100")].map(ticket => ({ ...ticket, event }));
      if (settled) for (const order of orders) Object.assign(order, { phase: "Refunded", remaining: "0", refunded: order.paid });
      return [200, { event, count: orders.length, cancelled: true, orders }];
    },
    [`POST orders/${ORDER}/refunds`]: () => [200, { replayed: true, request: "11".repeat(32), receipt: {} }],
    [`POST orders/${second.id}/refunds`]: () => [202, { request: "22".repeat(32), hash: "33".repeat(32) }],
    [`GET transactions/${"33".repeat(32)}`]: () => { settled = true; return [200, { status: "SUCCESS" }]; },
  });
  await page.waitForFunction(() => document.querySelector("#batch-run").textContent.includes("2 orders"));
  assert.equal(await page.textContent("#batch-run"), "Refund 55.00 TUSD7 · 2 orders");
  await page.click("#batch-run");
  await page.waitForFunction(() => /Last run/.test(document.querySelector("#batch-status").textContent), null, { timeout: 15000 });
  assert.equal(await page.textContent("#batch-status"), "Last run: 1 refunded, 1 already refunded. No balance outstanding.");
  const sent = requests.filter((r) => r.key.endsWith("/refunds")).map((r) => [r.key, r.body.amount, r.body.expected_version]);
  assert.deepEqual(sent, [[`POST orders/${ORDER}/refunds`, "300000000", 2], [`POST orders/${second.id}/refunds`, "250000000", 1]]);
});

test("a bulk refund updates the connected wallet's balance without a reload", async () => {
  const hash = "44".repeat(32);
  let settled = false;
  await open({
    "GET orders": request => {
      const event = new URL(request.url()).searchParams.get("event");
      const ticket = { ...partial, event, ...(settled && { phase: "Refunded", remaining: "0", refunded: partial.paid }) };
      return [200, { event, count: 1, cancelled: true, orders: [ticket] }];
    },
    [`GET wallets/${PAYER}`]: () => [200, { address: PAYER, exists: true, xlm: "100000000", token: settled ? "10000000000" : "9700000000" }],
    [`POST orders/${ORDER}/refunds`]: () => [202, { request: "55".repeat(32), hash }],
    [`GET transactions/${hash}`]: () => { settled = true; return [200, { status: "SUCCESS" }]; },
  }, "#app", [extension, { address: PAYER, passphrase: config.passphrase }]);
  await page.click("#wallet-connect");
  await page.waitForSelector("#wallet-token >> text=970.00");
  await page.click("#batch-run");
  await page.waitForSelector("#batch-status >> text=Last run");
  await page.waitForSelector("#wallet-token >> text=1,000.00");
});

test("a buyer viewing someone else's order sees who it is bound to", async () => {
  await open(orderApi, `#order=${ORDER}`);
  await page.waitForSelector("#buyer-foreign:not([hidden])");
  assert.match(await page.textContent("#buyer-foreign"), new RegExp(PAYER));
  assert.ok(await page.isHidden("#buyer-hold"));
});

test("a late payment requires new approval and failed or stale refunds can resume", async () => {
  let locked = false;
  const second = "ef".repeat(32);
  const hash = "01".repeat(32);
  let attempts = 0;
  await open({
    "GET orders": request => {
      const event = new URL(request.url()).searchParams.get("event");
      const paid = locked ? "250000000" : "0";
      const tickets = attempts < 2 ? [partial, order(second, locked ? "Paid" : "Open", paid, "0")]
        : [{ ...partial, refunded: "800000000", version: 3, remaining: "200000000" }, order(second, "Paid", paid, "0")];
      const orders = tickets.map(ticket => ({ ...ticket, event }));
      if (attempts >= 4) for (const ticket of orders) Object.assign(ticket, { phase: "Refunded", refunded: ticket.paid, remaining: "0" });
      return [200, { event, count: 2, cancelled: locked, orders }];
    },
    "POST events/race/cancel": () => [202, { hash }],
    [`GET transactions/${hash}`]: () => { locked = true; return [200, { status: "SUCCESS" }]; },
    [`POST orders/${ORDER}/refunds`]: () => ++attempts === 1 ? [409, { error: { code: "WrongVersion" } }] : [200, { replayed: true }],
    [`POST orders/${second}/refunds`]: () => ++attempts === 2 ? [502, { error: { code: "Upstream" } }] : [200, { replayed: true }],
  });
  await page.fill("#event-id", "race");
  await page.click("#event-switch");
  page.removeAllListeners("dialog");
  const prompts = [];
  page.on("dialog", dialog => {
    prompts.push(dialog.message());
    return prompts.length === 2 ? dialog.dismiss() : dialog.accept();
  });
  await page.click("#batch-run");
  await page.waitForSelector("#batch-status >> text=Review the updated balances");
  assert.equal(attempts, 0);
  assert.match(prompts[1], /55.00/);
  await page.click("#batch-resume");
  await page.waitForSelector("#batch-status >> text=45.00 TUSD7 still outstanding");
  await page.click("#batch-resume");
  await page.waitForSelector("#batch-status >> text=Last run");
  assert.match(prompts.at(-1), /45.00/);
  const posted = requests.filter(row => row.key.endsWith("/refunds")).map(row => row.body);
  assert.deepEqual(posted[1], posted[3]);
  assert.equal(posted[2].expected_version, 3);
  assert.equal(posted[2].amount, "200000000");
});

test("an interrupted submission is polled before resuming, never resent on success", async () => {
  let settled = false;
  await open({
    "GET orders": request => {
      const event = new URL(request.url()).searchParams.get("event");
      return [200, { event, count: 1, cancelled: true, orders: [{ ...partial, event, ...(settled && { phase: "Refunded", remaining: "0", refunded: partial.paid }) }] }];
    },
    "GET transactions/pending": () => { settled = true; return [200, { status: "SUCCESS" }]; },
  });
  await page.waitForFunction(() => document.querySelector("#batch-run").textContent.includes("30.00"));
  await page.evaluate(({ contract, order }) => {
    const event = document.querySelector("#event-id").value;
    localStorage.setItem(`rr.batch.${contract}.${event}`, JSON.stringify({ locked: true, count: 1, items: [{ order, hash: "pending", status: "running" }] }));
  }, { contract: config.contract, order: ORDER });
  await page.reload();
  await page.click("#batch-resume");
  await page.waitForSelector("#batch-status >> text=1 refunded");
  assert.ok(!requests.some(row => row.key.endsWith("/refunds")));
});

test("the guided demo leaves a previously cancelled event", async () => {
  await open({ "GET orders": request => [200, { event: new URL(request.url()).searchParams.get("event"), count: 0, cancelled: true, orders: [] }] });
  await page.waitForSelector("#event-state >> text=Cancelled");
  const previous = await page.inputValue("#event-id");
  await page.click("#demo-start");
  const fresh = await page.inputValue("#event-id");
  assert.notEqual(previous, fresh);
  assert.match(fresh, /^demo_/);
});

test("deployment mismatch blocks demos and checkout, leaving recorded proof available", async () => {
  await open({ "GET readiness": () => [503, { error: { message: "Escrow lacks event_page" } }] });
  await page.waitForSelector("#config-message >> text=event_page");
  assert.ok(await page.isDisabled("#demo-start"));
  assert.ok(await page.locator("#workspace").evaluate(node => node.inert));
  assert.ok(await page.isVisible("#config-error a"));
});

test("buyer links show live balances and a QR without signing or trusting other deployments", async () => {
  await open(orderApi, `#order=${ORDER}`);
  await page.click("#ledger .receipt-link");
  await page.waitForSelector("#receipt:not([hidden])");
  assert.equal(await page.textContent("#remaining"), "30.00");
  assert.match(await page.textContent("#facts"), new RegExp(PAYER));
  assert.ok(await page.isVisible("#qr"));
  const download = page.waitForEvent("download");
  await page.click("#download");
  const data = JSON.parse(await readFile(await (await download).path()));
  assert.equal(data.order.id, ORDER);
  assert.equal(data.contract, config.contract);
  assert.ok(requests.every(request => request.key.startsWith("GET")));
  await page.goto(page.url().replace(config.contract, "other"));
  await page.waitForSelector("#state >> text=Not verified");
  assert.ok(await page.isHidden("#receipt"));
});
