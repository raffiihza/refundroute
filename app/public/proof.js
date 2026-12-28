// The public proof explorer presents the two captured testnet journeys.
// journey selects ledger entries for the explorer and timed tour. check verifies calls and live effects.
import { check } from "./verify.js";

const element = id => document.getElementById(id);
const proof = await fetch("/proof.json").then(response => response.json());
const explorer = "https://stellar.expert/explorer/testnet";
const fee = steps => (steps.reduce((total, step) => total + Number(step.fee), 0) / 1e7).toFixed(7);
element("wasm").textContent = proof.wasm;
element("contract").href = `${explorer}/contract/${proof.contract}`;

function journey(cancellation, selected) {
  const steps = cancellation ? proof.steps.slice(5) : proof.steps.slice(0, 5);
  element("cancel").setAttribute("aria-pressed", cancellation);
  element("retry").setAttribute("aria-pressed", !cancellation);
  element("explanation").textContent = cancellation
    ? "Two buyers paid 60 and 40 TUSD7. Both received their full balances within 10 seconds of cancellation on this run."
    : "After a 70 TUSD7 refund, a request for 50 failed in simulation. Only 30 remained. Replaying the final refund moved nothing.";
  const buttons = steps.map((step, index) => {
    const button = document.createElement("button");
    const movement = document.createElement("strong");
    button.textContent = step.title;
    movement.textContent = step.delta ? `${step.delta > 0 ? "+" : ""}${step.delta} TUSD7` : "No transfer";
    button.append(movement);
    button.onclick = () => { stopTour(); selectStep(index); };
    return button;
  });
  element("steps").replaceChildren(...buttons);
  function selectStep(index) {
    const step = steps[index];
    const previous = steps.slice(0, index + 1);
    const paid = previous.reduce((sum, row) => sum - Math.min(row.delta, 0), 0);
    const returned = previous.reduce((sum, row) => sum + Math.max(row.delta, 0), 0);
    buttons.forEach((button, position) => button.setAttribute("aria-pressed", index === position));
    element("title").textContent = step.title;
    element("ledger").textContent = `Ledger ${step.ledger} · ${step.at.slice(11, 19)} UTC`;
    element("paid").textContent = paid;
    element("returned").textContent = returned;
    element("balance").textContent = `${paid - returned} TUSD7`;
    element("facts").replaceChildren();
    const order = step.method === "open_ticket" ? step.args[1] : step.args[0];
    element("receipt").hidden = !step.payer;
    element("receipt").href = `/receipt.html?${new URLSearchParams({ order, asset: proof.asset, contract: proof.contract, source: "recorded" })}`;
    for (const [label, value] of [["Payer", step.payer ?? "Both buyers"], ["Call", step.method], ["Refund ID", step.method === "refund" && step.args[1]], ["Network fee", `${fee([step])} XLM`], ["Full run fees", `${fee(steps)} XLM`]]) {
      if (!value) continue;
      const term = document.createElement("dt");
      const description = document.createElement("dd");
      term.textContent = label;
      description.textContent = value;
      element("facts").append(term, description);
    }
    element("tx").href = `${explorer}/tx/${step.hash}`;
    const result = document.createElement("span");
    element("result").replaceChildren(result);
    element("check").onclick = async () => {
      result.textContent = "Checking the transaction and its effects…";
      try {
        await check(proof, step);
        result.textContent = "Verified: contract, signer, arguments, ledger, fee and transfer effects match.";
      } catch (error) {
        result.textContent = `Not verified: ${error.message}. Inspect the transaction directly.`;
      }
    };
  }
  selectStep(selected ?? steps.length - 1);
}
element("cancel").onclick = () => { stopTour(); journey(true); };
element("retry").onclick = () => { stopTour(); journey(false); };
journey(true);

const scenes = [
  [6, "The payer is the destination.", "Buyer A pays 60 TUSD7. The ticket already names the wallet that can receive a refund.", "ticket"],
  [8, "Two buyers. One event.", "Buyer B pays 40. The contract now holds 100 TUSD7 for two different wallets.", "wallet"],
  [9, "Sales and payouts stop.", "The organiser cancels. No new payments or merchant withdrawals can go through for this event.", "lock"],
  [10, "60 goes back to buyer A.", "The organiser never enters an address. The remaining 40 belongs to buyer B.", "courier"],
  [11, "Both buyers are whole.", "Buyer B gets 40. This run closed with nothing in escrow, ten seconds after cancellation.", "wallet"],
  [4, "A retry moves nothing.", "On a separate ticket, we refunded 70 and 30. Repeating the last request returned its receipt, not another 30.", "lock"],
];
let scene = 0, timer, paused;
const track = document.querySelector(".tour-track");
track.replaceChildren(...scenes.map(() => document.createElement("span")));
function stopTour() {
  clearTimeout(timer);
  element("tour").hidden = true;
  element("start-tour").hidden = false;
  if (location.hash === "#tour") history.replaceState(null, "", location.pathname + location.search);
}
function showScene(index) {
  clearTimeout(timer);
  if (index === scenes.length) {
    stopTour();
    element("check").focus();
    document.querySelector(".detail").scrollIntoView({ block: "center" });
    return;
  }
  scene = index;
  const [position, title, text, art] = scenes[index];
  const cancellation = position >= 5;
  journey(cancellation, cancellation ? position - 5 : position);
  element("position").textContent = `Recorded · ${index + 1} of ${scenes.length} · Stellar testnet`;
  element("headline").textContent = title;
  element("story").textContent = text;
  element("illustration").src = `/art/${art}.svg`;
  element("inspect").textContent = `Inspect ledger ${proof.steps[position].ledger} ↓`;
  for (const [target, source] of [["tour-paid", "paid"], ["tour-returned", "returned"], ["tour-left", "balance"]]) {
    element(target).textContent = element(source).textContent;
  }
  Array.from(track.children).forEach((segment, step) => segment.classList.toggle("seen", step <= index));
  element("back").disabled = !index;
  element("next").textContent = index === scenes.length - 1 ? "Finish →" : "Next →";
  element("pause").textContent = paused ? "Play" : "Pause";
  if (!paused) timer = setTimeout(() => showScene(index + 1), 5000);
}
function startTour() {
  element("tour").hidden = false;
  element("start-tour").hidden = true;
  paused = false;
  showScene(0);
  window.scrollTo(0, 0);
}
element("start-tour").onclick = startTour;
element("exit-tour").onclick = stopTour;
element("back").onclick = () => showScene(scene - 1);
element("next").onclick = () => showScene(scene + 1);
element("pause").onclick = () => { paused = !paused; showScene(scene); };
element("inspect").href = "#ledger";
element("inspect").onclick = stopTour;
if (location.hash === "#tour") startTour();

async function benchmark() {
  const run = await fetch("/benchmark.json").then(response => response.json());
  const { returned, cancellationSeconds, cancellationXLM } = run.metrics;
  element("measured").textContent = `All ${returned} ${run.asset} returned. One buyer received 10 before cancellation. After the first settlement we retried the same request and resumed from the ledger. No duplicate transfers or remaining balances. Cancellation and ten refunds took ${cancellationSeconds} seconds and cost ${cancellationXLM} XLM.`;
  element("benchmark").hidden = false;
  const button = element("check-run");
  const status = element("run-status");
  button.onclick = async () => {
    button.disabled = true;
    try {
      for (const [index, step] of run.steps.entries()) {
        status.textContent = `Checking transaction ${index + 1} of ${run.steps.length}…`;
        await check(run, step);
      }
      status.textContent = "All 32 calls and transfer effects match Horizon.";
    } catch (error) {
      status.textContent = `Not verified: ${error.message}. The recorded results remain available.`;
    } finally {
      button.disabled = false;
    }
  };
}
benchmark().catch(() => { element("benchmark").hidden = true; });
