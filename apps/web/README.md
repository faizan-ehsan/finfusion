# @finfusion/web

The user-facing web app: Next.js 15 App Router, Tailwind, TanStack Query,
Zustand, Framer Motion. Every screen is bilingual (EN/Urdu, RTL-ready), themed
light and dark, and talks to the gateway through same-origin `/api/v1/*`
rewrites (see `next.config.mjs`).

## Running it

```
pnpm build
powershell -File ../../scripts/restart-all.ps1   # backend, from repo root
node ../../scripts/seed.js
pnpm start
```

`next start` reads `PORT`. It is not hard-coded, because on Windows it cannot
be — see "Ports" below.

## Tests

Two suites, and they answer different questions.

```
pnpm test          # 53 node-environment tests (vitest): logic, contracts, i18n
pnpm test:e2e      # 22 browser tests (Playwright): the screens themselves
```

The node tests never render a component. They cover CSV parsing, minor-unit
arithmetic, client contracts and i18n key parity — all real, none of it able to
tell you whether a screen draws. The Playwright suite exists for that seam, and
it earned its place on the first run: it found that **every M04 feature was
unreachable from the app**. Bills, top-up, remittance, payouts, savings,
insights, donations and vouchers were all built, all serving live data, all
green in `verify-web-screens.mjs` — and linked from nowhere, reachable only by
typing the URL. An endpoint gate cannot see that. A browser can.

### What the browser suite checks

- `auth.spec.ts` — the login form is typed into for real, a bad password shows a
  visible error, a signed-out visitor is redirected, and a session survives a
  reload (which re-runs hydration against a rotated refresh token).
- `screens.spec.ts` — all 13 M04 screens render their heading, show no error
  state, raise no console or page error, and fire no failed request. Plus: every
  M04 feature has an entry point on `/home`, and no screen still says "coming
  soon".
- `error-state.spec.ts` — mutation proof. It breaks an API on purpose and
  requires the error check to fire, and requires the loading element to really
  exist. Without this, the green in `screens.spec.ts` could mean "nothing is
  wrong" or "the gate is blind", and there would be no way to tell them apart.

### Sessions, and why there is no `storageState`

The standard Playwright recipe — sign in once in a setup project, save
`storageState`, reuse it everywhere — is broken against this backend, and
silently.

The refresh token lives in `localStorage` (`ff_refresh`) and **rotates with
reuse detection**: `services/auth/src/auth/auth.service.ts` treats a replayed
token as theft and revokes the entire token family. Playwright reseeds every
test from the saved file, so test 1 spends the token, test 2 replays it, and the
session is revoked as an attack. Every test after the first fails, and the
failure reads like a product bug.

So `e2e/fixtures.ts` gives each test its own login, and therefore its own token
family. The same trap bit a second time via `addInitScript`, which runs before
*every* navigation rather than once — so it seeds the token only when the slot
is empty, and lets the app own it afterwards.

### Ports

Nothing here assumes `:3000` or `:8080`. On Windows, Hyper-V/WinNAT reserves
blocks of TCP ports, and on the development machine it had taken **2922-3321** —
which covers the Next.js port and every backend service port, while leaving 8080
alone. Services died at boot with `EACCES` on a port nothing was listening on.

`scripts/restart-all.ps1` detects the reservation, relocates around it using the
existing `*_SERVICE_PORT` / `*_SERVICE_URL` variables, and records the result in
`.ports.json`. `playwright.config.ts` and `e2e/fixtures.ts` read that file. No
admin rights, no machine settings changed.

## Verifying it

```
node ../../scripts/verify-web-screens.mjs     # 44 endpoints the screens call
node ../../scripts/verify-api-standards.js    # envelope conformance
pnpm test && pnpm test:e2e
```
