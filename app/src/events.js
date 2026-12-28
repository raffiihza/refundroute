// Shared by the console and the unattended reconciler. Read a complete index
// before authorising work. reconcilePlan compares locked tickets with approved terms.
export async function readEvent(event, fetchPage) {
  const orders = [];
  let count, cancelled;
  do {
    const page = await fetchPage(event, orders.length);
    count ??= page.count;
    cancelled ??= page.cancelled;
    if (page.event !== event || page.count !== count || page.cancelled !== cancelled ||
        page.orders.some(order => order.event !== event) || (!page.orders.length && orders.length < count)) {
      throw new Error("The event changed or a page is missing. Refresh before continuing.");
    }
    orders.push(...page.orders);
  } while (orders.length < count);
  if (new Set(orders.map(order => order.id)).size !== count || orders.length !== count) {
    throw new Error("Incomplete event index. Refresh before continuing.");
  }
  return { orders, cancelled };
}

export function refundPlan(orders) {
  return orders.filter(order => ["Paid", "Partial"].includes(order.phase) && BigInt(order.remaining) > 0n)
    .map(order => ({ order: order.id, amount: order.remaining, version: order.version, key: `cancel_v${order.version}`, status: "pending" }));
}

export function reconcilePlan(previous, snapshot) {
  if (!snapshot.cancelled || snapshot.orders.length !== previous.count) throw new Error("Locked event not confirmed. Refresh before retrying.");
  const approved = new Map(previous.items.map(item => [item.order, item]));
  const outstanding = refundPlan(snapshot.orders);
  const changed = [];
  const items = outstanding.map(item => {
    const prior = approved.get(item.order);
    approved.delete(item.order);
    if (prior?.amount !== item.amount || prior.version !== item.version) changed.push(item);
    else item.key = prior.key;
    return item;
  });
  for (const prior of approved.values()) {
    items.push(["done", "replayed"].includes(prior.status) ? prior : { order: prior.order, status: "settled" });
  }
  return { changed, items };
}

export function settlementCSV(orders, items, asset, contract) {
  const results = new Map(items.map(item => [item.order, item]));
  const rows = [["contract", "event", "order", "payer", "asset", "paid_units", "refunded_units", "released_units", "remaining_units", "phase", "version", "run_status", "tx"]];
  for (const order of orders) {
    const item = results.get(order.id);
    rows.push([contract, order.event, order.id, order.payer, asset, order.paid, order.refunded, order.released, order.remaining, order.phase, order.version, item?.status, item?.hash]);
  }
  return rows.map(row => row.join(",")).join("\r\n") + "\r\n";
}
