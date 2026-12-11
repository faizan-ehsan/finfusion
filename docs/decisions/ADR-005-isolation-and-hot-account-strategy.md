# ADR-005 — Ledger isolation & hot-account strategy

- **Status:** Accepted (Phase 2 / M02)
- **Context date:** Phase 2 — Money Core
- **Supersedes:** none

## Context

Every value movement posts a journal entry of ≥2 postings that must balance per
asset, and a user's balance must never go negative. Two concurrency hazards:

1. **Lost update** — two concurrent debits both read a balance of 100, each
   approve a 100 debit, and the account ends at −100.
2. **Write skew** — the overdraft check and the insert are separate statements;
   under `READ COMMITTED` another transaction can slip between them.

A "hot account" (system treasury, a busy user, later a market-maker) is touched
by many concurrent entries, so this is not theoretical.

## Options considered

| Option | Verdict |
|---|---|
| `SERIALIZABLE` isolation for every posting | Correct, but Postgres aborts with `40001` under contention; every caller needs retry logic, and throughput on hot accounts collapses. |
| `SELECT … FOR UPDATE` on a balances table | Requires a mutable balance row — contradicts "balances are projections", and reintroduces the very column we refuse to store. |
| **Postgres advisory locks per account, acquired in sorted order** | **Chosen.** |
| Single global lock | Correct but serializes the entire ledger — unacceptable. |

## Decision

`LedgerService.postEntry()` runs inside one transaction and, before any read or
write, takes `pg_advisory_xact_lock(hashtext('ledger:' + accountCode))` for
**every account the entry touches**, acquired in **lexicographically sorted
order**.

```ts
const accountCodes = [...new Set(input.postings.map(p => p.account.code))].sort();
for (const code of accountCodes) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'ledger:' + code}))`);
}
```

Consequences of this design:

- **Mutual exclusion per account.** Two entries touching the same account
  serialize; entries on disjoint accounts run fully in parallel.
- **Deadlock-free.** All transactions acquire locks in the same total order, so
  the classic A→B / B→A cycle cannot form.
- **Locks are transaction-scoped** (`_xact_`) — released automatically on commit
  or rollback, so a crashed request cannot wedge an account.
- The overdraft check and the insert are now inside the same critical section,
  eliminating write skew without `SERIALIZABLE` retries.

Idempotency is layered on top: a unique index on `journal_entries.idempotency_key`
plus a pre-check and a post-catch, so a concurrent duplicate returns the winning
entry instead of erroring.

## Verification

- **25 parallel converts on one hot USD account**: 25/25 succeeded, balance went
  exactly 10,000.00 → 9,975.00 — **no lost updates** — and the global invariant
  stayed at `drift = 0`. Repeatable via `node scripts/verify-phase2.js 25`.
- Background `InvariantService` re-proves `SUM(DR) − SUM(CR) = 0` per asset every
  60 s and exposes the result at `GET /health/ledger`.

## Consequences

- **Positive:** correctness under contention without retry storms; predictable
  latency; parallelism preserved across unrelated accounts.
- **Negative:** advisory locks are advisory — any future code path that writes
  postings **must** go through `postEntry()`. This is enforced socially (single
  entry point, no public "post arbitrary entry" endpoint) and structurally (the
  append-only triggers block direct mutation).
- If a single account ever becomes a throughput bottleneck, the escape hatch is
  a per-account serialization queue in front of the service, not a change here.
