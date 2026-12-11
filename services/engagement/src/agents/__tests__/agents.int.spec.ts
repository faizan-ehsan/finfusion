import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { AgentsService } from '../agents.service.js';
import { MoneyClient } from '../../clients/money.client.js';
import { KycClient } from '../../clients/kyc.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { S3Client } from '../../storage/s3.client.js';
import { EngagementOutboxRelay } from '../../events/outbox.relay.js';
import { agentTransactions, agents, outbox } from '../../db/schema.js';
import { randomDigits } from '../../crypto/secrets.js';
import {
  balanceOf,
  closeEngagementDb,
  engagementDb,
  engagementMetrics,
  fund,
  newId,
  startFakeKyc,
  startFakeMoney,
  startFakeNotify,
  startFakeProfile,
  startFakeS3,
  type EngagementHandleDb,
  type FakeKyc,
  type FakeMoney,
  type FakeNotify,
  type FakeProfile,
  type FakeS3,
} from '../../__tests__/integration/harness.js';

/**
 * The agent network against real Postgres and HTTP stand-ins for the services
 * it calls (P7.1): applying, the reviewer, the super-agent's network, and the
 * two float movements S33 and S34 — including an outage between the request
 * and the ledger, which must end posted exactly once.
 */

let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let notify: FakeNotify;
let s3: FakeS3;
let db: EngagementHandleDb;
let svc: AgentsService;
let relay: EngagementOutboxRelay;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const png = (name = 'cnic.png') => ({ originalname: name, mimetype: 'image/png', size: PNG.length, buffer: PNG });

beforeAll(async () => {
  [money, kyc, profile, notify, s3] = await Promise.all([startFakeMoney(), startFakeKyc(), startFakeProfile(), startFakeNotify(), startFakeS3()]);
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.PROFILE_SERVICE_URL = profile.url;
  process.env.NOTIFICATION_SERVICE_URL = notify.url;
  process.env.S3_ENDPOINT = s3.url;
  db = await engagementDb();
  svc = new AgentsService(db, new MoneyClient(), new KycClient(), new ProfileClient(), new S3Client(), engagementMetrics());
  relay = new EngagementOutboxRelay(db);
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), notify.close(), s3.close()]);
  await closeEngagementDb();
});

/** A DomainError's first detail issue, from a call that must refuse. */
async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}
const issue = (e: DomainError) => e.details?.[0]?.issue;

/** A verified person with a complete application, submitted. */
async function applicant(opts: { kind?: 'agent' | 'super_agent'; tier?: string } = {}) {
  const userId = newId();
  kyc.tiers.set(userId, opts.tier ?? 'tier1');
  await svc.saveApplication(userId, {
    businessName: 'Raza General Store',
    shopAddress: 'Shop 12, Main Bazaar, Model Town',
    city: 'Lahore',
    phone: '0300 1234567',
    requestedKind: opts.kind ?? 'agent',
  });
  for (const kind of ['cnic_front', 'cnic_back', 'shop_photo']) await svc.addDocument(userId, kind, png(`${kind}.png`));
  const view = await svc.submit(userId, opts.tier ?? 'tier1', true);
  return { userId, agentId: view.id };
}

/** An approved agent, with a reviewer who is someone else. */
async function approved(kind: 'agent' | 'super_agent' = 'agent') {
  const a = await applicant({ kind });
  await svc.decide(newId(), a.agentId, { decision: 'approve', kind });
  return a;
}

const floatOf = (agentId: string) => balanceOf(money, `LIABILITY:AGENT:${agentId}:PKR:FLOAT`);
const walletOf = (userId: string) => balanceOf(money, `LIABILITY:USER:${userId}:PKR:AVAILABLE`);

async function eventsFor(agentId: string, topic: string) {
  const rows = await db.db.select().from(outbox).where(eq(outbox.topic, topic)).orderBy(asc(outbox.createdAt));
  return rows
    .map((r) => (r.payload as { aggregateId: string; payload: Record<string, unknown> }))
    .filter((e) => e.aggregateId === agentId || e.payload.agentId === agentId || e.payload.subAgentId === agentId);
}

describe('applying', () => {
  it('starts a draft with an FA code and a normalised phone, and refuses a phone that is not Pakistani', async () => {
    const userId = newId();
    const view = await svc.saveApplication(userId, { businessName: 'Bilal Mobiles', phone: '+92 300-1234567' });
    expect(view.status).toBe('draft');
    expect(view.agentCode).toMatch(/^FA\d{6}$/);
    expect(view.qrPayload).toBe(`finfusion:agent:${view.agentCode}`);
    expect(view.phone).toBe('+923001234567');
    expect(view.balances).toBeNull();
    expect(issue(await refusal(svc.saveApplication(userId, { phone: '12345' })))).toBe('malformed');
  });

  it('takes a PNG, refuses bytes that are not what they claim, and keeps only the newest of each kind', async () => {
    const userId = newId();
    await svc.saveApplication(userId, { businessName: 'Paper Test' });
    const fake = { originalname: 'x.png', mimetype: 'image/png', size: 10, buffer: Buffer.from('not a png!') };
    expect(issue(await refusal(svc.addDocument(userId, 'cnic_front', fake)))).toBe('unsupported_type');
    expect(issue(await refusal(svc.addDocument(userId, 'passport', png())))).toBe('malformed');
    await svc.addDocument(userId, 'cnic_front', png('first.png'));
    const view = await svc.addDocument(userId, 'cnic_front', png('second.png'));
    expect(view.documents.filter((d) => d.kind === 'cnic_front').map((d) => d.fileName)).toEqual(['second.png']);
    const file = await svc.documentFile(view.id, view.documents[0].id);
    expect(file.body.equals(PNG)).toBe(true);
    expect(s3.unsigned).toBe(0);
  });

  it('will not submit without every detail, every paper, the agreement and a verified identity', async () => {
    const userId = newId();
    await svc.saveApplication(userId, { businessName: 'Half Done' });
    expect(issue(await refusal(svc.submit(userId, 'tier1', false)))).toBe('required');
    kyc.tiers.set(userId, 'tier1');
    const missing = await refusal(svc.submit(userId, 'tier1', true));
    expect(missing.details?.map((d) => d.field)).toEqual(['shopAddress', 'city', 'phone', 'cnic_front', 'cnic_back', 'shop_photo']);

    const unverified = newId();
    kyc.tiers.set(unverified, 'tier0');
    await svc.saveApplication(unverified, { businessName: 'No KYC', shopAddress: 'Street 1, Block A', city: 'Karachi', phone: '03001234567' });
    expect(issue(await refusal(svc.submit(unverified, 'tier0', true)))).toBe('kyc_required');
  });

  it('submits a complete application, which then cannot be edited', async () => {
    const a = await applicant();
    const [row] = await db.db.select().from(agents).where(eq(agents.id, a.agentId));
    expect(row.status).toBe('pending');
    expect(row.agreementAcceptedAt).not.toBeNull();
    expect(issue(await refusal(svc.saveApplication(a.userId, { city: 'Multan' })))).toBe('agent_pending');
  });
});

describe('the reviewer', () => {
  it('cannot review their own application; approves as the kind asked for; tells the applicant', async () => {
    const a = await applicant({ kind: 'super_agent' });
    expect(issue(await refusal(svc.decide(a.userId, a.agentId, { decision: 'approve' })))).toBe('own_application');
    const view = await svc.decide(newId(), a.agentId, { decision: 'approve' });
    expect(view.status).toBe('approved');
    expect(view.kind).toBe('super_agent');
    expect(view.balances).toEqual({ asset: 'PKR', float: '0.00', commission: '0.00', lowFloat: true });
    const [ev] = await eventsFor(a.agentId, Topics.agent.statusChanged);
    expect(ev.payload).toMatchObject({ change: 'approved', ownerUserId: a.userId, kind: 'super_agent' });
    expect(relay.recipients(Topics.agent.statusChanged, ev.payload)).toEqual([{ userId: a.userId, template: 'agent.approved' }]);
  });

  it('needs a note to reject; a rejected applicant may fix it and apply again', async () => {
    const a = await applicant();
    expect(issue(await refusal(svc.decide(newId(), a.agentId, { decision: 'reject' })))).toBe('required');
    await svc.decide(newId(), a.agentId, { decision: 'reject', note: 'The shop photo is unreadable.' });
    const again = await svc.addDocument(a.userId, 'shop_photo', png('clear.png'));
    expect(again.status).toBe('draft');
    expect((await svc.submit(a.userId, 'tier1', true)).status).toBe('pending');
  });

  it('suspends and reinstates; a suspended agent cannot move money', async () => {
    const a = await approved();
    expect(issue(await refusal(svc.setSuspended(newId(), a.agentId, true, undefined)))).toBe('required');
    await svc.setSuspended(newId(), a.agentId, true, 'Under investigation');
    expect(issue(await refusal(svc.topUp(a.userId, true, '100')))).toBe('agent_suspended');
    await svc.setSuspended(newId(), a.agentId, false, undefined);
    expect((await svc.activeAgentOf(a.userId)).status).toBe('approved');
  });
});

describe('a super-agent’s network', () => {
  it('invites by handle; the invitee applies; a reviewer approves them as an agent, never a super-agent', async () => {
    const boss = await approved('super_agent');
    await db.db.update(agents).set({ businessName: 'Lahore Cash Network' }).where(eq(agents.id, boss.agentId));
    const invitee = profile.add('@usman-p71', 'Usman Raza');
    kyc.tiers.set(invitee, 'tier1');
    const invited = await svc.invite(boss.userId, '@usman-p71');
    expect(invited).toMatchObject({ status: 'invited', invited: true, parent: { id: boss.agentId } });
    const [ev] = await eventsFor(invited.id, Topics.agent.statusChanged);
    expect(ev.payload).toMatchObject({ change: 'invited', ownerUserId: invitee, superAgentName: 'Lahore Cash Network' });

    expect(issue(await refusal(svc.invite(boss.userId, '@usman-p71')))).toBe('already_agent');

    await svc.saveApplication(invitee, { businessName: 'Usman Easyload', shopAddress: 'Kiosk 4, Liberty Market', city: 'Lahore', phone: '03211234567', requestedKind: 'super_agent' });
    for (const kind of ['cnic_front', 'cnic_back', 'shop_photo']) await svc.addDocument(invitee, kind, png());
    await svc.submit(invitee, 'tier1', true);
    // The super-agent cannot approve their own network.
    expect(issue(await refusal(svc.decide(boss.userId, invited.id, { decision: 'approve' })))).toBe('own_network');
    const sub = await svc.decide(newId(), invited.id, { decision: 'approve', kind: 'super_agent' });
    expect(sub.kind).toBe('agent');
    expect((await svc.network(boss.userId)).data.map((a) => a.id)).toEqual([invited.id]);
  });

  it('an agent who is not a super-agent has no network', async () => {
    const a = await approved('agent');
    expect(issue(await refusal(svc.network(a.userId)))).toBe('not_super_agent');
  });

  it('an invitation can be declined, and leaves nothing behind', async () => {
    const boss = await approved('super_agent');
    const invitee = profile.add('@decliner-p71', 'Sana Malik');
    const inv = await svc.invite(boss.userId, '@decliner-p71');
    await svc.declineInvitation(invitee);
    expect(await db.db.select().from(agents).where(eq(agents.id, inv.id))).toEqual([]);
  });
});

describe('float (S33, S34)', () => {
  it('a top-up needs a step-up and enough in the wallet; then the float holds it', async () => {
    const a = await approved();
    expect((await refusal(svc.topUp(a.userId, false, '1000'))).code).toBe('step_up_required');

    const refused = await refusal(svc.topUp(a.userId, true, '1000'));
    expect(issue(refused)).toBe('insufficient_funds');
    const [failed] = await db.db.select().from(agentTransactions).where(eq(agentTransactions.agentId, a.agentId));
    expect(failed).toMatchObject({ status: 'failed', failureCode: 'insufficient_funds' });

    fund(money, a.userId, 'PKR', 1_000_000_00n);
    const ok = await svc.topUp(a.userId, true, '100000');
    expect(ok).toMatchObject({ kind: 'float_topup', status: 'posted', direction: 'in', amount: '100000.00' });
    expect(floatOf(a.agentId)).toBe(10_000_000n);
    expect(walletOf(a.userId)).toBe(90_000_000n);
    const posted = money.received.find((r) => r.idempotencyKey === `agent-float-topup:${ok.id}`)!;
    expect(posted.type).toBe('agent_float_topup');
  });

  it('distributes down to a sub-agent and recalls back, and tells the sub-agent each time', async () => {
    const boss = await approved('super_agent');
    const subUser = profile.add(`@sub-${newId().slice(0, 8)}`, 'Sub Agent');
    kyc.tiers.set(subUser, 'tier1');
    const inv = await db.db
      .insert(agents)
      .values({ ownerUserId: subUser, agentCode: `FA${randomDigits(6)}`, parentAgentId: boss.agentId, invitedByUserId: boss.userId, status: 'approved', kind: 'agent', businessName: 'Sub Shop', shopAddress: 'Street 9, Gulberg', city: 'Lahore', phone: '+923001112223', agreementAcceptedAt: new Date(), submittedAt: new Date(), decidedAt: new Date() })
      .returning();
    const subId = inv[0].id;
    fund(money, boss.userId, 'PKR', 500_000_00n);
    await svc.topUp(boss.userId, true, '50000');

    const down = await svc.transferFloat(boss.userId, true, subId, { amount: '20000', direction: 'distribute' });
    expect(down).toMatchObject({ kind: 'float_distribute', direction: 'out', counterpartyAgentId: subId });
    expect(floatOf(subId)).toBe(2_000_000n);
    expect(floatOf(boss.agentId)).toBe(3_000_000n);

    // The same row, seen from the sub-agent: float came in.
    const subView = await svc.transactionsOf(subId, {});
    expect(subView.data[0]).toMatchObject({ kind: 'float_distribute', direction: 'in', counterpartyAgentId: boss.agentId });

    expect(issue(await refusal(svc.transferFloat(boss.userId, true, subId, { amount: '30000', direction: 'recall' })))).toBe('insufficient_funds');
    await svc.transferFloat(boss.userId, true, subId, { amount: '5000', direction: 'recall' });
    expect(floatOf(subId)).toBe(1_500_000n);

    const evs = await eventsFor(subId, Topics.agent.floatTransferred);
    expect(evs.map((e) => [e.payload.direction, e.payload.amount])).toEqual([
      ['distribute', '20000.00'],
      ['recall', '5000.00'],
    ]);
    expect(relay.recipients(Topics.agent.floatTransferred, evs[1].payload)).toEqual([{ userId: subUser, template: 'agent.float_recalled' }]);

    // Someone else's agent is not in this network.
    const stranger = await approved();
    expect((await refusal(svc.transferFloat(boss.userId, true, stranger.agentId, { amount: '1', direction: 'distribute' }))).code).toBe('not_found');
  });

  it('an outage between the request and the ledger ends posted exactly once', async () => {
    const a = await approved();
    fund(money, a.userId, 'PKR', 100_000_00n);

    // The ledger wrote the entry and the reply was lost.
    money.failNext.count = 1;
    money.failNext.status = 503;
    money.failNext.lostReply = true;
    await expect(svc.topUp(a.userId, true, '2500')).rejects.toThrow();
    money.failNext.lostReply = false;
    const [pending] = await db.db
      .select()
      .from(agentTransactions)
      .where(and(eq(agentTransactions.agentId, a.agentId), eq(agentTransactions.status, 'pending')));
    expect(pending).toBeTruthy();
    expect(floatOf(a.agentId)).toBe(250_000n);

    // Not yet stale: the job leaves it alone.
    await svc.reconcile(new Date(), (r) => svc.rebuildEntry(r));
    const [still] = await db.db.select().from(agentTransactions).where(eq(agentTransactions.id, pending.id));
    expect(still.status).toBe('pending');
    // Stale: re-posted with the same key; the ledger answers with the entry it already wrote.
    expect(await svc.reconcile(new Date(Date.now() + 31_000), (r) => svc.rebuildEntry(r))).toBeGreaterThanOrEqual(1);
    const [done] = await db.db.select().from(agentTransactions).where(eq(agentTransactions.id, pending.id));
    expect(done).toMatchObject({ status: 'posted' });
    expect(floatOf(a.agentId)).toBe(250_000n);
    expect(money.received.filter((r) => r.idempotencyKey === `agent-float-topup:${pending.id}`)).toHaveLength(2);
  });
});
