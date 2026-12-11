# Identity & Trust — sequence diagrams (M01 §12)

The three flows M01 §12 names: sign-in (with the second step), refresh-token
rotation, and KYC review. Written in the Phase 0–7 audit from the code, not the
plan — each step names the function that does it.

## 1. Sign-in, with two-step

```mermaid
sequenceDiagram
    autonumber
    participant C as Client (web / phone)
    participant G as API gateway :8080
    participant A as auth :3002
    participant DB as identity schema

    C->>G: POST /api/v1/auth/login {email, password, deviceFingerprint}
    G->>A: proxy (trace id added)
    A->>DB: user by email; locked_until?
    alt locked
        A-->>C: 401 account locked (lock runs out after LOCKOUT_MINUTES)
    else wrong password
        A->>DB: failed_logins + 1 (5th sets locked_until) · audit login:failure
        A-->>C: 401 Invalid credentials (same answer for an unknown email)
    else password ok, TOTP enabled, device not remembered
        A->>DB: insert mfa_challenge (hashed, 5-min TTL)
        A-->>C: 200 {mfaRequired: true, mfaToken, expiresIn, methods: [totp, recovery_code]}
        C->>G: POST /api/v1/auth/login/mfa {mfaToken, code | recoveryCode, rememberDevice}
        G->>A: proxy (throttled: 5 a minute)
        A->>DB: consume challenge (single use); verify TOTP or burn a recovery code
        A->>DB: insert session + refresh family; remember device if asked · audit login
        A-->>C: 200 {accessToken (RS256, sid, 15 min), refreshToken (opaque, 30 days)}
    else password ok, no second factor (or remembered device)
        A->>DB: insert session + refresh family · audit login
        A-->>C: 200 {accessToken, refreshToken}
    end
    Note over C: Every later call: Authorization: Bearer <access token>.<br/>Services verify it locally (platform JwtAuthGuard), no call to auth.
```

`auth.service.ts` → `login`, `completeMfaLogin`; `mfa/`; `tokens/token.service.ts`.

## 2. Refresh-token rotation and reuse detection

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant A as auth
    participant DB as identity.refresh_tokens
    participant X as Attacker (holds a copy)

    C->>A: POST /auth/refresh {refreshToken R1}
    A->>DB: find by keyed hash of R1; family revoked?
    A->>DB: mark R1 used; insert R2 in the same family
    A-->>C: {accessToken, refreshToken R2}

    X->>A: POST /auth/refresh {refreshToken R1}  (already used)
    A->>DB: R1 found, used_at set → reuse
    A->>DB: revoke the whole family (R2 dies too) · audit refresh_reuse_detected
    A-->>X: 401 Refresh token reuse detected — session revoked

    C->>A: POST /auth/refresh {R2}
    A-->>C: 401 Session revoked → the app signs the user in again
```

`auth.service.ts` → `refresh`, `revokeFamily` (ADR-003).

## 3. KYC: submit, screen, review, decide

```mermaid
sequenceDiagram
    autonumber
    participant U as User app
    participant K as identity-kyc :3003
    participant S as Sanctions + risk (simulated)
    participant R as Reviewer (console)
    participant BUS as Outbox → Redpanda
    participant M as money :3006

    U->>K: POST /kyc/cases {targetTier}
    U->>K: POST /kyc/cases/:id/documents (quality check; OCR fields sealed)
    U->>K: POST /kyc/cases/:id/liveness
    U->>K: POST /kyc/cases/:id/submit
    K->>K: only draft / more_info may submit; required docs present and readable
    K->>S: sanctions screen · risk score
    alt tier1, clear screen, AUTO_APPROVE_TIER1
        K->>K: approve
    else sanctions hit, or tier2 / business
        K->>K: status in_review → queue (oldest first, SLA flag)
        R->>K: GET /admin/kyc/queue · GET /admin/kyc/cases/:id
        Note over R,K: Only PLATFORM_REVIEWER_IDS, never the case's subject
        R->>K: POST /admin/kyc/cases/:id/decision {approve | reject | more_info, reason}
        K->>K: write decision once (the database refuses a rewrite) · @Audited kyc.case.decided
    end
    K->>BUS: identity.kyc.approved {userId, tier, caseId}
    BUS->>M: demo funding (posting scheme S1)
    U->>K: GET /kyc/cases/:id → approved, new tier and limits (ADR-004)
```

`kyc/kyc.service.ts` → `submit`, `reviewerDecide`; `kyc/admin-kyc.controller.ts`;
`events/event.publisher.ts`.

## Cross-references

- ADR-003 (session strategy), ADR-004 (KYC tiers and limits)
- `docs/threat-model/m01-identity.md` — what each step defends against
- Money's side of step 3: `docs/sequence-diagrams.md` §3
