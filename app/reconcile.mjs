// Run from a scheduler with the private testnet deployment environment.
// Only an already-cancelled event is eligible; each pass derives its retry
// keys from the remaining tickets, so no local queue or browser is required.
import { escrow } from "./src/escrow.js";
import { readEvent, refundPlan } from "./src/events.js";
import { setTimeout as sleep } from "node:timers/promises";

const event = process.argv[2];
if (!event || !/^[A-Za-z0-9_]{1,32}$/.test(event)) throw new Error("Supply one event ID");
const service = escrow(process.env);
const snapshot = await readEvent(event, service.eventPage);
if (!snapshot.cancelled) throw new Error("Refusing to settle an event that was not cancelled");
for (const item of refundPlan(snapshot.orders)) {
  try {
    const result = await service.refund(item.order, item);
    if (result.replayed) continue;
    let status;
    for (let attempt = 0; attempt < 30; attempt++) {
      await sleep(3000);
      ({ status } = await service.status(result.hash));
      if (["SUCCESS", "FAILED"].includes(status)) break;
    }
    console.log(item.order, result.hash, status);
    if (status !== "SUCCESS") process.exitCode = 1;
  } catch (error) {
    console.error(item.order, error.message);
    process.exitCode = 1;
  }
}
const residual = refundPlan((await readEvent(event, service.eventPage)).orders);
console.log(`${residual.length} outstanding orders`);
if (residual.length) process.exitCode = 1;
