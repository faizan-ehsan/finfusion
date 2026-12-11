# @finfusion/ledger-kit

How money is **named** and **shaped** on the ledger, shared by every service that
moves it. The posting engine itself (database, locks, the invariant job) stays in the
money service; this package is what a caller needs to describe a movement correctly.

The rules it encodes are in `docs/chart-of-accounts.md` and `docs/posting-schemes.md`
(roadmap doc 10). ADR-006 says why amounts are integer minor units, and ADR-009 why
policy lives in the calling service while the ledger only checks that entries balance.

## Account codes

```ts
import { coa } from '@finfusion/ledger-kit';

coa.user(userId, 'USD');            // LIABILITY:USER:<id>:USD:AVAILABLE
coa.user(userId, 'USD', 'HELD');    // the same user's held sub-account
coa.demoTreasury('USD');            // EQUITY:SYSTEM:DEMO_TREASURY:USD
coa.fees('P2P', 'USD');             // INCOME:SYSTEM:FEES:P2P:USD
```

`coa` also builds clearing and settlement accounts, and merchant and agent accounts
(`MERCHANT_SUBS`, `AGENT_SUBS`). `parseAccountCode(code)` reads a code back.

## Posting schemes S1–S42

Each scheme is a function that returns a balanced `LedgerEntryInput`.
`assertBalanced(entry)` throws if debits and credits differ for any asset.

| Export | Schemes |
|---|---|
| `templates` | S1 demo funding · S2 P2P with fee · S3 FX conversion · S4 fee · S5a/S5b hold and release |
| `paymentTemplates` | S6–S8 bank transfer initiated, settled, returned · S9 payment link paid by a guest |
| `paymentsIiTemplates` | S10 external provider (bills, top-ups, donations) · S11 vouchers · S12 savings pockets · S13 term-deposit profit · S14–S15 remittance |
| `cardTemplates` | S16 authorization hold · S17 capture · S18 void/expiry · S19 refund · S20 chargeback · S30 chargeback reversed |
| `merchantTemplates` | S21 wallet payment · S22 card acquiring · S23 settlement · S24 reserve release · S25 refund · S26–S28 disputes · S29 withdrawal |
| `engagementTemplates` | S31–S35 agents (cash-in, cash-out, float top-up, float transfer, settlement) · S36–S38 rewards and points · S39–S42 nano-loans |

Each group has an `*Idem` helper (`paymentIdem`, `cardIdem`, `merchantIdem`,
`engagementIdem`, …) that builds the scheme's **idempotency key** from the business
id. A retry of the same step always produces the same key, so the ledger posts it
once.

## Money math

`toMinor('12.50', 2)` → `1250n`; `toMajor(1250n, 2)` → `'12.50'`; `mulRate` multiplies
minor units by a decimal-string rate and floors to the target scale. All of it is
string and `bigint` arithmetic — no JavaScript floats where money is computed.

## Checks

```
pnpm --filter @finfusion/ledger-kit test
node scripts/verify-posting-schemes.mjs   # every worked example in posting-schemes.md balances
```
