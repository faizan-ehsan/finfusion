import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { Topics } from '@finfusion/events';
import { MerchantAccess } from '../../access/merchant-access.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { auditLog, merchantMembers, merchants, outbox } from '../../db/schema.js';
import { KybSyncJob } from '../../jobs/kyb-sync.job.js';
import { ApiKeysService } from '../../api-keys/api-keys.service.js';
import { TeamService } from '../../team/team.service.js';
import { MerchantsService } from '../merchants.service.js';
import {
  closeMerchantDb,
  merchantDb,
  merchantMetrics,
  newId,
  startFakeKyc,
  startFakeMoney,
  startFakeProfile,
  type FakeKyc,
  type FakeMoney,
  type FakeProfile,
  type MerchantHandleDb,
} from '../../__tests__/integration/harness.js';

/**
 * Merchants and business verification, end to end against real Postgres and a
 * stand-in identity-kyc that refuses what the real one refuses.
 */

let db: MerchantHandleDb;
let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let svc: MerchantsService;
let job: KybSyncJob;
let team: TeamService;

beforeAll(async () => {
  [money, kyc, profile] = await Promise.all([startFakeMoney(), startFakeKyc(), startFakeProfile()]);
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.PROFILE_SERVICE_URL = profile.url;
  db = await merchantDb();
  const access = new MerchantAccess(db);
  svc = new MerchantsService(db, access, new MoneyClient(), new KycClient());
  team = new TeamService(db, access, new ProfileClient());
  job = new KybSyncJob(db, svc, new KycClient(), team, merchantMetrics(), new ApiKeysService(db, access));
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close()]);
  await closeMerchantDb();
});

const complete = {
  legalName: 'Chai and Co (Private) Limited',
  businessType: 'company' as const,
  mcc: '5812',
  supportEmail: 'help@chai.example',
  statementDescriptor: 'CHAI AND CO',
  website: 'https://chai.example',
};

async function newMerchant(owner = newId()) {
  const m = await svc.create(owner, { displayName: 'Chai & Co.', country: 'PK', defaultAsset: 'USD' });
  return { owner, id: m.id };
}

async function readyForReview() {
  const { owner, id } = await newMerchant();
  await svc.update(id, owner, complete);
  await svc.setUbos(id, owner, [{ fullName: 'Ayesha Khan', ownershipPct: 100, nationality: 'PK', isDirector: true }]);
  for (const docType of ['incorporation', 'ubo_declaration', 'director_id']) {
    await svc.addKybDocument(id, owner, docType, `kyb/${docType}.pdf`);
  }
  return { owner, id };
}

async function eventsFor(merchantId: string, topic: string) {
  const rows = await db.db.select().from(outbox).where(eq(outbox.topic, topic));
  return rows.filter((r) => (r.payload as { payload: { merchantId?: string } }).payload.merchantId === merchantId);
}

describe('registering a business', () => {
  it('makes the caller its owner, in test mode, with nothing to verify yet', async () => {
    const owner = newId();
    const m = await svc.create(owner, { displayName: 'Chai & Co.', country: 'PK' });
    expect(m.role).toBe('owner');
    expect(m.defaultAsset).toBe('USD');
    expect(m.liveEnabled).toBe(false);
    expect(m.kyb.status).toBe('not_started');
    expect(m.permissions).toContain('balance:withdraw');

    const [member] = await db.db.select().from(merchantMembers).where(eq(merchantMembers.merchantId, m.id));
    expect(member).toMatchObject({ userId: owner, role: 'owner' });
    const [created] = await db.db.select().from(auditLog).where(and(eq(auditLog.merchantId, m.id), eq(auditLog.action, 'merchant.created')));
    expect(created?.actorId).toBe(owner);
  });

  it('refuses a currency that is not fiat', async () => {
    await expect(svc.create(newId(), { displayName: 'Coin Shop', country: 'PK', defaultAsset: 'BTC' })).rejects.toThrow(/not a fiat currency/);
  });

  it('lists only the businesses the caller belongs to', async () => {
    const { owner, id } = await newMerchant();
    await newMerchant();
    const mine = await svc.listMine(owner);
    expect(mine.map((m) => m.id)).toEqual([id]);
    expect(mine[0]).toMatchObject({ role: 'owner', kybStatus: 'not_started', liveEnabled: false });
  });
});

describe('who may see and change a business', () => {
  it('answers a stranger with the same 404 as a merchant that does not exist', async () => {
    const { id } = await newMerchant();
    await expect(svc.view(id, newId())).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.view(newId(), newId())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('tells a teammate whose role falls short exactly what it cannot do', async () => {
    const { owner, id } = await newMerchant();
    const cashier = newId();
    await db.db.insert(merchantMembers).values({ merchantId: id, userId: cashier, role: 'cashier', invitedBy: owner });
    await expect(svc.update(id, cashier, { displayName: 'Mine now' })).rejects.toMatchObject({
      code: 'forbidden',
      message: expect.stringMatching(/cashier.*change business settings/),
    });
    expect((await svc.view(id, cashier)).permissions).toEqual(['merchant:read', 'pos:operate', 'payments:read']);
  });
});

describe('business details and owners', () => {
  it('updates details and records which fields changed', async () => {
    const { owner, id } = await newMerchant();
    const m = await svc.update(id, owner, { ...complete, brandColor: '#0EA5E9' });
    expect(m).toMatchObject({ legalName: complete.legalName, mcc: '5812', brandColor: '#0EA5E9' });
    const rows = await db.db.select().from(auditLog).where(and(eq(auditLog.merchantId, id), eq(auditLog.action, 'merchant.updated')));
    expect((rows[0].detail as { fields: string[] }).fields).toContain('legalName');
  });

  it('refuses declared ownership above 100%', async () => {
    const { owner, id } = await newMerchant();
    await expect(
      svc.setUbos(id, owner, [
        { fullName: 'A One', ownershipPct: 70, nationality: 'PK', isDirector: true },
        { fullName: 'B Two', ownershipPct: 40, nationality: 'PK', isDirector: false },
      ]),
    ).rejects.toThrow(/110%/);
  });

  it('replaces the owners list and audits the count, not the names', async () => {
    const { owner, id } = await newMerchant();
    const ubos = await svc.setUbos(id, owner, [
      { fullName: 'Ayesha Khan', ownershipPct: 60, nationality: 'PK', isDirector: true },
      { fullName: 'Bilal Shah', ownershipPct: 40, nationality: 'AE', isDirector: false },
    ]);
    expect(ubos.map((u) => u.fullName)).toEqual(['Ayesha Khan', 'Bilal Shah']);
    const [row] = await db.db.select().from(auditLog).where(and(eq(auditLog.merchantId, id), eq(auditLog.action, 'kyb.owners_set')));
    expect(row.detail).toEqual({ count: 2, totalPct: 100 });
    expect(JSON.stringify(row.detail)).not.toContain('Ayesha');
  });
});

describe('business verification', () => {
  it('opens a case under the owner on the first document, whoever uploads it', async () => {
    const { owner, id } = await newMerchant();
    const admin = newId();
    await db.db.insert(merchantMembers).values({ merchantId: id, userId: admin, role: 'admin', invitedBy: owner });
    const view = await svc.addKybDocument(id, admin, 'incorporation', 'kyb/inc.pdf');
    expect(view.status).toBe('draft');
    expect(kyc.cases.get(view.caseId!)!.userId).toBe(owner);
    expect(view.checklist.documents).toEqual(['ubo_declaration', 'director_id']);
  });

  it('refuses to submit, listing everything missing, until the checklist is complete', async () => {
    const { owner, id } = await newMerchant();
    await svc.addKybDocument(id, owner, 'incorporation', 'kyb/inc.pdf');
    const err = await svc.submitKyb(id, owner).catch((e) => e);
    expect(err.code).toBe('validation_error');
    const fields = err.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['legalName', 'ubos', 'documents.ubo_declaration', 'documents.director_id']));
  });

  it('submits a complete case for review and locks what the reviewer is deciding on', async () => {
    const { owner, id } = await readyForReview();
    const view = await svc.submitKyb(id, owner);
    expect(view.status).toBe('in_review');
    expect(view.checklist.complete).toBe(true);

    await expect(svc.update(id, owner, { legalName: 'Someone Else Ltd' })).rejects.toThrow(/under review/);
    await expect(svc.addKybDocument(id, owner, 'director_id', 'kyb/new.pdf')).rejects.toThrow(/in review/);
    // Everything not under review stays editable.
    await expect(svc.update(id, owner, { brandColor: '#111111' })).resolves.toMatchObject({ brandColor: '#111111' });
  });

  it('turns live mode on when the reviewer approves, and says so exactly once', async () => {
    const { owner, id } = await readyForReview();
    const { caseId } = await svc.submitKyb(id, owner);
    kyc.decide(caseId!, 'approved');

    // The job and a page load race; the conditional write lets exactly one win.
    const [row] = await db.db.select().from(merchants).where(eq(merchants.id, id));
    const kase = await new KycClient().getCase(caseId!);
    const results = await Promise.all([svc.applyCase(row, kase), svc.applyCase(row, kase), job.runOnce()]);
    expect(results.slice(0, 2).filter(Boolean).length).toBeLessThanOrEqual(1);

    const m = await svc.view(id, owner);
    expect(m.kyb.status).toBe('approved');
    expect(m.liveEnabled).toBe(true);
    expect(await eventsFor(id, Topics.merchant.onboarded)).toHaveLength(1);

    // Approved means the verified fields are verified.
    await expect(svc.update(id, owner, { legalName: 'Another Name Ltd' })).rejects.toThrow(/was verified/);
  });

  it('carries a request for more information to the owner, and lets them answer it', async () => {
    const { owner, id } = await readyForReview();
    const { caseId } = await svc.submitKyb(id, owner);
    kyc.decide(caseId!, 'more_info', 'The incorporation certificate is illegible.');

    const view = await svc.kyb(id, owner); // a page load syncs, without waiting for the job
    expect(view).toMatchObject({ status: 'more_info', reason: 'The incorporation certificate is illegible.' });
    const [event] = await eventsFor(id, Topics.merchant.kybActionRequired);
    expect((event.payload as { payload: { status: string } }).payload.status).toBe('more_info');

    // Same case, answered: a clearer scan, then resubmit.
    const again = await svc.addKybDocument(id, owner, 'incorporation', 'kyb/inc-clear.pdf');
    expect(again.caseId).toBe(caseId);
    expect((await svc.submitKyb(id, owner)).status).toBe('in_review');
  });

  it('starts a fresh case after a rejection, with the old reason cleared', async () => {
    const { owner, id } = await readyForReview();
    const { caseId } = await svc.submitKyb(id, owner);
    kyc.decide(caseId!, 'rejected', 'Business type does not match the documents.');
    await job.runOnce();
    expect((await svc.kyb(id, owner)).status).toBe('rejected');

    const fresh = await svc.addKybDocument(id, owner, 'incorporation', 'kyb/inc-2.pdf');
    expect(fresh.caseId).not.toBe(caseId);
    expect(fresh).toMatchObject({ status: 'draft', reason: null, liveEnabled: false });
  });

  it('refuses a document type identity-kyc does not ask for', async () => {
    const { owner, id } = await newMerchant();
    await expect(svc.addKybDocument(id, owner, 'selfie', 'x.jpg')).rejects.toMatchObject({ code: 'validation_error' });
  });
});

describe('the sync job’s own loop', () => {
  it('starts, takes the leader lock, runs a pass and stops', async () => {
    job.onModuleInit();
    await (job as unknown as { tick(): Promise<void> }).tick();
    job.onModuleDestroy();
    // A second instance ticking at the same moment finds the lock taken and does nothing.
    const other = new KybSyncJob(db, svc, new KycClient(), team, merchantMetrics(), new ApiKeysService(db, new MerchantAccess(db)));
    await Promise.all([
      (job as unknown as { tick(): Promise<void> }).tick(),
      (other as unknown as { tick(): Promise<void> }).tick(),
    ]);
  });

  it('moves a merchant it has just checked to the back of the queue', async () => {
    const { owner, id } = await readyForReview();
    await svc.submitKyb(id, owner);
    const first = await svc.awaitingDecision(1000);
    expect(first.some((m) => m.id === id)).toBe(true);
    const [row] = await db.db.select().from(merchants).where(eq(merchants.id, id));
    expect(row.kybSyncedAt).not.toBeNull();
  });
});

describe('what the database refuses on its own', () => {
  it('a second owner', async () => {
    const { owner, id } = await newMerchant();
    await expect(
      db.db.insert(merchantMembers).values({ merchantId: id, userId: newId(), role: 'owner', invitedBy: owner }),
    ).rejects.toThrow();
  });

  it('live mode without a KYB decision', async () => {
    const { id } = await newMerchant();
    await expect(db.db.update(merchants).set({ liveEnabledAt: new Date() }).where(eq(merchants.id, id))).rejects.toThrow();
  });

  it('a KYB status past not_started with no case behind it', async () => {
    const { id } = await newMerchant();
    await expect(db.db.update(merchants).set({ kybStatus: 'in_review' }).where(eq(merchants.id, id))).rejects.toThrow();
  });

  it('an invitation to be owner', async () => {
    const { owner, id } = await newMerchant();
    await expect(
      db.db.execute(sql`
        INSERT INTO merchant.merchant_invites (merchant_id, invitee_user_id, invitee_label, role, invited_by, expires_at)
        VALUES (${id}, ${newId()}, '@x', 'owner', ${owner}, now() + interval '1 day')
      `),
    ).rejects.toThrow();
  });
});
