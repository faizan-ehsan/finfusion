# ADR-006 — Money representation: integer minor units

- **Status:** Accepted (Phase 2 / M02)
- **Context date:** Phase 2 — Money Core

## Context

FinFusion moves fiat (USD scale 2, JPY scale 0, PKR scale 2) and crypto
(BTC scale 8, ETH scale 9, DOT scale 10) through one ledger. The representation
choice is irreversible in practice — it leaks into the database, the API, both
frontends, and every future module.

IEEE-754 doubles cannot represent `0.1` exactly; `0.1 + 0.2 === 0.30000000000004`.
A ledger built on floats accumulates drift that eventually breaks the global
balance invariant — the one property this system exists to guarantee.

## Options considered

| Option | Verdict |
|---|---|
| JS `number` (float64) | **Rejected.** Rounding drift; only 15–16 significant digits — insufficient for 8–10 dp crypto with large quantities. |
| `decimal.js` / big-decimal objects | Workable but adds a dependency to every layer, and still needs a serialization convention at the API/DB boundary. |
| **Integer minor units (`bigint` in code, `NUMERIC(38,0)` in Postgres)** | **Chosen.** |

## Decision

**All monetary amounts are integers in the asset's smallest unit.**

- **In code:** `bigint`. Arithmetic is exact and overflow-free.
- **In Postgres:** `NUMERIC(38,0)` with `CHECK (amount_minor > 0)`; direction
  (`DR`/`CR`) carries the sign, so an amount is never negative.
- **On the wire / in the UI:** amounts cross boundaries as **decimal strings**
  (`"10000.00"`, `"0.10000000"`), never as JS numbers — this avoids re-introducing
  float error during JSON parsing.
- **Scale** is a property of the asset (`assets.scale`), not hard-coded.

Conversion helpers (`services/money/src/assets/money.util.ts`) are string-based
and lossless:

```ts
toMinor('0.1', 8)    // → 10000000n      (string split, no float)
toMajor(10000000n, 8)// → '0.10000000'
mulRate(minor, fromScale, rateDecimal, toScale) // integer math, floor-rounded
```

`mulRate` computes `minor × rate × 10^(toScale − fromScale)` entirely in
`bigint`, dividing last so precision is never lost mid-calculation. Rounding is
**floor**, which is deliberate: the residue stays with the platform, never
creating value out of thin air.

## Verification

- Unit tests cover round-trips at every scale in the registry (0, 2, 6, 8, 9, 10),
  rejection of over-precise input, and the classic `0.1 + 0.2` trap.
- Live E2E confirms exact figures end-to-end: `USD 10000.00`, `BTC 0.10000000`,
  and a 100 USD → PKR conversion landing on `9900.00` remaining, to the cent.

## Consequences

- **Positive:** exact arithmetic; the global invariant is provable, not
  approximate; identical semantics for 0-dp JPY and 10-dp DOT.
- **Negative:** every boundary needs an explicit `toMinor`/`toMajor` conversion —
  more ceremony than "just use a number". This is accepted: the ceremony is the
  point, since it makes the unit explicit at every hand-off.
- Developers must never do arithmetic on the display string. Lint/review rule:
  arithmetic happens on `bigint` minor units only.
