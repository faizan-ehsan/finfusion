# ADR-016 — The merchant portal lives in the web app, at `/m`

**Status:** Accepted (P6.0, M06)
**Related:** ADR-015 (the merchant service), `roadmap/screens/merchant-agent-landing.md`.

## Context

P06 §Outputs and M06 §3 name a separate `apps/merchant` Next.js app for the 34
merchant portal pages, and the Shared Context Block lists `merchant` among the
apps. The screens doc, meanwhile, gives every page a path under **`/m`** —
`/m/onboard`, `/m/payments`, `/m/developers/keys` — which is a route prefix, not
a separate origin.

The platform already faced this choice once. The admin console is listed as its
own app too, and lives as the `(admin)` route group inside `apps/web`, with the
note in `SCREEN-PROGRESS.md` that extraction to `apps/admin` is a later refactor
with no screen-count change.

## Decision

**The merchant portal is the `(merchant)` route group in `apps/web`, serving
`/m/*`,** with its own layout: the left navigation the screens doc specifies
(Home, Payments, Checkout, Invoicing, Subscriptions, Settlements, Disputes,
Developers, Customers, Settings), a top bar with the merchant switcher, and a
merchant-membership gate in place of the consumer shell.

The reasons, in order of weight:

1. **One design system, used rather than copied.** Components, theme tokens,
   dark/light, RTL, the i18n dictionaries and their parity tests, the API client
   with refresh rotation, the step-up dialog, the live-notification socket — a
   second app would either copy all of it (and drift) or require extracting it
   into packages first, a refactor of every screen already built, done for the
   sake of a directory name.
2. **Every gate already covers it.** Playwright, `verify-web-routes`, the client
   contract check, the i18n parity tests — a new app would need each rebuilt
   before its first screen could be called tested.
3. **One sign-in.** A merchant's staff are FinFusion users; the portal is the same
   identity with a different role, which is what "one identity" in the Shared
   Context Block means.
4. **One more Next.js server on a laptop already running nine processes** is a
   real cost the demo pays every time it is started.

The **hosted checkout page** is customer-facing and also lives in `apps/web`
(`/checkout/[id]`), which M06 §3 allows ("hosted checkout in `apps/web` or
dedicated route"). The **demo shop** is a separate, deliberately tiny app,
because its whole purpose is to be a *foreign* website embedding the SDK — if it
shared the web app's origin it would prove nothing about cross-origin embedding.

## Consequences

- `/m/*` pages count toward the merchant portal's 34, not the web app's 123.
- Extraction to `apps/merchant` later is a move of one route group plus the
  shared pieces it imports — the same refactor the admin console is waiting for,
  and best done once for both.
- The portal is gated on membership of a merchant, not on a separate login.

## Alternatives considered

- **A separate `apps/merchant` now.** Rejected for reasons 1–4.
- **Portal pages mixed into the consumer `(app)` group.** Rejected: the portal
  has a different shell, a different navigation and a different gate, and the
  route group is what keeps those from leaking into the consumer app.
