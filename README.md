# RefundRoute

**Cancel an event, refund the original payers and reconcile every ticket.** RefundRoute uses Stellar escrow to keep the refund address fixed, limit each transfer to the remaining balance and make retries safe.

Stellar Hacks: Full Orbit submission · Stellar testnet · MIT licensed

- **[Testnet app](https://refundroute.pages.dev)** · [30-second recorded tour](https://refundroute.pages.dev/proof.html#tour) · [Verify results](https://refundroute.pages.dev/proof.html). These routes require the event-aware build. For a local preview, use `scripts/demo.sh` and open `/proof.html#tour` or `/#app`.
- **[Watch the animated demo on YouTube](https://youtu.be/ZIz0qwyECIU)** (82 seconds, English narration and subtitles). Follow one cancelled Orbit Fest ticket from checkout to a full refund.
- **[Recorded proof escrow](https://stellar.expert/explorer/testnet/contract/CAIHMU56TNKQPS5FCDDH4L4KOE2GZBVTAK3IIWNUPCRNMN3SUPYYP5MW)** · [26-step contract run](evidence/testnet/e2e-20261228T080730Z.md) · [Browser settlement](evidence/testnet/cancellation.json) · [Proof manifest](app/public/proof.json)

## For judges

| Question | Reproduce it |
|---|---|
| Can a merchant refund two buyers without entering an address? | On December 28, two independent Chromium wallets paid 60 and 40 TUSD7. Cancellation locked the event at ledger 6484345. Both refunds settled by 6484347: **10 seconds, 0.1076463 XLM** for cancellation plus two refunds. All seven ticket, payment and cancellation transactions cost 0.3079693 XLM. These are ledger times and network fees for one testnet example, not a throughput promise. |
| Can a retry move funds twice? | In **Partial refund & retry**, inspect 100 paid, 70 returned, 50 refused in simulation, 30 returned and the same 30 retried with zero transfer effects. |
| How did ten buyers fare? | [32 transactions](app/public/benchmark.json) returned **500 TUSD7** to ten wallets, with no duplicate refund IDs or outstanding balances. Cancellation and the ten remaining refunds took **70 seconds and 0.4735572 XLM**. |
| Is this the deployed code? | Run `cd app && npm ci`, then `scripts/verify.sh` from the repository root. It compares local and fetched WASM and checks 44 Horizon transactions: source account, typed invocation arguments, original/replayed request, fee, asset issuer and endpoints. Recorded SHA-256: `0561a2c9e61c0933e21c8dc1b160ccbd2b00cf2ed40ddbf2d381f529b10787a2`. Use Stellar CLI 30.0.1, Rust with wasm32v1-none, Node 22.12+ and jq. Testnet history can expire. |
| Who would use it? | Ticketing providers and organisers accepting self-custody payments. [Integration, deployment and pilot kit](PILOT.md). No adopter or interview claims. |

**Run event demo** creates two disposable signing wallets in memory, not your connected wallet. It pays 60 and 40, refunds 10, locks sales, then deliberately retries the first settlement before reconstructing the remaining work from the ledger. **Single-ticket refund** uses the active test wallet in a fresh event for the 70/50/30 guide. Both guides show progress, balances, Activity and buyer receipts. Pause waits for the current step to finish. Next advances once; Stop does not reverse transfers. Event activity is saved in this browser. A staff-protected deployment requires a manager key for the full flow.

**Verify results** opens recorded examples immediately. Recorded buyer receipts use pinned proof data, not your current deployment.

**Try a real interruption:** check **Pause after buyer 1 is refunded** before starting the two-buyer demo. Wait for **Checkpoint saved**, close the tab and reopen `/#app` on the same origin and browser profile. Go to **Bulk refunds → Resume run**. Only 40 should remain. No signing keys are stored in this checkpoint. For a different device, switch to the same cancelled event and review the unpaid balance. Two simultaneous Chromium sessions on one preview completed this exercise and the normal flow on December 28; all four tickets reached zero. The merchant and issuer queues are per Worker isolate, not a distributed lock. Separate instances still rely on ledger sequence checks and bounded retries.

For manual testing, buy tickets with the same event ID in two separate browser profiles. Refresh **Bulk refunds**, review the amount, confirm cancellation and export the CSV. If someone paid during review, the locked balances trigger a new approval. **Resume run** checks submitted hashes and remaining amounts before retrying. **Buyer receipt** links to live, read-only state on the selected contract, with ledger links, JSON download and a QR code. Recorded proof stays available even when the current deployment cannot serve that receipt.

### Reproduce the ten-wallet measurement

Use an isolated testnet setup with the faucet enabled. From `app/`, run:

```sh
node --env-file=.dev.vars benchmark.mjs > run.json
node measure.mjs run.json > measured.json
node measure.mjs measured.json
```

The December 28, 2026 run used ten independent accounts, alternating prices of 60 and 40. The first wallet received 10 before cancellation, then 50. Its retry returned the stored receipt without submitting another transaction. The interruption is simulated by discarding the remaining queue and re-reading tickets. The script checks each wallet’s initial and final token balance; Horizon independently checks the transfers, not those balance snapshots. The 70 seconds span ledger closes 6484535–6484549, excluding onboarding and checkout. The 32 escrow transactions cost 1.4599809 XLM including checkout, excluding wallet funding and trustlines. This is one serial testnet run, not a throughput guarantee. Avoid other writers on the same merchant account during measurements.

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

### Who pays, and why? (untested proposal)

Offer ticketing operators a hosted cancellation console for **$15 per cancelled event**, not a deduction from buyer refunds. Keep the contract free. A provider could integrate checkout once and sell the service to multiple organisers. Start with operators who already accept self-custody payments and can defer payouts; exclude exchange deposits and events that need the money in advance.

**Illustration, not measured savings:** assume 100 refunds at two minutes each and $24/hour in staff cost. Manual work costs $80. If the console needs 30 minutes of review and exceptions, the cost is $12 plus $15, leaving $53 before network fees, onboarding, support and the cost of holding funds. Under those assumptions, saving more than 37.5 staff minutes covers the console fee alone. Validate the time, price and frequency of cancellations before treating this as a business case. Testnet costs do not predict mainnet fees.

## How it works

```mermaid
sequenceDiagram
    participant B as Buyer (browser wallet)
    participant M as Merchant (server key)
    participant E as Escrow contract
    participant T as TUSD7 SAC
    M->>E: open_ticket(event, order, payer=G…, price, pay_until, dispute_until)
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
| The buyer can delay payout | `flag` prevents release through seven days after `dispute_until`, unless cleared earlier. Normal release always waits for the dispute deadline. Refunds stay available. |
| Cancellation is event-specific | `cancel` checks the reviewed ticket count. It permanently stops sales, payments and releases for this event. It cannot claw back released funds. |
| Stray deposits are not credited | Tokens sent straight to the contract show in `get_unallocated` and never create or fund an order. |

The web app adds four things on top:

- **The buyer signs in the browser.** A testnet keypair lives in `localStorage`. Before signing, the wallet decodes the transaction and refuses unless it makes exactly the call on screen (contract, method, every argument, source account).
- **Retry-safe refunds.** Each refund form carries an idempotency key. The server derives the 32-byte request id from it, so a retry after a timeout becomes a replay that the contract answers from its stored receipt.
- **Cancel and reconcile.** The console reads the persistent event index in pages of 20, independent of recent RPC logs. It saves reviewed versions and amounts before cancellation. A separate scheduled process can resume outstanding balances from chain. Review and refresh after concurrent payments or stale approvals; cancellation and individual refunds are separate transactions.
- **Shared sources stop before money moves.** Choosing "exchange or custodial account" at checkout opens no order and creates a held case in the review queue. The queue cannot send money.

## What is real, simulated, or not built

| | Status |
|---|---|
| Escrow contract, all transfers, every rejection message in the UI | **Real**, Stellar testnet. Rejections come from contract simulation, not from app-side checks. |
| Buyer signing | Browser test key or optional Varial / Freighter extension. Browser demo tested on testnet; extension requires a manual wallet check. |
| Merchant signing | One server-held merchant key per deployment. Optional staff keys scope sales, refunds and manager actions. Without them this is a public sandbox. |
| TUSD7 faucet for new browser wallets | Demo convenience: Friendbot XLM plus 1,000 TUSD7 from the issuer key on the server. |
| Exchange / custodial review queue | **Simulated.** Stored in your browser only, labelled "Simulated" in the UI. No provider integration. |
| Recovery | On-chain event index and receipts, browser plan and operator-run `app/reconcile.mjs`. No hosted scheduler, independent database or outbox. |
| Assets | One contract per configured test asset, classic G accounts only. No currency conversion, mainnet or muxed destinations. |
| Arbitration | No arbiter. After the seven-day grace period an uncancelled merchant can release any balance. A freeze does not guarantee a refund. |

## How to run

Prerequisites: [Stellar CLI](https://developers.stellar.org/docs/tools/cli) 30, Rust (stable) with `rustup target add wasm32v1-none`, Node.js 22.12+.

**One command** (first run provisions a complete testnet deployment of your own, then serves the app):

```bash
scripts/demo.sh            # → http://localhost:8787
```

That runs `scripts/setup-testnet.sh` once. It creates and funds `rr-issuer`, `rr-merchant` and `rr-payer` in `.stellar/` (gitignored), issues TUSD7, deploys its Stellar Asset Contract, builds and deploys the escrow, and writes `app/.dev.vars`. In the app, press **Run 70 / 50 / 30 demo**, or create a wallet and walk through checkout, refunds, freeze and release yourself.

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
(cd contracts/escrow && cargo test)
(cd app && npm ci && npm test && npx playwright install chromium && npm run test:ui)
node app/test/live.mjs                # with scripts/demo.sh running; real test tokens and two wallets
node app/test/concurrent.mjs http://localhost:8787  # opt-in: four fresh wallets, two testnet events, one tab restart
scripts/e2e.sh                        # the test plan against your testnet deployment (~4 min), writes evidence/testnet/
```

**Existing `refundroute.pages.dev` deployment:** the [replacement testnet escrow](https://stellar.expert/explorer/testnet/tx/0c45ced8fb00d0d3015446d46363c832b07abcc475bf5c4cc0dd3f1c10d9c081) uses the original Pages merchant and TUSD7 token. When deploying the event-aware app, change only the Pages `CONTRACT_ID` binding to `CA3A3AFXTC7B53Y7IZJMDP25VQMSFU7UWSSTQFLQI3PFDMGJQWCK3VGS`. Preserve the existing keys and token settings. Keep the old escrow and its compatible app available for outstanding tickets; orders do not migrate. Recorded receipts and benchmark data remain tied to the separate proof escrow.

**Other deployments:** to replace a pre-event contract, run `scripts/setup-testnet.sh --redeploy` from the project root using your own identities. Configure matching IDs and keys together. Deploy the web app from `app/`, either way:

- **Cloudflare Workers:** set `[vars]` in [`app/wrangler.toml`](app/wrangler.toml), then run `npx wrangler secret put MERCHANT_SECRET`, `npx wrangler secret put ISSUER_SECRET` and `npm run deploy`.
- **Cloudflare Pages** (an existing `refundroute` project): run `npm run deploy:pages`. It bundles the worker into `public/_worker.js` (Pages advanced mode). Set the variables from the configuration table with `npx wrangler pages secret put <NAME> --project-name refundroute`.

After deploying, run `node app/check-deploy.mjs https://refundroute.pages.dev` from the repository root. This read-only demo check catches old pages, HTML fallbacks, missing bundles, missing faucet configuration and misconfigured event contracts. Confirm the tour in a private browser, then run a two-buyer cancellation. If you replace the video, update both the link in `app/public/index.html` and the README link and chapters. The existing chapters refer to the original animation.

## Testnet evidence

**Tab restart, December 28, 2026:** in event `live_c0f52385`, the first buyer received [10 before cancellation](https://stellar.expert/explorer/testnet/tx/aec993da53af5d06b2ca4508d272c9f9c27c7d529729246d532acaeee541901f) and [50](https://stellar.expert/explorer/testnet/tx/12da81f1f8ce9702d12abbbbe5a6ec973a360c9851f980aa3552574ce17961b9) after [the event was locked](https://stellar.expert/explorer/testnet/tx/98a08f937834c6c5a5d4db9c5485d9cc481ef1a1c9fdb2aebbc80de4776b91ab). After the tab was closed and reopened, the console sent [the remaining 40 to buyer B](https://stellar.expert/explorer/testnet/tx/4f94fe9044260c3348872e6ccb9221e89a2ff5d149d7eed1a6bb979796df46f3). Both ticket balances were zero.

Current: [December 28 event-aware build](evidence/testnet/e2e-20261228T080730Z.md), including the replay of the last 30. The table below is **archival**, from the original [December 24 video run](evidence/testnet/e2e-20261224T223839Z.md), which replayed the first 70.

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
| RR07 | Hold blocks release, not refunds; a seven-day maximum extension applies | `rr07_*`, `frozen_payout_has_a_finite_grace_period` | ✅ (grace boundary tested locally) |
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
