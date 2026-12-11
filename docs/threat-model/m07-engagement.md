# Threat model — agents and engagement (M07)

**Scope:** `services/engagement` (port 3010) and what it exposes — the agent
API (`/agents/*`), the customer's rewards, missions, referrals, promo codes,
statements and loans (`/rewards`, `/missions`, `/referrals`, `/promo`,
`/statements`, `/loans`), the public letter check (`/statements/verify/:code`),
the platform's pages (`/admin/agents`, `/admin/campaigns`, `/admin/rewards`,
`/admin/loans`), and the one internal route (`/internal/rewards/events`) the
payments and merchant forwarders call — plus the web portal `/a`, the Grow
pages and the phone's agent app and Grow tab.
**Method:** STRIDE per data flow, as `roadmap/16-security-and-compliance-baseline.md`
§7 asks. **Written:** at P7.8, against the tree.

---

## 1. What is worth stealing

| Asset | Where it lives | If it leaks or is abused |
|---|---|---|
| **An agent's float** | the ledger, `LIABILITY:AGENT:<id>:PKR:FLOAT` — moved only by S31–S35 | Cash handed out against e-money nobody paid for |
| **A customer's cash code** | sent once to the customer; stored only as `sha256(code ‖ op id)` in `agent_transactions.otp_hash` | An agent completing a cash-out the customer never authorised |
| **Campaign budgets and the points liability** | `campaigns.budget_minor/spent_minor`; the ledger (S36–S38) | Rewards paid beyond what was approved |
| **The loans receivable** | the ledger, `ASSET:SYSTEM:LOANS_RECEIVABLE:PKR` (S39–S42) | Loans to people who would not qualify; repayments that vanish |
| **Agents' papers** | object storage, `engagement/agents/<id>/<doc>.<ext>` | CNIC images — identity documents |
| **Statements and letters** | object storage; `statements.verification_code` | A person's balance history; a forged proof of funds |

---

## 2. STRIDE

### Spoofing — *acting as an agent, a customer, a reviewer or a service*

| Threat | Control | Where |
|---|---|---|
| Someone other than the owner runs the counter | Every `/agents/*` call resolves the agent from the signed-in user (`activeAgentOf`), never from a parameter; suspended or unapproved agents are refused | `agents.service.ts` |
| An agent completes a cash-out without the customer | The six-digit code goes only to the customer; it is stored hashed and salted by the operation id, compared in constant time, lasts 5 minutes, allows 5 tries and 3 sends | `cash.service.ts`, `crypto/secrets.ts`, `views.ts` (`CODE_RULES`) |
| A forged event earns rewards | `/internal/rewards/events` requires the internal key (`internalKeyMatches`), and no gateway prefix routes to it | `rewards.controller.ts`, `api-gateway/src/routes.ts` |
| A reviewer approves their own application, campaign or write-off | The decider is compared with the owner, author or borrower and refused (`own_loan`, four-eyes on campaigns) | `agents.service.ts`, `campaigns.service.ts`, `loans.service.ts` |
| One reviewer writes a loan off alone | An early write-off is asked for by one reviewer and approved by another (`four_eyes`); nothing posts until the second (Phase 7 audit, migration 0006) | `loans.service.ts` (`adminRequestWriteOff`, `adminApproveWriteOff`) |
| A forged proof-of-funds letter | The reference is checked against the stored letter, and the public page shows only what the letter itself showed | `statements.service.ts` (`verify`) |

### Tampering — *changing what is paid, earned or owed*

| Threat | Control | Where |
|---|---|---|
| The same cash-in, reward or repayment posted twice | Idempotency keys derived from the operation row (`agent-cashin:<id>`, `reward-grant:<id>`, `loan-repay:<id>` …); the API's `Idempotency-Key` with a body fingerprint | `posting-schemes.md` §3g, `api_idempotency` |
| A replayed forwarded event | `reward_events.event_id` is the primary key; a second delivery is a no-op | `rewards.service.ts` (`ingest`) |
| Cashback beyond a campaign's budget | Budget checked against grants before posting, `spent_minor` updated in the same transaction, a CHECK keeps it ≤ budget | `reward-ledger.ts`, migration `0003` |
| A float move across networks | Distribution and recall only between a super-agent and their own sub-agent | `agents.service.ts` (`transferFloat`) |
| A second open loan | A partial unique index on `loans(user_id)` for open states | migration `0005` |
| A client computing fees or limits | The fee, the commission split, the score and the offer are the server's; screens display them | every service; web and mobile only render |

### Repudiation — *"I never did that"*

Every money operation writes `audit_log` (actor, subject, action, amounts,
entry id) in the transaction that marks it posted, and the ledger entry is
immutable. Decisions record `decided_by`, `approved_by` and notes. Cash
operations keep the customer's masked label, the agent and the time.

### Information disclosure

| Threat | Control |
|---|---|
| An agent learning a customer's identity or balance | The lookup returns a masked name ("Ayesha K.") and eligibility only; no balance, no full name, no phone |
| One agent reading another's operations | Every read filters by the agent resolved from the session; a sub-agent's operations are visible to their own super-agent only |
| Agents' CNIC images | Served only through the admin route, from private object storage; uploads are size-capped and sniffed against their declared type |
| Someone else's statement | Downloads check the owner (`404` otherwise — walked in `verify-loans-statements.mjs`) |
| Unbounded metrics labels leaking ids | No metric carries an agent, customer or loan id |

### Denial of service

Promo codes: wrong tries limited per hour per person (`promo_attempts`). Cash
codes: five tries, three sends. Operations are capped at Rs 50,000 and
Rs 100,000 a customer a day in each direction (checked by payments). Jobs take
an advisory lock each, so two instances never double-run a default or an
expiry. The lending pool has a ceiling (`LOANS_POOL_LIMIT_MINOR`).

### Elevation of privilege

| Threat | Control |
|---|---|
| A customer acting as an agent | Agent routes require an approved agent owned by the caller |
| An agent acting as a super-agent | Network routes check `kind === 'super_agent'`; the kind is set by the reviewer, not the applicant |
| Money moved without a fresh login | Float top-ups, settlements and float moves require a step-up token |
| Anyone reaching the platform pages | **Open:** the console's pages are any signed-in user until M13 adds roles (the same entry as M06's dispute reviewers, `known-gaps.md`) — every decision still refuses one's own case |

---

## 3. What writing this found

- The cash confirmation waited for the payments service before answering,
  which put its round trip inside the 300 ms budget and made the k6 run fail
  at p95 ≈ 467 ms. The feed notice now goes after the answer (the money has
  already moved; `syncFeed` retries any notice that does not land) — a
  latency fix, recorded here because it changes *when* the customer's activity
  feed shows the cash-in, by milliseconds.

- **The Phase 7 audit added three controls** the binding documents ask for:
  the four-eyes early write-off above; a feature flag that stops new lending
  at once without stranding a repayment (`ENGAGEMENT_LOANS_ENABLED`); and the
  `MobileMoneyGateway` port, so the channel a cash code travels by (in-app
  today, an operator's SMS tomorrow) can change without touching the code
  that checks it.

## 4. What stays open, and whose it is

- **Admin roles** (M13): the console is not yet role-gated; four-eyes rules
  hold regardless.
- **Real SMS** for cash codes: the sandbox delivers them to the in-app inbox;
  an SMS provider is an integration question for Phase 13.
- **The ML credit score** (M12) replaces `RulesCreditScorer` behind the same
  `CreditScorer` interface; the rules version is stored with every score so a
  decision can be explained after the model changes.
