import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createDatabase, runMigrations } from '@finfusion/persistence';
import { schema, kycCases, kycDocuments, users } from '../db/schema.js';
import type { KycDb } from '../db/db.module.js';
import { KycService } from '../kyc/kyc.service.js';
import { KycJobs } from '../kyc/kyc.jobs.js';
import { PiiCipher, isSealed } from '../crypto/pii.js';
import { EventPublisher } from '../events/event.publisher.js';
import {
  LivenessSimAdapter,
  OcrSimAdapter,
  RiskSimAdapter,
  SanctionsGateway,
  SanctionsSimAdapter,
} from '../gateways/gateways.js';
import { KycController } from '../kyc/kyc.controller.js';
import { AdminKycController } from '../kyc/admin-kyc.controller.js';
import { TierInternalController } from '../kyc/tier-internal.controller.js';
import { KybInternalController } from '../kyc/kyb-internal.controller.js';
import { deploymentProblems, loadKycEnv } from '../config/env.js';

/**
 * M01 §10: "KYC submit → review → approve → event", "IDOR on kyc" — and, from
 * the Phase 0–7 audit, the reviewer rule, sealed PII and the SLA reminders.
 * The identity service had no tests at all before it.
 */
const here = dirname(fileURLToPath(import.meta.url));
const authMigrations = join(here, '..', '..', '..', 'auth', 'src', 'db', 'migrations');
const kycMigrations = join(here, '..', 'db', 'migrations');
const TEST_DATABASE = 'finfusion_kyc_test';

let handle: KycDb;
let events: EventPublisher;
let pii: PiiCipher;
const fetchMock = vi.fn();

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

/** A sanctions screen that hits on demand, for the review path. */
class FlaggingSanctions extends SanctionsGateway {
  hit = false;
  async screen() {
    return this.hit ? { hit: true, matchedList: 'TEST_LIST' } : { hit: false };
  }
}
const sanctions = new FlaggingSanctions();

function service(): KycService {
  return new KycService(handle, new OcrSimAdapter(), new LivenessSimAdapter(), sanctions, new RiskSimAdapter(), events, pii);
}

async function person(): Promise<string> {
  const id = randomUUID();
  await handle.client`INSERT INTO identity.users (id, email, status, tier) VALUES (${id}, ${`${id}@kyc.test`}, 'active', 'tier0')`;
  return id;
}

/** A storage key the OCR simulator reads cleanly (about 1 in 12 come back blurred). */
async function goodKey(ocr = new OcrSimAdapter(), prefix = 'doc', docType = 'cnic_or_passport'): Promise<string> {
  for (let i = 0; ; i++) if ((await ocr.extract(docType, `${prefix}-${i}`)).qualityOk) return `${prefix}-${i}`;
}
async function blurredKey(ocr = new OcrSimAdapter()): Promise<string> {
  for (let i = 0; ; i++) if (!(await ocr.extract('cnic_or_passport', `blur-${i}`)).qualityOk) return `blur-${i}`;
}
async function liveSelfie(): Promise<string> {
  const l = new LivenessSimAdapter();
  for (let i = 0; ; i++) if ((await l.check(`selfie-${i}`)).passed) return `selfie-${i}`;
}

beforeAll(async () => {
  handle = createDatabase(schema, { url: await testUrl(), schema: 'identity' });
  await runMigrations(handle.client, 'identity', authMigrations);
  await runMigrations(handle.client, 'identity', kycMigrations);
  events = new EventPublisher();
  pii = new PiiCipher();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockResolvedValue({ ok: true, status: 200 });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await handle.close();
});
afterEach(() => {
  sanctions.hit = false;
  delete process.env.PLATFORM_REVIEWER_IDS;
});

describe('a personal case, end to end', () => {
  it('drafts, takes a document (sealed at rest), runs liveness, and auto-approves Tier 1', async () => {
    const kyc = service();
    const uid = await person();
    const approved = vi.spyOn(events, 'kycApproved');
    const draft = await kyc.startCase(uid, 'tier1', 'personal');
    expect(draft.status).toBe('draft');
    expect((await kyc.startCase(uid, 'tier1', 'personal')).id).toBe(draft.id); // resumes

    await expect(kyc.submit(uid, draft.id)).rejects.toThrow(/missing: cnic_or_passport/);
    const added = await kyc.addDocument(uid, draft.id, 'cnic_or_passport', await goodKey());
    expect(added.extracted.fullName).toBe('FinFusion Demo User'); // the applicant sees it to confirm
    const [stored] = await handle.db.select().from(kycDocuments).where(eq(kycDocuments.caseId, draft.id));
    expect(isSealed(stored.extracted)).toBe(true);
    expect(JSON.stringify(stored.extracted)).not.toContain(added.extracted.documentNumber);
    expect(pii.open<{ documentNumber: string }>(stored.extracted)?.documentNumber).toBe(added.extracted.documentNumber);

    await expect(kyc.submit(uid, draft.id)).rejects.toThrow(/Liveness/);
    expect((await kyc.livenessCheck(uid, draft.id, await liveSelfie())).passed).toBe(true);
    const done = await kyc.submit(uid, draft.id);
    expect(done.status).toBe('approved');
    const [u] = await handle.db.select().from(users).where(eq(users.id, uid));
    expect(u.tier).toBe('tier1');
    expect(approved).toHaveBeenCalledWith(uid, 'tier1', draft.id);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/internal/funding/demo'))).toBe(true);
    // An approved case cannot be submitted again.
    await expect(kyc.submit(uid, draft.id)).rejects.toThrow(/Only a draft case/);
    await expect(kyc.addDocument(uid, draft.id, 'cnic_or_passport', 'late-key')).rejects.toThrow(/open case/);
  });

  it('refuses a blurred document until a clear one supersedes it', async () => {
    const kyc = service();
    const uid = await person();
    const c = await kyc.startCase(uid, 'tier1', 'personal');
    expect((await kyc.addDocument(uid, c.id, 'cnic_or_passport', await blurredKey())).qualityOk).toBe(false);
    await kyc.livenessCheck(uid, c.id, await liveSelfie());
    await expect(kyc.submit(uid, c.id)).rejects.toThrow(/quality/);
    await kyc.addDocument(uid, c.id, 'cnic_or_passport', await goodKey(undefined, 'clear'));
    expect((await kyc.submit(uid, c.id)).status).toBe('approved');
    expect((await kyc.caseView(c.id)).documents).toHaveLength(1);
  });

  it('shows a case only to its owner (IDOR, M01 §10)', async () => {
    const kyc = service();
    const a = await person();
    const b = await person();
    const c = await kyc.startCase(a, 'tier1', 'personal');
    await expect(kyc.ownCaseView(b, c.id)).rejects.toThrow(/not found/);
    const own = await kyc.ownCaseView(a, c.id);
    expect(own.id).toBe(c.id);
    expect(Array.isArray(own.extracted)).toBe(true); // what the scan read, for the review step
    await expect(kyc.addDocument(b, c.id, 'cnic_or_passport', 'x-key')).rejects.toThrow(/not found/);
    expect(await kyc.userCases(a)).toHaveLength(1);
  });
});

describe('review (admin #9, #10) — the reviewer rule', () => {
  async function tier2InReview(kyc: KycService) {
    const uid = await person();
    const c = await kyc.startCase(uid, 'tier2', 'personal');
    await kyc.addDocument(uid, c.id, 'cnic_or_passport', await goodKey(undefined, `t2a-${uid}`));
    await kyc.addDocument(uid, c.id, 'proof_of_address', await goodKey(undefined, `addr-${uid}`, 'proof_of_address'));
    await kyc.livenessCheck(uid, c.id, await liveSelfie());
    const submitted = await kyc.submit(uid, c.id);
    expect(submitted.status).toBe('in_review'); // Tier 2 always waits for a person
    return { uid, id: c.id };
  }

  it('nobody reviews their own case, and approval raises the tier', async () => {
    const kyc = service();
    const { uid, id } = await tier2InReview(kyc);
    await expect(kyc.reviewerDecide(uid, id, 'approve', 'mine')).rejects.toThrow(/your own/);
    const reviewer = await person();
    const view = await kyc.reviewerCaseView(reviewer, id);
    expect(view.extracted[0].fields).toMatchObject({ fullName: 'FinFusion Demo User' }); // opened for the reviewer
    expect((await kyc.reviewerDecide(reviewer, id, 'approve', 'documents match')).status).toBe('approved');
    const [u] = await handle.db.select().from(users).where(eq(users.id, uid));
    expect(u.tier).toBe('tier2');
    await expect(kyc.reviewerDecide(reviewer, id, 'reject', 'again')).rejects.toThrow(/only a case in review/);
    await expect(kyc.reviewerDecide(reviewer, randomUUID(), 'approve', 'x')).rejects.toThrow(/not found/);
    await expect(kyc.reviewerCaseView(reviewer, randomUUID())).rejects.toThrow(/not found/);
  });

  it('with PLATFORM_REVIEWER_IDS set, only those accounts may review', async () => {
    const allowed = await person();
    process.env.PLATFORM_REVIEWER_IDS = allowed;
    const kyc = service();
    const { id } = await tier2InReview(kyc);
    const outsider = await person();
    expect(() => kyc.assertReviewer(outsider)).toThrow(/Only a FinFusion reviewer/);
    await expect(kyc.reviewerDecide(outsider, id, 'approve', 'x')).rejects.toThrow(/Only a FinFusion reviewer/);
    expect((await kyc.reviewerDecide(allowed, id, 'reject', 'blurred address proof')).status).toBe('rejected');
  });

  it('asks for more information, which reopens the case for documents', async () => {
    const kyc = service();
    const rejected = vi.spyOn(events, 'kycRejected');
    const { uid, id } = await tier2InReview(kyc);
    const reviewer = await person();
    expect((await kyc.reviewerDecide(reviewer, id, 'more_info', 'address proof too old')).status).toBe('more_info');
    await kyc.addDocument(uid, id, 'proof_of_address', await goodKey(undefined, `addr-new-${uid}`, 'proof_of_address'));
    expect((await kyc.submit(uid, id)).status).toBe('in_review');
    await kyc.reviewerDecide(reviewer, id, 'reject', 'still old');
    expect(rejected).toHaveBeenCalled();
  });

  it('a sanctions hit stops the Tier 1 auto-approval and waits for a reviewer', async () => {
    const kyc = service();
    const uid = await person();
    const c = await kyc.startCase(uid, 'tier1', 'personal');
    await kyc.addDocument(uid, c.id, 'cnic_or_passport', await goodKey(undefined, `sx-${uid}`));
    await kyc.livenessCheck(uid, c.id, await liveSelfie());
    sanctions.hit = true;
    expect((await kyc.submit(uid, c.id)).status).toBe('in_review');
  });

  it('the queue waits oldest first, with its age and whether it is overdue', async () => {
    const kyc = service();
    const { id } = await tier2InReview(kyc);
    await handle.db.update(kycCases).set({ submittedAt: new Date(Date.now() - 30 * 3_600_000) }).where(eq(kycCases.id, id));
    const queue = await kyc.reviewQueue();
    const row = queue.find((r) => r.id === id)!;
    expect(row.overdue).toBe(true);
    expect(row.waitingHours).toBeGreaterThanOrEqual(30);
    expect(queue[0].submittedAt!.getTime()).toBeLessThanOrEqual(queue[queue.length - 1].submittedAt!.getTime());
  });

  it('a decision, once written, cannot be rewritten — the database refuses', async () => {
    await expect(handle.client`UPDATE identity.kyc_decisions SET reason = 'edited'`).rejects.toThrow(/append-only/);
  });
});

describe('the reminder job and the legacy seal', () => {
  it('tells each reviewer once about cases past the deadline', async () => {
    const reviewer = await person();
    process.env.PLATFORM_REVIEWER_IDS = reviewer;
    const kyc = service();
    const jobs = new KycJobs(handle, kyc);
    const uid = await person();
    const [c] = await handle.db
      .insert(kycCases)
      .values({ userId: uid, status: 'in_review', targetTier: 'tier2', submittedAt: new Date(Date.now() - 48 * 3_600_000) })
      .returning();
    fetchMock.mockClear();
    expect(await jobs.remindOverdue()).toBeGreaterThanOrEqual(1);
    const notices = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/notifications/send'));
    expect(notices).toHaveLength(1);
    expect(JSON.parse(notices[0][1].body)).toMatchObject({ userId: reviewer, templateKey: 'kyc.review_overdue' });
    expect(await jobs.remindOverdue()).toBe(0); // once per case
    const [after] = await handle.db.select().from(kycCases).where(eq(kycCases.id, c.id));
    expect(after.slaRemindedAt).not.toBeNull();
    // A notification service that is down does not break the job.
    await handle.db.insert(kycCases).values({ userId: uid, status: 'in_review', targetTier: 'tier2', submittedAt: new Date(Date.now() - 72 * 3_600_000) });
    fetchMock.mockRejectedValueOnce(new Error('down'));
    expect(await jobs.tick()).toBeGreaterThanOrEqual(1);
    jobs.onModuleInit(); // switched off in tests: no timer
    jobs.onModuleDestroy();
  });

  it('seals OCR fields stored before encryption, once', async () => {
    const kyc = service();
    const uid = await person();
    const [c] = await handle.db.insert(kycCases).values({ userId: uid }).returning();
    await handle.db.insert(kycDocuments).values({
      caseId: c.id,
      docType: 'cnic_or_passport',
      storageKey: 'legacy',
      extracted: { fullName: 'Old Plain', documentNumber: '4210112345678', dateOfBirth: '1990-01-01' },
    });
    expect(await kyc.sealLegacyExtracted(1)).toBeGreaterThanOrEqual(1);
    const [doc] = await handle.db.select().from(kycDocuments).where(eq(kycDocuments.caseId, c.id));
    expect(isSealed(doc.extracted)).toBe(true);
    expect(pii.open<{ fullName: string }>(doc.extracted)?.fullName).toBe('Old Plain');
    expect(await kyc.sealLegacyExtracted()).toBe(0);
    expect(pii.open(null)).toBeNull();
  });
});

describe('KYB for merchants (M06)', () => {
  it('opens one case per business, under its owner, without touching the owner’s tier', async () => {
    const kyc = service();
    const owner = await person();
    const merchant = randomUUID();
    const c = await kyc.merchantCase(owner, merchant, 'Chai & Co');
    expect((await kyc.merchantCase(owner, merchant, 'Chai and Co')).id).toBe(c.id);
    expect((await kyc.caseView(c.id)).subject).toEqual({ ref: merchant, name: 'Chai and Co' });
    await expect(kyc.merchantCase(await person(), merchant, 'Mine')).rejects.toThrow(/another account/);
    await expect(kyc.addMerchantDocument(owner, c.id, 'selfie', 'k-1')).rejects.toThrow(/docType must be one of/);
    for (const t of ['incorporation', 'ubo_declaration', 'director_id']) {
      await kyc.addMerchantDocument(owner, c.id, t, await goodKey(undefined, `${t}-${merchant}`, t));
    }
    expect((await kyc.submitMerchantCase(owner, c.id)).status).toBe('in_review');
    await kyc.reviewerDecide(await person(), c.id, 'approve', 'ok');
    const [u] = await handle.db.select().from(users).where(eq(users.id, owner));
    expect(u.tier).toBe('tier0');
    const personal = await kyc.startCase(owner, 'tier1', 'personal');
    await expect(kyc.addMerchantDocument(owner, personal.id, 'incorporation', 'k')).rejects.toThrow(/Not a merchant case/);
    await expect(kyc.submitMerchantCase(owner, personal.id)).rejects.toThrow(/Not a merchant case/);
  });
});

describe('controllers and configuration', () => {
  const user = (sub: string) => ({ sub, sid: 's', tier: 'tier0', roles: ['user'] }) as never;
  const KEY = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';

  it('wires the user, admin and internal routes to the service', async () => {
    const kyc = service();
    const uid = await person();
    const ctl = new KycController(kyc);
    expect(ctl.tiers().data.map((t) => t.tier)).toEqual(['tier0', 'tier1', 'tier2', 'business']);
    const c = await ctl.start(user(uid), { targetTier: 'tier1', type: 'personal' } as never);
    expect((await ctl.getCase(user(uid), c.id)).id).toBe(c.id);
    expect((await ctl.myCases(user(uid))).data).toHaveLength(1);
    await ctl.addDoc(user(uid), c.id, { docType: 'cnic_or_passport', storageKey: await goodKey(undefined, `ctl-${uid}`) });
    await ctl.liveness(user(uid), c.id, { selfieKey: await liveSelfie() });
    expect((await ctl.submit(user(uid), c.id)).status).toBe('approved');

    const admin = new AdminKycController(kyc);
    const reviewer = await person();
    expect(Array.isArray((await admin.queue(user(reviewer))).data)).toBe(true);
    const t2 = await kyc.startCase(uid, 'tier2', 'personal');
    await kyc.addDocument(uid, t2.id, 'cnic_or_passport', await goodKey(undefined, `ctl2-${uid}`));
    await kyc.addDocument(uid, t2.id, 'proof_of_address', await goodKey(undefined, `ctl2a-${uid}`, 'proof_of_address'));
    await kyc.livenessCheck(uid, t2.id, await liveSelfie());
    await kyc.submit(uid, t2.id);
    expect((await admin.getCase(user(reviewer), t2.id)).id).toBe(t2.id);
    expect((await admin.decide(user(reviewer), t2.id, { decision: 'approve', reason: 'ok' } as never)).status).toBe('approved');

    const tier = new TierInternalController(handle);
    await expect(tier.tier(uid, 'wrong')).rejects.toThrow(/internal key/);
    await expect(tier.tier('not-a-uuid', KEY)).rejects.toThrow(/uuid/);
    expect(await tier.tier(uid, KEY)).toEqual({ userId: uid, tier: 'tier2' });
    expect((await tier.tier(randomUUID(), KEY)).tier).toBe('tier0');

    const kyb = new KybInternalController(kyc);
    expect(() => kyb.open('bad', {})).toThrow(/internal key/);
    expect(() => kyb.open(KEY, { ownerUserId: 'x' })).toThrow(/uuid/);
    expect(() => kyb.open(KEY, { ownerUserId: uid, merchantId: randomUUID(), businessName: ' ' })).toThrow(/businessName/);
    const m = await kyb.open(KEY, { ownerUserId: uid, merchantId: randomUUID(), businessName: 'Pan Shop' });
    expect((await kyb.view(KEY, m.id)).id).toBe(m.id);
    expect(() => kyb.document(KEY, m.id, { ownerUserId: uid, docType: 'incorporation', storageKey: 'ab' })).toThrow(/storageKey/);
    await kyb.document(KEY, m.id, { ownerUserId: uid, docType: 'incorporation', storageKey: 'inc-1' });
    await expect(kyb.submit(KEY, m.id, { ownerUserId: uid })).rejects.toThrow(/missing/);
  });

  it('refuses to start a deployment on development defaults, and names each one', () => {
    const env = loadKycEnv();
    expect(deploymentProblems(env)).toEqual([]);
    const prod = { ...env, NODE_ENV: 'production' as const, INTERNAL_API_KEY: 'dev-internal-key', PLATFORM_REVIEWER_IDS: [], AUTO_APPROVE_TIER1: true };
    expect(deploymentProblems(prod).map((p) => p.split(' ')[0])).toEqual(['INTERNAL_API_KEY', 'PLATFORM_REVIEWER_IDS', 'AUTO_APPROVE_TIER1']);
    expect(deploymentProblems({ ...prod, INTERNAL_API_KEY: 'vault', PLATFORM_REVIEWER_IDS: ['r'], AUTO_APPROVE_TIER1: false })).toEqual([]);
  });

  it('the simulated providers are deterministic', async () => {
    const ocr = new OcrSimAdapter();
    expect(await ocr.extract('passport', 'k')).toEqual(await ocr.extract('passport', 'k'));
    expect((await ocr.extract('passport', 'k')).documentNumber).toMatch(/^P\d{8}$/);
    expect(await new SanctionsSimAdapter().screen('Sanctioned Test', '1')).toEqual({ hit: true, matchedList: 'DEMO_OFAC_SDN' });
    expect(await new RiskSimAdapter().score({ sanctionsHit: true, targetTier: 'business' })).toBe(95);
    expect(await new RiskSimAdapter().score({ sanctionsHit: false, targetTier: 'tier2' })).toBe(15);
  });
});
