# Money service (M02)

Port **3006**. The ledger, the wallets, the asset registry and FX.

This service owns **money**. Nothing else in the product may write a balance, and
nothing else may decide whether a balance is sufficient. Every other service asks
this one to move value and is told yes or no.

## The one thing to understand first

**Balances are derived, never stored.**

There is no `balance` column. A wallet's balance is the sum of its postings, and
the only way to change it is to post a journal entry whose debits equal its
credits. That is what makes the global invariant checkable at all: if a balance
were a column, "the numbers add up" would be a hope rather than a query.

`GET /api/v1/health/ledger` returns the invariant's latest result. `ok: true`
with an empty `drift` array is the only acceptable state, and every acceptance
walk in this repository asserts it after each money-moving flow — see
`scripts/verify-phase4-acceptance.mjs`.

## Integer minor units, no floats anywhere (ADR-006)

Amounts cross the wire as **decimal strings** in major units (`"1240.00"`) and
live in the database as **integers** in minor units (`124000`). Nothing in
between is ever a `number`.

The scale is per asset and is not always 2 — JPY is 0, KWD is 3, BTC is 8. Code
that divides by 100 is wrong for a fifth of the registry, which is why
`toMajor(minor, scale)` takes the scale explicitly and why the mobile app has a
`scaleFor()` table rather than a constant.

## Idempotency is a database constraint, not a check

Ledger writes carry an `Idempotency-Key`, and replay protection is
`UNIQUE (idempotency_key)` — not a select-then-insert. The difference only shows
under concurrency, which is exactly when a double debit would happen, and it is
what `scripts/retry-storm.mjs` exists to prove.

Callers derive their keys from the thing being paid for rather than generating
them per attempt: `bill:<billId>`, `remit:<id>:hold`, `payout:<batchId>:<row>`.
A retry of one attempt is then the same key by construction.

## What is here

| Directory | What it owns |
|---|---|
| `ledger/` | Journal entries, postings, account codes, the balance invariant, the internal posting API |
| `wallets/` | Per-user per-asset wallets, available / held / pending |
| `assets/` | The asset registry — 22 fiat, 12 crypto, each with its own scale |
| `fx/` | Rates, quotes with a hold, the 30-second rate lock, mid-market anchors |
| `funding/` | Sandbox demo balances. **One grant per user**, idempotent — it cannot top an account back up |
| `events/` | The outbox relay |

## Running it

```
pnpm build                                   # from the repo root
powershell -File scripts/restart-all.ps1     # starts every service from dist/
```

`pnpm dev` is broken for this service (tsx/esbuild versus the platform package's
parameter decorators) and is documented in `docs/known-gaps.md`. Build and start
from `dist/` — that path works and is what every verification script assumes.

## Verifying it

```
node scripts/verify-phase2-final.js       # the M02 acceptance walk
node scripts/verify-phase4-acceptance.mjs # asserts the invariant after each M04 flow
pnpm --filter @finfusion/money test        # unit + integration
```

The integration suite refuses to run while the services are up, because it shares
this database and the running rail job would advance rows the tests create. Stop
them first: `powershell -File scripts/stop-services.ps1`.
