# API gateway

Port **8080**. The only origin any client talks to.

Everything the web and mobile apps do goes through `http://localhost:8080/api/v1`.
The services behind it (3002–3007) are not reachable from a browser and are not
meant to be.

## What it actually does

`routes.ts` is the whole map: a prefix per upstream service, plus the cross-cutting
concerns that must not be reimplemented six times.

- **Auth** — verifies the JWT once, here, against the auth service's JWKS.
  Upstreams receive an already-authenticated request.
- **Rate limiting** — per user, per route. The limits are *product* decisions, not
  capacity ones, and two of them matter enough to name: `POST /bills/fetch` is
  20/min because it turns an arbitrary consumer number into an account holder's
  name, and `POST /payouts/batches/csv` is 10/min because validating a batch
  resolves every recipient.
- **The uniform error envelope** — `{ error: { code, message, traceId, details } }`
  for every failure from every service. Clients parse one shape.
- **Tracing** — a `traceId` per request, propagated to upstreams and returned in
  the envelope, so a support conversation can name a single request.
- **WebSockets** — `/ws/notifications`, which is how the payouts batch screen
  gets live per-item status.

## The `/api/v1` prefix is not optional

Every service also mounts its own routes under `/api/v1`. Calling a service
directly and omitting it returns a clean `404` that looks exactly like a missing
feature — which cost eight false failures in `verify-phase4-acceptance.mjs`
before somebody compared the URL with a script that already worked.

## Running it

```
pnpm build
powershell -File scripts/restart-all.ps1     # brings up all seven, gateway last
```

`scripts/ports.ps1` reports what is listening. A gateway that is up while an
upstream is down answers `502` for that prefix and `200` for the rest, which is
the intended behaviour and not a partial outage to be smoothed over.

## Verifying it

```
node scripts/verify-web-screens.mjs          # 44 endpoints the web screens call
node scripts/verify-mobile-screens.mjs       # 60, derived from the Dart repo
node scripts/verify-api-standards.js         # envelope + list-envelope conformance
```
