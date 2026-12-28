import assert from "node:assert/strict";
import test from "node:test";
import { readEvent, reconcilePlan, refundPlan, settlementCSV } from "../src/events.js";

test("locked plans include late payments and changed versions, but never resend settled balances", () => {
  const ticket = { id: "a", phase: "Paid", remaining: "300", version: 1 };
  const orders = [ticket, { ...ticket, id: "b" }, { ...ticket, id: "c" }, { ...ticket, id: "d", phase: "Open", remaining: "0" }];
  const prior = { count: 4, items: refundPlan(orders) };
  prior.items[0].key = "original_key";
  prior.items[0].status = "failed";
  prior.items[1].status = "skipped";
  orders[1] = { ...ticket, id: "b", phase: "Partial", remaining: "100", version: 2 };
  orders[2] = { ...ticket, id: "c", phase: "Refunded", remaining: "0" };
  orders[3] = { ...ticket, id: "d" };
  assert.throws(() => reconcilePlan(prior, { orders, cancelled: false }));
  const { items, changed } = reconcilePlan(prior, { orders, cancelled: true });
  assert.deepEqual(changed.map(item => item.order), ["b", "d"]);
  assert.equal(items[0].key, "original_key");
  assert.equal(items[1].key, "cancel_v2");
  assert.equal(items[3].status, "settled");
});

test("300 orders across 15 pages reconcile without duplicate keys after restart", async () => {
  const tickets = Array.from({ length: 300 }, (_, index) => ({ event: "show", id: String(index), version: 1, phase: "Paid", remaining: "50000000" }));
  const page = (event, offset) => ({ event, cancelled: true, count: tickets.length, orders: tickets.slice(offset, offset + 20) });
  const { orders } = await readEvent("show", page);
  assert.deepEqual(orders, tickets);
  const plan = refundPlan(orders);
  assert.equal(plan.length, 300);
  tickets[0].phase = "Refunded";
  assert.deepEqual(refundPlan((await readEvent("show", page)).orders), plan.slice(1));
  assert.equal(settlementCSV(orders, plan, "USD", "escrow").trim().split("\n").length, 301);
});

test("mixed, overlapping or incomplete pages never become an executable plan", async () => {
  const order = { event: "a", id: "1" };
  for (const orders of [[], [order, order], [order, { event: "b", id: "2" }]]) {
    await assert.rejects(readEvent("a", event => ({ event, orders, count: 2, cancelled: false })));
  }
});
