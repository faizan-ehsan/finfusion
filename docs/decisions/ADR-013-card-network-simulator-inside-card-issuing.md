# ADR-013 — The card network simulator lives inside card-issuing, behind a flag

**Status:** Accepted (P5.6; written down and flagged in P5.11)
**Related:** ADR-012 (card vault and tokenization), ADR-009 (payments owns
policy, ledger owns money), Shared Context Block ("simulation gateways behind
ports/adapters — swap-ready for licensed rails"; "feature flags for risky
features").

> **Why this exists late.** `network.controller.ts` has cited "ADR-013" since
> P5.6 as the record of this decision. The file did not exist until the Phase 5
> audit (P5.11) followed the reference and found nothing at the end of it. A
> decision that a code comment says is recorded, and is not, is exactly the kind
> of thing that reads as an oversight three phases later — which is the reason
> the comment gave for writing it down.

## Context

M05 §9 says "add card-issuing + card-network-sim", and P05 §Outputs names a
`CardNetworkGateway` separately from card-issuing. Read literally, that is two
deployables: an issuer, and a network that sends it authorization requests.

A real card network is a separate system. It holds a mapping from *network
tokens* to issuers, forwards authorization requests, carries clearing and
settlement, and runs the dispute process. It authenticates to issuers with
scheme certificates over mutual TLS.

The sandbox needs a network so that a purchase can happen at all — there is no
merchant application until M06, and no real scheme.

## Decision

### 1. One deployable, two inbound adapters

The simulator is an **inbound adapter inside card-issuing**: its own controller
(`NetworkController`, `/card-network/*`), its own DTOs, its own idempotency
store, and no code of its own that decides anything. Every route calls
`AuthorizationsService`, the same service a real network integration would call.

A separate network service would have to resolve a token to a card. That means
either sharing the `cards` schema — two services owning one schema, which this
codebase has refused everywhere else (ADR-009) — or copying token and card
state across a boundary that exists only in the simulation, and keeping the
copy correct. Both are worse simulations of a network than an adapter is.

What makes it swap-ready is the direction of the dependency: the adapter
depends on the issuing logic and nothing in the issuing logic knows the adapter
exists. A licensed rail replaces the controller wholesale — a scheme
connection, message parsing, mutual TLS — and `AuthorizationsService` does not
change.

### 2. The routes are authenticated as the cardholder

A real network is not the cardholder. Here, until M06, the only principal that
exists is a cardholder JWT, so the routes accept one and scope every action to
it (`Caller`, P5.10). The alternative — an unauthenticated endpoint that moves
money against any card given a token — is a worse simulation *and* a hole.

M06 adds an acquirer principal. The rule for it belongs in exactly one place,
`owns()` in `authorizations.service.ts`: "the card's owner, `SYSTEM`, or an
acquirer entitled to this merchant".

### 3. It is behind a feature flag (P5.11)

`CARD_NETWORK_SIMULATOR_ENABLED` (default `true` — this is a sandbox).

The Shared Context Block asks for feature flags on risky features, and the
simulator is the riskiest thing card-issuing exposes: `/card-network/*` lets a
signed-in cardholder play merchant against their own card, and the 3-D Secure
path hands the one-time code back to the party it is challenging (`demoCode`).
Both are right for a sandbox and wrong anywhere else.

Off, the flag:

- answers **404** on every `/card-network/*` route and on the sandbox wallet tap
  (`POST /cards/:id/wallet-tokens/:tokenId/tap`) — a disabled simulator should
  look like a deployment without one, not like a feature the caller is merely
  forbidden (`SimulatorEnabledGuard`);
- omits `demoCode` from every response that would carry it.

The cardholder side — cards, controls, limits, reveal, wallets, answering and
denying 3-D Secure — is unaffected.

It is an environment flag, not a runtime toggle. Platform-level runtime flags
(an admin screen that flips them) are M13 per the phase plan; until then the
flag is honest about being a deploy-time switch.

### 4. Wallet tokens are the same shape (P5.11)

Apple Pay / Google Pay provisioning is "mocked at the adapter" (P05 §Outputs):
`WalletProvisioningGateway` is the port, `SimWalletProvisioningAdapter` the
sandbox's implementation, bound in one provider line in `app.module.ts`. The
issuing side — the `card_tokens` table, its lifecycle, resolution at
authorization, freeze applying through the card — is real and tested.

## Consequences

- **One process to run, one schema to own.** The demo stack stays at seven
  services.
- **The simulator's routes are in card-issuing's OpenAPI.** That is correct for
  what they are today and will move with the controller when M06 or a real rail
  replaces them.
- **A reviewer can switch the simulator off** and see the issuer stand alone,
  which is the practical proof that nothing in the issuing logic depends on it.

## Alternatives considered

- **A separate `card-network-sim` service.** Rejected for the schema-sharing
  reason above.
- **Putting the simulator in the web app.** Rejected: the web app would then be
  the only thing that could make a purchase, and the acceptance walk, the k6
  script and the mobile app would each need their own.
- **No flag.** Rejected in P5.11 — it is the one piece of the service that must
  never be reachable in a non-sandbox deployment, and the Shared Context Block
  asks for exactly this.
