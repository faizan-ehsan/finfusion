# ADR-003 — Session strategy: short JWT access tokens, rotating opaque refresh tokens

- **Status:** Accepted (written up in the Phase 0–7 audit; the design shipped in P1.2–P1.4)
- **Module:** M01 Identity & Trust (§12 asks for this ADR)
- **Deciders:** the FinFusion team

## Context

Eleven services verify who is calling them on every request, most of them
without talking to the auth service. A session also has to be revocable — by
the user ("sign out that device"), by the system (a stolen refresh token), and
by policy (lockout, password change). Those two needs pull in opposite
directions: self-contained tokens are cheap to verify and impossible to revoke;
server-side sessions are revocable and need a lookup per request.

## Decision

Two tokens, each doing one job.

| | Access token | Refresh token |
|---|---|---|
| Form | RS256 JWT (`sub`, `sid`, `roles`, `tier`, `kid`) | 32 random bytes, opaque |
| Lifetime | 15 min (`JWT_ACCESS_TTL=900`) | 30 days (`JWT_REFRESH_TTL`) |
| Stored by the server | Never | Keyed hash (HMAC) only, in `identity.refresh_tokens`, grouped by `refresh_families` |
| Verified by | Every service, locally (platform `JwtAuthGuard`) | The auth service only |
| Revoked by | Expiry (≤ 15 min) | Deleting/flagging the row or its family |

1. **Verification is local.** Services verify the access token against the
   public key they already hold (`JWT_PUBLIC_KEY`, `kid = env`) and fall back
   to the auth service's JWKS only for a `kid` they do not know — which happens
   after a key rotation (`JWT_KEY_ROTATION_DAYS`, retiring keys kept in the
   JWKS for one access-token lifetime plus five minutes).
2. **Refresh rotates on every use.** Each refresh issues a new token in the same
   *family* and marks the old one used. Presenting a used token again is proof
   that two parties hold it, so the whole family is revoked and the event is
   audited (`refresh_reuse_detected`). The honest user signs in again; the thief
   is out.
3. **`sid` names the session.** The access token carries its session id, so
   `GET /auth/sessions` can mark "this device", `DELETE /auth/sessions/:id`
   revokes another, and a revoked session's access tokens stop being refreshable
   at once (and stop being accepted within 15 minutes).
4. **Step-up is a separate, shorter grant.** Sensitive routes
   (`@RequiresStepUp`) need a step-up proof minted in the last five minutes
   (`STEP_UP_TTL_SECONDS=300`) — not a longer-lived access token. With two-step
   sign-in on, the proof is a TOTP code or one recovery code (never the password:
   accepting either factor would make it one-factor at the moment it matters);
   without it, the password. `POST /auth/step-up` returns the proof as an
   ordinary access token with `stepUp: true` and the same roles and tier, which
   the client sends as the `Authorization` bearer for that one call. Doc 12 §2
   names a separate `X-Step-Up-Token` header; one credential per request was
   chosen instead, so a call cannot carry a step-up for a different session.
5. **Two-step sign-in returns no session until the second factor.** A correct
   password on an account with TOTP returns `{ mfaRequired, mfaToken }`, a
   one-use challenge valid for five minutes; only `POST /auth/login/mfa` mints
   tokens. A remembered device skips the second step by fingerprint.
6. **Brute force is bounded per account.** Five failed sign-ins lock the account
   for 15 minutes (`MAX_FAILED_LOGINS`, `LOCKOUT_MINUTES`) on top of the
   platform's per-IP rate limit; passwords are argon2id (19 MiB, t=2).

## Consequences

- A revoked session keeps working for at most one access-token lifetime. That
  is the accepted cost of verification without a network hop; the 15-minute
  ceiling is what bounds it, and anything that cannot wait (card reveal, bank
  transfer, payout approval) is behind step-up anyway.
- The mobile app keeps the refresh token in the platform secure store
  (Keychain / Keystore via `flutter_secure_storage`). The web app holds the
  access token in memory only, but keeps the refresh token in `localStorage` —
  acceptable for this sandbox, and a known gap: an XSS on the web origin could
  read it. The production shape is an `HttpOnly`, `SameSite=Strict` cookie set
  by a backend-for-frontend, scheduled with the M15 hardening work (see
  `docs/known-gaps.md`). No token is ever put in a URL.
- Services never need the auth database, and the auth service can be restarted
  without signing anyone out.

## Alternatives considered

- **Server-side sessions only** (opaque token, lookup per request): instantly
  revocable, but every service would call auth on every request — a single
  point of failure and a hot path through one database.
- **Long-lived JWTs with a deny-list**: revocation becomes a distributed cache
  every service must consult, which is the server-side session again with more
  moving parts.
- **HS256 shared secret**: one leaked service could mint tokens for all of them.
  RS256 means only the auth service can sign.
