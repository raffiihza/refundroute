# RefundRoute

**Refunds that can only go back to the payer.** A Soroban escrow for ticket sellers on Stellar: the buyer's account is fixed when the order opens, every refund is capped by what is left, and the buyer can freeze payout while a dispute is open.

Stellar Hacks: Full Orbit submission · Stellar testnet · MIT licensed

- **Live demo: https://refundroute.pages.dev** (Cloudflare Pages, testnet; choose *Run demo* for the guided 70 / 50 / 30 flow or *Open app* to try it yourself)
- **[Watch the animated demo on YouTube](https://youtu.be/ZIz0qwyECIU)** (82 seconds, English narration and subtitles). Follow one cancelled Orbit Fest ticket from checkout to a full refund.
- Escrow contract: [`CABMCMJTBHMV2P2YDFI6NVR3XGQJSKVRNHBM6EV33KHJZEPRD4QAUNIK`](https://stellar.expert/explorer/testnet/contract/CABMCMJTBHMV2P2YDFI6NVR3XGQJSKVRNHBM6EV33KHJZEPRD4QAUNIK)
- Token: `TUSD7` (7 decimals) issued by `GBWXCPQXWUBWBK3VFJF6OCOQ7XDE766ZBP43JFAAAKE7S6K64P6RGRI4`, Stellar Asset Contract `CA7MVFHFIOGYTMVVJCALDMMEEYWL6XXG53WMJCKUKFGXQT6OTCINSZDO`
- Latest testnet run, with every transaction hash: [`evidence/testnet/e2e-20261224T223839Z.md`](evidence/testnet/e2e-20261224T223839Z.md)

<details>
<summary>Video chapters and testnet evidence</summary>

| Time | What to watch for |
|---|---|
| 0:00 | Someone asks support to send a refund to a different wallet. |
| 0:16 | The buyer pays 100 TUSD7. The order already fixes the refund destination. |
| 0:31 | The seller refunds 70, tries 50 with only 30 left, then refunds the remaining 30. |
| 0:51 | Retrying the same request returns the stored receipt without a second transfer. |
| 1:01 | Compare the 70 TUSD7 refund with its replay in the [testnet evidence](#testnet-evidence). |
| 1:09 | A buyer freezes the seller’s payout while refunds remain open. |

The animation uses the app UI with test data. The transaction comparison comes from the [December 24, 2026 testnet run](evidence/testnet/e2e-20261224T223839Z.md), which retried the first refund rather than the last.

</details>

## The problem

An event is cancelled and the organiser has to refund 300 ticket buyers who paid in a Stellar stablecoin. Today they send each refund "back to the address that paid". That goes wrong in three ways:

1. **Wrong recipient.** The paying address may be an exchange hot wallet shared by thousands of customers. The transfer succeeds, but nobody knows whose balance to credit. Support also gets "please send my refund to this other address" requests that are easy to fake.
2. **Paying out too much.** Two staff members approve the same partial refund, or a retry after a timeout sends it twice.
3. **No leverage for the buyer.** Once the organiser has the money, a buyer with a legitimate dispute can only ask.

**Who it is for:** small event organisers and checkout providers that accept Stellar payments and hold funds between sale and event. Their support staff issue refunds; their buyers want proof of where a refund goes.

### How refunds are handled today

| Approach | Where it falls short |
|---|---|
| **Refund the sending address.** This is the default in processor APIs. | Stripe's stablecoin deposit mode returns refunds "to the sending wallet address" and warns: "If your customer paid from an exchange or omnibus wallet, they might not be able to recover refunded funds." ([Stripe docs](https://docs.stripe.com/payments/deposit-mode-stablecoin-payments)). There is also no on-chain cap or retry protection: these rest on the processor's own systems. |
| **Ask the buyer for a refund address later**, by email or a support form | Anyone who gets into the support inbox or the merchant's server can change where the money goes. |
| **Escrow with an arbiter.** Circle's Refund Protocol, an Ethereum research contract, is the closest existing design. | Circle notes that "specifying a refund address at the time of payment may be more difficult than it seems". The design also needs a trusted arbiter to settle disputes ([Circle](https://www.circle.com/blog/refund-protocol-non-custodial-dispute-resolution-for-stablecoin-payments)). |
| **RefundRoute** | Escrow on Soroban with no arbiter. The buyer's own account is bound at checkout, and the buyer's signed freeze stands in for the arbiter. Partial refunds are capped and replay-safe per request. Buyers paying from an exchange are stopped before paying. |

RefundRoute and an exchange-refund tool such as [Backstub](https://github.com/VuBui6667/backstub), another Full Orbit entry, handle different payers and fit together. Backstub lets a buyer who paid from an exchange pick a refund destination later with a passkey. RefundRoute protects buyers who pay from their own account, and gives the organiser bulk, crash-safe refunds with on-chain limits.

### What we still have to validate

We have not interviewed organisers yet, so these are assumptions with the test that would confirm or reject each one (from the product spec):

| Assumption | Test | We'd go ahead if |
|---|---|---|
| Cancellations are a real cost | Ask 3 organisers who accept crypto how they handled their last cancellations: how many refunds, wrong addresses, staff time | At least one traceable case of a lost refund, or hours of manual work |
| Organisers accept funds held until after the event | Show the dispute window and a cash-flow example; ask when ticket money must be available | They agree to a hold on at least some ticket types |
| Buyers understand the refund route | 5 buyers use the demo, then show where a refund goes and how to freeze payout | 4 of 5 manage both without help |

Revenue hypothesis, also untested: a per-event subscription for the merchant console and the bulk cancellation tooling. Escrow itself charges no fee.

## How it works

```mermaid
sequenceDiagram
    participant B as Buyer (browser wallet)
    participant M as Merchant (server key)
    participant E as Escrow contract
    participant T as TUSD7 SAC
    M->>E: open(order, payer=G…, price, pay_until, dispute_until)
    B->>E: pay(order, expected terms) [buyer signs]
    E->>T: transfer price buyer → escrow
    M->>E: refund(order, request R1, 70, version 1)
    E->>T: transfer 70 escrow → bound payer (no destination argument)
    M-->>E: refund(R2, 50, version 2) → OverLimit, nothing moves
    B->>E: flag(order) [optional: freezes release]
    M->>E: release(order) after dispute_until, no hold
    E->>T: transfer remainder escrow → merchant
```

What the contract enforces ([`contracts/escrow/src/lib.rs`](contracts/escrow/src/lib.rs)):

| Guarantee | How |
|---|---|
| A refund can only reach the payer | `refund` has no destination argument; it pays the `payer` stored by `open`. The payer must be an existing classic account (G…), so pooled contract vaults are refused (`UnsupportedPayer`). |
| Never more than was paid | `remaining = paid − refunded − released`; a refund above it fails with `OverLimit`. |
| No double refunds | Each `(order, request)` executes once. Replaying it returns the stored receipt without a transfer; reusing the id with other terms fails with `IntentMismatch`. |
| Two approvals can't both apply | Every mutation bumps `version`; callers pass the version they reviewed (`WrongVersion`). |
| The buyer pays exactly what they saw | `pay` restates price, token and dispute deadline (`WrongParameter`). |
| The buyer can block payout | `flag` freezes `release` until the buyer calls `clear_hold`; refunds to the buyer still work. `release` also waits for `dispute_until`. |
| Stray deposits are not credited | Tokens sent straight to the contract show in `get_unallocated` and never create or fund an order. |

The web app adds four things on top:

- **The buyer signs in the browser.** A testnet keypair lives in `localStorage`. Before signing, the wallet decodes the transaction and refuses unless it makes exactly the call on screen (contract, method, every argument, source account).
- **Retry-safe refunds.** Each refund form carries an idempotency key. The server derives the 32-byte request id from it, so a retry after a timeout becomes a replay that the contract answers from its stored receipt.
- **Refund every buyer when an event is cancelled.** The merchant console lists recent orders with what the cancellation will cost: paid in, already refunded, left to refund. One run refunds every remaining balance to each order's bound payer. The run's plan (order, amount, version, request key) is saved before the first refund, so a crashed or closed tab resumes with the same keys. Refunds that already executed come back as stored receipts, and nobody is paid twice.
- **Shared sources stop before money moves.** Choosing "exchange or custodial account" at checkout opens no order and creates a held case in the review queue. The queue cannot send money.

## What is real, simulated, or not built

| | Status |
|---|---|
| Escrow contract, all transfers, every rejection message in the UI | **Real**, Stellar testnet. Rejections come from contract simulation, not from app-side checks. |
| Buyer signing (pay, freeze, lift) | **Real** signatures from a browser test wallet. Not yet a wallet extension (Varial, formerly Freighter, via Stellar Wallets Kit). |
| Merchant signing (open, refund, release) | **Real**, but one demo merchant key held by the server. Anyone who can reach the demo can act as merchant staff; there are no logins or roles. |
| TUSD7 faucet for new browser wallets | Demo convenience: Friendbot XLM plus 1,000 TUSD7 from the issuer key on the server. |
| Exchange / custodial review queue | **Simulated.** Stored in your browser only, labelled "Simulated" in the UI. No provider integration. |
| Database, outbox, background reconciliation worker (spec B8/B11) | **Not built.** The contract is the only state: order, receipts and events are read from chain, and pending transaction hashes are kept in the browser and re-polled after a reload. |
| Muxed (M…/W…) refund destinations, multi-asset, mainnet | **Not built.** One token, G accounts only. |
| Arbitration if buyer and merchant never agree | **Not built.** A hold that is never lifted keeps the remainder in escrow, while refunds to the buyer stay possible. |

## How to run

Prerequisites: [Stellar CLI](https://developers.stellar.org/docs/tools/cli) 30, Rust (stable) with `rustup target add wasm32v1-none`, Node.js 22.12+.

**One command** (first run provisions a complete testnet deployment of your own, then serves the app):

```bash
scripts/demo.sh            # → http://localhost:8787
```

That runs `scripts/setup-testnet.sh` once. It creates and funds `rr-issuer`, `rr-merchant` and `rr-payer` in `.stellar/` (gitignored), issues TUSD7, deploys its Stellar Asset Contract, builds and deploys the escrow, and writes `app/.dev.vars`. In the app, press **Run the 70 / 50 / 30 demo**, or create a wallet and walk through checkout, refunds, freeze and release yourself.

Configuration (`app/.dev.vars`, written by the setup script; see [`app/.dev.vars.example`](app/.dev.vars.example)):

| Variable | Meaning |
|---|---|
| `CONTRACT_ID`, `SAC_ID` | Escrow and token contract ids |
| `ASSET_CODE`, `ASSET_ISSUER` | The classic asset behind `SAC_ID` |
| `MERCHANT_SECRET` | Secret. Signs merchant calls. Testnet only. |
| `ISSUER_SECRET` | Secret. Funds new browser wallets with TUSD7. Testnet only. |
| `RPC_URL`, `NETWORK_PASSPHRASE` | Optional, default to Stellar testnet |

Checks:

```bash
cd contracts/escrow && cargo test     # 18 contract tests: real SAC, G accounts, auth, RR01–RR10
cd app && npm ci && npm test          # amounts, error mapping, wallet refuses mismatched tx, API validation
npm run test:ui                       # browser tests of the real UI, API mocked (npx playwright install chromium first)
scripts/e2e.sh                        # the test plan against your testnet deployment (~4 min), writes evidence/testnet/
```

Deploy the web app from `app/`, either way:

- **Cloudflare Workers:** set `[vars]` in [`app/wrangler.toml`](app/wrangler.toml), then run `npx wrangler secret put MERCHANT_SECRET`, `npx wrangler secret put ISSUER_SECRET` and `npm run deploy`.
- **Cloudflare Pages** (an existing `refundroute` project): run `npm run deploy:pages`. It bundles the worker into `public/_worker.js` (Pages advanced mode). Set the variables from the configuration table with `npx wrangler pages secret put <NAME> --project-name refundroute`.

To serve the video on Pages as well, copy the original MP4 to `app/public/media/refundroute-demo.mp4` before deploying. The media directory is ignored by Git, so include the file on each deployment. Verify that `/media/refundroute-demo.mp4` returns `Content-Type: video/mp4`; a missing asset can return the homepage instead.

## Testnet evidence

From [`evidence/testnet/e2e-20261224T223839Z.md`](evidence/testnet/e2e-20261224T223839Z.md) (commit `8fdc7b0`, 25/25 steps as expected):

| Step | Transaction |
|---|---|
| Buyer pays 100.00 into escrow | [`3c23e5a6…`](https://stellar.expert/explorer/testnet/tx/3c23e5a62ac0723d1af4b876d90c8e3dd350ea1db02f2c037139dec3d7b84ded) |
| Refund R1 70.00 to the bound payer | [`afd1b1b9…`](https://stellar.expert/explorer/testnet/tx/afd1b1b9db7fdc54998c9a94e5bd842ad68b460d9c618b405613a01d1a9d427c) |
| R1 replayed: receipt returned, no transfer event | [`5858b275…`](https://stellar.expert/explorer/testnet/tx/5858b275e26252c5ba9645832be9958877470cba9bfbd1e37f9c786a78fe1ca4) |
| Refund 50.00 with 30.00 left | refused in simulation: `OverLimit` |
| Refund R3 30.00, order fully refunded | [`c0b72cb8…`](https://stellar.expert/explorer/testnet/tx/c0b72cb822ba7c054eb3449af6239e7c90ed3ea69a17e078cdee2fec2dd50e80) |
| Buyer places hold | [`b115281b…`](https://stellar.expert/explorer/testnet/tx/b115281b4e5a9f09dc9a6e53fda6085b8cc7fe708555cd2918d516715f12091b) |
| Refund 10.00 during the hold | [`4e779beb…`](https://stellar.expert/explorer/testnet/tx/4e779beba9bf998d7ba9ebd8aeae53b967fdfca7eb5eed938654cfff4df48b44) |
| Release after the deadline while held | refused in simulation: `HoldActive` |
| Merchant releases 40.00 after the hold is lifted | [`74887fc3…`](https://stellar.expert/explorer/testnet/tx/74887fc30b2d6a9f072e4bbaf40506d99cee5c950766b8a9901d9237c6b942cc) |
| 1.00 sent straight to the escrow, reported as unallocated | [`4f091b75…`](https://stellar.expert/explorer/testnet/tx/4f091b75956c4ed1956c661a89b8951ad156a23011bdb523a100881bd3b58f5a) |

Testnet RPC keeps about seven days of history. To produce fresh hashes, run `scripts/e2e.sh`.

## Test plan

| # | Scenario | Contract test | Testnet step |
|---|---|---|---|
| RR01 | Pay once; a second pay adds nothing | `rr01_pay_once` | ✅ |
| RR02 | Different price, token or deadline is refused; only the bound payer can sign | `rr02_pay_rejects_terms_that_differ_from_the_order`, `each_action_requires_exactly_its_owner` | ✅ |
| RR03 | Refund 70, refuse 50, refund 30; merchant gets nothing after | `rr03_refund_70_reject_50_refund_30` | ✅ |
| RR04 | Identical replay returns the receipt; changed terms refused | `rr04_replayed_request_returns_receipt_without_second_transfer` | ✅ |
| RR05 | Two approvals from the same version: one applies | `rr05_two_approvals_from_the_same_version_apply_once` | ✅ |
| RR06 | Failed transfer (deauthorized trustline) changes nothing | `rr06_failed_transfer_changes_nothing` | (unit test only) |
| RR07 | Hold blocks release, not refunds; ends with the window or a full refund | `rr07_*` (3 tests) | ✅ |
| RR08 | App restarts mid-transaction | Bulk refund plans persist and resume with the same request keys; an interrupted refund resumes as "already refunded (stored receipt)". Pending hashes are re-polled after a reload | UI test + manual testnet run |
| RR09 | Exchange source or replacement address via support | Checkout stops and a held case is created, with no transaction (simulated) | (UI) |
| RR10 | Direct transfer to the escrow is not credited | `rr10_direct_transfer_is_unallocated_and_credits_no_order` | ✅ |

Also covered: authorization (`each_action_requires_exactly_its_owner`, `unsigned_calls_are_rejected`), expiry, open validation, contract payers refused, event shape.

## Repository

```
contracts/escrow/     Soroban contract (Rust, soroban-sdk 30) and tests
app/src/              Cloudflare Worker: JSON API + escrow adapter (Stellar JS SDK 17, RPC only)
app/client/           Browser UI and test wallet, bundled by esbuild into app/public/build/
app/public/           index.html, styles.css
app/test/             node:test suite; test/ui/ drives the built UI in Chromium
scripts/              demo.sh, setup-testnet.sh, e2e.sh
evidence/testnet/     e2e results (markdown) and raw CLI logs
```

The API routes are listed at the top of [`app/src/worker.js`](app/src/worker.js). Amounts travel as base-unit integer strings. Contract rejections map to `409` (stale version, reused request id) or `422` (limits, phases, deadlines) with `rejected: true`, meaning nothing was submitted. Submissions return `202` with a transaction hash to poll.

## License

[MIT](LICENSE)
