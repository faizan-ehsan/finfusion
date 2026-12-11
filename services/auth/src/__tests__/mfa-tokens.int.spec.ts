import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticator } from 'otplib';
import { SignJWT, generateKeyPair, decodeProtectedHeader } from 'jose';
import { eq } from 'drizzle-orm';
import { authHarness, email, PASSWORD, type AuthHarness } from './harness.js';
import { mfaChallenges, otpChallenges, signingKeys, users } from '../db/schema.js';
import { ENV_KID } from '../tokens/token.service.js';
import { newRecoveryCode, normalizeRecoveryCode } from '../mfa/recovery.service.js';

let h: AuthHarness;
const meta = { ip: '198.51.100.4', userAgent: 'vitest' };
beforeAll(async () => {
  h = await authHarness();
});
afterAll(async () => {
  await h.close();
});

async function account() {
  return h.auth.signup({ email: email('mt'), password: PASSWORD }, meta);
}

describe('TOTP enrolment', () => {
  it('sets up, refuses a wrong code, confirms with the right one, and reports itself on', async () => {
    const { userId } = await account();
    expect(await h.totp.status(userId)).toEqual({ enabled: false });
    await expect(h.totp.confirm(userId, '123456')).rejects.toThrow(/Start TOTP setup first/);
    const { secret, otpauthUri } = await h.totp.setup(userId, 'me@x');
    expect(otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    // Setting up again before confirming replaces the secret.
    const again = await h.totp.setup(userId, 'me@x');
    expect(again.secret).not.toBe(secret);
    await expect(h.totp.confirm(userId, '000000')).rejects.toThrow(/Invalid code/);
    const { recoveryCodes } = await h.totp.confirm(userId, authenticator.generate(again.secret));
    expect(recoveryCodes).toHaveLength(10);
    expect(await h.totp.status(userId)).toEqual({ enabled: true });
    await expect(h.totp.setup(userId, 'me@x')).rejects.toThrow(/already enabled/);
    expect(await h.totp.verify(userId, authenticator.generate(again.secret))).toBe(true);
    expect(await h.totp.verify(userId, '000000')).toBe(false);
  });

  it('turning TOTP off throws the recovery codes away too', async () => {
    const { userId } = await account();
    const { secret } = await h.totp.setup(userId, 'x');
    const { recoveryCodes } = await h.totp.confirm(userId, authenticator.generate(secret));
    await h.totp.disable(userId);
    expect(await h.recovery.remaining(userId)).toBe(0);
    expect(await h.recovery.consume(userId, recoveryCodes[0])).toBe(false);
    expect(await h.totp.verify(userId, authenticator.generate(secret))).toBe(false);
    const [u] = await h.handle.db.select().from(users).where(eq(users.id, userId));
    expect(u.mfaEnabled).toBe(false);
  });
});

describe('recovery codes', () => {
  it('look like ABCD-EFGH from an alphabet without look-alikes', () => {
    for (let i = 0; i < 50; i++) expect(newRecoveryCode()).toMatch(/^[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}$/);
    expect(normalizeRecoveryCode(' abcd efgh ')).toBe('ABCD-EFGH');
    expect(normalizeRecoveryCode('short')).toBe('SHORT');
  });

  it('a new set replaces the old one', async () => {
    const { userId } = await account();
    const first = await h.recovery.generate(userId);
    const second = await h.recovery.generate(userId);
    expect(await h.recovery.consume(userId, first[0])).toBe(false);
    expect(await h.recovery.consume(userId, second[0])).toBe(true);
    expect(await h.recovery.remaining(userId)).toBe(9);
    // Another account cannot spend this account's code.
    const other = await account();
    expect(await h.recovery.consume(other.userId, second[1])).toBe(false);
  });
});

describe('step-up', () => {
  it('asks for the password when 2FA is off, and gives a five-minute stepUp token', async () => {
    const { userId } = await account();
    expect(await h.stepUp.challenge(userId)).toEqual({ method: 'password' });
    await expect(h.stepUp.verify(userId, 'sid', {})).rejects.toThrow(/password is required/);
    await expect(h.stepUp.verify(userId, 'sid', { password: 'wrong-password' })).rejects.toThrow(/Incorrect password/);
    const out = await h.stepUp.verify(userId, 'sid', { password: PASSWORD });
    expect(out.method).toBe('password');
    expect(out.expiresIn).toBe(300);
    const claims = await h.tokens.verifyAccessToken(out.accessToken);
    expect(claims.stepUp).toBe(true);
    expect(claims.roles).toEqual(['user']);
  });

  it('with 2FA on, takes the app code or one recovery code — never the password', async () => {
    const { userId } = await account();
    const { secret } = await h.totp.setup(userId, 'x');
    const { recoveryCodes } = await h.totp.confirm(userId, authenticator.generate(secret));
    expect(await h.stepUp.challenge(userId)).toEqual({ method: 'totp' });
    await expect(h.stepUp.verify(userId, 'sid', { password: PASSWORD })).rejects.toThrow(/TOTP code is required/);
    await expect(h.stepUp.verify(userId, 'sid', { totp: '000000' })).rejects.toThrow(/Invalid code/);
    expect((await h.stepUp.verify(userId, 'sid', { totp: authenticator.generate(secret) })).method).toBe('totp');
    expect((await h.stepUp.verify(userId, 'sid', { recoveryCode: recoveryCodes[3] })).method).toBe('totp');
    await expect(h.stepUp.verify(userId, 'sid', { recoveryCode: recoveryCodes[3] })).rejects.toThrow(/Invalid code/);
  });

  it('refuses an unknown account', async () => {
    const ghost = '00000000-0000-0000-0000-000000000001';
    await expect(h.stepUp.challenge(ghost)).rejects.toThrow(/Unknown user/);
    await expect(h.stepUp.verify(ghost, 's', { password: PASSWORD })).rejects.toThrow(/Unknown user/);
  });
});

describe('OTP codes', () => {
  it('expire, cap their attempts, and are single use', async () => {
    const dest = email('otp');
    await expect(h.otp.verify({ destination: dest, purpose: 'step_up', code: '123456' })).rejects.toThrow(/No active code/);
    await h.otp.issue({ destination: dest, channel: 'email', purpose: 'step_up' });
    const code = h.port.last(dest)!.code;
    expect(code).toMatch(/^\d{6}$/);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await expect(h.otp.verify({ destination: dest, purpose: 'step_up', code: wrong })).rejects.toThrow(/Incorrect/);
    await expect(h.otp.verify({ destination: dest, purpose: 'step_up', code })).rejects.toThrow(/Too many attempts/);

    await h.otp.issue({ destination: dest, channel: 'email', purpose: 'step_up' });
    const fresh = h.port.last(dest)!.code;
    expect((await h.otp.verify({ destination: dest, purpose: 'step_up', code: fresh })).userId).toBeNull();
    await expect(h.otp.verify({ destination: dest, purpose: 'step_up', code: fresh })).rejects.toThrow(/No active code|Too many/);

    await h.otp.issue({ destination: dest, channel: 'email', purpose: 'login_2fa' });
    await h.handle.db.update(otpChallenges).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(otpChallenges.destination, dest));
    await expect(h.otp.verify({ destination: dest, purpose: 'login_2fa', code: h.port.last(dest)!.code })).rejects.toThrow(/expired/);
  });
});

describe('signing keys and their rotation (M01 §4)', () => {
  it('signs with the environment key first, with its kid, and publishes it', async () => {
    const { tokens } = await account();
    expect(decodeProtectedHeader(tokens.accessToken).kid).toBe(ENV_KID);
    const jwks = await h.tokens.getJwks();
    expect(jwks.keys.map((k) => k.kid)).toEqual([ENV_KID]);
  });

  it('rotates: new tokens carry the new kid, old ones still verify, the JWKS holds both until the old retires', async () => {
    const before = (await account()).tokens.accessToken;
    const kid = await h.tokens.rotate();
    expect(h.tokens.currentKid).toBe(kid);
    const after = (await account()).tokens.accessToken;
    expect(decodeProtectedHeader(after).kid).toBe(kid);
    expect((await h.tokens.verifyAccessToken(before)).iss).toBe('finfusion');
    expect((await h.tokens.verifyAccessToken(after)).iss).toBe('finfusion');
    expect((await h.tokens.getJwks()).keys.map((k) => k.kid).sort()).toEqual([ENV_KID, kid].sort());

    // Nothing is due yet...
    expect((await h.tokens.rotateIfDue()).rotated).toBeNull();
    // ...until the old key's last token has expired.
    const later = new Date(Date.now() + 2 * 3600_000);
    const { retired } = await h.tokens.rotateIfDue(later);
    expect(retired).toContain(ENV_KID);
    expect((await h.tokens.getJwks()).keys.map((k) => k.kid)).toEqual([kid]);
    // The environment key stays loaded locally: a token it signed still verifies here.
    expect((await h.tokens.verifyAccessToken(before)).sub).toBeTruthy();
  });

  it('rotates on schedule once the active key is older than JWT_KEY_ROTATION_DAYS', async () => {
    const days = Number(process.env.JWT_KEY_ROTATION_DAYS ?? 30) || 30;
    const out = await h.tokens.rotateIfDue(new Date(Date.now() + (days + 1) * 86_400_000));
    expect(out.rotated).toMatch(/^finfusion-auth-/);
    const [row] = await h.handle.db.select().from(signingKeys).where(eq(signingKeys.kid, out.rotated!));
    expect(row.status).toBe('active');
    expect(row.privateKeyEnc).not.toContain('PRIVATE KEY'); // encrypted at rest
  });

  it('refuses a token signed by a key it has never seen, and a forged one', async () => {
    const { privateKey } = await generateKeyPair('RS256');
    const forged = await new SignJWT({ tier: 'tier2', roles: ['user'], sid: 's' })
      .setProtectedHeader({ alg: 'RS256', kid: 'attacker' })
      .setSubject('someone')
      .setIssuer('finfusion')
      .setExpirationTime('5m')
      .sign(privateKey);
    await expect(h.tokens.verifyAccessToken(forged)).rejects.toThrow(/Unknown signing key/);
    const noKid = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setIssuer('finfusion').setExpirationTime('5m').sign(privateKey);
    await expect(h.tokens.verifyAccessToken(noKid)).rejects.toThrow();
  });
});

describe('the maintenance job', () => {
  it('removes OTPs and MFA challenges a day past their expiry, and leaves live ones', async () => {
    const dest = email('gc');
    await h.otp.issue({ destination: dest, channel: 'email', purpose: 'step_up' });
    await h.otp.issue({ destination: dest, channel: 'email', purpose: 'login_2fa' });
    await h.handle.client`UPDATE identity.otp_challenges SET expires_at = now() - interval '2 days' WHERE destination = ${dest} AND purpose = 'step_up'`;
    const { userId } = await account();
    await h.handle.db.insert(mfaChallenges).values({ userId, tokenHash: h.crypto.hmac(`old-${userId}`), expiresAt: new Date(Date.now() - 3 * 86_400_000) });
    const out = await h.job.runOnce();
    expect(out.otps).toBeGreaterThanOrEqual(1);
    expect(out.mfa).toBeGreaterThanOrEqual(1);
    const left = await h.handle.db.select().from(otpChallenges).where(eq(otpChallenges.destination, dest));
    expect(left.map((r) => r.purpose)).toEqual(['login_2fa']);
  });

  it('takes the leader lock, and a second tick at the same time does nothing', async () => {
    const [a, b] = await Promise.all([h.job.tick(), h.job.tick()]);
    expect([a, b].filter((x) => x === null).length).toBeGreaterThanOrEqual(1);
  });
});
