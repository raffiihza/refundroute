// Event cancellation: refund what is left on every recent paid order in one
// run. The plan (order, amount, version, idempotency key) is saved before the
// first refund, so an interrupted run resumes with the same keys and the
// contract answers refunds that already executed with their stored receipt.

import { api, settle } from "./api.js";
import { $, amount, esc, setStatus, short, store } from "./ui.js";
import { fromUnits } from "../src/shared.js";

const PLAN = "batch";
const LIVE = ["Paid", "Partial"];
const OUTCOME = {
  pending: ["", "Queued"],
  running: ["pending", "Refunding…"],
  done: ["ok", "Refunded"],
  replayed: ["info", "Already refunded (stored receipt)"],
  skipped: ["warn", "Skipped"],
  failed: ["bad", "Failed"],
};

let orders = null;
let hooks;
let current = null; // order id being refunded in this page session

/** hooks: { busy(): bool, setBusy(name|null), open(id), log(id, entry), changed() } */
export function init(h) {
  hooks = h;
  $("batch-refresh").onclick = () => load();
  $("batch-run").onclick = () => start();
  $("batch-resume").onclick = () => run();
  $("batch-discard").onclick = () => { store.set(PLAN, null); render(); };
  $("batch-rows").onclick = (ev) => {
    const id = ev.target.closest("[data-order]")?.dataset.order;
    if (id) hooks.open(id);
  };
}

export async function load() {
  setStatus($("batch-status"), orders ? "" : "Loading recent orders…");
  try {
    orders = (await api("orders")).orders;
    setStatus($("batch-status"), "");
  } catch (e) {
    setStatus($("batch-status"), e.message, "bad");
  }
  render();
}

const plan = () => store.get(PLAN, null);
const unfinished = (p) => p?.items.filter((i) => ["pending", "running"].includes(i.status)) ?? [];
const sum = (list, f) => list.reduce((t, o) => t + BigInt(o[f]), 0n);

function start() {
  const targets = (orders ?? []).filter((o) => LIVE.includes(o.phase) && BigInt(o.remaining) > 0n);
  const total = sum(targets, "remaining");
  if (!targets.length) return;
  if (!confirm(`Refund ${amount(total)} to ${targets.length} buyer${targets.length > 1 ? "s" : ""}? Each refund goes to the account bound at checkout.`)) return;
  store.set(PLAN, {
    at: Date.now(),
    items: targets.map((o) => ({ order: o.id, amount: o.remaining, version: o.version, key: crypto.randomUUID(), status: "pending" })),
  });
  run();
}

async function run() {
  const p = plan();
  if (!p || hooks.busy()) return;
  hooks.setBusy("batch");
  const save = () => { store.set(PLAN, p); render(); };
  try {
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
          const s = await settle(r.hash);
          Object.assign(item, { hash: r.hash, status: s.status === "SUCCESS" ? "done" : "failed", note: s.status === "SUCCESS" ? "" : `Transaction ${s.status}` });
        }
      } catch (e) {
        Object.assign(item, { status: e.code === "WrongVersion" ? "skipped" : "failed", note: `${e.code}: ${e.message}` });
      }
      save();
      hooks.log(item.order, {
        kind: OUTCOME[item.status][0] || "info",
        title: item.status === "replayed" ? `${title}: already done` : `${title}: ${OUTCOME[item.status][1].toLowerCase()}`,
        detail: item.note || `Batch run, request key ${item.key.slice(0, 8)}`,
        hash: item.hash,
      });
    }
  } finally {
    current = null;
    hooks.setBusy(null);
    await load();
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
      ? '<tr><td colspan="6" class="empty">No orders in the last two days.</td></tr>'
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
  btn.disabled = busy || !live.length || left.length > 0;
  btn.setAttribute("aria-busy", String(busy && hooks.busy() === "batch"));
  btn.textContent = live.length ? `Refund ${amount(total)} to ${live.length} buyer${live.length > 1 ? "s" : ""}` : "Nothing left to refund";
  $("batch-refresh").disabled = busy;

  const resume = $("batch-resume-box");
  resume.hidden = !left.length || busy;
  if (left.length) {
    $("batch-resume-text").textContent = `A run stopped with ${left.length} of ${p.items.length} refunds not confirmed. Resuming reuses the same request ids, so nobody is paid twice.`;
  }
  const done = p && !left.length ? p.items : null;
  if (done && !busy && !$("batch-status").textContent) {
    const count = (s) => done.filter((i) => i.status === s).length;
    setStatus($("batch-status"), `Last run: ${count("done")} refunded, ${count("replayed")} already refunded, ${count("skipped")} skipped, ${count("failed")} failed.`, count("failed") ? "bad" : "ok");
  }
}
