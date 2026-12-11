# Auth service (M01)

Port **3002**. Registration, sign-in, tokens, MFA, passkeys, devices and step-up.

Every other service trusts a JWT this one signed. That makes its public key
distribution (`jwks.controller.ts`) as load-bearing as its login form.

## Two things that surprise people

**`POST /auth/login` answers `201`, not `200`.** A successful login *creates* a
session, and the service says so. Three separate verification scripts in this
repository have been written against `=== 200`, thrown away a perfectly good
token, and reported "cannot sign in" while printing the token they had just been
handed. Accept the whole `2xx` family.

**Step-up replaces the access token; it does not ride beside it.**
`POST /auth/step-up` returns a *new* `accessToken`, and the caller must use it in
place of the one it had. There is no second header. A first bill, a first
transfer to a new recipient and every payout batch are gated on it.

## What is here

| Directory | What it owns |
|---|---|
| `auth/` | Register, login, refresh, logout, step-up |
| `tokens/` | Signing, rotation, refresh-token storage and revocation |
| `mfa/` | TOTP enrolment and verification |
| `webauthn/` | Passkeys |
| `otp/` | Email and SMS one-time codes |
| `devices/` | Known devices, and revoking one |
| `identity/` | JWKS — the public keys every other service verifies against |
| `crypto/` | Key handling |

## Rate limits are part of the contract

Login is throttled per account. That is deliberate and it is not a bug when a
script trips it — but a script that dies at its first request because a
*previous* script exhausted the bucket is reporting a failure it caused itself.
`k6/bill-fetch.js` and `k6/payout-batch.js` both retry a `429` on login with
backoff and only there; a `401` still fails immediately, because that is a wrong
password and waiting will not help.

## Running it

```
pnpm build
powershell -File scripts/restart-all.ps1
```

Seeded accounts are `<tag>@finfusion.local` — `ayesha`, `bilal`, `sana`,
`usman`. The password lives in `scripts/seed.js` and in `SEED_PASSWORD`; scripts
read it from their own source or the environment and never take it as an
argument.

## Verifying it

```
pnpm --filter @finfusion/auth test
node scripts/verify-phase4-acceptance.mjs   # exercises login + step-up end to end
```
