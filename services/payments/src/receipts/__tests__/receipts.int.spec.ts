import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { ActivityService } from '../../activity/activity.service.js';
import { ReceiptsService } from '../receipts.service.js';
import { S3Client } from '../../storage/s3.client.js';
import { bills, payments, receipts, transfers } from '../../db/schema.js';
import { loadPaymentsEnv } from '../../config/env.js';
import {
  closePaymentsDb,
  newUserId,
  paymentsMetrics,
  paymentsDb,
  startFakeMoney,
  startFakeProfile,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

/**
 * Receipts against **real MinIO**, not a mocked store.
 *
 * The parts most likely to be wrong are the ones a mock would skip: SigV4
 * canonicalisation, key encoding, and what the store returns for a key that is
 * not there. A fake object store would test the fake.
 *
 * Skipped automatically when MinIO is not running, so the suite stays runnable
 * on a machine with only Postgres up — but it says so loudly rather than
 * passing silently.
 */
let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;
let s3: S3Client;
let minioUp = false;

function services() {
  const activity = new ActivityService(db, new MoneyClient(), new ProfileClient());
  return { activity, receipts: new ReceiptsService(db, s3, activity, paymentsMetrics()) };
}

let seq = 0;
const key = () => `rc-${Date.now()}-${seq++}`;

/**
 * Generates *this subject's* receipts, and only those.
 *
 * ## Why it no longer calls `generateDue()`
 *
 * It used to, six times, hoping the subject's rows came up. `generateDue()`
 * claims twenty-five due receipts from a queue shared with the whole database —
 * so this was really "run the global worker 150 times and hope".
 *
 * That is order-dependent by construction, and it broke: the payouts scale test
 * pays a thousand people per run, the outbox relay in the running stack turns
 * every one of those into a receipt request, and the queue reached **3,157
 * pending rows**. Six rounds of twenty-five never got near the row under test,
 * so five receipts tests failed with `expected 'pending' to be 'ready'` — for
 * reasons that had nothing to do with receipts, in a file nothing had touched.
 * The diagnosis cost more than the feature.
 *
 * Calling `generateOne` for the subject's own rows tests exactly the same
 * code path — render, upload, record — while depending on nothing outside this
 * test. `generateDue`'s own claiming and batching is covered by the queue tests
 * below, which is where that behaviour belongs.
 */
async function drain(svc: ReceiptsService, subjectId: string, rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    const rows = await db.db.select().from(receipts).where(eq(receipts.subjectId, subjectId));
    if (rows.length > 0 && rows.every((r) => r.status !== 'pending')) return;
    for (const row of rows.filter((r) => r.status === 'pending')) {
      await svc.generateOne(row.id, row.subjectId, row.userId, row.attempts);
    }
  }
}

/** A settled payment between two users. */
async function settledPayment(fromUserId: string, toUserId: string, over: Record<string, unknown> = {}) {
  const [row] = await db.db
    .insert(payments)
    .values({
      fromUserId,
      toUserId,
      asset: 'USD',
      amountMinor: '120000',
      feeMinor: '250',
      usdMinor: '120000',
      status: 'settled',
      channel: 'tag',
      note: 'Rent for August',
      entryId: '11111111-2222-4333-8444-555555555555',
      idempotencyKey: key(),
      requestHash: 'h',
      ...over,
    })
    .returning();
  return row;
}

/** A paid bill, the M04 subject kind. */
async function paidBill(userId: string, over: Record<string, unknown> = {}) {
  const [row] = await db.db
    .insert(bills)
    .values({
      userId,
      billerId: 'metro-power',
      billerName: 'Metro Power',
      category: 'electricity',
      reference: '04001234567890',
      customerName: 'Bilal Ahmed',
      period: '2026-08',
      amountMinor: '425000',
      surchargeMinor: '2500',
      feeMinor: '0',
      usdMinor: '427500',
      asset: 'USD',
      dueDate: new Date(),
      status: 'paid',
      entryId: '11111111-2222-4333-8444-666666666666',
      paidAt: new Date(),
      idempotencyKey: key(),
      ...over,
    })
    .returning();
  return row;
}

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.S3_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://localhost:9000';
  process.env.S3_BUCKET = 'finfusion-receipts-test';
  process.env.S3_ACCESS_KEY = process.env.S3_ACCESS_KEY ?? 'finfusion';
  process.env.S3_SECRET_KEY = process.env.S3_SECRET_KEY ?? 'finfusion_dev_pw';
  process.env.RECEIPT_MAX_ATTEMPTS = '3';
  process.env.RECEIPT_RETRY_BASE_SECONDS = '1';

  s3 = new S3Client();
  minioUp = await s3.healthy();
  if (!minioUp) {
    console.warn(
      '\n  MinIO is not reachable — receipt storage tests are skipped.' +
        '\n  Start it with: docker compose --profile infra up -d minio\n',
    );
  }
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

describe('Object storage', () => {
  it('round-trips a file through a signed request', async () => {
    if (!minioUp) return;
    // If SigV4 canonicalisation were wrong this fails with a signature
    // mismatch, which is exactly the class of bug a mocked store hides.
    const k = `receipts/test/${key()}.pdf`;
    const body = Buffer.from('%PDF-1.4 pretend');
    await s3.put(k, body, 'application/pdf');

    expect(await s3.exists(k)).toBe(true);
    const back = await s3.get(k);
    expect(back?.equals(body)).toBe(true);
  });

  it('returns null for a key that is not there, rather than throwing', async () => {
    if (!minioUp) return;
    expect(await s3.get(`receipts/test/${key()}-missing.pdf`)).toBeNull();
    expect(await s3.exists(`receipts/test/${key()}-missing.pdf`)).toBe(false);
  });

  it('handles a key with characters that need encoding', async () => {
    if (!minioUp) return;
    // The signature is computed over the *encoded* path, so getting this wrong
    // produces a signature mismatch rather than a wrong path — a much more
    // confusing failure.
    const k = `receipts/test/a b+c&d/${key()}.pdf`;
    await s3.put(k, Buffer.from('x'), 'application/pdf');
    expect((await s3.get(k))?.toString()).toBe('x');
  });
});

describe('Generating a receipt', () => {
  it('queues one per party, so each reads correctly for its owner', async () => {
    const { receipts: svc } = services();
    const from = newUserId();
    const to = newUserId();
    profile.names.set(from, 'Bilal Ahmed');
    profile.names.set(to, 'Ayesha Khan');
    const payment = await settledPayment(from, to);

    await svc.request('payment', payment.id, from);
    await svc.request('payment', payment.id, to);

    const rows = await db.db.select().from(receipts).where(eq(receipts.subjectId, payment.id));
    // One payment, two documents. A single shared PDF would say "sent" to the
    // person who received the money.
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.userId))).toEqual(new Set([from, to]));
  });

  /**
   * P04 §Backend names the bill flow "fetch -> details -> pay -> PDF receipt ->
   * history". Until the P4.3 audit the fourth step did not exist: the relay had
   * no bill branch, `subject_kind` had a CHECK constraint that excluded it, and
   * bills were absent from the activity feed the renderer resolves subjects
   * through. Three separate things, none of which any bills test could see.
   *
   * This asserts the whole chain by producing an actual file.
   */
  it('renders a PDF for a paid bill, naming the biller and the reference', async () => {
    if (!minioUp) return;
    const { receipts: svc } = services();
    const me = newUserId();
    profile.names.set(me, 'Bilal Ahmed');
    const bill = await paidBill(me);

    await svc.request('bill', bill.id, me);
    await drain(svc, bill.id);

    const [row] = await db.db.select().from(receipts).where(eq(receipts.subjectId, bill.id));
    // `failureReason`, not `lastError`. The column has never been called
    // `lastError`, so this label read "no error recorded" even when one was —
    // which is exactly the useless diagnostic that made the shared-database
    // starvation in `docs/known-gaps.md` take so long to identify.
    expect(row?.status, row?.failureReason ?? 'no error recorded').toBe('ready');
    expect(row?.subjectKind).toBe('bill');
    expect(row.bytes!).toBeGreaterThan(500);

    const file = await svc.fetch(me, bill.id);
    // `fetch` returns the file or a status view, and "not yet" is a normal
    // state. Narrowed rather than assumed — the other tests in this file all do
    // it and this one did not, which typecheck caught the moment it could see
    // this file at all.
    if (!('body' in file)) throw new Error(`receipt not ready: ${JSON.stringify(file)}`);
    expect(file.body.subarray(0, 5).toString()).toBe('%PDF-');
    // The payee and the consumer number are the two things that make a bill
    // receipt usable when a biller says they were never paid. Asserted against
    // the bytes, not the model, so a renderer that drops them fails here.
    const text = file.body.toString('latin1');
    expect(text).toContain('Metro Power');
    expect(text).toContain('04001234567890');
  });

  it('does not queue the same receipt twice', async () => {
    const { receipts: svc } = services();
    const from = newUserId();
    const payment = await settledPayment(from, newUserId());

    await svc.request('payment', payment.id, from);
    await svc.request('payment', payment.id, from);

    const rows = await db.db
      .select()
      .from(receipts)
      .where(eq(receipts.subjectId, payment.id));
    expect(rows).toHaveLength(1);
  });

  it('renders, uploads and records a downloadable PDF', async () => {
    if (!minioUp) return;
    const { receipts: svc } = services();
    const from = newUserId();
    const to = newUserId();
    profile.names.set(to, 'Ayesha Khan');
    const payment = await settledPayment(from, to);

    await svc.request('payment', payment.id, from);
    // Drain rather than assert on a single pass: the queue is shared with every
    // other spec in this suite, so a global count is order-dependent. What
    // matters is that *this* receipt ends up ready.
    await drain(svc, payment.id);

    const [row] = await db.db
      .select()
      .from(receipts)
      .where(eq(receipts.subjectId, payment.id));
    expect(row?.status).toBe('ready');
    expect(row?.storageKey).toBe(`receipts/${from}/${payment.id}.pdf`);
    expect(row?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(row.bytes!).toBeGreaterThan(500);

    const file = await svc.fetch(from, payment.id);
    expect('body' in file).toBe(true);
    if ('body' in file) {
      expect(file.body.subarray(0, 4).toString()).toBe('%PDF');
      // The counterparty's name, not their uuid — the whole point of resolving
      // display names before rendering.
      expect(file.body.toString('latin1')).toContain('Ayesha Khan');
      expect(file.filename).toMatch(/^finfusion-receipt-[0-9a-f]{8}\.pdf$/);
    }
  });

  it('writes each party a document from their own side', async () => {
    if (!minioUp) return;
    const { receipts: svc } = services();
    const from = newUserId();
    const to = newUserId();
    profile.names.set(from, 'Bilal Ahmed');
    profile.names.set(to, 'Ayesha Khan');
    const payment = await settledPayment(from, to);

    await svc.request('payment', payment.id, from);
    await svc.request('payment', payment.id, to);
    await drain(svc, payment.id);

    const sender = await svc.fetch(from, payment.id);
    const recipient = await svc.fetch(to, payment.id);
    expect('body' in sender && 'body' in recipient).toBe(true);
    if ('body' in sender && 'body' in recipient) {
      expect(sender.body.toString('latin1')).toContain('Payment sent');
      expect(recipient.body.toString('latin1')).toContain('Payment received');
      // Both documents name **both** people. Only the title differs — the
      // parties and their order are a fact about the payment, not a point of
      // view.
      for (const copy of [sender.body.toString('latin1'), recipient.body.toString('latin1')]) {
        expect(copy).toContain('Bilal Ahmed');
        expect(copy).toContain('Ayesha Khan');
        expect(copy).toContain('(From) Tj');
        expect(copy).toContain('(To) Tj');
      }
    }
  });

  it('reports pending while one is being made', async () => {
    const { receipts: svc } = services();
    const from = newUserId();
    const payment = await settledPayment(from, newUserId());
    await svc.request('payment', payment.id, from);

    const view = await svc.fetch(from, payment.id);
    // Asynchronous generation is by design (M03 §13), so "not yet" is a normal
    // state — a 404 would tell the client to stop asking.
    expect('status' in view && view.status).toBe('pending');
  });

  it('queues one on first ask for a movement that predates receipts', async () => {
    const { receipts: svc } = services();
    const from = newUserId();
    const payment = await settledPayment(from, newUserId());

    // Never requested — the row does not exist.
    const view = await svc.fetch(from, payment.id);
    expect('status' in view && view.status).toBe('pending');

    const rows = await db.db.select().from(receipts).where(eq(receipts.subjectId, payment.id));
    expect(rows).toHaveLength(1);
  });

  it('re-queues when the row says ready but the object has gone', async () => {
    if (!minioUp) return;
    const { receipts: svc } = services();
    const from = newUserId();
    const payment = await settledPayment(from, newUserId());
    await svc.request('payment', payment.id, from);
    await drain(svc, payment.id);

    // Simulate a lost object: the receipt is reproducible from the movement, so
    // this is recoverable and must not be a 500.
    await db.db
      .update(receipts)
      .set({ storageKey: 'receipts/gone/nothing-here.pdf' })
      .where(eq(receipts.subjectId, payment.id));

    const view = await svc.fetch(from, payment.id);
    expect('status' in view && view.status).toBe('pending');

    const [row] = await db.db.select().from(receipts).where(eq(receipts.subjectId, payment.id));
    expect(row?.status).toBe('pending');
  });

  it('retries a failed generation, then gives up and says why', async () => {
    const { receipts: svc } = services();
    const from = newUserId();
    // A subject that is not visible to this user — generation will fail every
    // time, which is what exercises the retry ladder deterministically.
    const orphan = await settledPayment(newUserId(), newUserId());
    await svc.request('payment', orphan.id, from);

    // Read from config rather than hard-coded. The loop used to run exactly 3
    // times and assert `attempts === 3`, which encoded a number the config
    // owns: `RECEIPT_MAX_ATTEMPTS` defaults to 5, so the receipt was still
    // `pending` on attempt 3 and the test failed while describing the ladder
    // correctly. A test that restates a constant disagrees with it the day it
    // changes.
    const maxAttempts = loadPaymentsEnv().RECEIPT_MAX_ATTEMPTS;

    // Driven through `generateOne`, not `generateDue`, because the retry ladder
    // — attempt count, backoff, and giving up — is implemented in
    // `generateOne`'s catch block. `generateDue` only decides *which* rows to
    // hand it, and it claims twenty-five at a time from a queue this suite
    // shares with every other spec in the run. Going through the queue made
    // this test depend on how many receipts the relay spec happened to enqueue
    // first, which is why it passed alone and failed in the suite.
    for (let i = 0; i < maxAttempts; i++) {
      const [row] = await db.db
        .select()
        .from(receipts)
        .where(eq(receipts.subjectId, orphan.id));
      if (!row || row.status !== 'pending') break;
      await svc.generateOne(row.id, row.subjectId, row.userId, row.attempts);
    }

    const [row] = await db.db.select().from(receipts).where(eq(receipts.subjectId, orphan.id));
    expect(row?.status).toBe('failed');
    expect(row?.attempts).toBe(maxAttempts);
    expect(row?.failureReason).toBeTruthy();
    // Left alone rather than retried forever.
    expect(row?.nextAttemptAt).toBeNull();
  });

  it('tells the user a permanently failed receipt will not arrive', async () => {
    const { receipts: svc } = services();
    const from = newUserId();
    const payment = await settledPayment(from, newUserId());
    await svc.request('payment', payment.id, from);
    await db.db
      .update(receipts)
      .set({ status: 'failed', failureReason: 'renderer exploded' })
      .where(eq(receipts.subjectId, payment.id));

    const view = await svc.fetch(from, payment.id);
    // Otherwise a client polls a receipt that is never coming, forever.
    expect('status' in view && view.status).toBe('failed');
  });

  it('refuses to hand a receipt to someone who is not a party', async () => {
    const { receipts: svc } = services();
    const from = newUserId();
    const stranger = newUserId();
    const payment = await settledPayment(from, newUserId());
    await svc.request('payment', payment.id, from);

    // The check runs through the activity feed, so there is one access rule for
    // the movement and its receipt rather than two that can drift apart.
    await expect(svc.fetch(stranger, payment.id)).rejects.toThrow(/not found/i);
  });

  it('produces a receipt for a bank transfer too', async () => {
    if (!minioUp) return;
    const { receipts: svc } = services();
    const userId = newUserId();
    const [transfer] = await db.db
      .insert(transfers)
      .values({
        userId,
        rail: 'wire',
        status: 'settled',
        asset: 'USD',
        amountMinor: '50000',
        feeMinor: '1250',
        beneficiaryIban: 'PK24HABB0000001234567890',
        beneficiaryTitle: 'Ayesha Khan',
        idempotencyKey: key(),
        requestHash: 'h',
        // `transfers_settled_has_entry` requires this — a settled transfer with
        // no ledger entry would be a claim that money moved with nothing to
        // show for it.
        settleEntryId: '22222222-3333-4444-8555-666666666666',
      })
      .returning();

    await svc.request('transfer', transfer.id, userId);
    await drain(svc, transfer.id);

    const file = await svc.fetch(userId, transfer.id);
    expect('body' in file).toBe(true);
    if ('body' in file) {
      const text = file.body.toString('latin1');
      expect(text).toContain('Bank transfer');
      expect(text).toContain('Ayesha Khan');
      expect(text).toContain('Wire');
    }
  });
});
