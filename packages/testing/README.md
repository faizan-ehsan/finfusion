# @finfusion/testing

Small helpers shared by the service test suites. Dependency-light on purpose, so any
package can use them.

| Export | Use |
|---|---|
| `uniqueTestId(prefix)` | A collision-resistant name for a schema, user or key in one test run |
| `waitFor(predicate, { timeoutMs, intervalMs })` | Poll until a condition holds — for work a background job finishes. Fails with a clear message at the timeout instead of hanging |
| `sleep(ms)` | A plain delay, for the rare test that needs one |

## How the suites use the database

Integration suites (`*.int.spec.ts`) run against the Compose Postgres on port 5433.

- **Six suites have their own database** — `finfusion_auth_test`, `finfusion_kyc_test`,
  `finfusion_profile_test`, `finfusion_notify_test`, `finfusion_merchant_test`,
  `finfusion_engagement_test` — created and migrated by the suite's harness, so they
  never touch the stack's data.
- **money, payments and card-issuing still use the stack's database.** With the
  services up, their background workers act on the rows a test creates, and test rows
  posted through a fake ledger stay behind for a live job to trip over. So
  `scripts/test-all.ps1` stops the stack before it runs the suites, and those suites
  refuse to start while a service is listening (`assertServicesStopped`). Moving them
  to their own databases is the open item in `docs/known-gaps.md` ("The integration
  suite shares the live database and posts to a fake ledger").

`testcontainers` is a dependency so a suite can start a throwaway container where a
shared one would not do; the Phase 0–7 suites do not need it yet.

## Running

```
pnpm test                                   # every package and service
pnpm --filter @finfusion/payments-service test   # one service
powershell -File scripts/test-all.ps1       # the whole battery, as the gates run it
```

Live end-to-end walks (the `scripts/verify-*.mjs` files) are separate: they need the
running stack and create their own funded users through `scripts/lib/fresh-user.mjs`.
