# ADR-007 — Live balance transport: SSE over WebSocket

- **Status:** Accepted
- **Date:** Phase 2 (M02 §3)
- **Context module:** Money Core

## Context

M02 §3 requires wallet balances to be "served via TanStack Query with
live invalidation on `ledger.entry.posted`". A user watching `/wallets` or
`/home` must see the balance change the moment a posting lands — whether it was
caused by their own convert in another tab, an auto-convert rule firing on the
server, a demo-funding grant after KYC approval, or (from M03) an incoming P2P
transfer.

The naive alternative — polling `/wallets` every few seconds — is wasteful, and
it makes the demo look slow at exactly the moment that matters most.

## Decision

**Server-Sent Events (SSE) on `GET /api/v1/ledger/stream`**, read on the client
with `fetch` + `ReadableStream`, driving `queryClient.invalidateQueries()`.

The money service publishes to an in-process `Subject` immediately after the
posting transaction commits; the SSE controller filters that stream to the
authenticated user's own events before writing frames.

### Why SSE and not WebSocket

| | SSE | WebSocket |
|---|---|---|
| Direction needed | one-way (server → client) ✔ | bidirectional (unused) |
| Transport | plain HTTP — passes the gateway's existing proxy, CORS, rate-limit and trace-id middleware unchanged | needs `ws: true` upgrade handling on every hop |
| Reconnect | trivial (re-issue the request) | manual heartbeat + reconnect logic |
| Extra deps | none | `socket.io` / `ws` on both ends |
| Auth | Bearer header (see below) | header support is awkward in browsers |

The notification service already owns a WebSocket channel (`/ws/notifications`)
for *user-facing messages*. Balance invalidation is infrastructure, not a
notification, so it is deliberately kept off that channel — a dropped
invalidation must never look like a dropped notification, and vice versa.

### Why `fetch` + `ReadableStream` and not `EventSource`

`EventSource` cannot set request headers, so the only way to authenticate it is
a token in the query string. A JWT in a URL leaks into gateway access logs,
browser history and `Referer` headers — an unacceptable trade for a fintech
app. Reading the SSE body with `fetch` keeps the token in the `Authorization`
header, and costs about 40 lines of frame parsing.

### Payload

```json
{ "topic": "ledger.entry.posted", "entryId": "…", "type": "fx_convert_out",
  "userIds": ["…"], "assets": ["USD"], "at": "2026-07-29T…Z" }
```

No amounts, no balances. The event is a *cache-invalidation signal only*: the
client re-reads `/wallets` over the normal authenticated route. This means the
stream can never become a data-leak path, and the balance shown always comes
from the authoritative projection.

## Consequences

- One SSE connection per browser tab (`<LedgerLive/>` mounts once in
  `Providers`), well inside the ~6-connection-per-origin HTTP/1.1 budget.
- A 25 s `ping` frame keeps intermediaries from closing an idle connection.
- Client reconnects with capped exponential backoff (1 s → 30 s) and re-runs on
  sign-in, so a fresh login connects immediately instead of waiting out the
  signed-out backoff. A 401 triggers the standard silent refresh first.
- **Single-instance limitation, accepted for now:** the pub/sub is in-process,
  so with more than one money-service replica a client would only see events
  from the replica it is connected to. The durable path already exists — every
  posting writes an `outbox` row — so scaling out means running the outbox relay
  into Redpanda and having each replica fan out from the topic. That work is
  scheduled with the eventing/infra hardening phase; the API contract does not
  change.
- Mobile keeps invalidate-after-action plus pull-to-refresh. True push on
  Flutter **web** is unreliable (the browser HTTP adapters buffer rather than
  stream), so mobile live push is tracked with M14 mobile parity rather than
  half-shipped here.

## Verification

`node scripts/verify-live-stream.js` signs up a real user, opens the stream
**through the Next.js rewrite and the gateway** (the exact path a browser
takes), performs an FX convert, and asserts both legs arrive:

```
stream HTTP 200 | content-type: text/event-stream
<- ledger.entry.posted type=fx_convert_out assets=USD
<- ledger.entry.posted type=fx_convert_in  assets=PKR
scoped to this user: PASS
carries touched assets: PASS
RESULT: PASS
```

This also proves neither proxy hop buffers the response — the failure mode that
would silently break live updates in production.
