/** Opt-in testnet regression: two demo sessions share signers; one closes and resumes. */
import assert from "node:assert/strict";
import { chromium } from "playwright";

const origin = new URL(process.argv[2] || "http://localhost:8787").origin;
const config = await (await fetch(`${origin}/api/config`)).json();
assert.ok(config.network === "testnet" && !config.staffRequired, "Use an isolated public-mode testnet demo");
const browser = await chromium.launch();

async function demo(pause) {
  const context = await browser.newContext();
  try {
    let page = await context.newPage();
    await page.goto(`${origin}/#app`);
    if (pause) await page.check("#live-pause");
    await page.click("#live-start:enabled");
    await page.waitForSelector("#live-status.ok, #live-status.bad", { timeout: 300000 });
    const event = await page.inputValue("#event-id");
    assert.match(await page.textContent("#live-status"), pause ? /Checkpoint saved/ : /Both wallets restored/);
    assert.equal(await page.textContent("#guide-paid"), "100");
    assert.equal(await page.textContent("#guide-returned"), pause ? "60" : "100");
    assert.equal(await page.textContent("#guide-left"), pause ? "40" : "0");
    assert.equal(await page.locator("#live-results a").count(), 2);
    assert.equal(await page.locator("#timeline a").count(), pause ? 7 : 8);
    assert.match(await page.textContent("#timeline"), /Buyer 2 paid 40/);
    if (!pause) assert.match(await page.textContent("#timeline"), /No second transfer/);
    if (pause) {
      await page.close();
      page = await context.newPage();
      await page.goto(`${origin}/#app`);
      await page.click('[data-jump="batch-card"]');
      await page.waitForSelector("#batch-resume");
      assert.equal(await page.inputValue("#event-id"), event);
      assert.match(await page.textContent("#timeline"), /Checkpoint saved/);
      const refunds = [];
      page.on("request", request => {
        if (request.method() === "POST" && request.url().endsWith("/refunds")) refunds.push(request.postDataJSON().amount);
      });
      await page.click("#batch-resume");
      await page.waitForSelector("#batch-status >> text=No balance outstanding", { timeout: 100000 });
      assert.deepEqual(refunds, ["400000000"]);
    }
    const result = await (await fetch(`${origin}/api/orders?event=${event}`)).json();
    assert.ok(result.cancelled && result.orders.length === 2);
    for (const order of result.orders) assert.ok(order.paid === order.refunded && order.remaining === "0");
    console.log(event, pause ? "resumed" : "uninterrupted", "both tickets reconciled");
  } finally {
    await context.close();
  }
}

try {
  const results = await Promise.allSettled([demo(true), demo(false)]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
} finally {
  await browser.close();
}
