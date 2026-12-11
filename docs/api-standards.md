# API standards

The live copy of roadmap doc 12. Every HTTP and WebSocket surface in FinFusion follows
these rules. Each rule below says **where it is enforced** in code and **which check
proves it**, so this page cannot quietly drift from the tree.

Run the checks against a running stack:

```
node scripts/verify-api-standards.js     # envelope, pagination, rate-limit headers, event names
node scripts/verify-openapi.mjs          # every service publishes valid OpenAPI 3.1
node scripts/verify-contracts.mjs        # gateway routes and service controllers agree
node scripts/verify-client-contracts.mjs # web/mobile request bodies match the service DTOs
```

## 1. Base path and versioning

| Rule | Where |
|---|---|
| Every route lives under `/api/v1` | `bootstrapService()` in `services/platform-service-template/src/bootstrap.ts` sets the global prefix. Only `/health/live`, `/health/ready` and `/metrics` sit outside it, so probes stay at the root. |
| Major version in the URI; only additive changes inside `v1` | Policy. No `v2` exists yet, so no route sends `Deprecation`/`Sunset` headers today. The first breaking change must add them (known gap, see `docs/known-gaps.md`). |
| OpenAPI 3.1 per service, at `/api/docs` (JSON at `/api/docs-json`) | `bootstrap.ts` + `openapi31.ts` convert the generator's 3.0 output to 3.1. `verify-openapi.mjs` validates every document. |
| Exchange routes use Binance-compatible names | Applies from Phase 8 (spot exchange). Not started. |

## 2. Requests

**Body.** JSON, `Content-Type: application/json`, UTF-8. The global `ValidationPipe`
runs with `whitelist` and `forbidNonWhitelisted`, so an unknown field is a `400`, not
silently dropped.

**Authentication.** `Authorization: Bearer <access JWT>`. `JwtAuthGuard` in the platform
template verifies it on every service. Routes are protected by default; `@Public()`
opens one.

**Machine APIs (merchants).** HMAC-SHA256 request signing with `X-FF-Key`,
`X-FF-Timestamp`, `X-FF-Nonce` and `X-FF-Signature`. The exact string-to-sign is in
`docs/merchant/integration-guide.md` and ADR-017. It adds a nonce to doc 12's
`timestamp + method + path + body`, which closes replay inside the time window.

**Idempotency.** Every money-moving `POST` requires `Idempotency-Key: <uuid>`. The
server stores key → response; a replay with the same body returns the first response
and never runs twice. Same key with a different body is a `409`
(`reused_with_different_body`); a key still in flight is a `409` (`in_progress`).
Implemented in `services/platform-service-template/src/idempotency/`, in the money
service's ledger (an `idempotency_key` per journal), and in service-local versions in
card-issuing, merchant and engagement. Tested in `errors-idempotency.spec.ts` and each
service's suite.

**Correlation.** The gateway sets `X-Request-Id` when the caller did not send one, and
returns it. Services read it into `traceId` (`trace.middleware.ts`) so the same id is in
the log line, the trace and the error body.

**Step-up.** Sensitive actions (card reveal, turning off two-step sign-in, removing a
passkey, regenerating recovery codes, large or first-time payments) need a recent
re-authentication. `POST /api/v1/auth/step-up` exchanges a TOTP code (or one recovery
code) — or the password, on an account without two-step sign-in — for a five-minute
access token carrying `stepUp: true`. The client sends that token as the
`Authorization` bearer for the one call. Without it the answer is
`403 step_up_required`.

> Deviation from doc 12 §2: doc 12 names an `X-Step-Up-Token` header. FinFusion carries
> the proof inside the bearer token instead, so there is one credential per request and
> no second header to forget. Recorded in ADR-003.

## 3. Responses and errors

Success is `2xx` with the resource, or `{ data, meta }` for lists.

Every error uses one envelope, rendered by `AllExceptionsFilter`:

```json
{ "error": { "code": "insufficient_funds", "message": "Human readable.",
  "traceId": "4b1f…", "details": [ { "field": "amount", "issue": "exceeds_available" } ] } }
```

- Codes are stable `snake_case` strings from the registry in `packages/dto/src/errors.ts`
  (`ErrorCode`), each mapped to one HTTP status (`ErrorHttpStatus`).
- Stack traces and internal messages never reach the client. An unknown exception is
  logged in full and answered with `500 internal` and its `traceId`.
- Clients should word an error from its **code**, not the message. The web does this
  for sign-in and two-step sign-in (`lib/auth-flow.ts`), checkout (`lib/checkout.ts`)
  and the merchant portal (`lib/portal-errors.ts`). Other screens, and the mobile app,
  show the server's `message`, which is English; offline and unknown errors are
  translated (`mp.err.*`). Translating every code is listed in `docs/known-gaps.md`.

| Status | Used for |
|---|---|
| 200 / 201 / 202 / 204 | ok / created / accepted (async, under review) / no content |
| 400 | validation (`validation_error`) |
| 401 | `unauthenticated` |
| 402 | payment declined (`declined`) |
| 403 | `forbidden`, `step_up_required` |
| 404 | `not_found` |
| 409 | `conflict`, duplicate, `quote_expired`, idempotency clash |
| 422 | semantic refusal: `insufficient_funds`, `limit_exceeded` |
| 429 | `rate_limited`, with `Retry-After` |
| 5xx | server error, always with `traceId` |

## 4. Pagination, filters, sorting

- Cursor pagination: `?limit=&cursor=`. Default 20, maximum 100. A limit above 100 is
  clamped; a limit that is not a positive integer is a `400`.
- Lists always answer `{ data: [], meta: { nextCursor, hasMore } }`.
- Cursors are opaque. They are encoded, and the query is always scoped by user id
  server-side, so a hand-made cursor cannot reach another user's rows.
- No offset pagination: against an append-only ledger, `OFFSET` skips or repeats rows
  as entries land.
- Filters are explicit query parameters (`?status=&from=&to=`).

Implemented once in `packages/dto/src/pagination.ts` and used by every list.
`verify-api-standards.js` checks the envelope and the cursor walk on the two longest
lists (ledger entries and activity).

## 5. Rate limiting

- Every gateway response carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and
  `X-RateLimit-Reset` (unix seconds), not only the `429`. A client can slow down before
  it is refused.
- The gateway limit is per IP (600 requests a minute by default). Routes that need a
  tighter class add `@Throttle()` in their service — two-step sign-in and step-up
  allow five tries a minute.
- A service's limits count **per signed-in account**, or per client address when
  there is no session (the last `X-Forwarded-For` entry, which the gateway
  appended). Not per socket address: every request reaches a service from the
  gateway, so that would make one budget for the whole platform
  (`services/platform-service-template/src/throttle/throttle-tracker.ts`).
- Per-API-key and VIP tiers arrive with the exchange (Phase 8).

## 6. WebSocket

- Live notifications: `/ws/notifications` (Socket.IO), proxied by the gateway with
  upgrade support. The client sends its access token at connect and joins a private
  `user:<sub>` room.
- Live balances: Server-Sent Events on `GET /api/v1/ledger/stream`, not a WebSocket —
  one-way, and it reconnects on its own. The reasons are in ADR-007.
- Market streams (`/ws/depth`, `/ws/trade`, `/ws/kline`, `/ws/ticker`, `/ws/userData`)
  arrive with the exchange in Phase 8.

## 7. Outbound webhooks (merchants)

- `X-FF-Signature: t=<ts>, v1=<hmac>` where `hmac = HMAC-SHA256(secret, "<ts>.<raw body>")`.
  Receivers accept within ±5 minutes. During a secret rotation more than one `v1=` may
  be present.
- At-least-once delivery, exponential backoff, a dead-letter state after the last
  attempt, a delivery log and manual replay in the merchant portal.
- Body `{ id, type, created, data }`. `X-FF-Event-Id` is identical on every retry, so
  receivers de-duplicate on it.
- Full receiver guide: `docs/merchant/webhook-signing.md`.

## 8. Internal calls

Doc 12 §8 names gRPC for wallet↔ledger and engine paths. Phases 1–7 call each other
over internal HTTP with an `x-internal-key` header that the gateway never forwards
(it is absent from the CORS allow-list on purpose). gRPC arrives with the Rust engines
in Phase 8 (ADR-001). Until then the hot path is in-process inside the money service.

## 9. SDKs and docs

- `packages/sdk-js`: browser checkout widget, pay buttons, a server client and webhook
  verification. Served to shops at `/sdk/finfusion.js`.
- `packages/sdk-python` is not built yet. It belongs with the exchange API (Phase 8),
  which is what Python tooling would call.
- The merchant portal has an API reference and a sandbox playground (merchant screens
  30 and 31).

## 10. Security headers and CORS

- `helmet()` on the gateway and on every service: CSP, HSTS, `X-Content-Type-Options`,
  `Referrer-Policy`. `x-powered-by` is off.
- No secrets in query strings. Tokens travel in the `Authorization` header.
- TLS: `make up-tls` runs Caddy in front of the gateway and web app on
  `https://localhost:8443` with a local certificate (ADR-024).
- CORS: the **development** gateway answers `Access-Control-Allow-Origin: *`. That is
  safe only because no cookie carries a credential. A per-app allow-list is a launch
  item (M15) and is listed in `docs/known-gaps.md`.
