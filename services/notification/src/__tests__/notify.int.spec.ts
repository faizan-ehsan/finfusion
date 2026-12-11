import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { SignJWT, importPKCS8 } from 'jose';
import { decodePem } from '@finfusion/config';
import { createDatabase, runMigrations } from '@finfusion/persistence';

vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: vi.fn().mockResolvedValue({}) }) } }));

import { schema, deliveries, notifications, userSettings } from '../db/schema.js';
import type { NotifyDb } from '../db/db.module.js';
import { NotificationService, toSettingsView } from '../notify/notification.service.js';
import { NotificationController } from '../notify/notification.controller.js';
import { DigestJob } from '../notify/digest.job.js';
import { NotificationGateway } from '../gateway/notification.gateway.js';
import { EmailChannel, PushChannel, SmsChannel } from '../channels/channels.js';
import { fromHhmm, isQuiet, localClock, safeTimeZone, toHhmm } from '../notify/quiet-hours.js';

/**
 * The notification service had two template tests and nothing else until the
 * Phase 0–7 audit. These cover the fan-out by preference, the inbox, push
 * tokens, the internal key, and the two things M01 asked for and it did not
 * have: quiet hours and the daily digest.
 */
const migrations = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const TEST_DATABASE = 'finfusion_notify_test';
let handle: NotifyDb;
const sent = { email: [] as string[], sms: [] as string[], push: [] as string[][] };
const emitted: Array<{ userId: string; event: string; data: unknown }> = [];

const email = { send: async (m: { destination: string }) => void sent.email.push(m.destination) } as unknown as EmailChannel;
const sms = { send: async (m: { destination: string }) => void sent.sms.push(m.destination) } as unknown as SmsChannel;
const push = { send: async (t: string[]) => void sent.push.push(t) } as unknown as PushChannel;
const gateway = { emitToUser: (userId: string, event: string, data: unknown) => void emitted.push({ userId, event, data }) } as unknown as NotificationGateway;
let svc: NotificationService;

async function testUrl(): Promise<string> {
  const base = new URL(process.env.DATABASE_URL ?? 'postgres://finfusion:finfusion@localhost:5433/finfusion');
  const admin = new URL(base.toString());
  admin.pathname = '/postgres';
  const a = createDatabase({}, { url: admin.toString(), max: 1 });
  try {
    const found = await a.client`SELECT 1 FROM pg_database WHERE datname = ${TEST_DATABASE}`;
    if (found.length === 0) await a.client.unsafe(`CREATE DATABASE "${TEST_DATABASE}"`).catch(() => undefined);
  } finally {
    await a.client.end({ timeout: 5 });
  }
  base.pathname = `/${TEST_DATABASE}`;
  return base.toString();
}

beforeAll(async () => {
  handle = createDatabase(schema, { url: await testUrl(), schema: 'notify' });
  await runMigrations(handle.client, 'notify', migrations);
  svc = new NotificationService(handle, email, sms, push, gateway);
});
afterAll(async () => {
  await handle.close();
});

/** 03:00 in Karachi — inside the default 22:00–07:00 window. */
const NIGHT = new Date('2026-11-14T22:00:00Z');
/** 13:00 in Karachi. */
const DAY = new Date('2026-11-14T08:00:00Z');

describe('sending', () => {
  it('stores the inbox row, pushes it live, and fans out by preference', async () => {
    const userId = randomUUID();
    await svc.registerPushToken(userId, 'android', `tok-${userId}`);
    await svc.registerPushToken(userId, 'android', `tok-${userId}`); // idempotent
    const out = await svc.send({ userId, templateKey: 'kyc.approved', vars: { tier: 'tier1' }, email: 'a@b.c', phone: '+923001112223' }, DAY);
    expect(out.held).toBeUndefined();
    expect(sent.email).toContain('a@b.c');
    expect(sent.sms).toContain('+923001112223');
    expect(sent.push.at(-1)).toEqual([`tok-${userId}`]);
    expect(emitted.at(-1)).toMatchObject({ userId, event: 'notification' });
    const inbox = await svc.listInbox(userId);
    expect(inbox[0].title).toBe('Verification approved');

    await svc.setPreference(userId, 'account', { email: false, sms: false, push: false, inApp: false });
    await svc.setPreference(userId, 'account', { email: false }); // update path
    const before = { e: sent.email.length, s: sent.sms.length };
    await svc.send({ userId, templateKey: 'kyc.approved', vars: { tier: 'tier2' }, email: 'a@b.c', phone: '+923001112223' }, DAY);
    expect(sent.email.length).toBe(before.e);
    expect(sent.sms.length).toBe(before.s);
    expect((await svc.getPreferences(userId)).find((p) => p.category === 'account')?.inApp).toBe(false);
  });

  it('records a failed delivery instead of failing the send', async () => {
    const failing = new NotificationService(handle, { send: () => Promise.reject(new Error('smtp down')) } as never, sms, push, gateway);
    const userId = randomUUID();
    await failing.send({ userId, templateKey: 'kyc.rejected', vars: { reason: 'blur' }, email: 'x@y.z' }, DAY);
    const rows = await handle.db.select().from(deliveries).where(eq(deliveries.userId, userId));
    expect(rows.find((r) => r.channel === 'email')).toMatchObject({ status: 'failed' });
  });

  it('sends an email to an address with no account', async () => {
    expect(await svc.sendEmail({ email: 'shop-customer@x.test', templateKey: 'security.otp', vars: { code: '123456' } })).toEqual({ sent: true });
    expect(sent.email).toContain('shop-customer@x.test');
  });

  it('marks one or all read, and only the owner’s', async () => {
    const userId = randomUUID();
    const { notificationId } = await svc.send({ userId, templateKey: 'kyc.approved', vars: { tier: 'tier1' } }, DAY);
    await svc.send({ userId, templateKey: 'kyc.approved', vars: { tier: 'tier1' } }, DAY);
    await expect(svc.markRead(randomUUID(), notificationId)).rejects.toThrow(/not found/);
    await svc.markRead(userId, notificationId);
    expect(await svc.listInbox(userId, true)).toHaveLength(1);
    await svc.markAllRead(userId);
    expect(await svc.listInbox(userId, true)).toHaveLength(0);
  });
});

describe('quiet hours (Phase 0–7 audit)', () => {
  it('holds back push and SMS in the window, keeps the inbox, and never holds a security notice', async () => {
    const userId = randomUUID();
    await svc.registerPushToken(userId, 'ios', `q-${userId}`);
    await svc.setSettings(userId, { quietHours: { enabled: true, start: '22:00', end: '07:00' } });
    const pushes = sent.push.length;
    const out = await svc.send({ userId, templateKey: 'kyc.approved', vars: { tier: 'tier1' }, phone: '+923009998887' }, NIGHT);
    expect(out.held).toEqual(['sms', 'push']);
    expect(sent.push.length).toBe(pushes);
    expect((await svc.listInbox(userId)).length).toBe(1);
    const held = await handle.db.select().from(deliveries).where(and(eq(deliveries.userId, userId), eq(deliveries.status, 'queued')));
    expect(held.map((h) => h.channel).sort()).toEqual(['push', 'sms']);

    const sec = await svc.send({ userId, templateKey: 'security.login', vars: { device: 'Chrome' } }, NIGHT);
    expect(sec.held).toBeUndefined();
    expect(sent.push.length).toBe(pushes + 1);
    // Daytime: nothing held.
    expect((await svc.send({ userId, templateKey: 'kyc.approved', vars: { tier: 'tier1' } }, DAY)).held).toBeUndefined();
  });

  it('reads and writes settings as HH:MM in the person’s time zone', async () => {
    const userId = randomUUID();
    expect(await svc.getSettings(userId)).toEqual({
      quietHours: { enabled: false, start: '22:00', end: '07:00' },
      timeZone: 'Asia/Karachi',
      digest: { enabled: false, hour: 8, lastSentAt: null },
    });
    const s = await svc.setSettings(userId, { quietHours: { start: '23:30' }, timeZone: 'Not/AZone', digest: { enabled: true, hour: 9 } });
    expect(s.quietHours.start).toBe('23:30');
    expect(s.timeZone).toBe('Asia/Karachi'); // an unknown zone falls back
    expect(s.digest).toMatchObject({ enabled: true, hour: 9 });
    expect((await svc.setSettings(userId, { timeZone: 'Europe/London' })).timeZone).toBe('Europe/London');
  });

  it('clock arithmetic: windows across midnight, empty windows, HH:MM', () => {
    const base = { quietEnabled: true, quietStart: fromHhmm('22:00'), quietEnd: fromHhmm('07:00'), timeZone: 'Asia/Karachi' };
    expect(isQuiet(base, NIGHT)).toBe(true);
    expect(isQuiet(base, DAY)).toBe(false);
    expect(isQuiet({ ...base, quietStart: fromHhmm('12:00'), quietEnd: fromHhmm('14:00') }, DAY)).toBe(true);
    expect(isQuiet({ ...base, quietEnd: base.quietStart }, NIGHT)).toBe(false);
    expect(isQuiet({ ...base, quietEnabled: false }, NIGHT)).toBe(false);
    expect(localClock(DAY, 'Asia/Karachi')).toMatchObject({ hour: 13, date: '2026-11-14' });
    expect(toHhmm(445)).toBe('07:25');
    expect(() => fromHhmm('25:00')).toThrow();
    expect(safeTimeZone(undefined)).toBe('Asia/Karachi');
    expect(toSettingsView({ quietEnabled: true, quietStart: 60, quietEnd: 120, timeZone: 'UTC', digestEnabled: false, digestHour: 8, lastDigestAt: DAY }).digest.lastSentAt).toBe(DAY.toISOString());
  });
});

describe('the daily digest (M01 §4)', () => {
  it('sends one summary at the person’s hour when there is something unread, once a day', async () => {
    const userId = randomUUID();
    const quietOne = randomUUID();
    const at8 = new Date('2026-11-14T03:00:00Z'); // 08:00 Karachi
    await svc.setSettings(userId, { digest: { enabled: true, hour: 8 } });
    await svc.setSettings(quietOne, { digest: { enabled: true, hour: 8 } });
    await svc.send({ userId, templateKey: 'kyc.approved', vars: { tier: 'tier1' } }, new Date(at8.getTime() - 3_600_000));
    expect(await svc.sendDigests(new Date('2026-11-14T05:00:00Z'))).toBe(0); // 10:00 — not their hour
    const n = await svc.sendDigests(at8);
    expect(n).toBeGreaterThanOrEqual(1);
    const inbox = await svc.listInbox(userId);
    expect(inbox[0].title).toBe('Your daily summary');
    expect(inbox[0].body).toMatch(/^You have 1 notifications/);
    expect(await svc.sendDigests(new Date(at8.getTime() + 60_000))).toBe(0); // once a day
    const [row] = await handle.db.select().from(userSettings).where(eq(userSettings.userId, quietOne));
    expect(row.lastDigestAt).not.toBeNull(); // nothing unread: marked, nothing sent
    expect((await svc.listInbox(quietOne)).length).toBe(0);
  });

  it('the job holds a leader lock and is off in tests', async () => {
    const job = new DigestJob(handle, svc);
    job.onModuleInit();
    const [a, b] = await Promise.all([job.tick(new Date('2026-11-15T12:00:00Z')), job.tick()]);
    expect([a, b]).toContain(null);
    const broken = new DigestJob(handle, { sendDigests: () => Promise.reject(new Error('x')) } as never);
    expect(await broken.tick()).toBeNull();
    job.onModuleDestroy();
  });
});

describe('the controller and the socket', () => {
  const KEY = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
  const user = (sub: string) => ({ sub }) as never;

  it('routes, and the internal send refuses a missing or wrong key', async () => {
    const c = new NotificationController(svc);
    const userId = randomUUID();
    expect(() => c.send({ userId, templateKey: 'kyc.approved' }, 'wrong')).toThrow(/internal key/);
    expect(() => c.sendEmail({ email: 'a@b.c', templateKey: 'security.otp' })).toThrow(/internal key/);
    await c.send({ userId, templateKey: 'kyc.approved', vars: { tier: 'tier1' } }, KEY);
    await c.sendEmail({ email: 'a@b.c', templateKey: 'security.otp', vars: { code: '1' } }, KEY);
    const inbox = await c.inbox(user(userId));
    expect(inbox.data).toHaveLength(1);
    expect((await c.inbox(user(userId), 'true')).data).toHaveLength(1);
    await c.read(user(userId), inbox.data[0].id);
    await c.readAll(user(userId));
    expect((await c.setPref(user(userId), { category: 'money', push: false })).push).toBe(false);
    expect((await c.prefs(user(userId))).data).toHaveLength(1);
    await c.pushToken(user(userId), { platform: 'web', token: `w-${userId}` } as never);
    expect((await c.settings(user(userId))).quietHours.enabled).toBe(false);
    expect((await c.setSettings(user(userId), { quietEnabled: true, quietStart: '21:00', digestEnabled: true, digestHour: 7 })).digest.hour).toBe(7);
    expect(await handle.db.select().from(notifications).where(eq(notifications.userId, userId))).toHaveLength(1);
  });

  it('lets a socket in with a good token, into its own room, and drops a bad one', async () => {
    const gw = new NotificationGateway();
    const key = await importPKCS8(decodePem(process.env.JWT_PRIVATE_KEY!), 'RS256');
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject('user-1').setIssuer('finfusion').setExpirationTime('5m').sign(key);
    const ok = { handshake: { auth: { token }, query: {} }, join: vi.fn(), disconnect: vi.fn() };
    await gw.handleConnection(ok as never);
    expect(ok.join).toHaveBeenCalledWith('user:user-1');
    const bad = { handshake: { auth: {}, query: { token: 'nope' } }, join: vi.fn(), disconnect: vi.fn() };
    await gw.handleConnection(bad as never);
    expect(bad.disconnect).toHaveBeenCalledWith(true);
    const none = { handshake: { auth: {}, query: {} }, join: vi.fn(), disconnect: vi.fn() };
    await gw.handleConnection(none as never);
    expect(none.disconnect).toHaveBeenCalled();
    const to = vi.fn().mockReturnValue({ emit: vi.fn() });
    gw.server = { to } as never;
    gw.emitToUser('user-1', 'notification', {});
    expect(to).toHaveBeenCalledWith('user:user-1');
  });

  it('the channels deliver (SMTP stood in for), SMS and push are simulated', async () => {
    await expect(new EmailChannel().send({ destination: 'a@b.c', title: 't', body: 'b' })).resolves.toBeUndefined();
    await expect(new SmsChannel().send({ destination: '+92', title: 't', body: 'b' })).resolves.toBeUndefined();
    await expect(new PushChannel().send(['x'], { destination: 'push', title: 't', body: 'b' })).resolves.toBeUndefined();
  });
});
