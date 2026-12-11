# ADR-017 — Merchant API request signing and the webhook signature format

**Status:** Accepted — written in the Phase 6 audit, recording what P6.2 and P6.4
built and why it departs from `roadmap/12-api-standards.md`.
**Related:** ADR-015 (the merchant service), `services/merchant/src/api-keys/signing.ts`,
`services/merchant/src/webhooks/signing.ts`, `packages/sdk-js`,
`docs/merchant/integration-guide.md`, `docs/merchant/webhook-signing.md`,
`docs/threat-model/m06-merchant.md`.

## Context

Doc 12 states two signing schemes in a line each:

- **§1, inbound machine APIs** (merchant and exchange): "HMAC-SHA256 signature
  over `timestamp + method + path + body`, with `X-API-Key`, `X-Timestamp`,
  `X-Signature`, `recvWindow`."
- **§7, outbound webhooks:** "Signed `X-FF-Signature: t=<ts>,v1=<hmac>`; verify
  within tolerance (±5 min) … Event body `{ id, type, created, data }`."

P6.2 and P6.4 built both, and the merchant scheme differs from §1 in its header
names and in what is signed. Nobody recorded that until the Phase 6 audit read
§1 against `signing.ts`. A merchant integration is a public contract — once a
shop has shipped code against it, renaming a header breaks the shop — so the
difference is decided here rather than left for the exchange's API (M08) to
discover.

## Decision

### 1. Inbound — the merchant server API

```
X-FF-Key:        ffk_live_…            the key id (public)
X-FF-Timestamp:  1790622818            unix seconds
X-FF-Nonce:      8f3c0d6e2b9a4f11      16–64 of [A-Za-z0-9_-], once per key
X-FF-Signature:  v1=<hex>              HMAC-SHA256(secret, string-to-sign)

string-to-sign = <timestamp>.<nonce>.<METHOD>.<path with query>.<sha256 hex of the raw body>
```

A request is accepted for **±300 seconds** around the server's clock, and each
nonce **once per key** inside that window.

Where it departs from §1, and why:

| §1 says | Built | Why |
|---|---|---|
| `X-API-Key`, `X-Timestamp`, `X-Signature` | `X-FF-Key`, `X-FF-Timestamp`, `X-FF-Signature` | One namespace for every FinFusion header, the same one the webhooks §7 specifies use (`X-FF-Signature`) — a shop reads `X-FF-*` both ways. `X-API-Key` in particular is a header many proxies and API gateways treat specially |
| sign `timestamp + method + path + body` | adds a **nonce**; hashes the body; separates fields with `.` | Without a nonce, replay protection has to key on the signature, and then two identical requests in the same second — a poll, a retry — sign identically and the second is refused (the P6.2 live walk did exactly this). Hashing the body keeps the string to sign small whatever the body; the separator makes the fields unambiguous (`/a` + `bc` ≠ `/ab` + `c`) |
| `recvWindow` (caller chooses the window) | fixed ±300 s | A caller-chosen window is a caller-chosen replay window. Five minutes is §7's own tolerance, used both ways |
| — | `v1=` versioned; several `v1=` values may be sent | A business rotating its secret can sign with the old and new secret during the overlap; a future scheme is `v2=` beside it |

The query string is part of the signed path, so `?limit=10` cannot become
`?limit=100`; the method is signed, so a captured `GET` cannot be re-sent as a
`POST`.

**For M08.** The exchange's machine API is the other half of §1. It should use
this scheme with an `X-FF-` key prefix of its own rather than §1's literal
headers, so FinFusion has one signing scheme, one SDK helper and one verifier —
or record here why it cannot.

### 2. Outbound — webhooks (doc 12 §7, as written)

```
X-FF-Event-Id:   <uuid>                the id consumers de-duplicate on
X-FF-Event-Type: payment.succeeded
X-FF-Delivery-Id, X-FF-Delivery-Attempt
X-FF-Timestamp:  1790622818
X-FF-Signature:  t=1790622818, v1=<hex>[, v1=<hex>]
body:            { "id", "type", "created", "data", … }

signed payload = <timestamp>.<raw body>
```

This is §7's format. Until the Phase 6 audit the header was `v1=` alone, with
the timestamp only in `X-FF-Timestamp`, and the body had no `created`. The
audit made both **additive**: `t=` leads the signature header and `created`
(unix seconds) joins the body; `X-FF-Timestamp` stays, and the SDK verifier
reads `t=` first and falls back to `X-FF-Timestamp`, so an integration written
against either form keeps verifying. During a secret rotation the header carries
one `v1=` per live secret.

## Consequences

- **The integration guide, `webhook-signing.md`, the SDK and the demo shop are
  the contract**, and all four describe and use exactly the above; the SDK's
  unit tests and `scripts/verify-merchant.mjs` check the header shape and the
  `created` field against a running service.
- **Doc 12 §1 is not changed by this ADR**; it is superseded for the merchant
  API, and the M08 note above asks the next machine API to follow suit.
- **Changing either scheme now is a breaking change** for any shop that has
  integrated. A new scheme is added as `v2=` alongside `v1=`, never in its place.
