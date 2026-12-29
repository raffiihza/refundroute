// Event cancellation: refund what is left on every selected paid order in one
// run. The plan (order, amount, version, idempotency key) is saved before the
// first refund, so an interrupted run resumes with the same keys and the
// contract answers refunds that already executed with their stored receipt.
// savePlan also accepts the live demo's checkpoint for the selected event.

import { api, settle } from "./api.js";
import { $, amount, esc, setStatus, short, store } from "./ui.js";
import { fromUnits } from "../src/shared.js";

import { readEvent, reconcilePlan, refundPlan, settlementCSV } from "../src/events.js";
let config, event, cancelled, generation = 0;
const planKey = () => `batch.${config?.contract}.${event}`;
export const savePlan = value => store.set(planKey(), value);
export const selectedEvent = () => event;
const LIVE = ["Paid", "Partial"];
const OUTCOME = {
  pending: ["", "Queued"],
  running: ["pending", "Refunding…"],
  done: ["ok", "Refunded"],
  replayed: ["info", "Already refunded (stored receipt)"],
  skipped: ["warn", "Skipped"],
  failed: ["bad", "Failed"],
  settled: ["ok", "No balance due"],
  unknown: ["warn", "Not confirmed"],
};

let orders = null;
let hooks;
let current = null; // order id being refunded in this page session

/** hooks: { busy(): bool, setBusy(name|null), open(id), reset(), log(id, entry), changed() } */
export function init(h) {
  hooks = h;
  $("batch-refresh").onclick = () => load();
  $("batch-run").onclick = () => start();
  $("batch-resume").onclick = () => run();
  $("batch-discard").onclick = () => { store.set(planKey(), null); render(); };
  $("event-form").onsubmit = (action) => {
    action.preventDefault();
    if (hooks.busy() || !config) return;
    selectEvent($("event-id").value);
    hooks.reset();
  };
  $("export").onclick = () => {
    const csv = settlementCSV(orders, plan()?.items ?? [], config.asset.code, config.contract);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    link.download = `${event}-settlement.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  $("batch-rows").onclick = (ev) => {
    const id = ev.target.closest("[data-order]")?.dataset.order;
    if (id) hooks.open(id);
  };
}

export function connect(deployment) {
  config = deployment;
  return selectEvent(store.get(`event.${config.contract}`, `festival_${crypto.randomUUID().slice(0, 8)}`));
}

export function selectEvent(name) {
  event = name;
  store.set(`event.${config.contract}`, event);
  $("event-id").value = event;
  return load();
}

const snapshot = () => readEvent(event, (name, offset) => api(`orders?event=${name}&offset=${offset}`));

export async function load() {
  if (!config) return;
  const request = ++generation;
  orders = null;
  cancelled = false;
  render();
  setStatus($("batch-status"), "Reading event tickets…");
  try {
    const result = await snapshot();
    if (request !== generation) return;
    ({ orders, cancelled } = result);
    setStatus($("batch-status"), "");
  } catch (e) {
    if (request !== generation) return;
    setStatus($("batch-status"), e.message, "bad");
  }
  render();
}

const plan = () => store.get(planKey(), null);
const unfinished = plan => plan?.items.filter(item => !["done", "replayed", "settled"].includes(item.status)) ?? [];
const sum = (list, f) => list.reduce((t, o) => t + BigInt(o[f]), 0n);

function start() {
  const targets = (orders ?? []).filter((o) => LIVE.includes(o.phase) && BigInt(o.remaining) > 0n);
  const total = sum(targets, "remaining");
  if (!orders?.length || (cancelled && !targets.length)) return;
  if (!confirm(`${cancelled ? "Resume" : "Permanently cancel"} ${event}? This stops sales and merchant payouts. Refund ${amount(total)} across ${targets.length} paid order${targets.length === 1 ? "" : "s"}. Released funds cannot be recovered.`)) return;
  savePlan({ count: orders.length, items: refundPlan(orders), locked: cancelled });
  run();
}

async function run() {
  const p = plan();
  if (!p || hooks.busy()) return;
  hooks.setBusy("batch");
  const save = () => { savePlan(p); render(); };
  let failure;
  try {
    if (!p.locked && !cancelled) {
      if (!p.cancelHash) {
        p.cancelHash = (await api(`events/${event}/cancel`, { count: p.count })).hash;
        save();
      }
      const result = await settle(p.cancelHash);
      if (result.status !== "SUCCESS") {
        if (result.status === "FAILED") delete p.cancelHash;
        save();
        throw new Error("Cancellation not confirmed. Refresh before retrying.");
      }
      p.locked = true;
      save();
    }
    for (const item of unfinished(p)) {
      if (!item.hash || item.status === "failed") continue;
      const result = await settle(item.hash, { timeout: 12000 });
      if (result.status === "SUCCESS") item.status = "done";
      if (result.status === "UNKNOWN" && Date.now() - (item.sentAt ?? 0) < 300000) {
        throw new Error("A refund is still pending. Resume to check its transaction again.");
      }
    }
    const locked = await snapshot();
    const { items, changed } = reconcilePlan(p, locked);
    ({ orders, cancelled } = locked);
    render();
    if (changed.length && !confirm(`Sales are locked. ${changed.length} new or changed refunds: ${amount(sum(changed, "amount"))}. Approve the revised total of ${amount(sum(orders, "remaining"))} for ${event}?`)) {
      throw new Error("Sales locked. Review the updated balances, then resume to approve outstanding refunds.");
    }
    p.items = items;
    p.locked = true;
    save();
    for (const item of unfinished(p)) {
      item.status = "running";
      current = item.order;
      save();
      const title = `Event cancelled: refund ${amount(item.amount)}`;
      try {
        const r = await api(`orders/${item.order}/refunds`, {
          amount: item.amount, expected_version: item.version, idempotency_key: item.key,
        });
        if (r.replayed) {
          Object.assign(item, { status: "replayed", note: "The contract returned the stored receipt; nothing was sent." });
        } else {
          Object.assign(item, { hash: r.hash, sentAt: Date.now() });
          save();
          const result = await settle(r.hash);
          item.status = result.status === "SUCCESS" ? "done" : result.status.toLowerCase();
          item.note = item.status === "done" ? "" : `Transaction ${result.status}`;
        }
      } catch (e) {
        Object.assign(item, { status: e.code === "WrongVersion" ? "skipped" : "failed", note: `${e.code}: ${e.message}` });
      }
      save();
      hooks.log(item.order, {
        kind: OUTCOME[item.status][0] || "info",
        title: item.status === "replayed" ? `${title}: already done` : `${title}: ${OUTCOME[item.status][1].toLowerCase()}`,
        detail: item.note || `Batch run, request key ${item.key}`,
        hash: item.hash,
      });
    }
  } catch (error) {
    failure = error.message;
  } finally {
    current = null;
    await load();
    hooks.setBusy(null);
    if (failure) setStatus($("batch-status"), failure, "bad");
    hooks.changed();
  }
}

export function render() {
  const list = orders ?? [];
  const p = plan();
  const items = new Map((p?.items ?? []).map((i) => [i.order, i]));
  const live = list.filter((o) => LIVE.includes(o.phase) && BigInt(o.remaining) > 0n);
  const paid = list.filter((o) => BigInt(o.paid) > 0n);
  const tiles = [
    ["Paid orders", String(paid.length)],
    ["Paid in", fromUnits(sum(paid, "paid"))],
    ["Refunded", fromUnits(sum(paid, "refunded"))],
    ["Released", fromUnits(sum(paid, "released"))],
    ["Left to refund", fromUnits(sum(live, "remaining"))],
  ];
  $("batch-impact").innerHTML = tiles.map(([k, v], i) => `<div${i === 4 ? ' class="key"' : ""}><dt>${k}</dt><dd>${v}</dd></div>`).join("");

  $("batch-rows").innerHTML = !orders
    ? '<tr><td colspan="6" class="empty">Loading…</td></tr>'
    : !list.length
      ? '<tr><td colspan="6" class="empty">No tickets for this event yet.</td></tr>'
      : list.map((o) => {
        const item = items.get(o.id);
        const [kind, label] = !item ? ["", ""]
          : item.status === "running" && current !== o.id ? ["warn", "Not confirmed"] : OUTCOME[item.status];
        return `<tr>
          <td><button class="link mono" data-order="${o.id}" type="button" title="Open order ${o.id}">${short(o.id, 6)}</button></td>
          <td class="mono hide-sm" title="${esc(o.payer)}">${short(o.payer)}</td>
          <td class="num">${fromUnits(o.paid)}</td>
          <td class="num hide-sm">${fromUnits(o.refunded)}</td>
          <td class="num strong">${LIVE.includes(o.phase) ? fromUnits(o.remaining) : "—"}</td>
          <td><span class="pill" data-phase="${esc(o.phase)}" data-hold="${o.hold}">${esc(o.hold ? `${o.phase} · frozen` : o.phase)}</span>
            ${label ? `<span class="run ${kind}" title="${esc(item.note ?? "")}">${label}</span>` : ""}</td>
        </tr>`;
      }).join("");

  const busy = hooks.busy();
  const left = unfinished(p);
  const total = sum(live, "remaining");
  const btn = $("batch-run");
  $("event-name").textContent = event ?? "…";
  $("checkout-event").textContent = event ?? "…";
  $("event-state").textContent = !orders ? "Not loaded" : cancelled ? "Cancelled" : "Open";
  $("event-id").disabled = $("event-switch").disabled = Boolean(busy);
  $("asset-choice").disabled = Boolean(busy);
  $("export").disabled = Boolean(busy) || !list.length;
  btn.disabled = Boolean(busy) || !list.length || (cancelled && !live.length) || left.length > 0;
  btn.setAttribute("aria-busy", String(busy && hooks.busy() === "batch"));
  btn.textContent = live.length ? `${cancelled ? "Refund" : "Cancel & refund"} ${amount(total)} · ${live.length} order${live.length === 1 ? "" : "s"}` : !cancelled && list.some(order => order.phase === "Open") ? "Cancel sales" : "Nothing left to refund";
  if (!live.length && !list.some(order => order.phase === "Open")) btn.disabled = true;
  $("batch-refresh").disabled = busy;

  const resume = $("batch-resume-box");
  resume.hidden = !orders || !p || (!left.length && p.locked) || Boolean(busy);
  if (!resume.hidden) {
    $("batch-resume-text").textContent = `Run interrupted. ${live.length} outstanding · ${amount(total)}. Resume checks the ledger first and reuses request IDs for unchanged refunds.`;
  }
  const done = orders && cancelled && !live.length && p && !left.length ? p.items : null;
  if (cancelled && live.length && !busy && !$("batch-status").textContent) {
    setStatus($("batch-status"), `Sales locked. ${amount(total)} still outstanding across ${live.length} order${live.length === 1 ? "" : "s"}.`, "warn");
  }
  if (done && !busy && !$("batch-status").textContent) {
    const count = (s) => done.filter((i) => i.status === s).length;
    setStatus($("batch-status"), `Last run: ${count("done")} refunded, ${count("replayed") + count("settled")} already refunded. No balance outstanding.`, "ok");
  }
}
