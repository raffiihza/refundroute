/** Buyer receipts export either live RPC state or a pinned proof snapshot, never a mix of the two. */
import QRCode from "qrcode";
import { api } from "./api.js";
import { $ } from "./ui.js";
import { fromUnits } from "../src/shared.js";
import { check } from "../public/verify.js";

async function liveReceipt(id, params) {
  const config = await api("config");
  const { contract, asset } = config;
  if (config.network !== "testnet" || (params.has("contract") && params.get("contract") !== contract)) {
    throw new Error("This receipt belongs to a different escrow deployment.");
  }
  const [order, events, readiness] = await Promise.all([
    api(`orders/${id}`), api(`orders/${id}/events`).catch(() => []), api("readiness"),
  ]);
  if (!readiness.ready || readiness.contract !== contract || order.id !== id ||
      BigInt(order.paid) !== BigInt(order.refunded) + BigInt(order.released) + BigInt(order.remaining)) {
    throw new Error("The order could not be reconciled.");
  }
  return { source: "live", network: config.network, contract, asset, checkedAt: new Date().toISOString(), order, events };
}

async function recordedReceipt(id, params) {
  const proof = await fetch("/proof.json").then(response => response.json());
  const steps = proof.steps.filter(step => step.args[step.method === "open_ticket" ? 1 : 0] === id);
  const [opened] = steps;
  if (params.get("contract") !== proof.contract || params.get("asset") !== proof.asset || !["open", "open_ticket"].includes(opened?.method) ||
      steps.some(step => step.payer !== opened.payer)) throw new Error("No matching recorded receipt.");
  const total = method => steps.filter(step => step.method === method && step.delta !== 0)
    .reduce((sum, step) => sum + BigInt(step.args[method === "pay" ? 1 : 2]), 0n);
  const paid = total("pay");
  if (!paid || paid !== total("refund")) throw new Error("Incomplete recorded receipt.");
  const order = { id, payer: opened.payer, event: opened.method === "open_ticket" ? opened.args[0] : null,
    paid: String(paid), refunded: String(paid), remaining: "0", released: "0", phase: "Refunded" };
  const events = steps.map(step => ({ type: step.title, ledger: step.ledger, tx: step.hash, at: step.at }));
  const button = $("verify-record");
  button.hidden = false;
  button.onclick = async () => {
    button.disabled = true;
    $("verification").textContent = "Checking every call and transfer…";
    try {
      for (const step of steps) await check(proof, step);
      $("verification").textContent = `${steps.length} recorded transactions match Horizon. This is not a live balance.`;
    } catch (error) {
      $("verification").textContent = `Not verified: ${error.message}`;
    } finally { button.disabled = false; }
  };
  return { source: "recorded", network: "testnet", contract: proof.contract, asset: { code: proof.asset, issuer: proof.issuer },
    recordedAt: steps.at(-1).at, order, events };
}

async function showReceipt() {
  const params = new URLSearchParams(location.search);
  const id = params.get("order");
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Enter a valid order ID.");
  const recorded = params.get("source") === "recorded";
  const receipt = await (recorded ? recordedReceipt : liveReceipt)(id, params);
  const { contract, asset, order, events } = receipt;
  const url = new URL("/receipt.html", location.origin);
  url.search = new URLSearchParams({ order: id, asset: asset.code, contract });
  if (recorded) url.searchParams.set("source", "recorded");
  $("phase").textContent = `${order.phase} · ${asset.code}`;
  for (const field of ["paid", "refunded", "remaining"]) $(field).textContent = fromUnits(order[field]);
  for (const [label, value] of [["Event", order.event], ["Original payer", order.payer], ["Order ID", id],
    ["Released", fromUnits(order.released)], ["Issuer", asset.issuer], ["Escrow", contract]]) {
    const term = document.createElement("dt");
    const description = document.createElement("dd");
    term.textContent = label;
    description.textContent = value || "Single ticket";
    $("facts").append(term, description);
  }
  for (const event of events) {
    const link = document.createElement("a");
    link.href = `https://stellar.expert/explorer/testnet/tx/${event.tx}`;
    link.textContent = `${event.type} ${event.data?.amount ? fromUnits(event.data.amount) : ""} · ledger ${event.ledger} ↗`;
    $("history").append(link);
  }
  if (!events.length) $("history").textContent = "History unavailable. Testnet events can expire.";
  $("download").href = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" }));
  $("download").download = `receipt-${id}.json`;
  $("copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(url.href);
      $("copy").textContent = "Link copied";
    } catch { prompt("Copy this receipt link", url.href); }
  };
  await QRCode.toCanvas($("qr"), url.href, { width: 196, color: { dark: "#173e32" } });
  const timestamp = document.createElement("time");
  timestamp.dateTime = receipt.checkedAt ?? receipt.recordedAt;
  timestamp.textContent = `${timestamp.dateTime.slice(0, 19).replace("T", " ")} UTC`;
  $("state").replaceChildren(recorded ? "Recorded example · not a live balance · " : "Verified against live escrow via Stellar RPC · ", timestamp);
  $("receipt").hidden = false;
}

showReceipt().catch(error => { $("state").textContent = `Not verified: ${error.message}`; });
