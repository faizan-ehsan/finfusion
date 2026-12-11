import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { Topics } from '@finfusion/events';
import { MerchantAccess } from '../../access/merchant-access.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { merchantInvites, merchantMembers, outbox } from '../../db/schema.js';
import { MerchantsService } from '../../merchants/merchants.service.js';
import { MerchantOutboxRelay } from '../../events/outbox.relay.js';
import { TeamService } from '../team.service.js';
import {
  closeMerchantDb,
  merchantDb,
  merchantMetrics,
  startFakeKyc,
  startFakeMoney,
  startFakeNotify,
  startFakeProfile,
  type FakeKyc,
  type FakeMoney,
  type FakeNotify,
  type FakeProfile,
  type MerchantHandleDb,
} from '../../__tests__/integration/harness.js';

let db: MerchantHandleDb;
let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let notify: FakeNotify;
let merchants: MerchantsService;
let team: TeamService;
let relay: MerchantOutboxRelay;

beforeAll(async () => {
  [money, kyc, profile, notify] = await Promise.all([startFakeMoney(), startFakeKyc(), startFakeProfile(), startFakeNotify()]);
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.PROFILE_SERVICE_URL = profile.url;
  process.env.NOTIFICATION_SERVICE_URL = notify.url;
  db = await merchantDb();
  const access = new MerchantAccess(db);
  merchants = new MerchantsService(db, access, new MoneyClient(), new KycClient());
  team = new TeamService(db, access, new ProfileClient());
  relay = new MerchantOutboxRelay(db, merchantMetrics());
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), notify.close()]);
  await closeMerchantDb();
});

/** A business whose owner has a profile name, plus handles for three future teammates. */
async function shop() {
  const tag = Math.random().toString(36).slice(2, 8);
  const owner = profile.add(`@owner${tag}`, 'Ayesha Khan');
  const m = await merchants.create(owner, { displayName: `Shop ${tag}`, country: 'PK' });
  const handles = {
    bilal: `@bilal${tag}`,
    sara: `@sara${tag}`,
    omar: `@omar${tag}`,
  };
  const ids = {
    bilal: profile.add(handles.bilal, 'Bilal Shah'),
    sara: profile.add(handles.sara, 'Sara Malik'),
    omar: profile.add(handles.omar, 'Omar Farooq'),
  };
  return { id: m.id, owner, handles, ids };
}

async function join(merchantId: string, actor: string, handle: string, role: Parameters<TeamService['invite']>[3]) {
  const invite = await team.invite(merchantId, actor, handle, role);
  await team.accept(invite.invitee.userId, invite.id);
  return invite.invitee.userId;
}

describe('invitations', () => {
  it('invites by handle, tells the invitee, and lets them join', async () => {
    const s = await shop();
    const invite = await team.invite(s.id, s.owner, s.handles.bilal, 'finance');
    expect(invite).toMatchObject({ role: 'finance', status: 'pending', invitee: { userId: s.ids.bilal, displayName: 'Bilal Shah' } });

    const [event] = (await db.db.select().from(outbox).where(eq(outbox.topic, Topics.merchant.memberInvited))).filter(
      (r) => (r.payload as { payload: { inviteId: string } }).payload.inviteId === invite.id,
    );
    expect((event.payload as { payload: Record<string, string> }).payload).toMatchObject({
      inviteeUserId: s.ids.bilal,
      invitedByName: 'Ayesha Khan',
      role: 'finance',
    });

    const mine = await team.myInvites(s.ids.bilal);
    expect(mine.find((i) => i.id === invite.id)).toMatchObject({ role: 'finance', invitedBy: 'Ayesha Khan' });

    expect(await team.accept(s.ids.bilal, invite.id)).toEqual({ merchantId: s.id, role: 'finance' });
    const members = await team.members(s.id, s.ids.bilal);
    expect(members.map((m) => [m.displayName, m.role])).toEqual([
      ['Ayesha Khan', 'owner'],
      ['Bilal Shah', 'finance'],
    ]);
  });

  it('refuses a second pending invitation, a current member, and an unknown handle', async () => {
    const s = await shop();
    await team.invite(s.id, s.owner, s.handles.bilal, 'viewer');
    await expect(team.invite(s.id, s.owner, s.handles.bilal, 'viewer')).rejects.toThrow(/already has a pending invitation/);
    await join(s.id, s.owner, s.handles.sara, 'support');
    await expect(team.invite(s.id, s.owner, s.handles.sara, 'viewer')).rejects.toThrow(/already on the team as support/);
    await expect(team.invite(s.id, s.owner, '@nobody-at-all', 'viewer')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('lets only the owner invite an admin', async () => {
    const s = await shop();
    const admin = await join(s.id, s.owner, s.handles.bilal, 'admin');
    await expect(team.invite(s.id, admin, s.handles.sara, 'admin')).rejects.toThrow(/Only the owner/);
    await expect(team.invite(s.id, admin, s.handles.sara, 'developer')).resolves.toMatchObject({ role: 'developer' });
  });

  it('cannot be accepted by anyone else, or twice, or after it is withdrawn', async () => {
    const s = await shop();
    const invite = await team.invite(s.id, s.owner, s.handles.bilal, 'viewer');
    await expect(team.accept(s.ids.sara, invite.id)).rejects.toMatchObject({ code: 'not_found' });
    await team.revokeInvite(s.id, s.owner, invite.id);
    await expect(team.accept(s.ids.bilal, invite.id)).rejects.toThrow(/was revoked/);

    const again = await team.invite(s.id, s.owner, s.handles.bilal, 'viewer');
    await team.accept(s.ids.bilal, again.id);
    await expect(team.accept(s.ids.bilal, again.id)).rejects.toThrow(/was accepted/);
  });

  it('can be declined, and lapses after its week', async () => {
    const s = await shop();
    const a = await team.invite(s.id, s.owner, s.handles.bilal, 'viewer');
    await team.decline(s.ids.bilal, a.id);
    const b = await team.invite(s.id, s.owner, s.handles.sara, 'viewer');
    await db.db.execute(sql`UPDATE merchant.merchant_invites SET created_at = now() - interval '9 days', expires_at = now() - interval '1 day' WHERE id = ${b.id}`);
    expect(await team.expireInvites()).toBeGreaterThanOrEqual(1);
    const [row] = await db.db.select().from(merchantInvites).where(eq(merchantInvites.id, b.id));
    expect(row.status).toBe('expired');
    expect(await team.pendingInvites(s.id, s.owner)).toEqual([]);
  });
});

describe('roles and removal', () => {
  it('changes a role, and drops alert choices the new role cannot have', async () => {
    const s = await shop();
    const bilal = await join(s.id, s.owner, s.handles.bilal, 'finance');
    await team.setPrefs(s.id, bilal, [{ key: 'settlement.completed', enabled: false }]);
    await team.changeRole(s.id, s.owner, bilal, 'cashier');
    const rows = await db.db.select().from(merchantMembers).where(and(eq(merchantMembers.merchantId, s.id), eq(merchantMembers.userId, bilal)));
    expect(rows[0].role).toBe('cashier');
    expect((await team.prefs(s.id, bilal)).map((p) => p.key)).not.toContain('settlement.completed');
  });

  it('refuses changing your own role, touching the owner, and an admin demoting an admin', async () => {
    const s = await shop();
    const a1 = await join(s.id, s.owner, s.handles.bilal, 'admin');
    const a2 = await join(s.id, s.owner, s.handles.sara, 'admin');
    await expect(team.changeRole(s.id, a1, a1, 'viewer')).rejects.toThrow(/own role/);
    await expect(team.changeRole(s.id, a1, a2, 'viewer')).rejects.toThrow(/Only the owner/);
    await expect(team.remove(s.id, a1, s.owner)).rejects.toThrow(/owner cannot be removed/);
    await expect(team.remove(s.id, s.owner, s.owner)).rejects.toThrow(/cannot leave/);
  });

  it('lets a teammate leave, and an admin remove someone below them', async () => {
    const s = await shop();
    const admin = await join(s.id, s.owner, s.handles.bilal, 'admin');
    const support = await join(s.id, s.owner, s.handles.sara, 'support');
    const viewer = await join(s.id, s.owner, s.handles.omar, 'viewer');
    await team.remove(s.id, admin, support);
    await team.remove(s.id, viewer, viewer);
    expect((await team.members(s.id, s.owner)).map((m) => m.role)).toEqual(['owner', 'admin']);
    // Gone means gone: a removed teammate sees the same 404 as a stranger.
    await expect(team.members(s.id, support)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('alert preferences', () => {
  it('stores overrides per person, and refuses an alert the role cannot see', async () => {
    const s = await shop();
    const cashier = await join(s.id, s.owner, s.handles.bilal, 'cashier');
    await expect(team.setPrefs(s.id, cashier, [{ key: 'settlement.completed', enabled: true }])).rejects.toThrow(/cannot receive/);
    await expect(team.setPrefs(s.id, cashier, [{ key: 'no.such.alert', enabled: true }])).rejects.toThrow(/Unknown alert/);

    const grid = await team.setPrefs(s.id, s.owner, [{ key: 'payment.succeeded', enabled: false }]);
    expect(grid.find((p) => p.key === 'payment.succeeded')).toMatchObject({ enabled: false, default: true });
    // Another person's grid is untouched.
    const admin = await join(s.id, s.owner, s.handles.sara, 'admin');
    expect((await team.prefs(s.id, admin)).find((p) => p.key === 'kyb.updated')?.enabled).toBe(true);
  });
});

describe('the audit trail', () => {
  it('pages newest first, names the people, and never repeats or skips a row', async () => {
    const s = await shop();
    for (const h of [s.handles.bilal, s.handles.sara, s.handles.omar]) await join(s.id, s.owner, h, 'viewer');
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await team.auditTrail(s.id, s.owner, cursor, '2');
      seen.push(...page.data.map((r) => r.id));
      cursor = page.meta.nextCursor ?? undefined;
    } while (cursor);
    const all = await team.auditTrail(s.id, s.owner, undefined, '100');
    expect(seen).toEqual(all.data.map((r) => r.id));
    expect(new Set(seen).size).toBe(seen.length);
    expect(all.data.at(-1)!.action).toBe('merchant.created');
    expect(all.data.find((r) => r.action === 'team.invited')!.actor.name).toBe('Ayesha Khan');
  });

  it('is closed to roles without audit:read', async () => {
    const s = await shop();
    const dev = await join(s.id, s.owner, s.handles.bilal, 'developer');
    await expect(team.auditTrail(s.id, dev)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('the relay', () => {
  it('runs its own loop under the leader lock and refreshes its gauges', async () => {
    relay.onModuleInit();
    await (relay as unknown as { tick(): Promise<void> }).tick();
    relay.onModuleDestroy();
  });

  it('sends a KYB decision to each teammate whose role and choice want it', async () => {
    const s = await shop();
    const admin = await join(s.id, s.owner, s.handles.bilal, 'admin');
    const viewer = await join(s.id, s.owner, s.handles.sara, 'viewer');
    const optedOut = await join(s.id, s.owner, s.handles.omar, 'admin');
    await team.setPrefs(s.id, optedOut, [{ key: 'kyb.updated', enabled: false }]);

    const who = await relay.recipients(Topics.merchant.onboarded, { merchantId: s.id });
    const users = who.map((r) => ('userId' in r ? r.userId : null));
    expect(users.sort()).toEqual([s.owner, admin].sort());
    expect(who.every((r) => r.template === 'merchant.onboarded')).toBe(true);
    expect(users).not.toContain(viewer);
  });

  it('delivers an invitation to the invitee, and retries without losing it when the sink fails', async () => {
    const s = await shop();
    // Other suites' rows may be waiting too — more than one batch of them on a
    // database that has seen many runs. Drain to empty, so the injected failure
    // below lands on this invitation and not on somebody else's row.
    for (let i = 0; i < 50; i++) {
      const { published, failed } = await relay.drain();
      if (published + failed === 0) break;
    }
    const invite = await team.invite(s.id, s.owner, s.handles.bilal, 'support');

    notify.failNext.count = 1;
    await relay.drain();
    const [pending] = (await db.db.select().from(outbox).where(eq(outbox.topic, Topics.merchant.memberInvited))).filter(
      (r) => (r.payload as { payload: { inviteId: string } }).payload.inviteId === invite.id,
    );
    expect(pending.publishedAt).toBeNull();
    expect(pending.attempts).toBe(1);

    await relay.drain();
    const sent = notify.sent.filter((n) => n.vars.inviteId === invite.id);
    expect(sent).toEqual([
      expect.objectContaining({ userId: s.ids.bilal, templateKey: 'merchant.member_invited', vars: expect.objectContaining({ role: 'support' }) }),
    ]);
  });
});
