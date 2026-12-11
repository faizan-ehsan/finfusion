import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticator } from 'otplib';
import { eq } from 'drizzle-orm';
import { authHarness, email, PASSWORD, type AuthHarness } from './harness.js';
import { auditEvents, devices, mfaChallenges, refreshFamilies, users } from '../db/schema.js';
import type { MfaChallenge, TokenPair } from '../auth/auth.service.js';

/**
 * M01 §10 Testing: "signup → OTP → login → refresh → reuse-revoke", lockout,
 * IDOR on sessions, and — new in the Phase 0–7 audit — two-factor sign-in
 * with recovery codes and trusted devices, and the audit trail behind all of it.
 */
let h: AuthHarness;
const meta = { ip: '203.0.113.7', userAgent: 'vitest', deviceFingerprint: 'fp-laptop' };

beforeAll(async () => {
  h = await authHarness();
});
afterAll(async () => {
  await h.close();
});

const isPair = (r: TokenPair | MfaChallenge): r is TokenPair => 'accessToken' in r;

async function actions(userId: string): Promise<string[]> {
  const rows = await h.handle.db.select().from(auditEvents).where(eq(auditEvents.userId, userId));
  return rows.map((r) => `${r.action}:${r.outcome}`);
}

async function enableTotp(userId: string): Promise<{ secret: string; codes: string[] }> {
  const { secret } = await h.totp.setup(userId, 'acct');
  const { recoveryCodes } = await h.totp.confirm(userId, authenticator.generate(secret));
  return { secret, codes: recoveryCodes };
}

describe('signup and email verification', () => {
  it('creates an active tier-0 account, sends a code, and starts a session', async () => {
    const addr = email('signup');
    const { userId, tokens } = await h.auth.signup({ email: addr.toUpperCase(), password: PASSWORD }, meta);
    const [u] = await h.handle.db.select().from(users).where(eq(users.id, userId));
    expect(u.email).toBe(addr); // normalised
    expect(u.status).toBe('active');
    expect(u.tier).toBe('tier0');
    expect(u.antiPhishingCode).toMatch(/^[A-Z0-9_-]{6}$/i);
    const sent = h.port.last(addr);
    expect(sent?.purpose).toBe('signup_verify');
    expect(sent?.antiPhishingCode).toBe(u.antiPhishingCode); // in the message, M01 §1
    const claims = await h.tokens.verifyAccessToken(tokens.accessToken);
    expect(claims.sub).toBe(userId);
    expect(await actions(userId)).toContain('signup:success');

    const verified = await h.otp.verify({ destination: addr, purpose: 'signup_verify', code: sent!.code });
    await h.otp.markVerified(verified.userId!, verified.channel);
    const [after] = await h.handle.db.select().from(users).where(eq(users.id, userId));
    expect(after.emailVerified).toBe(true);
  });

  it('refuses a second account with the same address', async () => {
    const addr = email('dup');
    await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    await expect(h.auth.signup({ email: addr, password: PASSWORD }, meta)).rejects.toThrow(/already exists/);
  });

  it('signs up by phone and texts the code', async () => {
    const phone = `+92300${Math.floor(1_000_000 + Math.random() * 8_999_999)}`;
    const { userId } = await h.auth.signup({ phone, password: PASSWORD }, meta);
    expect(h.port.last(phone)?.channel).toBe('sms');
    const r = await h.auth.login({ phone, password: PASSWORD }, meta);
    expect(isPair(r)).toBe(true);
    expect(userId).toBeTruthy();
  });
});

describe('login, lockout and refresh rotation', () => {
  it('answers an unknown address exactly as a wrong password, and records it', async () => {
    await expect(h.auth.login({ email: email('ghost'), password: PASSWORD }, meta)).rejects.toThrow('Invalid credentials');
    const rows = await h.handle.db.select().from(auditEvents).where(eq(auditEvents.action, 'login'));
    expect(rows.some((r) => r.userId === null && (r.detail as { reason?: string }).reason === 'unknown_account')).toBe(true);
  });

  it('locks after five wrong passwords, and counts afresh once the lock has run out', async () => {
    const addr = email('lock');
    const { userId } = await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    for (let i = 0; i < 5; i++) {
      await expect(h.auth.login({ email: addr, password: 'wrong-password-1' }, meta)).rejects.toThrow('Invalid credentials');
    }
    await expect(h.auth.login({ email: addr, password: PASSWORD }, meta)).rejects.toThrow(/locked/);
    expect(await actions(userId)).toEqual(expect.arrayContaining(['login:failure', 'login_locked:success', 'login_locked:failure']));

    // The lock runs out. One wrong password must not lock it again at once.
    await h.handle.db.update(users).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(users.id, userId));
    await expect(h.auth.login({ email: addr, password: 'wrong-password-1' }, meta)).rejects.toThrow('Invalid credentials');
    const [u] = await h.handle.db.select().from(users).where(eq(users.id, userId));
    expect(u.failedLoginCount).toBe(1);
    expect(isPair(await h.auth.login({ email: addr, password: PASSWORD }, meta))).toBe(true);
    const [cleared] = await h.handle.db.select().from(users).where(eq(users.id, userId));
    expect(cleared.failedLoginCount).toBe(0);
    expect(cleared.lockedUntil).toBeNull();
  });

  it('rotates the refresh token, and a reused one revokes the whole family', async () => {
    const addr = email('refresh');
    const { userId, tokens } = await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    const second = await h.auth.refresh(tokens.refreshToken, meta);
    expect(second.refreshToken).not.toBe(tokens.refreshToken);
    const third = await h.auth.refresh(second.refreshToken, meta);

    await expect(h.auth.refresh(tokens.refreshToken, meta)).rejects.toThrow(/reuse/);
    // The thief's replay killed the legitimate chain too.
    await expect(h.auth.refresh(third.refreshToken, meta)).rejects.toThrow(/revoked/);
    expect(await actions(userId)).toContain('refresh_reuse_detected:failure');
    await expect(h.auth.refresh('not-a-token', meta)).rejects.toThrow(/Invalid refresh/);
  });

  it('refuses an expired refresh token', async () => {
    const { tokens } = await h.auth.signup({ email: email('exp'), password: PASSWORD }, meta);
    await h.handle.client`UPDATE identity.refresh_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = ${h.crypto.hmac(tokens.refreshToken)}`;
    await expect(h.auth.refresh(tokens.refreshToken, meta)).rejects.toThrow(/expired/);
  });
});

describe('sessions — and nobody else may touch yours', () => {
  it('lists, revokes one, and refuses another account revoking it (IDOR)', async () => {
    const a = await h.auth.signup({ email: email('sa'), password: PASSWORD }, meta);
    const b = await h.auth.signup({ email: email('sb'), password: PASSWORD }, meta);
    const list = await h.auth.listSessions(a.userId);
    expect(list).toHaveLength(1);
    await expect(h.auth.revokeSession(b.userId, list[0].id)).rejects.toThrow(/not found/);
    await h.auth.revokeSession(a.userId, list[0].id);
    expect(await h.auth.listSessions(a.userId)).toHaveLength(0);
    await expect(h.auth.refresh(a.tokens.refreshToken, meta)).rejects.toThrow(/revoked/);
  });

  it('logs out one session, or all of them', async () => {
    const addr = email('out');
    const { userId, tokens } = await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    const other = await h.auth.login({ email: addr, password: PASSWORD }, meta);
    await h.auth.logout(userId, tokens.refreshToken);
    await expect(h.auth.refresh(tokens.refreshToken, meta)).rejects.toThrow(/revoked/);
    expect(isPair(other) && (await h.auth.refresh(other.refreshToken, meta))).toBeTruthy();
    await h.auth.logout(userId);
    expect(await h.auth.listSessions(userId)).toHaveLength(0);
  });
});

describe('passwords', () => {
  it('changes a password with the current one, and revokes every session', async () => {
    const addr = email('chg');
    const { userId, tokens } = await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    await expect(h.auth.changePassword(userId, 'not-the-password', 'New-Password-77')).rejects.toThrow(/incorrect/);
    await h.auth.changePassword(userId, PASSWORD, 'New-Password-77');
    await expect(h.auth.refresh(tokens.refreshToken, meta)).rejects.toThrow(/revoked/);
    expect(isPair(await h.auth.login({ email: addr, password: 'New-Password-77' }, meta))).toBe(true);
    expect(await actions(userId)).toEqual(expect.arrayContaining(['password_changed:failure', 'password_changed:success']));
  });

  it('resets a forgotten password with the emailed code, and never says whether the address exists', async () => {
    await expect(h.auth.forgotPassword(email('nobody'))).resolves.toBeUndefined();
    const addr = email('reset');
    const { userId } = await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    await h.auth.forgotPassword(addr);
    const code = h.port.last(addr)!.code;
    await expect(h.auth.resetPassword(addr, '000000' === code ? '111111' : '000000', 'Brand-New-Pass-1')).rejects.toThrow(/Incorrect/);
    await h.auth.resetPassword(addr, code, 'Brand-New-Pass-1');
    expect(isPair(await h.auth.login({ email: addr, password: 'Brand-New-Pass-1' }, meta))).toBe(true);
    expect(await actions(userId)).toContain('password_reset:success');
    const fams = await h.handle.db.select().from(refreshFamilies).where(eq(refreshFamilies.userId, userId));
    expect(fams.some((f) => f.revokedReason === 'password_reset')).toBe(true);
  });
});

describe('two-factor sign-in (M01 §1 — before the audit, TOTP did not guard login at all)', () => {
  it('asks for the second factor instead of starting a session', async () => {
    const addr = email('mfa');
    const { userId } = await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    const { secret } = await enableTotp(userId);
    const r = await h.auth.login({ email: addr, password: PASSWORD }, meta);
    expect(isPair(r)).toBe(false);
    const ch = r as MfaChallenge;
    expect(ch.mfaRequired).toBe(true);
    expect(ch.methods).toEqual(['totp', 'recovery_code']);

    const pair = await h.auth.completeMfaLogin({ mfaToken: ch.mfaToken, code: authenticator.generate(secret) }, meta);
    expect((await h.tokens.verifyAccessToken(pair.accessToken)).sub).toBe(userId);
    // The challenge is spent.
    await expect(
      h.auth.completeMfaLogin({ mfaToken: ch.mfaToken, code: authenticator.generate(secret) }, meta),
    ).rejects.toThrow(/expired/);
    expect(await actions(userId)).toEqual(expect.arrayContaining(['mfa_challenge:success', 'mfa_verify:success']));
  });

  it('counts wrong codes towards the lockout and spends the challenge after five', async () => {
    const addr = email('mfabad');
    const { userId } = await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    await enableTotp(userId);
    const ch = (await h.auth.login({ email: addr, password: PASSWORD }, meta)) as MfaChallenge;
    for (let i = 0; i < 4; i++) {
      await expect(h.auth.completeMfaLogin({ mfaToken: ch.mfaToken, code: '000000' }, meta)).rejects.toThrow(/not right/);
    }
    // The fifth wrong code reaches MAX_FAILED_LOGINS (5) and locks the account.
    await expect(h.auth.completeMfaLogin({ mfaToken: ch.mfaToken, code: '000000' }, meta)).rejects.toThrow(/not right/);
    const [c] = await h.handle.db.select().from(mfaChallenges).where(eq(mfaChallenges.userId, userId));
    expect(c.consumed).toBe(true);
    await expect(h.auth.login({ email: addr, password: PASSWORD }, meta)).rejects.toThrow(/locked/);
  });

  it('takes a recovery code once, and only once', async () => {
    const addr = email('rec');
    const { userId } = await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    const { codes } = await enableTotp(userId);
    expect(codes).toHaveLength(10);
    const first = (await h.auth.login({ email: addr, password: PASSWORD }, meta)) as MfaChallenge;
    // Typed loosely, as a person reading it off paper would.
    const typed = codes[0].toLowerCase().replace('-', ' ');
    expect(isPair(await h.auth.completeMfaLogin({ mfaToken: first.mfaToken, recoveryCode: typed }, meta))).toBe(true);
    expect(await h.recovery.remaining(userId)).toBe(9);
    const again = (await h.auth.login({ email: addr, password: PASSWORD }, meta)) as MfaChallenge;
    await expect(h.auth.completeMfaLogin({ mfaToken: again.mfaToken, recoveryCode: codes[0] }, meta)).rejects.toThrow(/not right/);
    expect(await actions(userId)).toContain('recovery_code_used:success');
  });

  it('remembers a device when asked, and skips the second factor on it next time', async () => {
    const addr = email('trust');
    const { userId } = await h.auth.signup({ email: addr, password: PASSWORD }, { ...meta, deviceFingerprint: 'fp-phone' });
    const { secret } = await enableTotp(userId);
    const ch = (await h.auth.login({ email: addr, password: PASSWORD }, { ...meta, deviceFingerprint: 'fp-phone' })) as MfaChallenge;
    await h.auth.completeMfaLogin({ mfaToken: ch.mfaToken, code: authenticator.generate(secret), rememberDevice: true }, meta);
    const [d] = await h.handle.db.select().from(devices).where(eq(devices.userId, userId));
    expect(d.trusted).toBe(true);
    expect(isPair(await h.auth.login({ email: addr, password: PASSWORD }, { ...meta, deviceFingerprint: 'fp-phone' }))).toBe(true);
    // A different device still asks.
    expect(isPair(await h.auth.login({ email: addr, password: PASSWORD }, { ...meta, deviceFingerprint: 'fp-other' }))).toBe(false);
  });

  it('refuses an empty answer, an unknown token, and an expired challenge', async () => {
    await expect(h.auth.completeMfaLogin({ mfaToken: 'x'.repeat(40) }, meta)).rejects.toThrow(/Enter the code/);
    await expect(h.auth.completeMfaLogin({ mfaToken: 'x'.repeat(40), code: '123456' }, meta)).rejects.toThrow(/expired/);
    const addr = email('mfaexp');
    const { userId } = await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    const { secret } = await enableTotp(userId);
    const ch = (await h.auth.login({ email: addr, password: PASSWORD }, meta)) as MfaChallenge;
    await h.handle.db.update(mfaChallenges).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(mfaChallenges.userId, userId));
    await expect(h.auth.completeMfaLogin({ mfaToken: ch.mfaToken, code: authenticator.generate(secret) }, meta)).rejects.toThrow(/expired/);
  });

  it('lets a passkey sign in without TOTP, and not while locked', async () => {
    const addr = email('pk');
    const { userId } = await h.auth.signup({ email: addr, password: PASSWORD }, meta);
    await enableTotp(userId);
    expect(isPair(await h.auth.passkeyLogin(userId, meta))).toBe(true);
    await h.handle.db.update(users).set({ lockedUntil: new Date(Date.now() + 60_000) }).where(eq(users.id, userId));
    await expect(h.auth.passkeyLogin(userId, meta)).rejects.toThrow(/locked/);
    await expect(h.auth.passkeyLogin('00000000-0000-0000-0000-000000000000', meta)).rejects.toThrow('Invalid credentials');
    expect(await actions(userId)).toContain('passkey_login:success');
  });
});

describe('the audit trail', () => {
  it('shows an account its own activity, newest first, and never another account’s', async () => {
    const a = await h.auth.signup({ email: email('aud'), password: PASSWORD }, meta);
    const b = await h.auth.signup({ email: email('aud2'), password: PASSWORD }, meta);
    await h.auth.logout(a.userId);
    const mine = await h.audit.forUser(a.userId, 10);
    expect(mine[0].action).toBe('logout');
    expect(mine.map((r) => r.action)).toContain('signup');
    expect((await h.audit.forUser(b.userId, 10)).every((r) => r.action !== 'logout')).toBe(true);
    expect(mine[0].ip ?? null).toBeNull(); // logout carries no request metadata
  });

  it('cannot be rewritten or deleted — the database refuses', async () => {
    const { userId } = await h.auth.signup({ email: email('ro'), password: PASSWORD }, meta);
    await expect(h.handle.client`UPDATE identity.audit_events SET outcome = 'failure' WHERE user_id = ${userId}`).rejects.toThrow(/append-only/);
    await expect(h.handle.client`DELETE FROM identity.audit_events WHERE user_id = ${userId}`).rejects.toThrow(/append-only/);
  });

  it('records but never throws when the write itself fails', async () => {
    const broken = new (h.audit.constructor as new (db: unknown) => typeof h.audit)({
      db: { insert: () => ({ values: () => Promise.reject(new Error('db down')) }) },
    });
    await expect(broken.record({ action: 'login', outcome: 'success' })).resolves.toBeUndefined();
  });
});
