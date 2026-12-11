# ADR-018 — Credit score v0: a transparent rule-based score from wallet history

**Status:** Accepted (P7.0, M07)
**Related:** ADR-019 (the engagement service and the loan rules), M12 (the
model that replaces this one through the same interface).

> **On the number.** `roadmap/phases/P07-agents-and-engagement.md` asks for
> "ADR-011 (credit score v0)". ADR-011 has been payout batching since Phase 4
> and ADR-017 is the Phase 6 audit's; this is the next free number. The fifth
> phase to meet the collision, recorded rather than renamed.

## Context

The nano-loan (ADR-019 §2) lends Rs 1,000–25,000 "by credit score". M07 §6 says
the score is "rule/heuristic here; ML model in M12 replaces via same interface".
A sandbox has no credit bureau, so the only evidence is what FinFusion itself
has seen: the customer's KYC level and their wallet history.

Two requirements shape it beyond accuracy:

1. **Explainable.** A customer refused a loan must be told why, and an
   evaluator must be able to follow the arithmetic. A score nobody can explain
   cannot be challenged or corrected.
2. **Replaceable.** The loans module asks one interface for a score; M12 swaps
   the implementation without the loans module changing.

## Decision

### 1. The interface

```ts
interface CreditScorer {
  score(userId: string, at: Date): Promise<{
    score: number;                       // 300–850
    band: 'ineligible' | 'A' | 'B' | 'C' | 'D' | 'E';
    limitMinor: bigint;                  // PKR paisa; 0 when ineligible
    factors: Array<{ key: string; points: number; detail: string }>;
    version: 'v0-rules';
  }>;
}
```

Every computed score is stored (`credit_scores`: user, score, features,
factors, version, computed_at), so a decision can always be traced to the
numbers it was made on.

### 2. The features, all from FinFusion's own records

Starting from **300**:

| Factor | Points | Why |
|---|---|---|
| KYC tier | tier 1 **+50**, tier 2 **+100**, tier 3 **+150**; **tier 0 is ineligible** | Verified identity is the precondition for lending at all |
| Account age (days since the first money movement) | **+2 per day**, up to **+100** | Longer history, more evidence |
| Activity (money movements in the last 90 days) | **+3 each**, up to **+120** | An active wallet is a used wallet |
| Average PKR balance, last 30 days | **+1 per Rs 1,000**, up to **+100** | Ability to repay |
| Regular income (weeks with money coming in, last 12 weeks) | **+5 per week**, up to **+60** | Repayment needs inflows, not one deposit |
| Loans repaid on time | **+30 each**, up to **+90** | Past behaviour is the best evidence |
| Installments paid late | **−20 each** | |
| A loan in default, not yet repaid | **ineligible** | ADR-019 §2: no new loan until it is repaid |
| A past default, since repaid | **−100** | |

The total is clamped to **300–850**.

### 3. Bands and limits

| Score | Band | Limit |
|---|---|---|
| below 500 | ineligible | — |
| 500–579 | E | Rs 1,000 |
| 580–649 | D | Rs 2,500 |
| 650–719 | C | Rs 5,000 |
| 720–789 | B | Rs 10,000 |
| 790–850 | A | Rs 25,000 |

The customer may borrow any amount from Rs 1,000 up to their limit. An
ineligible customer is answered **403** with the factors that held them back
(P07: "403 ineligible").

### 4. When it is computed

Fresh on every eligibility check and every loan application — never cached
across a loan decision, because the balance it reads can change in a minute.

### 5. Its days are the loan's days *(added in P7.5)*

The score counts days — account age, the last 90 days' movements, the last 30
days' balance, the last 12 weeks' income — and ADR-019 §6 makes a loan's day
60 seconds in the sandbox. The score uses **the same clock**: in production a
day is 86,400 seconds and nothing here changes; in the sandbox a 90-day
history is the last 90 minutes. Without it, no sandbox account could ever
borrow (a new account scores about 360) and the lifecycle P07 asks to see
could not be shown. The **average balance** is taken over the days the account
has existed inside the 30-day window, so a new account is not averaged with
the days before it was opened. The weights in §2 and the bands in §3 are
unchanged.

## Consequences

- Every factor reads data the platform already has: the ledger (movements,
  balances, first activity), identity-kyc (the tier) and the loans module's own
  history. One new read is needed from the money service — a user's postings
  over a period — and the same read prints the monthly statement.
- The weights are a judgement, stated here so they can be argued with. M12 will
  learn them from repayment outcomes; until then they are deliberately simple.
- Changing a weight changes who can borrow, so it is a money rule: asked, and
  recorded here.
