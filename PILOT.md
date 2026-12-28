# RefundRoute · merchant pilot

Use testnet only. Start with an organiser who accepts self-custody stablecoin payments, can defer payout and has a cancellation policy. No pilot results have been collected.

## Connect an existing ticket shop

Run on the shop server, with the sales key in the environment. The link must open in the buyer's paying wallet context. Do not collect their private key.

```js
import { createCheckout } from './app/checkout.mjs';

const ticket = await createCheckout({
  origin: 'http://localhost:8787', event: 'festival_2027',
  payer: buyerPublicKey, price: '42.50', salesKey: process.env.SALES_KEY,
  payMinutes: 10, disputeMinutes: 1440,
});
```

Persist `ticket.id` and `ticket.hash` with the reservation. Send `ticket.url` to the buyer. Before admitting them, read `GET /api/orders/:id` and check the configured asset, payer, event, price and `Paid` phase; never trust a redirect alone. Pin the checkout origin in server configuration. Use the same asset header for all calls.

## Operate the pilot

1. Provision an isolated testnet deployment with `scripts/setup-testnet.sh --redeploy`. Configure `CONTRACT_ID`, `SAC_ID`, `ASSET_CODE`, `ASSET_ISSUER`, `MERCHANT_SECRET` and `ISSUER_SECRET` from this deployment in the hosting dashboard. Keep keys out of Git. Do not use the public proof contract with different keys.
2. Set `STAFF_KEYS` as a private JSON array of `{ "role": "sales", "token": "<random key>" }` entries. Use independent random keys of at least 32 characters. `sales` opens tickets; `refunds` issues individual refunds; `manager` also cancels, expires and releases. Staff sign-in lasts until reload. Remove a key at the server to revoke it. Without this setting everyone can act as manager. This is not an identity provider.
3. Optional `ASSET_ROUTES` is a JSON array of `{ "code": "EUR7", "contract": "<escrow ID>", "sac": "<asset contract ID>" }`. Deploy each separately with the same test issuer and merchant. Select in the UI or send `X-RefundRoute-Asset`. Each asset has its own event book: cancel separately. Only TUSD7 was exercised live.
4. Check `GET /api/readiness` for every asset before inviting buyers. It checks contract methods, merchant, SAC and issuer. Retry temporary RPC failures; do not redeploy just because RPC is offline. Sell two test tickets, issue a partial refund and compare the event total to the sales file. Manager cancellation is irreversible. A payment during review triggers a second approval after sales lock. Stop mid-run, then resume: check outstanding balances, not just submission counts. CSV amounts are base units (10,000,000 per token); the transaction column covers this browser's run, not all history. Share the read-only buyer link or QR only with the intended recipient: it contains a public order and payer. A downloaded receipt is a snapshot, not proof of current status.
5. For unattended recovery schedule `cd app && node --env-file=.dev.vars reconcile.mjs festival_2027` with a non-overlapping job runner. Configure that asset's IDs directly in the job environment. The job refuses active events, re-reads on-chain balances and retries using the same order/version keys. Review nonzero exits and remaining balances. This is not a hosted service.
6. Before real funds: require staff identity, managed signing, reconciliation alerts, storage TTL monitoring and restoration, audited contract and wallet paths, issuer/trustline recovery, and an agreed dispute policy. A seven-day freeze extension is not a ruling. The public demo and its faucet are not production infrastructure.

## Interview and feedback form

Ask three organisers for permission to take anonymous notes. Start before showing the tool. Do not request customer records or wallet secrets.

- What happened the last time an event was cancelled? How many tickets, refunds, staff hours and exceptions? What did you use?
- Which wallets paid? How did you decide where to return funds? How often did someone ask to change the address?
- When must ticket revenue be available? Would a seven-day extension after the dispute deadline break that schedule?
- Show the two-wallet exercise. Ask them to find the remaining liability, cancel only the intended event and reconcile the export without help. What failed? Would they run a second pilot or pay a per-event fee?
- Separately ask five buyers to identify their refund destination and freeze payout. Record unaided completion and confusion, not just satisfaction.

| Anonymous ID / date | Previous tools and observed cost | Eligible tickets | Hold acceptable? | Task completed / time | Exception or quote with permission | Next commitment |
|---|---|---:|---|---|---|---|
| | | | | | | |

Compare manual staff hours × loaded hourly cost + actual processor fees + documented loss against pilot staff cost + observed network fees converted at the same recorded price + proposed service fee + cost of held liquidity. Do not extrapolate the two-wallet timing to hundreds of tickets. Proceed only with a documented costly incident, willingness to defer payout and at least four of five buyers completing both tasks unaided.
