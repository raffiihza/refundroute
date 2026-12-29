// RefundRoute UI: buyer lane (browser wallet signs pay / freeze), merchant
// console (server signs open / refund / release), activity timeline merged
// from on-chain events and local attempts, and guided ticket and event demos.

import { ApiError, api, assetRoute, settle, setStaffKey } from "./api.js";
import * as batch from "./batch.js";
import { journey } from "./journey.js";
import { $, amount, esc, setStatus, setToken, short, store, utc, utcFromMs } from "./ui.js";
import * as wallet from "./wallet.js";
import { fromUnits, toUnits } from "../src/shared.js";

const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newKey = () => crypto.randomUUID();
const savedOrder = assetRoute ? `order.${assetRoute}` : "order";
const assetText = text => text.replaceAll("TUSD7", state.config?.asset.code ?? "TUSD7");

const state = {
  config: null,
  kp: wallet.load(),
  balances: null,
  order: null,
  events: [],
  pay: null, // prepared pay envelope {id, xdr, fee}
  refundKey: newKey(),
  lastRefund: null, // {order, key, amount, version, request}
  busy: null,
  held: null, // simulated case id when checkout was stopped
  demo: null,
};

const me = () => state.kp?.publicKey();
const mine = () => state.order && state.order.payer === me();
const refundable = () => ["Paid", "Partial"].includes(state.order?.phase);
const left = (ts) => {
  const s = Number(ts) - now();
  if (s <= 0) return null;
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
};

/* ---------- activity log (local attempts, per order or demo event) ---------- */

const logOf = (id) => store.get(`log.${id}`, []);
const eventLog = () => `event.${state.config.contract}.${batch.selectedEvent()}`;
function log(id, entry) {
  const items = logOf(id);
  const at = Date.now();
  const item = { id: `${at}-${Math.random().toString(36).slice(2, 6)}`, at, ...entry };
  items.push(item);
  store.set(`log.${id}`, items.slice(-50));
  renderTimeline();
  announce(entry.title);
  return item.id;
}
function updateLog(orderId, itemId, patch) {
  store.set(`log.${orderId}`, logOf(orderId).map((e) => (e.id === itemId ? { ...e, ...patch } : e)));
  renderTimeline();
}

/* ---------- actions ---------- */

/** Runs `fn` as the single in-flight action; errors land in `statusEl`. */
async function run(name, statusEl, fn) {
  if (state.busy) return false;
  if (state.demo?.done) closeDemo();
  state.busy = name;
  setStatus(statusEl, "");
  render();
  try {
    await fn();
    return true;
  } catch (e) {
    setStatus(statusEl, e.message, "bad");
    return false;
  } finally {
    state.busy = null;
    render();
  }
}

/** Submits nothing itself: waits for `hash`, logs the outcome, reloads. */
async function track(hash, title, detail = "") {
  const orderId = state.order.id;
  const item = log(orderId, { kind: "pending", title, detail: detail || "Submitted, waiting for the ledger", hash });
  const r = await settle(hash);
  if (r.status === "SUCCESS") {
    updateLog(orderId, item, { kind: "ok", detail: detail || "Recorded on-chain" });
  } else {
    const message = r.status === "FAILED" ? r.error.message : "No final result yet. It will show here once the ledger has it.";
    updateLog(orderId, item, { kind: r.status === "FAILED" ? "bad" : "warn", detail: message });
  }
  await Promise.all([loadOrder(orderId), refreshWallet()]);
  batch.load();
  if (r.status !== "SUCCESS") throw new Error(`${title}: ${r.status === "FAILED" ? "failed on-chain" : "still pending"}`);
  return r;
}

/** Logs a contract rejection (nothing was submitted) and rethrows. */
function rejected(e, title) {
  if (e instanceof ApiError && e.rejected) {
    log(state.order.id, { kind: "bad", title: `${title} · refused by the contract`, detail: `${e.code}: ${e.message} Nothing was sent.` });
    if (e.code === "WrongVersion") loadOrder(state.order.id);
  }
  throw e;
}

async function fundWallet() {
  const status = $("wallet-status");
  setStatus(status, "Funding with Friendbot…");
  let r = await api(`wallets/${me()}/fund`, {});
  if (r.sign) {
    setStatus(status, assetText("Adding the TUSD7 trustline and receiving 1,000 TUSD7…"));
    r = await api(`wallets/${me()}/fund`, { signed: await wallet.signSetup(state.kp, r.sign, state.config.passphrase, state.config.asset) });
  }
  state.balances = r.wallet;
  setStatus(status, "Wallet ready.", "ok");
}

async function refreshWallet() {
  if (!state.kp) return;
  state.balances = await api(`wallets/${me()}`).catch(() => state.balances);
  renderWallet();
  renderBuyer();
}

async function openOrder({ price, payMinutes, disputeMinutes }) {
  setStatus($("checkout-status"), "The merchant is opening your order on-chain…");
  const r = await api("orders", { event: batch.selectedEvent(), payer: me(), price: String(price), pay_minutes: payMinutes, dispute_minutes: disputeMinutes });
  state.order = { id: r.id, payer: me(), phase: "Opening" };
  state.events = [];
  if (state.demo?.walletReady) log(r.id, state.demo.walletReady);
  if (!$("app").hidden) history.replaceState(null, "", `#order=${r.id}`);
  await track(r.hash, `Order opened for ${amount(price)}`, `Bound to ${short(me())} before any money moved`);
  setStatus($("checkout-status"), "");
}

async function preparePay() {
  const o = state.order;
  const { xdr } = await api(`orders/${o.id}/pay`, { payer: me() });
  state.pay = { id: o.id, xdr, fee: wallet.maxFee(xdr, state.config.passphrase), at: Date.now() };
}

async function pay() {
  const o = state.order;
  // The envelope is prepared when the order loads and expires after five minutes.
  if (state.pay?.id !== o.id || Date.now() - state.pay.at > 240_000) await preparePay();
  const signed = await wallet.signCall(state.kp, state.pay.xdr, state.config.passphrase, {
    contract: state.config.contract,
    method: "pay",
    args: [o.id, o.price, state.config.sac, o.dispute_until],
  });
  state.pay = null;
  const { hash } = await api("transactions", { xdr: signed });
  await track(hash, `Paid ${amount(o.price)} into escrow`, "Signed in this browser after checking the terms");
}

async function hold(active) {
  const o = state.order;
  const title = active ? "Payout frozen by the buyer" : "Buyer lifted the freeze";
  try {
    const { xdr } = await api(`orders/${o.id}/hold`, {
      payer: me(), active, expected_version: o.version, expected_remaining: o.remaining,
    });
    const signed = await wallet.signCall(state.kp, xdr, state.config.passphrase, {
      contract: state.config.contract,
      method: active ? "flag" : "clear_hold",
      args: active ? [o.id, o.version] : [o.id, o.version, o.remaining],
    });
    const { hash } = await api("transactions", { xdr: signed });
    await track(hash, title);
  } catch (e) {
    rejected(e, active ? "Freeze" : "Lift freeze");
  }
}

async function refund(units, { key = state.refundKey, version = state.order.version } = {}) {
  const o = state.order;
  const title = `Refund ${amount(units)}`;
  let r;
  try {
    r = await api(`orders/${o.id}/refunds`, { amount: String(units), expected_version: version, idempotency_key: key });
  } catch (e) {
    rejected(e, title);
  }
  const request = `R-${r.request.slice(0, 6)}`;
  if (r.replayed) {
    log(o.id, {
      kind: "info",
      title: `Resent ${request}: the contract returned its stored receipt`,
      detail: `No second transfer. Receipt: ${fromUnits(r.receipt.value)} refunded at v${r.receipt.expected_version}, ${fromUnits(r.receipt.remaining)} left.`,
    });
    return;
  }
  state.lastRefund = { order: o.id, key, amount: units, version, request: r.request };
  state.refundKey = newKey();
  $("refund-amount").value = "";
  await track(r.hash, `${title} to the buyer`, `Request ${request} approved at v${version}`);
}

async function release() {
  const o = state.order;
  try {
    const { hash } = await api(`orders/${o.id}/release`, { expected_version: o.version });
    await track(hash, BigInt(o.remaining) > 0n ? `Released ${amount(o.remaining)} to the merchant` : "Order closed");
  } catch (e) {
    rejected(e, "Release");
  }
}

async function expire() {
  const { hash } = await api(`orders/${state.order.id}/expire`, {});
  await track(hash, "Unpaid order closed");
}

async function loadOrder(id) {
  try {
    const o = await api(`orders/${id}`);
    if (id !== state.order?.id) return;
    state.order = o;
    store.set(savedOrder, id);
    api(`orders/${id}/events`).then((ev) => {
      if (state.order?.id === id) { state.events = ev; renderTimeline(); }
    }, () => {});
    if (o.phase === "Open" && mine() && state.pay?.id !== id && o.pay_until > now()) {
      preparePay().then(renderBuyer, (e) => setStatus($("buyer-status"), e.message, "bad"));
    }
  } catch (e) {
    if (e.code === "NotFound" && state.order?.id === id && state.order.phase !== "Opening") {
      state.order = null;
      setStatus($("lookup-status"), "No order with that id on this escrow.", "bad");
    }
  }
  render();
}

function selectOrder(id) {
  if (state.demo?.done) closeDemo();
  setStatus($("lookup-status"), "");
  if (state.order?.id === id) return loadOrder(id);
  state.order = { id, phase: "Loading" };
  state.events = [];
  state.pay = null;
  state.held = null;
  return loadOrder(id);
}

function newOrder() {
  if (state.demo?.done) closeDemo();
  state.order = null;
  state.pay = null;
  state.lastRefund = null;
  state.refundKey = newKey();
  for (const name of ["lookup", "buyer", "refund", "payout", "checkout"]) setStatus($(`${name}-status`), "");
  state.events = [];
  state.held = null;
  store.set(savedOrder, null);
  history.replaceState(null, "", "#app");
  render();
}

/* ---------- guided demo ---------- */

function scheduleNextStep(demo) {
  clearTimeout(demo.timer);
  if (!demo.advance) return;
  const countdown = $("demo-countdown");
  if (demo.paused) {
    countdown.textContent = "Paused";
    return;
  }
  const deadline = performance.now() + (demo.event ? 2000 : 6000);
  const action = demo.step === demo.total ? "Auto finish" : "Auto next";
  function tick() {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return demo.advance();
    const seconds = Math.ceil(remaining / 1000);
    countdown.textContent = `${action} in ${seconds} ${seconds === 1 ? "second" : "seconds"}`;
    demo.timer = setTimeout(tick, Math.ceil(remaining - (seconds - 1) * 1000));
  }
  tick();
}

function showDemoResult(demo, text) {
  return new Promise((resolve) => {
    demo.text = text;
    demo.advance = () => {
      clearTimeout(demo.timer);
      $("demo-countdown").textContent = "";
      demo.advance = null;
      resolve();
    };
    scheduleNextStep(demo);
    renderDemo();
  });
}

function startGuide(total, event) {
  newOrder();
  const demo = { event, step: 1, total, buyers: [], text: "Preparing test wallets…" };
  state.demo = demo;
  $("demo-bar").hidden = $("live-demo").hidden = false;
  $("guide-title").textContent = event ? "Event cancellation" : "Single-ticket refund";
  setStatus($("live-status"), "");
  if (event) $("live-demo").after($("activity"));
  renderDemo();
  return demo;
}

function closeDemo() {
  state.demo = null;
  $("demo-bar").hidden = $("live-demo").hidden = true;
  $("workspace").append($("activity"));
  renderTimeline();
}

function renderSummary(demo) {
  const buyers = demo.event ? demo.buyers : state.order?.price ? [{
    order: state.order.id, paid: Number(state.order.paid) / 1e7, returned: Number(state.order.refunded) / 1e7,
  }] : [];
  const paid = buyers.reduce((sum, buyer) => sum + buyer.paid, 0);
  const returned = buyers.reduce((sum, buyer) => sum + buyer.returned, 0);
  $("guide-paid").textContent = paid;
  $("guide-returned").textContent = returned;
  $("guide-left").textContent = paid - returned;
  const phase = demo.stopped ? "Stopped" : demo.checkpoint ? "Checkpoint" : demo.done ? "Complete" : demo.cancelled ? "Cancelled" : "Testnet";
  $("guide-state").textContent = `${state.config.asset.code} · ${phase}`;
  $("guide-state").className = `tag ${demo.stopped || demo.checkpoint ? "warn" : demo.done ? "ok" : ""}`;
  $("live-results").replaceChildren(...buyers.map((buyer, index) => {
    const row = document.createElement("div");
    const label = document.createElement("strong");
    label.textContent = demo.event ? `Buyer ${index + 1}` : "Your ticket";
    const detail = document.createElement("span");
    detail.textContent = buyer.paid ? `${buyer.paid} paid · ${buyer.returned} refunded · ${buyer.paid - buyer.returned} left` : buyer.order ? "Ticket opened" : "Wallet funded";
    row.append(label, detail);
    if (buyer.order) {
      const link = document.createElement("a");
      link.href = receiptURL(buyer.order, state.config.asset.code);
      link.textContent = "Buyer receipt ↗";
      link.setAttribute("aria-label", `${label.textContent} receipt`);
      link.target = "_blank";
      link.rel = "noopener";
      row.append(link);
    }
    return row;
  }));
}

function recordMilestone(demo, step) {
  if (step.method === "fund") demo.buyers.push({ payer: step.payer, paid: 0, returned: 0 });
  const index = demo.buyers.findIndex(buyer => buyer.payer === step.payer);
  const buyer = demo.buyers[index];
  const label = `Buyer ${index + 1}`;
  const token = state.config.asset.code;
  switch (step.method) {
    case "fund": return [`${label} · wallet funded`, `Temporary test wallet ${short(step.payer)}`];
    case "open_ticket":
      buyer.order = step.order;
      return [`${label} · ticket opened`, `Refunds can only go to ${short(step.payer)}.`];
    case "pay":
      buyer.paid = -step.delta;
      return [`${label} paid ${buyer.paid} ${token}`, "The contract holds this payment in escrow."];
    case "cancel":
      demo.cancelled = true;
      return ["Event cancelled", "New sales and merchant payouts are locked."];
    case "refund":
      buyer.returned += step.delta;
      return [`${label} received ${step.delta} ${token}`, `${buyer.paid - buyer.returned} ${token} left on this ticket.`];
    case "replay": return ["Buyer 1 · safe retry", "Stored receipt returned. No second transfer."];
  }
}

async function runCancellation() {
  const event = `live_${crypto.randomUUID().slice(0, 8)}`;
  const checkpoint = $("live-pause").checked ? batch.savePlan : null;
  const demo = startGuide(checkpoint ? 9 : 12, event);
  const status = $("live-status");
  batch.selectEvent(event);
  reveal("live-demo");
  const success = await run("cancellation", status, async () => {
    const result = await journey(state.config, event, async (message, step) => {
      if (step) {
        const [title, detail] = recordMilestone(demo, step);
        log(eventLog(), { title, detail, kind: step.method === "replay" ? "info" : "ok", hash: step.hash });
        if (demo.step === demo.total && checkpoint) return;
        if (!demo.stopped) await showDemoResult(demo, `${title}. ${detail}`);
        if (!demo.stopped) demo.step++;
      } else {
        demo.text = message;
        renderDemo();
      }
      if (demo.stopped) throw new Error("Demo stopped. Review any outstanding tickets in Bulk refunds.");
    }, { checkpoint });
    demo.checkpoint = result.paused;
    demo.text = result.paused ? "Checkpoint saved. 40 remains for buyer 2." : "Both wallets restored. The retry moved no extra funds.";
    const detail = result.paused ? "Checkpoint saved. Reopen this app in the same browser and choose Bulk refunds → Resume run." : "Both wallets restored · 100 returned, 0 in escrow. Open either receipt to verify the transfers.";
    setStatus(status, detail, "ok");
    log(eventLog(), { title: result.paused ? "Checkpoint saved" : "Both tickets reconciled", detail, kind: result.paused ? "info" : "ok" });
  });
  if (!success) {
    const title = demo.stopped ? "Demo stopped" : "Demo interrupted";
    log(eventLog(), { title, detail: status.textContent, kind: demo.stopped ? "warn" : "bad" });
    demo.text = demo.stopped ? "No further steps will run." : "See Activity for details.";
    if (demo.stopped) setStatus(status, "Review outstanding tickets in Bulk refunds.");
    demo.stopped = true;
  }
  demo.done = true;
  renderDemo();
  await batch.load();
}

async function runDemo() {
  batch.selectEvent(`demo_${crypto.randomUUID().slice(0, 8)}`);
  const refundStep = (text) => async () => {
    $("refund-amount").value = text;
    setStatus($("refund-status"), "");
    renderRefund();
    await sleep(700);
    try {
      await refund(toUnits(text));
    } catch (e) {
      setStatus($("refund-status"), e.message, "bad");
      throw e;
    }
  };
  const steps = [
    ["Preparing your test wallet…", "Your wallet is ready. You’ll use test tokens to buy a ticket.", "wallet-card", async () => {
      if (!state.kp) state.kp = wallet.create();
      if (!state.balances?.token || BigInt(state.balances.token) < toUnits("100")) await fundWallet();
      demo.walletReady = { at: Date.now(), title: "Test wallet ready", detail: `Buyer ${short(me())}`, kind: "ok" };
    }],
    ["Opening a 100 TUSD7 order…", "The order is tied to your wallet. Refunds can’t go anywhere else.", "checkout-card", () => openOrder({ price: toUnits("100"), payMinutes: 2, disputeMinutes: 3 })],
    ["Checking the terms and signing your payment…", "You paid 100 TUSD7. Escrow holds it until a refund or payout.", "buyer-order-card", async () => { await sleep(1200); await pay(); }],
    ["Returning 70 TUSD7 to your wallet…", "You got 70 TUSD7 back. That leaves 30 in escrow.", "refund-card", refundStep("70")],
    ["Trying to refund another 50 TUSD7…", "Refund refused. Only 30 TUSD7 remained, so the contract rejected the request for 50. Nothing moved.", "refund-card", async () => {
      try { await refundStep("50")(); } catch (e) { if (e.code === "OverLimit") return; throw e; }
      throw new Error("Expected the contract to refuse the 50.00 refund");
    }],
    ["Returning the last 30 TUSD7…", "You got the last 30 TUSD7 back. Your full 100 has been refunded.", "refund-card", refundStep("30")],
    ["Retrying the same 30 TUSD7 request…", "No double refund. The contract returned the original receipt instead of sending another 30 TUSD7.", "refund-card", async () => {
      await sleep(600);
      await refund(state.lastRefund.amount, state.lastRefund);
    }],
  ];
  const demo = startGuide(steps.length);
  try {
    for (const [index, [text, result, card, runStep]] of steps.entries()) {
      if (demo.stopped) break;
      Object.assign(demo, { step: index + 1, text });
      renderDemo();
      reveal(card);
      state.busy = "demo";
      render();
      await runStep();
      if (!demo.stopped) await showDemoResult(demo, result);
    }
    demo.text = demo.stopped ? "Demo stopped. No more steps will run."
      : "You paid 100 TUSD7 and got 70 + 30 back. See the refused refund and safe retry in Activity.";
  } catch (e) {
    demo.text = `Stopped: ${e.message}`;
    demo.stopped = true;
  } finally {
    state.busy = null;
    demo.done = true;
    renderDemo();
    render();
    if (!demo.stopped) {
      $("live-demo").after($("activity"));
      reveal("live-demo");
    }
  }
}

/* ---------- rendering ---------- */

/** Scrolls a card into view below the sticky bars, unless it already is. */
function reveal(id) {
  if ($("app").hidden) return;
  const r = $(id).getBoundingClientRect();
  const offset = document.querySelector(".topbar").offsetHeight + $("demo-bar").offsetHeight + 24;
  if (r.top >= offset && r.bottom <= innerHeight) return;
  scrollBy({ top: r.top - offset, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

function announce(text) {
  $("announce").textContent = text;
}

function busy(el, name) {
  el.setAttribute("aria-busy", String(state.busy === name));
}

function render() {
  renderWallet();
  renderBuyer();
  renderLedger();
  renderRefund();
  renderPayout();
  renderCases();
  renderTimeline();
  batch.render();
  $("demo-start").disabled = Boolean(state.busy) || !state.config;
  $("live-pause").disabled = $("live-start").disabled = $("demo-start").disabled;
  $("try-live").disabled = $("try-demo").disabled = Boolean(state.busy);
  for (const link of document.querySelectorAll(".receipt-link")) {
    link.hidden = !state.order?.price;
    if (!link.hidden) link.href = receiptURL(state.order.id, state.config.asset.code);
  }
}

const receiptURL = (order, asset) => `/receipt.html?${new URLSearchParams({ order, asset, contract: state.config.contract })}`;

function renderDemo() {
  const d = state.demo;
  renderSummary(d);
  $("demo-step").textContent = d.done ? (d.stopped ? "Stopped" : d.checkpoint ? "Saved" : "Complete") : `Step ${d.step} of ${d.total}`;
  $("demo-text").textContent = assetText(d.text);
  $("demo-progress").style.width = `${(d.step / d.total) * 100}%`;
  $("demo-progress").parentElement.setAttribute("aria-valuenow", Math.round(d.step / d.total * 100));
  if (!d.advance) $("demo-countdown").textContent = d.paused && !d.done && !d.stopped ? "Pausing after this step…" : "";
  $("demo-pause").hidden = $("demo-next").hidden = d.done || d.stopped;
  $("demo-pause").textContent = d.paused ? "Resume" : "Pause";
  $("demo-next").disabled = !d.advance;
  $("demo-next").textContent = d.step === d.total ? "Finish" : "Next";
  $("demo-stop").textContent = d.done ? "Close" : "Stop";
}

function renderWallet() {
  const b = state.balances;
  $("wallet-none").hidden = Boolean(state.kp);
  $("wallet-ready").hidden = !state.kp;
  $("wallet-connect").disabled = $("wallet-create").disabled = Boolean(state.busy);
  busy($("wallet-create"), "wallet");
  busy($("wallet-connect"), "connect");
  const tag = $("wallet-tag");
  if (!state.kp) { tag.textContent = ""; tag.className = "tag"; return; }
  const funded = b?.token != null;
  const spendable = funded && BigInt(b.token) > 0n;
  tag.textContent = !b ? "" : spendable ? "Funded" : "Needs funding";
  tag.className = `tag ${spendable ? "ok" : "warn"}`;
  $("wallet-token").textContent = b ? (funded ? fromUnits(b.token) : "0.00") : "…";
  $("wallet-xlm").textContent = b ? `${fromUnits(b.xlm)} XLM` : "";
  $("wallet-address").textContent = me();
  const low = !b || !funded || BigInt(b.token) < toUnits("100");
  $("wallet-topup").hidden = !low;
  $("wallet-topup").textContent = funded ? assetText("Top up TUSD7") : "Fund wallet";
  $("wallet-topup").disabled = Boolean(state.busy);
  busy($("wallet-topup"), "wallet");
  $("wallet-forget").textContent = state.kp.signEnvelope ? "Disconnect wallet" : "Forget wallet";
}

function phaseLabel(o) {
  if (!o?.phase || o.phase === "Loading") return "";
  if (o.phase === "Opening") return "Opening…";
  return o.hold ? `${o.phase} · frozen` : o.phase;
}

function setPill(el, o) {
  el.textContent = phaseLabel(o);
  el.dataset.phase = o?.phase ?? "";
  el.dataset.hold = String(Boolean(o?.hold));
}

function fact(label, value, cls = "") {
  return `<dt>${esc(label)}</dt><dd class="${cls}">${value}</dd>`;
}

function renderBuyer() {
  const o = state.order;
  const showOrder = Boolean(o) && !state.held;
  $("held-card").hidden = !state.held;
  $("checkout-card").hidden = showOrder || Boolean(state.held);
  $("buyer-order-card").hidden = !showOrder;
  $("held-case").textContent = state.held ?? "";

  const source = document.querySelector("input[name=source]:checked").value;
  const submit = $("checkout-submit");
  const unfunded = Boolean(state.balances) && BigInt(state.balances.token ?? 0) === 0n;
  submit.disabled = Boolean(state.busy) || (source === "wallet" && (!state.kp || unfunded));
  submit.textContent = source === "exchange" ? "Continue" : !state.kp ? "Create a wallet first" : unfunded ? "Fund your wallet first" : "Continue to checkout";
  busy(submit, "open");
  $("terms-pay").textContent = $("checkout-pay").value || "?";
  $("terms-dispute").textContent = $("checkout-dispute").value || "?";
  busy($("pay-submit"), "pay");
  busy($("hold-submit"), "hold");
  if (!showOrder) return;

  setPill($("buyer-phase"), o);
  const ready = o.price !== undefined;
  const isMine = mine();
  $("buyer-foreign").hidden = !ready || isMine;
  $("buyer-foreign-payer").textContent = o.payer ?? "";
  $("buyer-order-title").textContent = o.phase === "Open" || o.phase === "Opening" ? "Review and pay"
    : refundable() ? "Your order" : "Order closed";

  const cfg = state.config;
  const lock = `<span class="lock">${esc(o.payer ?? "")}</span>`;
  let facts = "";
  if (!ready) {
    facts = fact("Status", "Waiting for the ledger…");
  } else if (o.phase === "Open") {
    const payLeft = left(o.pay_until);
    facts = fact("Merchant", `<code title="${esc(cfg.merchant)}">${short(cfg.merchant, 6)}</code>`)
      + fact("Event", esc(o.event || "Standalone"))
      + fact("Order", `<code title="${o.id}">${short(o.id, 8)}</code>`)
      + fact("Network", `Stellar ${esc(cfg.network)}`)
      + fact("Token", `${esc(cfg.asset.code)} <small>issued by <code title="${esc(cfg.asset.issuer)}">${short(cfg.asset.issuer)}</code> · contract <code title="${esc(cfg.sac)}">${short(cfg.sac)}</code></small>`)
      + fact("Price", `${amount(o.price)} <small>${BigInt(o.price).toLocaleString("en-US")} base units</small>`, "strong")
      + fact("Pay by", `${utc(o.pay_until)} · ${payLeft ? `${payLeft} left` : "window closed"}`)
      + fact("Disputes until", utc(o.dispute_until))
      + fact("Refunds go to", lock)
      + fact("Network fee", state.pay?.id === o.id ? `up to ${fromUnits(state.pay.fee)} XLM` : "…");
  } else if (refundable()) {
    const disputeLeft = left(o.dispute_until);
    facts = fact("In escrow", `${amount(o.remaining)} <small>of ${fromUnits(o.paid)}</small>`, "strong")
      + fact("Refunded to you", amount(o.refunded))
      + fact("Refunds go to", lock)
      + fact("Disputes until", `${utc(o.dispute_until)} · ${disputeLeft ? `${disputeLeft} left` : "closed"}`);
  } else {
    facts = fact("Paid", o.paid === "0" ? "Nothing (expired unpaid)" : amount(o.paid))
      + fact("Refunded to you", amount(o.refunded))
      + fact("Paid to merchant", amount(o.released))
      + fact("Final state", esc(o.phase));
  }
  $("buyer-terms").innerHTML = facts;

  const canPay = ready && isMine && o.phase === "Open";
  $("buyer-pay").hidden = !canPay;
  if (canPay) {
    const open = Number(o.pay_until) > now();
    $("pay-submit").textContent = open ? `Sign and pay ${amount(o.price)}` : "Pay window closed";
    $("pay-submit").disabled = Boolean(state.busy) || !open || !state.balances;
  }

  const canHold = ready && isMine && refundable();
  $("buyer-hold").hidden = !canHold;
  if (canHold) {
    const windowOpen = Number(o.dispute_until) >= now();
    $("hold-box").classList.toggle("on", o.hold);
    $("hold-title").textContent = o.hold ? "Payout frozen" : "Freeze payout";
    $("hold-help").textContent = o.hold
      ? `Freeze ends ${new Date((Number(o.dispute_until) + 604800) * 1000).toUTCString()}. Lifting confirms ${amount(o.remaining)} remains.`
      : windowOpen ? "Stops payout until seven days after the dispute deadline. Refunds still reach you."
        : "The dispute window has closed.";
    const btn = $("hold-submit");
    btn.textContent = o.hold ? "Lift freeze" : "Freeze payout";
    btn.className = `btn ${o.hold ? "" : "warn"}`;
    btn.disabled = Boolean(state.busy) || (!o.hold && !windowOpen);
  }
}

function renderLedger() {
  const o = state.order?.price !== undefined ? state.order : null;
  setPill($("merchant-phase"), state.order);
  $("ledger-empty").hidden = Boolean(o);
  $("ledger").hidden = !o;
  if (!o) return;
  const paid = BigInt(o.paid);
  const pct = (v) => (paid ? `${Number((BigInt(v) * 10000n) / paid) / 100}%` : "0%");
  document.querySelector(".meter").classList.toggle("unpaid", !paid);
  $("m-refunded").style.width = pct(o.refunded);
  $("m-released").style.width = pct(o.released);
  $("l-paid").textContent = paid ? amount(o.paid) : `not paid · price ${amount(o.price)}`;
  $("l-refunded").textContent = amount(o.refunded);
  $("l-released").textContent = amount(o.released);
  $("l-remaining").textContent = amount(o.remaining);
  $("l-version").textContent = `version ${o.version}`;
  $("l-id").textContent = short(o.id, 8);
}

function refundInput() {
  const text = $("refund-amount").value.trim();
  if (!text) return { empty: true };
  try {
    return { units: toUnits(text) };
  } catch {
    return { invalid: true };
  }
}

function renderRefund() {
  const o = state.order?.price !== undefined ? state.order : null;
  const active = Boolean(o) && refundable();
  $("refund-to").textContent = o?.payer ?? "—";
  $("refund-amount").disabled = !active;
  for (const chip of $("refund-chips").children) chip.disabled = !active || Boolean(state.busy);

  const hint = $("refund-hint");
  const submit = $("refund-submit");
  const v = refundInput();
  const rem = o ? BigInt(o.remaining) : 0n;
  let text = "";
  let warn = false;
  if (!o) text = "Load a paid order to refund it.";
  else if (!active) text = o.phase === "Open" ? "Refunds open once the buyer has paid." : "This order is closed.";
  else if (v.empty) text = `${amount(rem)} left in escrow.`;
  else if (v.invalid) { text = "Enter an amount like 70 or 70.50."; warn = true; }
  else if (v.units > rem) { text = `${fromUnits(v.units)} is more than the ${fromUnits(rem)} left. The contract will refuse it and nothing will be sent.`; warn = true; }
  else text = `${amount(rem)} left · ${fromUnits(rem - v.units)} after this refund.`;
  hint.textContent = text;
  hint.className = `hint ${warn ? "warn" : ""}`;
  $("refund-amount").setAttribute("aria-invalid", String(Boolean(v.invalid)));

  const ok = active && v.units > 0n;
  submit.disabled = !ok || Boolean(state.busy);
  submit.textContent = !ok ? "Approve refund" : v.units > rem ? "Submit anyway" : `Approve refund of ${amount(v.units)}`;
  submit.className = `btn block ${ok && v.units > rem ? "warn" : "primary"}`;
  busy(submit, "refund");

  busy($("refund-replay"), "replay");
  const last = state.lastRefund?.order === o?.id ? state.lastRefund : null;
  $("refund-last").hidden = !last;
  if (last) {
    $("refund-last-id").textContent = `R-${last.request.slice(0, 6)}`;
    $("refund-last-amount").textContent = `${amount(last.amount)} at v${last.version}`;
    $("refund-replay").disabled = Boolean(state.busy);
  }
}

function renderPayout() {
  const o = state.order?.price !== undefined ? state.order : null;
  const check = (id, ok, value) => {
    $(id).className = ok === null ? "" : ok ? "ok" : "no";
    $(`${id}-v`).textContent = value;
  };
  const rel = $("release-submit");
  const exp = $("expire-submit");
  busy(rel, "release");
  busy(exp, "expire");
  if (!o) {
    $("payout-hint").textContent = "";
    check("chk-window", null, "—");
    check("chk-hold", null, "—");
    rel.hidden = false;
    rel.disabled = true;
    rel.textContent = "Release to merchant";
    exp.hidden = true;
    return;
  }
  const closedWindow = Number(o.dispute_until) < now();
  const wait = left(Number(o.dispute_until) + 1);
  check("chk-window", closedWindow, closedWindow ? `closed ${utc(o.dispute_until)}` : `${wait} left`);
  const frozen = o.hold && now() <= Number(o.dispute_until) + 604800;
  check("chk-hold", !frozen, frozen ? "frozen" : "none");
  const releasable = ["Paid", "Partial", "Refunded"].includes(o.phase);
  rel.hidden = !releasable;
  const ready = closedWindow && !frozen;
  const rem = BigInt(o.remaining);
  rel.textContent = rem > 0n ? `${ready ? "Release" : "Try to release"} ${amount(rem)}` : "Close order (nothing left)";
  rel.className = `btn block ${ready ? "primary" : ""}`;
  rel.disabled = !releasable || Boolean(state.busy);
  exp.hidden = !(o.phase === "Open" && Number(o.pay_until) < now());
  exp.disabled = Boolean(state.busy);
  $("payout-hint").textContent = !releasable
    ? (o.phase === "Released" ? "Settled. Nothing is left in escrow." : o.phase === "Open" ? "Nothing to release until the buyer pays." : "Closed.")
    : ready ? "" : "The contract refuses release until both checks pass.";
}

function renderCases() {
  $("cases").innerHTML = store.get("cases", []).map((c) => `
    <li class="case">
      <div><b>${esc(c.id)} · ${amount(c.amount)}</b><small>Source: exchange or custodial account · ${utcFromMs(c.at)}</small></div>
      <span class="tag ${c.status === "HELD" ? "warn" : ""}">${esc(c.status)}</span>
      ${c.status === "HELD" ? `<button class="btn ghost small" data-review="${esc(c.id)}" type="button">Mark reviewed</button>` : ""}
    </li>`).join("");
}

const ICON = {
  ok: '<path d="M5 12l5 5 9-10"/>',
  bad: '<path d="M6 6l12 12M18 6L6 18"/>',
  warn: '<path d="M12 7v6M12 17h.01"/>',
  info: '<path d="M4 12a8 8 0 1 0 2.3-5.6M4 4v4h4"/>',
  pending: '<path d="M12 3a9 9 0 1 0 9 9"/>',
};

function describe(e) {
  const d = e.data;
  switch (e.type) {
    case "opened": return [`Order opened for ${amount(d.price)}`, `Payer ${short(d.payer)} bound · pay by ${utc(d.pay_until)}`];
    case "paid": return [`Buyer paid ${amount(d.amount)} into escrow`, `version ${d.version}`];
    case "held": return [d.active ? "Buyer froze payout" : "Buyer lifted the freeze", `version ${d.version}`];
    case "refunded": return [`Refunded ${amount(d.amount)} to the buyer`, `${fromUnits(d.remaining)} left · request R-${d.request.slice(0, 6)} · version ${d.version}`];
    case "released": return [BigInt(d.amount) > 0n ? `Released ${amount(d.amount)} to the merchant` : "Order closed with nothing left", `version ${d.version}`];
    case "expired": return ["Unpaid order expired", `version ${d.version}`];
    default: return [e.type, ""];
  }
}

function renderTimeline() {
  const o = state.order;
  const event = batch.selectedEvent();
  const entries = !o && event ? logOf(eventLog()) : [];
  const showingEvent = !o && (state.demo?.event || entries.length);
  $("activity-caption").textContent = showingEvent ? `Event ${event}` : "On-chain events and local attempts";
  if (showingEvent) return renderRows(entries.reverse());
  const el = $("timeline");
  if (!o) { el.innerHTML = '<li class="empty">Nothing yet. Open an order or run the demo.</li>'; return; }
  const onChain = new Set(state.events.map((e) => e.tx));
  const rows = [
    ...state.events.map((e) => {
      const [title, detail] = describe(e);
      return { at: Date.parse(e.at), kind: "ok", title, detail, hash: e.tx, chain: true };
    }),
    ...logOf(o.id).filter((e) => !(e.hash && onChain.has(e.hash))),
  ].sort((a, b) => b.at - a.at);
  renderRows(rows);
}

function renderRows(rows) {
  const el = $("timeline");
  if (!rows.length) { el.innerHTML = '<li class="empty">Waiting for the first ledger entry…</li>'; return; }
  el.innerHTML = rows.map((r) => `
    <li>
      <span class="ic ${r.kind}"><svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICON[r.kind]}</svg></span>
      <div><div class="t-title">${esc(r.title)}</div><div class="t-detail">${esc(r.detail ?? "")}</div></div>
      <div class="t-side">${utcFromMs(r.at)}${r.hash ? `<a href="https://stellar.expert/explorer/${state.config.network}/tx/${r.hash}" target="_blank" rel="noopener">${r.chain ? "on-chain" : "tx"} ↗</a>` : ""}</div>
    </li>`).join("");
}

/* ---------- wiring ---------- */

function copy(text) {
  navigator.clipboard?.writeText(text).then(() => announce("Copied"), () => {});
}

function bind() {
  $("wallet-connect").onclick = () => run("connect", $("wallet-status"), async () => {
    state.kp = await wallet.connect();
    await refreshWallet();
  });
  $("staff").onclick = () => {
    const key = prompt("Staff access key for this tab. Leave blank to sign out.");
    if (key === null) return;
    setStaffKey(key.trim());
    $("staff").textContent = key.trim() ? "Change staff key" : "Staff sign-in";
  };
  $("wallet-create").onclick = () => run("wallet", $("wallet-status"), async () => {
    state.kp = wallet.create();
    render();
    await fundWallet();
  });
  $("wallet-topup").onclick = () => run("wallet", $("wallet-status"), async () => {
    await fundWallet();
    setStatus($("buyer-status"), "");
  });
  $("wallet-forget").onclick = () => {
    if (!confirm(state.kp.signEnvelope ? "Disconnect this wallet? You can connect it again at any time."
      : "Forget this test wallet? Its testnet funds stay on-chain but this browser loses the key.")) return;
    wallet.forget();
    Object.assign(state, { kp: null, balances: null, pay: null });
    setStatus($("wallet-status"), "");
    render();
  };
  $("wallet-address").onclick = () => copy(me());
  $("l-id").onclick = () => copy(state.order.id);

  for (const id of ["checkout-pay", "checkout-dispute"]) $(id).oninput = renderBuyer;
  for (const r of document.querySelectorAll("input[name=source]")) r.onchange = renderBuyer;
  $("checkout-form").onsubmit = (ev) => {
    ev.preventDefault();
    let price;
    try {
      price = toUnits($("checkout-price").value);
      if (price <= 0n) throw new RangeError();
    } catch {
      setStatus($("checkout-status"), "Enter a price like 100 or 12.50.", "bad");
      $("checkout-price").setAttribute("aria-invalid", "true");
      return;
    }
    $("checkout-price").setAttribute("aria-invalid", "false");
    if (document.querySelector("input[name=source]:checked").value === "exchange") {
      const id = `C-${crypto.getRandomValues(new Uint16Array(1))[0].toString(16).toUpperCase().padStart(4, "0")}`;
      store.set("cases", [{ id, amount: String(price), at: Date.now(), status: "HELD" }, ...store.get("cases", [])]);
      state.held = id;
      render();
      return;
    }
    if (state.balances && BigInt(state.balances.token ?? 0) < price) {
      setStatus($("checkout-status"), `This wallet holds ${amount(state.balances.token ?? 0)}. Enter a lower price.`, "bad");
      return;
    }
    run("open", $("checkout-status"), () => openOrder({
      price,
      payMinutes: Number($("checkout-pay").value),
      disputeMinutes: Number($("checkout-dispute").value),
    }));
  };
  document.addEventListener("click", (ev) => {
    const t = ev.target.closest("[data-action=new-order], [data-review]");
    if (!t) return;
    if (t.dataset.review) {
      store.set("cases", store.get("cases", []).map((c) => (c.id === t.dataset.review ? { ...c, status: "REVIEWED" } : c)));
      renderCases();
    } else newOrder();
  });

  $("pay-submit").onclick = () => run("pay", $("buyer-status"), pay);
  $("hold-submit").onclick = () => run("hold", $("buyer-status"), () => hold(!state.order.hold));

  $("lookup-form").onsubmit = (ev) => {
    ev.preventDefault();
    const id = $("lookup-id").value.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(id)) {
      $("lookup-id").setAttribute("aria-invalid", "true");
      setStatus($("lookup-status"), "Enter the full 64-character order id.", "bad");
      return;
    }
    $("lookup-id").setAttribute("aria-invalid", "false");
    setStatus($("lookup-status"), "");
    $("lookup-id").value = "";
    location.hash = `order=${id}`;
  };

  $("refund-amount").oninput = () => {
    setStatus($("refund-status"), "");
    renderRefund();
  };
  $("refund-chips").onclick = (ev) => {
    const pct = ev.target.closest("[data-pct]")?.dataset.pct;
    if (!pct || !state.order) return;
    const units = pct === "rest" ? BigInt(state.order.remaining) : (BigInt(state.order.price) * BigInt(pct)) / 100n;
    $("refund-amount").value = fromUnits(units, false);
    setStatus($("refund-status"), "");
    renderRefund();
  };
  $("refund-form").onsubmit = (ev) => {
    ev.preventDefault();
    const { units } = refundInput();
    if (units > 0n) run("refund", $("refund-status"), () => refund(units));
  };
  $("refund-replay").onclick = () => run("replay", $("refund-status"), () => refund(state.lastRefund.amount, state.lastRefund));
  $("release-submit").onclick = () => run("release", $("payout-status"), release);
  $("expire-submit").onclick = () => run("expire", $("payout-status"), expire);

  $("demo-start").onclick = runDemo;
  $("live-start").onclick = runCancellation;
  $("try-live").onclick = () => {
    startDemo = "live";
    location.hash = "app";
  };
  $("try-demo").onclick = () => {
    startDemo = true;
    location.hash = "app";
  };
  for (const button of document.querySelectorAll("[data-jump]")) {
    button.onclick = () => {
      const target = $(button.dataset.jump);
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start" });
    };
  }
  $("demo-pause").onclick = () => {
    const demo = state.demo;
    demo.paused = !demo.paused;
    scheduleNextStep(demo);
    renderDemo();
  };
  $("demo-next").onclick = () => state.demo.advance?.();
  $("demo-stop").onclick = () => {
    if (state.demo?.done) return closeDemo();
    if (!state.demo) return;
    state.demo.stopped = true;
    state.demo.text = "Stopping after this step…";
    state.demo.advance?.();
    renderDemo();
  };

  window.addEventListener("hashchange", routeFromHash);
  setInterval(() => {
    if (state.order?.price === undefined) return;
    renderBuyer();
    renderPayout();
  }, 1000);
  setInterval(() => {
    const o = state.order;
    if (!$("app").hidden && o?.id && !state.busy && !["Refunded", "Released", "Expired"].includes(o.phase)) loadOrder(o.id);
  }, 20_000);
}

let startDemo = false;
let loading;

async function routeFromHash() {
  const hash = location.hash;
  const id = /^#order=([0-9a-f]{64})$/.exec(hash)?.[1];
  const inApp = hash === "#app" || Boolean(id);
  const entering = inApp && $("app").hidden;
  $("home").hidden = $("home-nav").hidden = inApp;
  $("app").hidden = $("network").hidden = !inApp;
  $("contract-link").hidden = !inApp || !state.config;
  if (!inApp) {
    startDemo = false;
    if (state.demo && !state.demo.done) $("demo-stop").click();
    $(hash === "#how" || hash === "#faq" ? hash.slice(1) : "home").scrollIntoView();
    return;
  }
  if (entering) {
    window.scrollTo(0, 0);
    $("playground-title").focus({ preventScroll: true });
  }
  loading ??= connect();
  await loading;
  if (location.hash !== hash) return;
  const demo = startDemo;
  startDemo = false;
  if (!state.config) return;
  $("contract-link").hidden = false;
  if (demo && !state.busy) return demo === "live" ? runCancellation() : runDemo();
  if (id) return selectOrder(id);
  const saved = store.get(savedOrder, null);
  if (saved && !state.held) {
    history.replaceState(null, "", `#order=${saved}`);
    if (state.order?.id !== saved) selectOrder(saved);
  }
}

async function connect() {
  try {
    const [config, readiness] = await Promise.all([api("config"), api("readiness")]);
    if (!readiness.ready || readiness.contract !== config.contract) throw new Error("Deployment changed. Reload and retry.");
    state.config = config;
  } catch (e) {
    $("config-message").textContent = `Server not ready: ${e.message}`;
    $("config-error").hidden = false;
    loading = null;
    return;
  }
  $("config-error").hidden = true;
  $("workspace").inert = false;
  const link = $("contract-link");
  link.href = `https://stellar.expert/explorer/${state.config.network}/contract/${state.config.contract}`;
  $("contract-id").textContent = short(state.config.contract);
  $("network").textContent = state.config.network === "mainnet" ? "Mainnet" : "Testnet";
  $("staff").hidden = !state.config.staffRequired;
  setToken(state.config.asset.code);
  const choice = $("asset-choice");
  const assets = state.config.assets ?? [state.config.asset.code];
  choice.replaceChildren(...assets.map(code => new Option(code, code)));
  choice.value = state.config.asset.code;
  choice.hidden = assets.length < 2;
  choice.onchange = () => { location.href = `/?asset=${encodeURIComponent(choice.value)}#app`; };
  for (const label of document.querySelectorAll("#wallet-none p, .money-input em, .balance span")) {
    label.textContent = assetText(label.textContent);
  }
  batch.connect(state.config);
  await refreshWallet();
  render();
}

batch.init({
  reset: newOrder,
  busy: () => state.busy,
  setBusy: (name) => {
    if (name && state.demo?.done) closeDemo();
    state.busy = name;
    render();
  },
  open: (id) => { location.hash = `order=${id}`; reveal("ledger-card"); },
  log: (order, entry) => {
    log(order, entry);
    if (logOf(eventLog()).length) log(eventLog(), { ...entry, detail: `Ticket ${short(order)} · ${entry.detail}` });
  },
  changed: () => {
    refreshWallet();
    if (state.order?.id) loadOrder(state.order.id);
  },
});
bind();
render();
routeFromHash();
