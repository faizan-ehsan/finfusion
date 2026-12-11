# Chart of Accounts & Ledger ERD — FinFusion

Companion to [`posting-schemes.md`](./posting-schemes.md) and
[`sequence-diagrams.md`](./sequence-diagrams.md). Code builders live in
`services/money/src/ledger/coa.ts`.

## 1. Account code grammar

```
TYPE : OWNER : ASSET [ : SUB ]

TYPE  ∈ { ASSET, LIABILITY, INCOME, EXPENSE, EQUITY }
SUB   ∈ { AVAILABLE, HELD, PENDING }   (user accounts)
```

Accounts are **auto-registered on first posting** (idempotent insert), so the
chart grows organically without a migration per user.

## 2. Account catalogue

### User
| Code | Meaning |
|---|---|
| `LIABILITY:USER:<id>:<asset>:AVAILABLE` | Spendable balance (what we owe them) |
| `LIABILITY:USER:<id>:<asset>:HELD` | Reserved — open orders, pending withdrawals, card auth |
| `LIABILITY:USER:<id>:<asset>:PENDING` | Inbound not yet cleared (unconfirmed deposit) |

### System / platform
| Code | Meaning |
|---|---|
| `EQUITY:SYSTEM:DEMO_TREASURY:<asset>` | Source of sandbox demo funds |
| `INCOME:SYSTEM:FEES:<domain>:<asset>` | Fee revenue (FX, P2P, WIRE, CARD, …) |
| `ASSET:SYSTEM:CLEARING:<context>:<asset>` | Transient two-phase legs (e.g. FX) |
| `EXPENSE:SYSTEM:REWARDS:<campaign>:<asset>` | Cashback / referral payouts |
| `ASSET:SYSTEM:HOT_WALLET:<chain>:<asset>` | On-chain custody (M09) |
| `ASSET:SYSTEM:SETTLEMENT:<rail>:<asset>` | Simulated external rail settlement |
| `LIABILITY:SYSTEM:ESCROW:<ctx>:<ref>:<asset>` | P2P / NFT escrow (M11) |
| `EQUITY:SYSTEM:INSURANCE_FUND:<asset>` | Derivatives insurance fund (M10) |

### Merchant / agent (M06–M07)
`LIABILITY:MERCHANT:<id>:<asset>:{PENDING_SETTLEMENT|SETTLED|RESERVE}`,
`LIABILITY:AGENT:<id>:<asset>:FLOAT`.

## 3. Ledger ERD (`money` schema)

```
        ┌──────────────┐
        │   assets     │  code PK, name, type(fiat|crypto), scale, symbol, chain, enabled
        └──────┬───────┘
               │ 1
       ┌───────┴────────┐──────────────────────────┐
       │ N              │ N                        │ N
┌──────▼──────┐  ┌──────▼──────┐            ┌──────▼──────┐
│  accounts   │  │  postings   │            │   wallets   │
│ code PK     │  │ id PK       │            │ id PK       │
│ type        │◄─┤ account_code│            │ user_id     │
│ owner_ref   │ N│ asset       │            │ asset       │
│ asset FK    │  │ direction   │            │ status      │
└─────────────┘  │ amount_minor│            │ is_primary  │
                 │ entry_id FK ├─┐          └─────────────┘
                 └─────────────┘ │ N          UNIQUE(user_id, asset)
                                 │
                          1 ┌────▼─────────────┐
                            │ journal_entries  │
                            │ id PK            │
                            │ type             │
                            │ idempotency_key  │ UNIQUE
                            │ status, metadata │
                            └──────────────────┘

  fx_quotes(id, user_id, from/to_asset, amounts, rate, spread_bps, used, expires_at)
  fx_alerts(id, user_id, pair, direction, threshold_rate, active, last_fired_at)
  fx_auto_rules(id, user_id, pair, direction, threshold_rate, amount_minor, enabled)
  outbox(id, topic, payload, created_at, published_at)
```

**Key properties**
- `journal_entries` + `postings` are **append-only** (BEFORE UPDATE/DELETE triggers raise).
- `postings.amount_minor NUMERIC(38,0) CHECK (> 0)` — sign lives in `direction`.
- Balances are **projections**: `SUM(CR) - SUM(DR)` over `postings`, never a stored column.
- Indexes: `postings(account_code)`, `postings(entry_id)`, `postings(asset)`,
  `journal_entries(idempotency_key)` UNIQUE, `wallets(user_id, asset)` UNIQUE.

## 4. Balance derivation

```sql
-- a user's spendable USD, in minor units
SELECT COALESCE(SUM(CASE WHEN direction='CR' THEN amount_minor
                         ELSE -amount_minor END), 0)
FROM money.postings
WHERE account_code = 'LIABILITY:USER:<id>:USD:AVAILABLE';
```

## 5. Sequence diagrams

**Demo funding (S1)**
```
identity-kyc          money-service                    postgres
    │  kyc approved       │                                │
    ├─ POST /internal/funding/demo (x-internal-key) ──────►│
    │                     ├─ for each grant: postEntry(S1) │
    │                     │   advisory lock → validate → insert entry+postings
    │                     ├─ upsert wallet row ───────────►│
    │                     └─ outbox: wallet.demo_funded    │
```

**FX convert (S3)**
```
client            money-service                         postgres
  ├ POST /fx/quote ─────►│ midRate() → fee → store quote (30 s TTL) ─►│
  ├ POST /fx/convert ───►│ load quote (unused, unexpired?)            │
  │  Idempotency-Key     ├─ postEntry(out leg)  ── overdraft check ──►│ 422 if short
  │                      ├─ postEntry(in  leg)  ─────────────────────►│
  │                      └─ mark quote used                            │
  ◄── {from, to, fee, rate, entries[2]} ─┘
```
