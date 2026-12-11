import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type * as SimpleWebAuthn from '@simplewebauthn/server';

/*
 * The browser half of a WebAuthn ceremony cannot run in Node, so the
 * library's two verify functions are stood in for; everything around them —
 * the challenge store, the credential rows, the counters — is real.
 */
vi.mock('@simplewebauthn/server', async (original) => ({
  ...(await original<typeof SimpleWebAuthn>()),
  verifyRegistrationResponse: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
}));
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { authHarness, email, PASSWORD, type AuthHarness } from './harness.js';
import { devices, webauthnCredentials } from '../db/schema.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { DevNotificationAdapter, NotificationServiceAdapter } from '../notify/notification.port.js';
import { rolesFor } from '../auth/roles.js';
import { AuthController } from '../auth/auth.controller.js';
import { MfaController, StepUpController } from '../mfa/mfa.controller.js';
import { DeviceController } from '../devices/device.controller.js';
import { OtpController } from '../otp/otp.controller.js';
import { PasskeyController } from '../webauthn/passkey.controller.js';
import { JwksController } from '../tokens/jwks.controller.js';
import { AuthMaintenanceJob } from '../jobs/maintenance.job.js';
import { authenticator } from 'otplib';

let h: AuthHarness;
beforeAll(async () => {
  h = await authHarness();
});
afterAll(async () => {
  await h.close();
});
afterEach(() => vi.unstubAllGlobals());

const req = (over: Record<string, unknown> = {}) =>
  ({ ip: '127.0.0.1', header: (n: string) => (n === 'user-agent' ? 'vitest-agent' : undefined), ...over }) as never;
const user = (sub: string) => ({ sub, sid: 'sid-1', tier: 'tier0', roles: ['user'] }) as never;

describe('field cryptography', () => {
  const c = new CryptoService();
  it('round-trips, and refuses a tampered ciphertext', () => {
    const sealed = c.encrypt('4220112345671');
    expect(sealed).not.toContain('4220112345671');
    expect(c.decrypt(sealed)).toBe('4220112345671');
    const bytes = Buffer.from(sealed, 'base64');
    bytes[bytes.length - 1] ^= 0xff;
    expect(() => c.decrypt(bytes.toString('base64'))).toThrow();
  });
  it('hashes deterministically and compares in constant time', () => {
    expect(c.hmac('x')).toBe(c.hmac('x'));
    expect(c.hmacEquals(c.hmac('x'), c.hmac('x'))).toBe(true);
    expect(c.hmacEquals(c.hmac('x'), c.hmac('y'))).toBe(false);
    expect(c.hmacEquals('ab', 'abcd')).toBe(false);
    expect(c.randomOtp(6)).toMatch(/^\d{6}$/);
    expect(c.randomToken(8)).toMatch(/^[A-Za-z0-9_-]+$/);
  });
  it('roles follow the tier, and only business adds a role', () => {
    expect(rolesFor('tier2')).toEqual(['user']);
    expect(rolesFor('business')).toEqual(['user', 'business']);
  });
});

describe('OTP delivery', () => {
  it('the dev adapter only logs', async () => {
    await expect(new DevNotificationAdapter().sendOtp({ destination: 'a@b.c', channel: 'email', code: '1', purpose: 'p' })).resolves.toBeUndefined();
  });
  it('emails through the notification service with the anti-phishing template, and survives it being down', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    const adapter = new NotificationServiceAdapter();
    await adapter.sendOtp({ destination: 'a@b.c', channel: 'email', code: '123456', purpose: 'signup_verify', antiPhishingCode: 'ZEBRA9' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/v1\/notifications\/send-email$/);
    expect(JSON.parse(init.body)).toEqual({ email: 'a@b.c', templateKey: 'security.otp_protected', vars: { code: '123456', antiPhishing: 'ZEBRA9' } });
    await adapter.sendOtp({ destination: 'a@b.c', channel: 'email', code: '1', purpose: 'p' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).templateKey).toBe('security.otp');
    // SMS is simulated by the log line: no call.
    await adapter.sendOtp({ destination: '+923001234567', channel: 'sms', code: '1', purpose: 'p' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });
    await expect(adapter.sendOtp({ destination: 'a@b.c', channel: 'email', code: '1', purpose: 'p' })).resolves.toBeUndefined();
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(adapter.sendOtp({ destination: 'a@b.c', channel: 'email', code: '1', purpose: 'p' })).resolves.toBeUndefined();
  });
});

describe('devices and the anti-phishing code', () => {
  it('lists, trusts, untrusts and removes only the owner’s devices', async () => {
    const { userId } = await h.auth.signup({ email: email('dev'), password: PASSWORD }, { deviceFingerprint: 'fp-d' });
    const other = await h.auth.signup({ email: email('dev2'), password: PASSWORD }, {});
    const [d] = await h.devices.list(userId);
    await expect(h.devices.setTrusted(other.userId, d.id, true)).rejects.toThrow(/not found/);
    await h.devices.setTrusted(userId, d.id, true);
    await h.devices.setTrusted(userId, d.id, false);
    await expect(h.devices.remove(other.userId, d.id)).rejects.toThrow(/not found/);
    await h.devices.remove(userId, d.id);
    expect(await h.handle.db.select().from(devices).where(eq(devices.userId, userId))).toHaveLength(0);
    await h.devices.setAntiPhishingCode(userId, 'OWL42');
    expect(await h.devices.getAntiPhishingCode(userId)).toBe('OWL42');
    expect(await h.devices.getAntiPhishingCode('00000000-0000-0000-0000-000000000009')).toBeNull();
  });
});

describe('passkeys', () => {
  it('registers: options, then a verified response stores the credential once per challenge', async () => {
    const { userId } = await h.auth.signup({ email: email('pkr'), password: PASSWORD }, {});
    await expect(h.webauthn.verifyRegistration(userId, {} as never)).rejects.toThrow(/challenge expired/);
    const options = await h.webauthn.registrationOptions(userId, 'me');
    expect(options.challenge).toBeTruthy();
    vi.mocked(verifyRegistrationResponse).mockResolvedValueOnce({ verified: false } as never);
    await expect(h.webauthn.verifyRegistration(userId, {} as never)).rejects.toThrow(/registration failed/);
    await h.webauthn.registrationOptions(userId, 'me');
    vi.mocked(verifyRegistrationResponse).mockResolvedValueOnce({
      verified: true,
      registrationInfo: { credential: { id: `cred-${userId}`, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ['internal'] } },
    } as never);
    await h.webauthn.verifyRegistration(userId, {} as never);
    const [key] = await h.webauthn.listForUser(userId);
    expect(key).toBeTruthy();

    // Removal is the owner's alone, and audited.
    const other = await h.auth.signup({ email: email('pkr2'), password: PASSWORD }, {});
    await expect(h.webauthn.remove(other.userId, key.id)).rejects.toThrow(/not found/);
    await h.webauthn.remove(userId, key.id);
    expect(await h.webauthn.listForUser(userId)).toHaveLength(0);
    await expect(h.webauthn.remove(userId, key.id)).rejects.toThrow(/not found/);
    expect((await h.audit.forUser(userId, 5)).map((r) => r.action)).toContain('passkey_removed');
  });

  it('authenticates a signed-in user and signs in by email, bumping the counter', async () => {
    const addr = email('pka');
    const { userId } = await h.auth.signup({ email: addr, password: PASSWORD }, {});
    await expect(h.webauthn.loginOptions(addr)).rejects.toThrow(/No passkey/);
    await h.handle.db.insert(webauthnCredentials).values({ userId, credentialId: `c-${userId}`, publicKey: Buffer.from([9]).toString('base64') });

    await expect(h.webauthn.verifyAuthentication(userId, { id: `c-${userId}` } as never)).rejects.toThrow(/challenge expired/);
    await h.webauthn.authenticationOptions(userId);
    await expect(h.webauthn.verifyAuthentication(userId, { id: 'nope' } as never)).rejects.toThrow(/Unknown passkey/);
    await h.webauthn.authenticationOptions(userId);
    vi.mocked(verifyAuthenticationResponse).mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: 4 } } as never);
    expect(await h.webauthn.verifyAuthentication(userId, { id: `c-${userId}` } as never)).toBe(true);

    await expect(h.webauthn.verifyLogin(email('none'), {} as never)).rejects.toThrow(/verification failed/);
    await expect(h.webauthn.verifyLogin(addr, { id: `c-${userId}` } as never)).rejects.toThrow(/challenge expired/);
    await h.webauthn.loginOptions(addr);
    await expect(h.webauthn.verifyLogin(addr, { id: 'nope' } as never)).rejects.toThrow(/Unknown passkey/);
    await h.webauthn.loginOptions(addr);
    vi.mocked(verifyAuthenticationResponse).mockResolvedValueOnce({ verified: false } as never);
    await expect(h.webauthn.verifyLogin(addr, { id: `c-${userId}` } as never)).rejects.toThrow(/verification failed/);
    await h.webauthn.loginOptions(addr);
    vi.mocked(verifyAuthenticationResponse).mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: 7 } } as never);
    expect(await h.webauthn.verifyLogin(addr, { id: `c-${userId}` } as never)).toBe(userId);
    const [cred] = await h.handle.db.select().from(webauthnCredentials).where(eq(webauthnCredentials.userId, userId));
    expect(cred.counter).toBe(7);
  });
});

describe('the controllers — thin, and each one wired to the right service call', () => {
  it('auth: signup, login, login/mfa, refresh, sessions, activity, passwords, logout', async () => {
    const c = new AuthController(h.auth, h.audit);
    const addr = email('ctl');
    const signed = await c.signup({ email: addr, password: PASSWORD, deviceFingerprint: 'fp-c' }, req());
    const pair = (await c.login({ email: addr, password: PASSWORD }, req())) as { refreshToken: string };
    expect((await c.refresh({ refreshToken: pair.refreshToken }, req())).accessToken).toBeTruthy();
    const sessions = await c.sessions(user(signed.userId));
    expect(sessions.data.length).toBeGreaterThan(0);
    await c.revokeSession(user(signed.userId), sessions.data[0].id);
    const activity = await c.activity(user(signed.userId), '2');
    expect(activity.data).toHaveLength(2);
    expect(activity.meta.hasMore).toBe(true);
    expect((await c.activity(user(signed.userId))).data.length).toBeGreaterThan(2);
    await c.changePassword(user(signed.userId), { currentPassword: PASSWORD, newPassword: 'Another-Pass-42' });
    expect(await c.forgotPassword({ email: addr })).toEqual({ status: 'sent' });
    const code = h.port.last(addr)!.code;
    await c.resetPassword({ email: addr, code, newPassword: PASSWORD });
    await c.logout(user(signed.userId), {});

    const { secret } = await h.totp.setup(signed.userId, 'x');
    await h.totp.confirm(signed.userId, authenticator.generate(secret));
    const ch = (await c.login({ email: addr, password: PASSWORD }, req())) as { mfaToken: string };
    expect((await c.loginMfa({ mfaToken: ch.mfaToken, code: authenticator.generate(secret) }, req())).accessToken).toBeTruthy();
  });

  it('mfa and step-up', async () => {
    const { userId } = await h.auth.signup({ email: email('ctm'), password: PASSWORD }, {});
    const mfa = new MfaController(h.totp, h.recovery, h.audit);
    expect(await mfa.status(user(userId))).toEqual({ enabled: false });
    expect(await mfa.recoveryStatus(user(userId))).toEqual({ remaining: 0, enabled: false });
    await expect(mfa.regenerate(user(userId))).rejects.toThrow(/Turn on/);
    const { secret } = await mfa.setup(user(userId));
    expect((await mfa.confirm(user(userId), { token: authenticator.generate(secret) })).recoveryCodes).toHaveLength(10);
    expect(await mfa.recoveryStatus(user(userId))).toEqual({ remaining: 10, enabled: true });
    const fresh = await mfa.regenerate(user(userId));
    expect(fresh.recoveryCodes).toHaveLength(10);
    const up = new StepUpController(h.stepUp);
    expect(await up.challenge(user(userId))).toEqual({ method: 'totp' });
    expect((await up.verify(user(userId), { recoveryCode: fresh.recoveryCodes[0] })).method).toBe('totp');
    await mfa.disable(user(userId));
    expect(await mfa.status(user(userId))).toEqual({ enabled: false });
  });

  it('devices, OTP, passkeys and the JWKS', async () => {
    const addr = email('ctd');
    const { userId } = await h.auth.signup({ email: addr, password: PASSWORD }, { deviceFingerprint: 'fp-x' });
    const dc = new DeviceController(h.devices);
    const list = await dc.list(user(userId));
    await dc.trust(user(userId), list.data[0].id, { trusted: true });
    await dc.setCode(user(userId), { code: 'MOTH7' });
    expect(await dc.getCode(user(userId))).toEqual({ code: 'MOTH7' });
    await dc.remove(user(userId), list.data[0].id);

    const oc = new OtpController(h.otp);
    expect(await oc.request({ destination: ` ${addr.toUpperCase()} `, channel: 'email', purpose: 'signup_verify' } as never)).toEqual({ status: 'sent' });
    expect(await oc.verify({ destination: addr, purpose: 'signup_verify', code: h.port.last(addr)!.code } as never)).toEqual({ verified: true });

    const pc = new PasskeyController(h.webauthn, h.auth);
    expect((await pc.registerOptions(user(userId))).challenge).toBeTruthy();
    expect((await pc.list(user(userId))).data).toEqual([]);
    await h.handle.db.insert(webauthnCredentials).values({ userId, credentialId: `pc-${userId}`, publicKey: 'AQ==' });
    expect((await pc.authOptions(user(userId))).challenge).toBeTruthy();
    vi.mocked(verifyAuthenticationResponse).mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: 1 } } as never);
    expect(await pc.authVerify(user(userId), { response: { id: `pc-${userId}` } })).toEqual({ verified: true });
    expect((await pc.loginOptions({ email: addr })).challenge).toBeTruthy();
    vi.mocked(verifyAuthenticationResponse).mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: 2 } } as never);
    expect((await pc.loginVerify({ email: addr, response: { id: `pc-${userId}` } }, req())).accessToken).toBeTruthy();
    vi.mocked(verifyRegistrationResponse).mockResolvedValueOnce({
      verified: true,
      registrationInfo: { credential: { id: `pc2-${userId}`, publicKey: new Uint8Array([4]), counter: 0 } },
    } as never);
    await pc.registerVerify(user(userId), { response: {} });
    const keys = (await pc.list(user(userId))).data;
    expect(keys).toHaveLength(2);
    await pc.remove(user(userId), keys[0].id);
    expect((await pc.list(user(userId))).data).toHaveLength(1);

    expect((await new JwksController(h.tokens).jwks()).keys.length).toBeGreaterThan(0);
  });

  it('the job does nothing at start when it is switched off', () => {
    const job = new AuthMaintenanceJob(h.handle, h.tokens, h.audit);
    expect(() => job.onModuleInit()).not.toThrow();
    job.onModuleDestroy();
  });
});
