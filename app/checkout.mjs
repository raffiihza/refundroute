// Server-side ticketing integration: createCheckout returns a buyer link only
// after the ledger confirms the ticket. Keep the sales key off the client.
import { setTimeout as sleep } from "node:timers/promises";
import { toUnits } from "./src/shared.js";

export async function createCheckout({ origin, event, payer, price, asset, salesKey, payMinutes = 10, disputeMinutes = 1440 }) {
  const site = new URL(origin);
  if (site.protocol !== "https:" && site.hostname !== "localhost") throw new Error("Use HTTPS or localhost");
  const headers = { "Content-Type": "application/json" };
  if (asset) headers["X-RefundRoute-Asset"] = asset;
  if (salesKey) headers.Authorization = `Bearer ${salesKey}`;
  const response = await fetch(`${site.origin}/api/orders`, { method: "POST", headers, redirect: "error",
    body: JSON.stringify({ event, payer, price: String(toUnits(price)), pay_minutes: payMinutes, dispute_minutes: disputeMinutes }) });
  const ticket = await response.json();
  if (!response.ok) throw new Error(ticket.error.message);
  for (let attempt = 0; attempt < 30; attempt++) {
    await sleep(3000);
    const receipt = await fetch(`${site.origin}/api/transactions/${ticket.hash}`, { headers, redirect: "error" });
    if (!receipt.ok) continue;
    const { status } = await receipt.json();
    if (status === "FAILED") throw new Error(`Ticket failed: ${ticket.hash}`);
    if (status === "SUCCESS") {
      const link = new URL(site.origin);
      if (asset) link.searchParams.set("asset", asset);
      link.hash = `order=${ticket.id}`;
      return { ...ticket, url: link.href };
    }
  }
  throw new Error(`Check the pending ticket before retrying: ${ticket.id} / ${ticket.hash}`);
}
