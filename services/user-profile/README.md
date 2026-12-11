# User profile service (M01)

Port **3004**. Names, `@tags`, avatars, address book and preferences.

The smallest service in the product, and the one most other services call. When
payments renders "you paid Bilal Ahmed", the name came from here.

## The `@tag` is the payable identifier

`POST /payments/p2p` takes a **handle**, never a user id. That is a deliberate
constraint and it has a visible consequence: a contact with no `@tag` cannot be
paid, so the Pay hub's recent-contacts row opens the picker for them instead of
a send screen that would 404.

Tags are unique, immutable once set, and resolved through
`GET /payments/resolve` — which is this service behind the payments prefix.

## Snapshot at the point of payment, never read through

Every money-moving record in the product **copies** the counterparty's name at
the moment it is created. Nothing joins back to this service to render history.

That is not a caching decision, it is a correctness one: if a transfer read
through to the address book, renaming an entry would rewrite who last year's
transfers were sent to. `remittance.service.ts` says the same thing at the point
it copies `recipientName`.

## What is here

| Directory | What it owns |
|---|---|
| `profile/` | Display name, tag, avatar, locale and notification preferences |
| `db/` | Profiles, tags, contacts and favourites |

## Degrading well

Payments calls this service for display names and treats an unreachable profile
service as "no display name" rather than as a failed payment — you will see
`user-profile unreachable: fetch failed` in the logs and the money still moves.
A name is presentation; the payment is not.

## Running it

```
pnpm build
powershell -File scripts/restart-all.ps1
```

## Verifying it

```
pnpm --filter @finfusion/user-profile test
node scripts/peek-tags.mjs         # what tags exist right now
node scripts/peek-contacts.mjs     # a user's address book
```
