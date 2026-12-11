# Threat model — card issuing (M05)

**Scope:** `services/card-issuing`, its vault, the card-network simulator, and
the twelve card screens.
**Method:** STRIDE per data flow, as `roadmap/16-security-and-compliance-baseline.md`
§7 asks for.

> **This is the first file in `docs/threat-model/`, and that is itself a
> finding.**
>
> Doc 16 §7 has asked for "STRIDE threat model per critical service" since Phase
> 0. P05's Definition of Done asks for a *threat-model addendum* — a word that
> implies a base document to add to. There is none: auth, identity-kyc, money and
> payments have all shipped without one, so this is an addendum to nothing.
>
> It is written as a standalone model for cards rather than padded into a
> retrospective model of five services, and the gap for the other four is
> recorded in `known-gaps.md` rather than quietly absorbed. Writing four
> threat models from memory at the end of a phase they do not belong to would
> produce four documents nobody trusts.

---

## 1. What is worth stealing

Ranked, because a threat model that treats everything as equally valuable is a
list rather than an analysis.

| Asset | Where it lives | If it leaks |
|---|---|---|
| **PAN + CVV** | `card_vault`, AES-256-GCM, one IV per record | Card-not-present fraud anywhere in the world, immediately, until the card is closed |
| **PIN** | `card_pins`, scrypt hash | ATM withdrawal — but only with the plastic, so it is second |
| **Network token** | `cards.network_token`, plaintext by design | Nothing on its own: every authorization is still evaluated against controls, limits and balance (ADR-012) |
| **Controls and limits** | `card_controls`, `card_limits` | Not a secret. Tampering with them *is* the attack — see Tampering below |
| **Authorization history** | `authorizations` | Merchant, amount, place and time — a behavioural profile |

---

## 2. STRIDE

### Spoofing — *acting as a cardholder who is not you*

| Threat | Control | Where |
|---|---|---|
| Stolen access token used to reveal a PAN | `@RequiresStepUp()` on `POST /cards/:id/reveal`; a plain access token is refused with `step_up_required` | `cards.controller.ts` |
| Same, to set a PIN | `@RequiresStepUp()` on `POST /cards/:id/pin` | same |
| Replayed refresh token | Rotation with reuse detection — replaying one revokes the whole family | `auth.service.ts` (M01) |
| A client that *asks itself* instead of the server | The step-up prompt is raised **from the server's refusal**, never from a client-side guess. The first draft of the mobile reveal showed a confirmation dialog and then called the endpoint with the same unelevated token, which is theatre | `card_detail_screen.dart` |

**Residual:** a device already unlocked and signed in can reveal a card by
completing the step-up, because that is what the step-up is for. Device-level
compromise is out of scope for M05 and is M15's problem.

### Tampering — *changing what is true*

| Threat | Control |
|---|---|
| Simulator asserts its own MCC to dodge a category control | The simulator supplies a token, an amount and a merchant id. The MCC, the merchant's country, the controls and the limits are **all read from the database**. A simulator that could assert its own MCC could authorize gambling as groceries |
| A capture larger than its authorization | `auth_captured_within_amount` CHECK |
| Refunds + chargebacks exceeding the capture | `assert_returns_within_capture()` trigger — a trigger rather than two CHECKs, because each endpoint can be individually valid and jointly wrong |
| A `pending_3ds` authorization holding money | `auth_hold_matches_status` CHECK. This is what makes "3DS before the hold" an invariant rather than an ordering somebody has to remember |
| Editing the audit trail | `card_events_append_only()` trigger. An audit trail that can be edited is not one |
| Plaintext creeping into the vault columns | DB CHECK constraints reject anything that is not ciphertext-shaped — a tripwire, not a cipher |

### Repudiation — *"I never did that"*

Every card action writes a `card_events` row with the actor and the trace id,
before the action's side effects where the ordering allows it. Reveal is audited
**before the decrypt**, specifically so a reveal that throws halfway still leaves
a trace — an attempt is exactly what an audit trail is for.

**Residual:** the card event log is append-only by trigger but not hash-chained.
Doc 16 §8 asks for hash-chaining on the *admin* audit log; extending it to
per-service event logs is M13 work.

### Information disclosure — *the one that matters most here*

| Threat | Control |
|---|---|
| PAN on a screen longer than necessary | Reveal auto-hides after 60 seconds, with a visible countdown. Long enough to type into a checkout, short enough that walking away does not leave it there |
| PAN in a screenshot, screen recording or app-switcher thumbnail | The card *face* never shows more than the last four, on either surface. A Playwright assertion and a Flutter integration test both check that no sixteen-digit run exists anywhere in the rendered tree |
| PAN in a URL, a cache or a store | `create` returns the secrets in its response body and they live in one screen's local state. No query parameter, no provider, no cache. Navigating away loses them |
| PAN in logs | Nothing logs the decrypted value; the vault returns it to the caller and the caller renders it |
| Card data belonging to someone else (IDOR) | Every read and write is `ownedOrThrow(cardId, userId)`, and a stranger gets 404 rather than 403 — a 403 confirms the card exists |
| The demo 3DS code | Returned in the authorize response **because there is no phone to send it to**. It is the one place a credential is handed back to its own challenger, it is confined to the sandbox, and both the field and the UI label say so |

**Residual, stated plainly:** the vault key is an environment variable. A process
that can read the environment can decrypt every card. ADR-012 says what this
arrangement does and does not buy; a KMS envelope is M15.

### Denial of service

| Threat | Control |
|---|---|
| Authorization flood | Per-route rate-limit classes (doc 16 §6); the decision itself is a pure function over data already loaded, budgeted under 50 ms and charted against that budget |
| Holds that never release | `finfusion_card_open_hold_minor` is on the dashboard, and seven-day expiry bounds an uncaptured hold |
| Unbounded label cardinality turning metrics into a slow log | No metric label is ever a card id, a user id or an amount |

### Elevation of privilege

The card service has no admin surface in M05 — `screens/admin-app.md` puts card
oversight (admin #23) in the M13 admin console. The internal routes it calls on `money` require `x-internal-key` and are not
reachable through the public gateway; `verify-activity.js` checks that the worker
route answers 401 without the key and 404 through the gateway, and the same
shape applies here.

---

## 2a. Addendum — P5.11: network IDOR, replay, wallets, 3-D Secure

The Phase 5 audit added surface (wallet tokens, deny and reissue, a push that
names a challenge) and found three defects in surface that already existed.
Each is recorded here with its control, so the model describes what shipped.

### Spoofing and elevation

| Threat | Control | Where |
|---|---|---|
| Any signed-in user capturing, voiding, refunding or disputing **someone else's** transaction by id (network IDOR, found in P5.10) | Every money method takes a required `Caller`; a stranger's id is answered exactly like a missing one (404). Required, not optional, so forgetting it is a compile error | `authorizations.service.ts` (`owns()`), `network.controller.ts` |
| A stolen session adding the card to the attacker's phone | `@RequiresStepUp()` on `POST /cards/:id/wallet-tokens`, and a device biometric on mobile before the request. Provisioning is the move that turns a session into money, so it is gated like the reveal | `wallet.controller.ts`, `step_up_sheet.dart` |
| Answering someone else's challenge — approve, **deny** or reissue | Every 3-D Secure route checks the authorization's owner; a stranger gets the same 404 as for an unknown id | `answerable()`, `reissueChallenge()` |
| A mobile client that could never complete a step-up (found in P5.11) | Five mobile screens sent `step_up_required` to TOTP *enrolment*, so the card number could not be revealed on a phone at all. Replaced by a sheet that performs the server's step-up in place | `step_up_sheet.dart` |

### Tampering and replay

| Threat | Control |
|---|---|
| A retried network call moving money twice (found in P5.10) | `Idempotency-Key` required on every `/card-network/*` route and on the wallet tap; the answer is stored per (user, route, key) and a reused key with a different body is `409 idempotency_conflict` |
| Two correct 3-D Secure answers racing (double tap; web and phone answering the same push) | The challenge is claimed with a conditional update (`issued → verified`); the loser is told it has been answered and never reaches the ledger. Tested by firing two verifies at once and asserting one hold |
| A deny racing an approval | `failChallenge` is conditional on both the challenge being `issued` and the purchase being `pending_3ds`; it emits a decline only if it actually declined something |
| Guessing a code forever by reissuing | Three codes per purchase (`MAX_CHALLENGES_PER_AUTH`), then `429`; each code keeps its own three-attempt budget. A reissue supersedes the previous code, so only one code can ever approve a purchase |
| Reviving an expired challenge with a new code | Refused: the purchase is closed as `authentication_failed` instead. Unanswered challenges are also closed by the card tick, so none sits in `pending_3ds` forever |
| A removed wallet token still paying | A removed token resolves to nothing and is answered exactly like an unknown token (404). Freezing the card stops every token on it because the frozen check runs on the card the token resolves to — asserted, not assumed |

### Information disclosure

| Threat | Control |
|---|---|
| The one-time code leaking through the push | `card.3ds.challenged` carries the challenge id, merchant and amount and **never the code**; a test asserts the code's digits appear nowhere in the event. The phone asks `POST /3ds/challenge` for a code of its own |
| The wallet token reference leaking | Never on a response, an event or an audit row; the sandbox tap resolves it server-side. Tests assert `wtk_` appears in none of them |
| The sandbox's own affordances in a non-sandbox deployment | `CARD_NETWORK_SIMULATOR_ENABLED=false` makes `/card-network/*` and the wallet tap answer 404 and removes `demoCode` from every response (ADR-013) |

---

## 3. What this model deliberately does not claim

* **It is not PCI DSS compliance.** P05 §Security asks for "PCI-style vault
  isolation", and what is built is field-level encryption with a separate service
  boundary and constrained columns. Real compliance is scope reduction,
  segmentation, key ceremonies and an auditor. Calling this compliant would be
  the most dangerous sentence in the document.
* **The cards are not real.** Test IINs, a simulated network, no scheme
  connection. The decline mix on the dashboard is a statement about our controls
  engine, not about cardholder behaviour.
* **No device attestation.** A rooted phone running the app is trusted exactly as
  much as any other client, which is to say: not at all by the server, and
  entirely by itself.

---

## 4. Open items, carried to `known-gaps.md`

1. Threat models missing for auth, identity-kyc, money and payments (doc 16 §7).
2. Vault key in environment rather than a KMS envelope (ADR-012, M15).
3. Card event log append-only but not hash-chained (doc 16 §8, M13).
4. OS-level push (FCM/APNs) for the 3-D Secure challenge needs platform
   credentials; the in-app socket path is built and tested (P5.11).
5. The simulator flag is a deploy-time environment switch; runtime platform
   flags are M13 (ADR-013 §3).
