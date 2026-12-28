// Opt-in Playwright acceptance test: two independent testnet wallets purchase
// tickets. The merchant cancels one event and verifies both payer balances.
import assert from "node:assert/strict";
import { chromium } from "playwright";

const origin = "http://localhost:8787";
const config = await (await fetch(`${origin}/api/config`)).json();
assert.equal(config.network, "testnet");
const event = `orbit_${Date.now()}`;
const browser = await chromium.launch();
const hashes = [];
console.log({ event, contract: config.contract });
try {
  let merchant;
  for (const price of [60, 40]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(90000);
    page.on("dialog", dialog => dialog.accept());
    page.on("pageerror", error => console.error(error.message));
    page.on("response", async response => {
      if (response.request().method() !== "POST") return;
      const result = await response.json().catch(() => ({}));
      console.log(new URL(response.url()).pathname, result.hash ?? result.error?.message ?? response.status());
      if (result.hash) hashes.push(result.hash);
    });
    await page.goto(`${origin}/#app`);
    await page.waitForFunction(() => document.querySelector("#event-id").value);
    await page.fill("#event-id", event);
    await page.click("#event-switch");
    await page.click("#wallet-create");
    await page.fill("#checkout-price", String(price));
    await page.click("#checkout-submit");
    await page.click("#pay-submit");
    await page.waitForSelector("#hold-submit:enabled");
    merchant = page;
  }
  await merchant.click("#batch-refresh");
  await merchant.waitForFunction(() => document.querySelector("#batch-run").textContent.includes("2 orders"));
  await merchant.click("#batch-run");
  await merchant.waitForFunction(() => document.querySelector("#batch-status").textContent.includes("2 refunded"));
  const result = await (await fetch(`${origin}/api/orders?event=${event}`)).json();
  assert.equal(result.cancelled, true);
  assert.equal(new Set(result.orders.map(order => order.payer)).size, 2);
  assert.ok(result.orders.every(order => order.paid === order.refunded && order.remaining === "0"));
  assert.equal(hashes.length, 7);
  console.log(JSON.stringify({ event, hashes, orders: result.orders }));
} finally {
  await browser.close();
}
