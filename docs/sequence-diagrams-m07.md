# Agents and engagement — sequence diagrams (M07 / P07)

M07 §12 asks for three: **cash-in, cashback, loan lifecycle**. They are below.

Every message is a real call in the tree: `services/engagement` (port 3010)
and the services it calls — `payments` for the customer's limits and the
activity feed (`/internal/agent-cash`), `money` for the ledger
(`POST /internal/ledger/entries`, the only way any money moves),
`identity-kyc` for tiers, `user-profile` to resolve a phone or @tag,
`notification` for codes and messages. The posting schemes (S31–S42) are in
`docs/posting-schemes.md` §3g; the rules behind them in ADR-018 (the score)
and ADR-019 (agents, rewards, loans). Where a diagram and the code disagree,
the code is right and this file is a bug.

Every money step has the same shape: a row is written **pending**, the entry
is posted with an idempotency key derived from that row, and the row is marked
**posted** with its event in the same transaction. A ledger refusal (422)
marks it **failed**; an outage leaves it pending and a job posts it again
after 30 seconds, with the same key, so it can never post twice.

---

## 1. Cash-in at an agent's counter (S31)

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer
    actor A as Agent (web /a or phone /agent)
    participant G as API gateway
    participant E as engagement
    participant P as user-profile / identity-kyc
    participant Pay as payments
    participant N as notification
    participant M as money (ledger)

    C->>A: "Rs 5,000 into my wallet" + hands over cash
    A->>G: GET /agents/customers/lookup?customer=@ayesha
    G->>E: lookup
    E->>P: resolve @ayesha → user, KYC tier
    E-->>A: { customerLabel: "Ayesha K.", eligible: true }
    A->>G: POST /agents/cashin { customer, amount } (Idempotency-Key)
    G->>E: start
    E->>E: approved agent? float ≥ amount? ≤ Rs 50,000?
    E->>Pay: POST /internal/agent-cash/authorize (customer's daily limit, Rs 100,000 per direction)
    Pay-->>E: allowed
    E->>E: insert agent_transactions (awaiting_otp, code hash, expires in 5 min, 5 tries)
    E->>N: send agent.cashin_code (six digits) to the customer
    N-->>C: "Your code is 482913"
    E-->>A: { status: awaiting_otp, codeExpiresAt, attemptsLeft, codeSent: true }
    C->>A: reads out 482913
    A->>G: POST /agents/cash/:id/confirm { code } (Idempotency-Key)
    G->>E: confirm
    E->>E: lock row; compare hash (a wrong code costs a try; 5 wrong → locked)
    E->>M: POST /internal/ledger/entries — S31, key agent-cashin:<id><br/>float → customer; FinFusion → agent 0.5%
    M-->>E: posted (entryId)
    E->>E: mark posted + outbox agent.cashin.completed (one transaction)
    E->>Pay: record agent_cash for the customer's activity feed and limits
    E-->>A: { status: posted, commission: "25.00" } — the receipt
    E-)N: outbox relay → agent.cashin_received
    N-->>C: "Rs 5,000 added at Raza General Store"
```

Cash-out (S32) is the same with the arrows of money turned round: the fee
(1.5%, at least Rs 15) is shown before the code is sent, and the entry splits
it 60% agent / 10% super-agent / the rest FinFusion.

---

## 2. Cashback on a bill (S36) and points (S37)

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer
    participant Pay as payments
    participant F as payments outbox → EngagementForwarder
    participant E as engagement (rewards)
    participant M as money (ledger)
    participant N as notification

    C->>Pay: pays a Rs 1,500 electricity bill
    Pay->>Pay: bill paid + outbox bill.paid (one transaction)
    loop every 2 s
        F->>E: POST /internal/rewards/events { topic: bill.paid, event }
    end
    E->>E: insert reward_events (unique on event id — a resend is a no-op)
    E->>E: active cashback campaigns matching trigger + category
    E->>E: 10% of 1,500 = 150, cap Rs 200, per-person limit, budget left?
    E->>E: insert reward_grants (pending)
    E->>M: S36, key reward-grant:<id> — campaign expense → customer
    M-->>E: posted
    E->>E: grant posted, campaign spent += 150, outbox cashback.granted
    E->>E: points: 1 per Rs 100 → 15 points
    E->>M: S37, key points-earn:<id> — loyalty expense → points liability
    E-)N: cashback.granted
    N-->>C: "Rs 150 cashback on your bill"
```

The forwarder marks a payments outbox row `forwarded_at` only when engagement
answers 2xx, so an engagement outage delays a reward and never loses one; the
event id makes the second delivery harmless. Referral rewards follow the same
path on `bill.paid`/`topup.completed`/`merchant.payment.succeeded` once the
invitee is verified and has paid at least Rs 500.

---

## 3. The nano-loan, from score to default (S39–S42)

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer
    participant E as engagement (loans)
    participant S as RulesCreditScorer
    participant M as money (ledger)
    participant J as loans job (every 15 s, advisory lock)
    participant N as notification
    actor R1 as Reviewer A
    actor R2 as Reviewer B

    C->>E: GET /loans/eligibility
    E->>S: score(user)
    S->>M: ledger statement + wallet summary (sandbox-clock windows, ADR-018 §5)
    S-->>E: 300 + factors → 640, band C, limit Rs 10,000 (stored with its facts)
    E-->>C: score, every factor, the offer
    C->>E: POST /loans { amount: 5000, acceptTerms: true }
    E->>E: eligible? no open loan (unique index)? pool not exhausted?
    E->>E: loan pending + 2 installments (day 15, day 30; 5% flat split in halves)
    E->>M: S39, key loan-disburse:<id> — receivable → customer
    E->>E: active + outbox loan.disbursed
    E-)N: "Rs 5,000 loan in your wallet"
    C->>E: POST /loans/:id/repay { mode: installment }
    E->>M: S40, key loan-repay:<id> — customer → receivable (principal) + fee income (charge)
    alt the due date passes unpaid
        J->>E: markOverdue — installment overdue, Rs 100 late fee added once
    end
    alt still unpaid 30 days after the final due date
        J->>M: S41, key loan-writeoff:<id> — loss expense → receivable (remaining principal)
        J->>E: defaulted + outbox loan.defaulted; no new loan until repaid
        J-)N: "Your loan is in default"
    else written off early by operations (admin #53)
        R1->>E: POST /admin/loans/:id/write-off { note } — asked, nothing posts
        R2->>E: POST /admin/loans/:id/write-off/approve — not the asker, not the borrower
        E->>M: S41 — the same entry the job would post
    end
    opt repaid after default
        C->>E: POST /loans/:id/repay { mode: full }
        E->>M: S42 — customer → loss expense (credited back) + fee income
        E->>E: recovered; the score remembers it (−100)
    end
    loop reconcile
        J->>M: balance(ASSET:SYSTEM:LOANS_RECEIVABLE:PKR)
        J->>J: equals Σ outstanding principal of open loans?
    end
```

A sandbox loan "day" is 60 seconds (`ENGAGEMENT_SANDBOX_DAY_SECONDS`), so the
whole lifecycle — two installments, overdue, default, write-off — fits in an
hour of a demo; production sets it to 86,400.
