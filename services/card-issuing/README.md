# Card-issuing service (M05)

Issues cards, decides authorizations, and holds the secrets a card is made of.
It owns no balances: every hold, capture, refund and chargeback is posted
through the money service's ledger (S16–S20), and this service stores what the
card is, who may use it, and why a decision went the way it did.

Port `3008`, Postgres schema `cards`. **Three** gateway prefixes point here —
`/api/v1/cards`, `/api/v1/card-network`, `/api/v1/3ds` — because they are three
different actors on one object: the cardholder, the simulated network acting on
the card, and the challenge the cardholder answers. Collapsing them under
`/cards` would put a network callback and a user's freeze button behind the same
guard. All three must be in `services/api-gateway/src/routes.ts` or the endpoint
is unreachable from the edge.

## Endpoints

| Endpoint | Purpose |
|---|---|
| `POST /cards`, `GET /cards` | Issue a virtual, disposable or physical card; list them. **Listing never returns a PAN or CVV** |
| `GET /cards/:id` | Detail, plus its transactions (with refunded/disputed totals and the paying wallet), controls, limits, wallet tokens and any physical order |
| `GET /cards/:id/transactions/:authorizationId` | One purchase: captures, what can still be returned, and its timeline from the audit trail (P5.11). The pair must match — another card's purchase is a `404` |
| `GET /cards/merchants` | The simulated merchant directory — ids, names, MCCs, and which ones always challenge |
| `POST /cards/:id/reveal` | PAN + CVV, **step-up gated**. Counted in `finfusion_card_reveals_total` |
| `POST /cards/:id/freeze`, `/unfreeze` | Stop and resume spending. One event with a `frozen` boolean, two notification templates |
| `PUT /cards/:id/controls` | Per-channel toggles — online, POS, ATM, contactless, international — and blocked MCCs |
| `PUT /cards/:id/limits` | **Replaces** the card's limits: daily, monthly, and per-MCC, in the card's own asset |
| `POST /cards/:id/pin` | Set or change the PIN, **step-up gated**. Stored hashed; weak PINs are refused |
| `POST /cards/:id/order`, `GET /cards/:id/order` | Order a "physical" card and track its delivery through four stages |
| `GET /cards/:id/wallet-tokens` | The phones the card is in (P5.11) |
| `POST /cards/:id/wallet-tokens` | Add to Apple Pay / Google Pay, **step-up gated**. Mocked at the adapter; the token is real |
| `DELETE /cards/:id/wallet-tokens/:tokenId` | Remove from one phone. The card is untouched |
| `POST /cards/:id/wallet-tokens/:tokenId/tap` | *Sandbox:* pay with the phone. Behind the simulator flag. **Key required** |
| `POST /card-network/authorize` | The network presenting a purchase (network token or wallet token). `402` declined, `403` control-blocked. **`Idempotency-Key` required** |
| `POST /card-network/capture` | Take some or all of an authorized amount. Partial captures leave the rest authorized. **Key required** |
| `POST /card-network/void` | Release an authorization without taking anything. **Key required** |
| `POST /card-network/refund` | Return part or all of a capture. Refunding more than was captured is refused. **Key required** |
| `POST /card-network/chargeback` | Open a dispute; the amount returns to the cardholder immediately. **Key required** |
| `POST /3ds/challenge` | A new code for a purchase waiting on one; the old code stops working. Three per purchase, then `429` (P5.11) |
| `POST /3ds/verify` | Approve with the code (wrong code `400`, three attempts), or `decision: "deny"` with no code — declined as `cardholder_declined` (P5.11) |

Every money route acts only on the caller's own cards; anyone else's id is a
`404`, the same answer as an id that does not exist. `/card-network/*` and the
wallet tap answer `404` when `CARD_NETWORK_SIMULATOR_ENABLED=false` (ADR-013).

## Deviations from the binding docs

| Doc says | What is built | Why |
|---|---|---|
| M05 §9 "add card-issuing + card-network-sim" (two deployables) | One deployable; the simulator is an inbound adapter behind a flag | Schema ownership — ADR-013 |
| M05 §1 "capture converts hold→settlement **+ fee**" | S17 moves the captured amount only; no fee is charged to the cardholder | A card capture costs the *cardholder* nothing; the fee in a card capture is interchange, paid by the merchant out of the settlement. There is no merchant to charge until M06, whose acquiring settlement is where it belongs |
| Web #14 activity "cross-product (payments, trades, cards, chain)" | Card purchases appear on the card screens, in notifications and in the ledger, **not yet** in `/activity` | The activity feed is a payments-service projection and payments cannot read the `cards` schema. Recorded in `docs/known-gaps.md` with the plan |
| P05 DoD "ADR-009 (card vault + tokenization)" | ADR-012 | ADR-009 was taken in Phase 3 — see below |

## Decisions worth knowing before changing anything here

### The vault stores ciphertext, and a token that is not a PAN

PAN and CVV are encrypted field-by-field with AES-256-GCM, one IV per record,
under `CARD_VAULT_KEY`. The network token handed to merchants is unrelated to
the card number — it is not a transformation of it, so a leaked token discloses
nothing about the PAN and revoking one does not touch the other.

`CARD_VAULT_KEY` is validated as **64 hex characters and refused otherwise**,
never padded or hashed into shape. A short key silently stretched is a weak key
that reports as strong, and the only moment anyone finds out is the moment it
matters. Reasoning, and an honest statement of what a sandbox vault does and
does not buy, in [ADR-012](../../docs/decisions/ADR-012-card-vault-and-tokenization.md).

> **On the ADR number.** P05's Definition of Done asks for "ADR-009 (card vault +
> tokenization)". ADR-009 has been `payments-owns-policy-ledger-owns-money`
> since Phase 3 and is referenced from three other documents. The deviation was
> recorded in `known-gaps.md` before P5.1 wrote a line. Third phase running to
> hit this; the phase plans number ADRs by intent and were written before anything
> was allocated.

The PAN is returned **once**, at creation, and thereafter only through
`POST /cards/:id/reveal` behind `@RequiresStepUp()`. `GET /cards` omits both
fields entirely rather than masking them — a masked field in a list response is
a field that exists in the JSON.

### A 3DS challenge holds no money

The ordering is: decide → challenge → *then* hold. A challenge nobody answers
must not leave the cardholder's money held, and the database invariant
`auth_hold_matches_status` refuses a `pending_3ds` row with a hold, so the
ordering cannot be quietly reversed later.

This is why the hold appears on `POST /3ds/verify` rather than on
`POST /card-network/authorize` for challenged purchases, which surprises people
reading the authorize handler alone.

### A challenged approval carries the merchant *name*, because the id is gone

`authorizations` records the merchant's name, resolved when the purchase was
first presented — that is what the statement and the notification need. By the
time a code is verified there is no id left to look up by, so the verify path
passes the stored name into `approve()`.

It used to pass an empty id instead, and the lookup's fallback made **every
3-D Secure purchase tell the cardholder it was approved at "Merchant"**. Nothing
failed: the money was right, the event validated, every template variable
rendered. It was found in P5.10 by reading a *passing* line of the acceptance
walk. `merchantName` is declared optional on the request rather than defaulted
silently, so the two call sites stay visibly different: one has an id, the other
has a name.

### Declines are classified, not guessed

`ErrorCode.DECLINED` maps to `402` and `ErrorCode.FORBIDDEN` to `403`, and which
one a decision gets is decided from its decline **code** — "the merchant's bank
refused" is a 402, "this card is not allowed to" is a 403. The split lives in
`controlBlocked()` next to the codes rather than at the controller, where it
would drift from the reason string it is supposed to agree with.

The app branches on it: one path offers another card, the other offers a
settings screen. Sending somebody to the wrong one is a small, daily annoyance.

### The decision budget is timed separately from the request

P05 §Backend asks for an auth decision under 50 ms *evaluating controls and
balance*. `finfusion_card_decision_seconds` covers exactly that; the whole
handler, ledger hold included, is `finfusion_card_authorize_seconds`.

They were one histogram at first, and the p95 read 200 ms against a 50 ms
budget while the end-to-end walk measured 182 ms — a subset larger than its
superset, which is the arithmetic telling you the span is wrong. Split, the
decision p95 is 24 ms.

**P5.11 halved it.** The merchant, the asset scale, the controls and the limit
usage were read one after another once the card was known — five sequential
round trips. They are independent, so they are read together now, and the
emitted `card.auth.requested` no longer looks the merchant up a second time (by
MCC, which could name the wrong one). k6 at 10/s: **decision p95 10 ms, p99
20 ms** (was 20 / 24 on the same machine minutes earlier), end-to-end p95
102–117 ms. `k6/card-authorize.js` now also judges M05 §1's p99 < 80 ms, which
it used to print and never assert.

A run on a saturated machine (an Android emulator, a Gradle build and a Next
build alongside) read decision p95 65–74 ms. That is what contention does to a
number measured in milliseconds on a shared laptop, and it is why the verdict
is taken on a quiet machine and recorded with its conditions. Both are charted, and the panel says which one is
budgeted, because two similar histograms on one dashboard is how the wrong one
gets quoted.

Every path is observed — approved, declined and challenged. Timing only
approvals would drop every sub-millisecond refusal out of the histogram and make
the p95 a measurement of the happy path.

### Limits are rolling windows, read from the ledger

Daily and monthly caps are evaluated against what the card has actually spent in
the window, not a counter kept beside it. A counter is a second answer to a
question the postings already answer, and the two disagree the first time a
posting succeeds and an `UPDATE` does not.

A cap of **zero** is honoured as zero, not treated as "unset" — somebody who has
deliberately stopped a card is the clearest intent in the file.

### The outbox relay, and the two gauges it shipped without

Every card event is written to `cards.outbox` in the same transaction as the
state change, then relayed to the notification service. At-least-once, with an
attempt counter and a dead-letter threshold of 8: a permanently undeliverable
row at the head of the queue starves everything behind it, because `drain()`
takes the **oldest** fifty.

For the whole of M05 this relay posted to `/api/v1/internal/notifications` — a
route that does not exist — with no internal key and a `data` field where the
DTO reads `vars`. Three faults in one call. **No card notification was ever
delivered**, and nothing anywhere went red: the outbox recorded a retry, the
ledger was unaffected, and every test stayed green because the relay's own spec
pointed at a stub sink that answered 202 to any path and recorded neither the
URL nor the headers.

Two things now make that class of failure visible:

- The spec's sink records URL and headers, and asserts all three parts of the
  wiring. Its preamble always said the wiring is the part most likely to be
  wrong in production; it now looks at it.
- `finfusion_card_outbox_delivered_total`, `..._delivery_failures_total`,
  `..._pending` and `..._dead_lettered` — the four the money and payments relays
  have had since M02 and M03. Failures are labelled by topic, so a sink refusing
  one kind of event is distinguishable from a sink that is down; during the 404
  era it would have been every card topic at once, from the first deploy.

If you write a fourth relay, copy the caller from `services/money`, not from
memory.

### Every network route is idempotent, and the key is required

Shared Context line 9 asks for idempotency keys on all money endpoints, and the
network shipped without them. Its failure mode is specific: each operation mints
a fresh row id per request, and the ledger keys its postings on that id — so the
ledger's own dedupe never engaged, and a network retry of an authorization
placed a **second hold**.

`IdempotencyService` stores the *answer*, not a flag, in `cards.idempotency_keys`
(caller × route × key). A retry with the same body gets the same answer back
with `replayed: true`, a final 4xx replays as the same refusal (a decline must
not be re-decided — a limit window may have moved), a 5xx is not remembered so
the retry runs again, a different body under the same key is a `409`, and a
second request while the first is still running is a `409` rather than a second
execution. The key is required for the reason `POST /payments/p2p` gives: a
server-minted fallback turns every retry into a second payment.

One residual, stated in the service: a crash between moving money and storing
the answer leaves the key "in progress" until the 24-hour sweep. That fails
safe — no second movement — and the client recovers from the card's history.

Clients mint one key per *intent*: the web hooks key it on the mutation's
variables object, so a TanStack retry reuses it and a new click does not; the
mobile purchase panel keeps its key across a transport failure and replaces it
once the server answers.

### The caller is a required argument, and that is the point

Until P5.10 these routes checked that *someone* was signed in and then acted on
whatever id they were given — any user could capture, void, refund or dispute
anyone's transactions. Every money method in `AuthorizationsService` now takes a
`Caller`, **required**: a user id, or `SYSTEM` for the expiry job, which acts for
nobody and says so. An optional parameter would have been the same trap the
readiness probes fell into in the same pass — an `@Optional()` injection that
silently defaulted to "nothing checked".

This reverses a decision the controller spec used to pin: that the network
addresses a card by token and should *not* see the subject, because merchants
will call these routes once M06 exists. The premise holds, but today the only
principal is a cardholder's JWT, so "not seeing the subject" meant every user
was an acquirer for every card. M06 will need its own acquirer credential, and
the rule for it belongs in `owns()` — one function to extend.

### FinFusion as acquirer (M06)

M06 extended it there: an `Acquirer` caller (`ffm-<merchantId>`) may act only on
authorizations made at itself. The merchant service reaches the network through
internal routes, `/internal/acquirer/merchants/:merchantId/*` (internal key,
Idempotency-Key on every money route):

| Route | What |
|---|---|
| `PUT` | Register or update the merchant on the network (name, MCC, country) |
| `POST /cardholder-authorize` | A signed-in cardholder pays at a FinFusion checkout — 3-D Secure applies; `storeCredential` returns the credential-on-file token |
| `POST /cardholder-verify` | (P6.6) Keep a card on file **without a charge** — a free trial: a zero-amount account check under the card's real controls (frozen, closed, expired, online off, merchant lock, blocked MCC, wrong currency), single-use cards refused, nothing held or posted; answers with the credential |
| `POST /authorize` | A merchant-initiated charge on a saved card — never challenged |
| `GET /authorizations/:id` | One authorization made at this merchant, with its captures and any open challenge |
| `POST /capture`, `/void`, `/refund`, `/chargeback` | The money movements, held to the same rules as everyone else's |

### Expiry cannot be starved by holds it can never release

`releaseExpired()` takes fifty due authorizations per tick. It used to take them
unordered and only log a failure, so a hold whose release kept failing came back
every tick, and fifty of them filled every batch for good. P5.10 found 83 on the
live stack — test-created holds that existed only in a fake ledger — failing
every 15 seconds for five days (1,950 warnings in one log), with no way to tell
whether a real cardholder's hold was stuck behind them.

Now: never-failed rows first, oldest first within that; a failure increments
`release_attempts` and keeps `release_error`; after eight the row is parked and
counted by `finfusion_card_expiry_stuck`, charted on `cards.json` with a
threshold of one. A parked row is still `approved` with its money held — it is
not quietly marked expired — because the honest state of a hold the system could
not return is "held, and somebody needs to look".

### Wallet tokens are a second credential, not a flag on the card (P5.11)

`card_tokens` holds one row per card per phone: an opaque token reference the
device presents instead of the PAN, and the device's own last four. The network
resolves a token to its card at authorization, and everything after that —
status, controls, limits, the hold — is the card's, which is why freezing the
card stops every phone without the token table knowing anything about freezing.
Removing a token never touches the card. Provisioning is step-up gated: it is
the move that turns a stolen session into money. The provider call is the only
simulated part (`WalletProvisioningGateway` → `SimWalletProvisioningAdapter`).

### 3-D Secure can be denied, reissued, and cannot be answered twice (P5.11)

- **Deny** needs no code and declines as `cardholder_declined`, with the
  `card.auth.declined` push. Three wrong codes and an expiry decline as
  `authentication_failed` — they used to say `merchant_declined`, blaming the
  merchant's bank for the cardholder's typing.
- **Reissue** (`POST /3ds/challenge`) supersedes the live code under a row lock
  on the authorization, so only one code can ever approve a purchase. Three
  codes per purchase.
- **Verify claims the challenge conditionally.** Two correct answers at once used
  to both approve — two holds. Now the loser is told it has been answered.
- **The challenge push carries no code.** `card.3ds.challenged` names the
  merchant and amount so the phone can open the challenge; the phone asks for a
  code of its own.
- **Unanswered challenges are closed by the tick**, so no purchase sits in
  `pending_3ds` forever.

### Two topics deliberately have no template

`card.created` (the user is looking at the screen that made it) and
`card.auth.requested` (fires before any decision, and would double every
purchase). A topic with no template is marked **published**, not retried — "no
user needs to hear about this" is a successful outcome.

## Posting schemes

| Scheme | When |
|---|---|
| **S16** | Authorization — moves the amount from available into `HELD` |
| **S17** | Capture — converts a hold into a settlement. Available does not change |
| **S18** | Void / expiry — releases a hold untouched |
| **S19** | Refund — returns part or all of a capture to available |
| **S20** | Chargeback — returns a disputed capture to the cardholder |

All five are in `docs/posting-schemes.md` §3e and checked arithmetically by
`scripts/verify-posting-schemes.mjs`. The sub-account is `HELD`; there is no
`CARD_HOLD`.

## Jobs

One timer, `CARD_TICK_MS` (15s): releasing authorizations past
`CARD_AUTH_EXPIRY_HOURS` (S18), closing 3-D Secure challenges nobody answered
(P5.11), advancing physical orders through their delivery stages, refreshing the
open-hold and stuck-expiry gauges, and sweeping old idempotency keys. The outbox
relay has its own 5-second tick.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `CARD_SERVICE_PORT` | `3008` | |
| `MONEY_SERVICE_URL` | `http://localhost:3006` | Ledger, asset scales, valuation |
| `NOTIFICATION_SERVICE_URL` | `http://localhost:3005` | Outbox sink |
| `INTERNAL_API_KEY` | `dev-internal-key` | Service-to-service key |
| `CARD_VAULT_KEY` | *a development key, in the repo* | 64 hex chars. Refused if malformed — never padded |
| `CARD_AUTH_EXPIRY_HOURS` | `168` | Seven days, the industry norm. How long a cardholder's money stays held after a merchant abandons a checkout |
| `CARD_3DS_TTL_SECONDS` | `300` | Challenge lifetime |
| `CARD_3DS_MAX_ATTEMPTS` | `3` | Then the payment is cancelled |
| `CARD_TICK_MS` | `15000` | Expiry + stale challenges + order advance |
| `CARD_NETWORK_SIMULATOR_ENABLED` | `true` | The feature flag on the simulator (ADR-013). `false` 404s `/card-network/*` and the wallet tap and drops `demoCode` |

## Events

| Topic | When |
|---|---|
| `card.created` | A card is issued (no notification — see above) |
| `card.auth.requested` | A purchase is presented (no notification) |
| `card.auth.approved` | Approved, with or without 3DS |
| `card.auth.declined` | Refused, with the reason the cardholder can act on |
| `card.captured` | A merchant collects, with what remains authorized |
| `card.refunded` | Money returns |
| `card.chargeback.opened` | A dispute starts |
| `card.frozen` | Frozen **or** unfrozen — one topic, a `frozen` boolean, two templates |
| `card.order.status_changed` | A physical card moves a stage |
| `card.3ds.challenged` | A purchase needs the cardholder — push-opens the challenge. **Never carries the code** (P5.11) |
| `card.wallet.provisioned` | The card was added to a phone — a security notification (P5.11) |

Every payload is validated against the contracts in `@finfusion/events`, which
are binding over whatever this service happens to emit.

## Tests

```bash
npx vitest run             # 252 tests
npx vitest run --coverage  # 93.8% lines / 82.6% branches
```

**Stop the stack first.** The integration suites use the real `cards` schema,
and a running service on 3008 expires authorizations and advances orders these
tests created — producing failures that look like bugs and are not. The harness
refuses to start while 3008 is listening and says so:

```
powershell -File scripts/stop-services.ps1
```

`ALLOW_TESTS_WITH_STACK_UP=1` overrides it, and is not advised.

Integration specs run against real Postgres and a real HTTP stand-in for the
money service, not a stubbed client class. The client holds header wiring,
status-code translation and BigInt serialisation — the parts most likely to
break in production, and exactly what stubbing skips.

For the live path, through the real gateway and the real ledger:

```bash
node scripts/verify-cards.mjs   # 65 checks — the P05 acceptance walk
```

It creates its own funded account, walks create → control-blocked attempt →
purchase → 3DS → partial capture → capture → refund → chargeback → freeze →
decline, re-checks the ledger invariant after every posting stage, asserts every
amount to the minor unit, **asserts a push fired for each event**, and proves
that a retry replays instead of moving money and that a signed-in stranger gets
404 on every network route. It writes its transcript to
`docs/demos/phase-5-acceptance.md`.

```bash
k6 run k6/card-authorize.js     # the 50ms decision budget, under load
```
