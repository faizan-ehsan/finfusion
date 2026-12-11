# Threat model — identity and trust (M01)

**Scope:** `services/auth` (3002: sign-up, OTP, password and passkey sign-in,
two-step, recovery codes, sessions, devices, step-up, anti-phishing, JWKS),
`services/identity-kyc` (3003: KYC/KYB cases, documents, liveness, screening,
the review queue and decisions, tiers), `services/user-profile` (3004: profile,
@tag, business members) and `services/notification` (3005: OTP and alert
delivery, preferences, the live socket) — plus the web `(auth)` pages, settings
and the console's KYC pages, and the phone's sign-in, KYC and settings screens.
**Method:** STRIDE per data flow (`roadmap/16-security-and-compliance-baseline.md`
§7). **Written:** in the Phase 0–7 audit, against the tree — M01 §12 asked for
it and it did not exist.

---

## 1. What is worth stealing

| Asset | Where it lives | If it leaks or is abused |
|---|---|---|
| **Passwords** | `identity.users.password_hash`, argon2id (19 MiB, t=2) | Account takeover here and anywhere the password is reused |
| **Refresh tokens** | Keyed hash only (HMAC), `identity.refresh_tokens`; plaintext on the device | A 30-day session for whoever holds it |
| **The signing keys** | `identity.signing_keys` (private keys encrypted with the field key) and `JWT_PRIVATE_KEY` | Tokens for anyone, accepted by every service |
| **TOTP secrets, recovery codes** | Encrypted (AES-256-GCM) / hashed in `identity.*` | The second factor, defeated |
| **Identity documents and OCR fields** | Object storage (`kyc/…`), `extracted` encrypted per field | A person's CNIC/passport — identity theft |
| **A KYC decision** | `kyc.cases.status`, `identity.kyc.approved` | Limits granted to someone who was never verified |
| **OTP codes** | Hashed, 5-minute TTL, 5 tries (`OTP_TTL_SECONDS`, `OTP_MAX_ATTEMPTS`) | Sign-up or recovery as someone else |

---

## 2. STRIDE

### Spoofing — *being someone else*

| Threat | Control | Where |
|---|---|---|
| Password guessing / credential stuffing | 5 failures lock the account for 15 min (`MAX_FAILED_LOGINS`, `LOCKOUT_MINUTES`), on top of the platform rate limit (429); identical "invalid credentials" whether the account exists or not | `auth.service.ts`, `PlatformModule` throttler |
| A stolen password alone | Accounts with TOTP get `{ mfaRequired, mfaToken }`; tokens only after `POST /auth/login/mfa` with a TOTP or a one-use recovery code. The challenge lasts 5 min and is single-use, and the second step is throttled to 5 tries a minute | `auth.service.ts`, `auth.controller.ts`, `mfa/` |
| A stolen refresh token | Rotation on every refresh; replaying a used token revokes the whole family and is audited `refresh_reuse_detected` (ADR-003) | `auth.service.ts` (refresh) |
| A forged or tampered access token | RS256 only; `alg` pinned, `kid` checked against the env key then the JWKS; expiry enforced. Tampering, `alg: none`, HS256-with-public-key and unknown `kid` are each refused in tests | platform `jwt-auth.guard.ts`, `auth-guard.spec.ts` |
| Phishing a sign-in | Passkeys (WebAuthn, origin-bound — `RP_ID`/`RP_ORIGIN`); a per-account anti-phishing code printed in the verification-code email ("an email without it is not from FinFusion") | `webauthn.service.ts`, `notification/src/templates/templates.ts` |
| OTP brute force | 6 digits, 5 tries, 5-minute life, stored hashed | `otp/` |

### Tampering — *changing what was decided*

| Threat | Control | Where |
|---|---|---|
| A user approves their own KYC | `/admin/kyc/*` answers only to the reviewers listed in `PLATFORM_REVIEWER_IDS` (until the RBAC module, M13), and never to the person the case is about — before the Phase 0–7 audit any signed-in account could approve itself | `admin-kyc.controller.ts` |
| A tier set by a client | The tier comes only from the KYC service's own decision; payments asks `/internal/kyc/tier`, never the token or the request | `tier-internal.controller.ts`, `payments/clients/kyc.client.ts` |
| Un-approving or re-screening an approved case | Only a `draft` or `more_info` case can be submitted; an approved case cannot be put back into review by its owner | `kyc.service.ts` (submit) |

### Repudiation — *"I never did that"*

| Threat | Control | Where |
|---|---|---|
| Disputed sign-ins, device changes, factor changes | Every security event is written to `identity.audit_events` with a closed set of action names (login, login_failed, mfa_*, passkey_*, session_revoked, refresh_reuse_detected…) and shown to the user as their activity (screen 92) | `audit.service.ts` |
| Disputed compliance decisions | `@Audited('kyc.case.decided')` records reviewer, case, outcome and trace id; the case keeps `decided_by` and the reason | platform `AuditInterceptor`, `kyc.service.ts` |

### Information disclosure — *seeing what is not yours*

| Threat | Control | Where |
|---|---|---|
| Reading another user's KYC case (IDOR) | Cases are looked up by id **and** owner; someone else's id answers 404, not 403, so ids cannot be probed (M01 §10) | `kyc.service.ts` (`ownCaseView`) |
| Revoking or listing another user's sessions | Sessions are scoped to `sub`; `DELETE /auth/sessions/:id` for a foreign id is 404 | `auth.service.ts` |
| Secrets in logs | pino redaction for `authorization`, cookies, `password`, `pin`, `otp`; the audit hook records ids, never bodies | platform `logger.ts`, `audit.interceptor.ts` |
| Documents at rest | OCR fields encrypted per field (AES-256-GCM) and opened only for the owner's view; reviewers see document state and risk score | `kyc.service.ts` (`ownCaseView`), field encryption |
| Account enumeration | Sign-in answers "Invalid credentials" whether or not the account exists; "forgot password" returns the same success for an unknown email and simply sends nothing | `auth.service.ts` (`login`, `forgotPassword`) |

### Denial of service

| Threat | Control | Where |
|---|---|---|
| Flooding OTP sends (cost, annoyance) | The platform's per-client rate limit on every public route; real email delivery only when `OTP_EMAIL_ENABLED` | throttler, `otp/` |
| Locking a victim out on purpose | Lockout is time-boxed (15 min) and does not affect existing sessions or passkey sign-in | `auth.service.ts` |
| Expensive hashing as an amplifier | argon2id parameters sized to ~tens of ms; sign-in is rate-limited before hashing | `password.service.ts` |

### Elevation of privilege

| Threat | Control | Where |
|---|---|---|
| A user calling an admin route | Admin routes check the caller against the reviewer list server-side; roles in the token come only from the auth service's signature; the console has its own sign-in, with the second step | `admin-kyc.controller.ts`, platform guard, `(admin)/admin/login` |
| Sensitive changes on a stolen session | Disabling two-step, making new recovery codes and removing a passkey require step-up within the last 5 minutes (`@RequiresStepUp`, `STEP_UP_TTL_SECONDS`), as do card reveal and bank transfers elsewhere | `mfa.controller.ts`, `passkey.controller.ts`, `step-up.service.ts` |
| A service impersonating another | Internal routes require `INTERNAL_API_KEY` and are not routed by the gateway | `*-internal.controller.ts`, `api-gateway/src/routes.ts` |

---

## 3. Accepted for the sandbox, and where they go

- **The web app keeps the refresh token in `localStorage`.** An XSS on the web
  origin could read it. CSP and React's escaping are the mitigations today; the
  fix is an `HttpOnly` cookie set by a backend-for-frontend (ADR-003, M15).
- **One shared `INTERNAL_API_KEY`** across services. Per-service identity (mTLS
  or signed service tokens) is M15's.
- **Liveness and screening are simulated.** The flows, states and audit trail
  are real; the vendor integrations are not.
- **Development defaults.** identity-kyc refuses to start a deployment on its
  development defaults (`INTERNAL_API_KEY`, no `PLATFORM_REVIEWER_IDS`,
  `AUTO_APPROVE_TIER1`), as merchant and engagement do; auth, user-profile and
  notification do not yet check theirs — M15.

## 4. Tests that hold these lines

`services/auth/src/__tests__/` (sign-up → OTP → sign-in → refresh → reuse revokes;
lockout; MFA challenge and recovery codes; passkey register/remove; sessions
scoped to their owner), `services/identity-kyc/src/__tests__/kyc.int.spec.ts`
(auto-approval, a sanctions hit waits for a reviewer, a case is shown only to
its owner, nobody reviews their own case, only listed reviewers may decide, a
written decision cannot be rewritten),
`services/platform-service-template/src/__tests__/auth-guard.spec.ts` (token
tampering, algorithm confusion, expiry, rotated-key JWKS, step-up), and the
Playwright onboarding and console journeys.
