# ADR-012 — The card vault: field-level AES-256-GCM, and a token that is not a PAN

**Status:** Accepted (P5.2, M05)
**Related:** ADR-006 (money as integer minor units), ADR-009 (payments owns
policy, ledger owns money), posting-schemes §3e (S16–S20).

> **On the number.** `roadmap/phases/P05-cards.md` Definition of Done asks for
> "ADR-009 (card vault + tokenization)". ADR-009 has been
> `payments-owns-policy-ledger-owns-money` since Phase 3, and is referenced by
> ADR-010, ADR-011 and two service READMEs — renaming it to free a label would
> break all of those. This is the third phase running to hit the collision; the
> deviation was recorded in `known-gaps.md` before P5.1 wrote a line, which is
> the part that matters. The phase plans number ADRs by intent and were written
> before anything was allocated.

## Context

M05 issues cards with real-shaped card numbers. Three secrets exist per card —
the PAN, the CVV, and later a PIN — and each has a different threat model and a
different correct answer.

The question is not "should we encrypt". It is what, with what, who may read it,
and what the arrangement actually buys, because "PCI-style vault isolation"
(P05 §Security) is a phrase that can describe anything from a separate hardware
security module to a column with `pgcrypto` on it.

## Decision

### 1. PAN and CVV: field-level AES-256-GCM, one IV per record

Ciphertext, IV and authentication tag are stored per row in `cards.card_vault`,
a table whose only purpose is to hold them.

**GCM rather than CBC** because GCM is authenticated. A tampered ciphertext
fails to decrypt instead of decrypting to sixteen wrong digits, and the only
thing downstream of a vault read is something that trusts the answer.

**A fresh random IV per record, never derived from the card id.** Reusing an
(key, IV) pair under GCM does not merely leak that two plaintexts are equal — it
leaks the authentication key. Twelve random bytes per row removes the class
entirely. There is a unit test asserting two seals of the same PAN differ,
because this is the property most likely to be "optimised" away by someone who
sees a random value being stored and assumes it is redundant.

### 2. The network token is independent of the PAN

`tok_<32 hex>` from a CSPRNG, not a function of the card number.

A token derived from the PAN is a PAN in a costume: anyone who learns the
derivation has every card. Independence is what makes the token useful —
it can be given to a merchant, leaked, and rotated, without the card changing.

### 3. Exactly one reader

`VaultService.reveal()` is the only code path that decrypts. Everything else —
the card list, the detail screen, the authorization decision, every event and
every log line — reads `last4` from `cards`, which is denormalised precisely so
that no ordinary query has a reason to hold plaintext.

`reveal()` deliberately does **not** check ownership or step-up. Those checks
live at the route, where a reader can see them. Burying them in the vault would
mean the next caller assumes they happened.

### 4. The PIN is hashed, not encrypted

scrypt with a per-PIN salt. A PIN is four digits — ten thousand possibilities —
so no hash makes it hard to brute-force offline. What hashing buys is that a
database dump does not hand over every customer's PIN in plaintext. The real
defence is that the hash never leaves the service and attempts are rate-limited.

Encrypting the PIN instead would be worse: it would make the PIN recoverable by
anyone with the key, and there is no operation that needs to recover a PIN.

### 5. Database CHECKs as a tripwire for plaintext

`vault_pan_not_plaintext` refuses a value matching `^[0-9]{12,19}$` in the
ciphertext column; the CVV and PIN columns have their equivalents.

These cannot make encryption correct. They catch exactly one failure — a code
path that writes plaintext because the encryption step was skipped or silently
returned its input — which is the failure that would otherwise be invisible
until a breach.

## What this buys, and what it does not

Stated plainly, because a reviewer who reads "vault isolation" and finds a
shared database should not have to discover the difference themselves.

**It buys:** a database dump does not yield card numbers; a tampered row fails
closed; a leaked token is useless elsewhere; there is exactly one place to audit
for plaintext handling, and one place to change when rotation arrives.

**It does not buy:** protection from anyone who can read the service's
environment. The key is in `.env` with a development default committed to the
repository. Process isolation, an HSM or a KMS, and key rotation are all real
PCI controls and none of them is here. `key_version` exists on every vault row
so that rotation is a migration rather than a re-issue of every card, but no
rotation mechanism is built.

This is a sandbox issuing simulated cards on the schemes' own test IIN ranges
(`424242…`, `555555…`), which is itself a safety property: no number this system
produces can be mistaken for a live card.

## Alternatives considered

**`pgcrypto` / column encryption in the database.** Rejected: the key ends up in
SQL statements and therefore in query logs, and the database becomes the thing
that must be trusted with both ciphertext and key.

**Encrypting the whole card row.** Rejected: `last4`, expiry and status are read
on every list and every authorization. Encrypting them would put a decrypt on
the hot path of the one operation with a latency budget (P05 §Backend: auth
decision <50 ms) in exchange for hiding data that is printed on the card.

**Storing no CVV at all and generating it on demand from the PAN and a key.**
This is closer to what real issuers do (CVV as a MAC over PAN, expiry and
service code). Rejected for M05 because it makes the CVV unverifiable without
the PAN, which drags the vault into the authorization path that §3 above
deliberately keeps it out of. Worth revisiting if card-present verification is
ever simulated.
