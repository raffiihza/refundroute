/** Browser demo and benchmark. journey awaits progress(message, milestone) between actions;
 * only confirmed ledger calls enter steps. A checkpoint hands the locked plan to the console. */
import { Keypair, Networks } from "@stellar/stellar-sdk/base";
import { api, settle } from "./api.js";
import { signCall, signSetup } from "./wallet.js";
import { readEvent, refundPlan } from "../src/events.js";
import { toUnits } from "../src/shared.js";

export async function journey(config, event, progress, { count = 2, request = api, checkpoint } = {}) {
  const { contract, asset, passphrase, sac } = config;
  if (config.network !== "testnet" || passphrase !== Networks.TESTNET) throw new Error("Testnet only");
  const buyers = [], steps = [];
  const snapshot = () => readEvent(event, (name, offset) => request(`orders?event=${name}&offset=${offset}`));
  async function confirm(result, method, order, payer, delta = 0, retry) {
    let { hash } = result;
    let status = hash && (await settle(hash, { request, timeout: retry ? 20000 : 90000 })).status;
    if (retry && status === "UNKNOWN") {
      await progress("Confirmation delayed · checking the same refund ID");
      const next = await retry();
      if (next.request !== result.request) throw new Error("Refund ID changed");
      hash = next.hash ?? hash;
      status = (await settle(hash, { request })).status;
    }
    if (status !== "SUCCESS") throw new Error(`${method} not confirmed: ${hash}. Check this event under Bulk refunds.`);
    steps.push({ hash, method, order, payer, delta, request: result.request });
    await progress(`${method} confirmed`, steps.at(-1));
  }
  const refund = async item => request(`orders/${item.order}/refunds`, {
    expected_version: item.version, amount: item.amount, idempotency_key: item.key,
  });
  const sendRefund = async item => {
    const buyer = buyers.find(entry => entry.order === item.order);
    await confirm(await refund(item), "refund", item.order, buyer.payer, Number(item.amount) / 1e7, () => refund(item));
  };
  for (let index = 0; index < count; index++) {
    await progress(`Funding buyer ${index + 1} of ${count} on Stellar testnet…`);
    const signer = Keypair.random();
    const payer = signer.publicKey();
    const path = `wallets/${payer}/fund`;
    const { sign } = await request(path, {});
    const { wallet } = await request(path, { signed: signSetup(signer, sign, passphrase, asset) });
    const price = index % 2 ? 40 : 60;
    const units = String(toUnits(price));
    await progress(`Buyer ${index + 1} · wallet funded`, { method: "fund", payer });
    await progress(`Opening buyer ${index + 1}’s ticket for ${price} ${asset.code}…`);
    const opened = await request("orders", { event, payer, price: units, pay_minutes: 60, dispute_minutes: 60 });
    const order = opened.id;
    await confirm(opened, "open_ticket", order, payer);
    await progress(`Buyer ${index + 1} is paying ${price} ${asset.code} into escrow…`);
    const ticket = await request(`orders/${order}`);
    const { xdr } = await request(`orders/${order}/pay`, { payer });
    const signed = signCall(signer, xdr, passphrase, { contract, method: "pay", args: [order, units, sac, ticket.dispute_until] });
    await confirm(await request("transactions", { xdr: signed }), "pay", order, payer, -price);
    buyers.push({ payer, order, price, before: wallet.token });
  }
  await progress(`Returning 10 ${asset.code} to buyer 1 before cancellation…`);
  const [first] = refundPlan((await snapshot()).orders);
  await sendRefund({ ...first, amount: String(toUnits(10)), key: "demo_partial" });
  await progress("Cancelling the event to stop sales and merchant payouts…");
  await confirm(await request(`events/${event}/cancel`, { count }), "cancel");
  const locked = await snapshot();
  const plan = refundPlan(locked.orders);
  if (!locked.cancelled || plan.length !== count) throw new Error("Check locked tickets before continuing");
  await progress(`Returning the remaining 50 ${asset.code} to buyer 1…`);
  await sendRefund(plan[0]);
  if (checkpoint) {
    Object.assign(plan[0], { status: "done", hash: steps.at(-1).hash });
    checkpoint({ count, locked: true, items: plan });
    return { paused: true };
  }
  await progress("Retrying buyer 1’s last refund with the same request ID…");
  const replay = await refund(plan[0]);
  if (!replay.replayed || replay.request !== steps.at(-1).request) throw new Error("Retry did not return the stored receipt");
  await progress("Retry returned the stored receipt", { method: "replay", request: replay.request });
  const remaining = refundPlan((await snapshot()).orders);
  if (remaining.length !== count - 1) throw new Error("Unexpected outstanding balance");
  for (const item of remaining) {
    await progress(`Resuming · refunding buyer ${buyers.findIndex(entry => entry.order === item.order) + 1}…`);
    await sendRefund(item);
  }
  await progress("Checking final ticket balances and original wallets…");
  const final = await snapshot();
  for (const buyer of buyers) {
    const ticket = final.orders.find(entry => entry.id === buyer.order);
    buyer.after = (await request(`wallets/${buyer.payer}`)).token;
    if (!final.cancelled || ticket?.payer !== buyer.payer || ticket.paid !== String(toUnits(buyer.price)) ||
        ticket.paid !== ticket.refunded || ticket.remaining !== "0" || !buyer.before || buyer.before !== buyer.after) {
      throw new Error(`Balance mismatch for ${buyer.order}`);
    }
    buyer.remaining = ticket.remaining;
  }
  return { event, contract, issuer: asset.issuer, asset: asset.code, buyers, steps, replayRequest: replay.request };
}
