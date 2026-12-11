import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { buildEvent, Topics } from '@finfusion/events';
import { OutboxRelay } from '../outbox.relay.js';
import { OutboxInternalController } from '../outbox-internal.controller.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { ActivityService } from '../../activity/activity.service.js';
import { ReceiptsService } from '../../receipts/receipts.service.js';
import { SavingsService } from '../../savings/savings.service.js';
import { InsightsService } from '../../insights/insights.service.js';
import { S3Client } from '../../storage/s3.client.js';
import {
  outbox,
  payments,
  receipts,
  savingsPockets,
  transactionCategories,
  transfers,
} from '../../db/schema.js';
import {
  closePaymentsDb,
  metricsStub,
  newUserId,
  paymentsDb,
  paymentsMetrics,
  startFakeMoney,
  startFakeProfile,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

interface Delivery {
  userId: string;
  templateKey: string;
  vars: Record<string, string>;
}

interface FakeNotifier {
  url: string;
  received: Delivery[];
  /**
   * Mutate this in place (`failNext.count = 3`) — never reassign it. The server
   * closure holds this exact object, so replacing the reference would silently
   * stop injecting failures and quietly turn a failure test green.
   */
  failNext: { count: number; status: number };
  close: () => Promise<void>;
}

async function startFakeNotifier(): Promise<FakeNotifier> {
  const received: Delivery[] = [];
  const failNext = { count: 0, status: 503 };

  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/notifications/send')) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers['x-internal-key'] !== 'dev-internal-key') {
      res.writeHead(401).end('bad key');
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (failNext.count > 0) {
        failNext.count -= 1;
        res.writeHead(failNext.status).end('sink down');
        return;
      }
      received.push(JSON.parse(raw) as Delivery);
      res.writeHead(202, { 'content-type': 'application/json' }).end('{}');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    failNext,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

let db: PaymentsDb;
let notifier: FakeNotifier;
let profile: FakeProfile;
let money: FakeMoney;
let relay: OutboxRelay;

beforeAll(async () => {
  notifier = await startFakeNotifier();
  profile = await startFakeProfile();
  // Only for asset scale. Real rather than left unset, so a remittance
  // notification formats against the same catalogue the service uses instead of
  // silently taking the client's two-decimal fallback.
  money = await startFakeMoney();
  db = await paymentsDb();

  process.env.NOTIFICATION_SERVICE_URL = notifier.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';

  // A real ReceiptsService, not a stub: queueing is part of what the relay does
  // for every settled movement, and a stub would let a broken queue-on-settle
  // pass. Generation itself is exercised in the receipts suite.
  const activity = new ActivityService(db, new MoneyClient(), new ProfileClient());
  const receiptsSvc = new ReceiptsService(db, new S3Client(), activity, paymentsMetrics());

  // Seven arguments, and this line was wrong three times before anything could
  // see it.
  //
  // P4.6 added a `MoneyClient` (asset scale, for formatting a remittance
  // notification) and this call kept passing four. P4.8 added a
  // `SavingsService` — the round-up interceptor hangs off `pay.p2p.sent` — and
  // it kept passing five. Each time the missing dependency was simply
  // `undefined` at runtime and nothing failed, because a round-up that throws is
  // swallowed on purpose: a savings feature must never fail somebody's payment.
  //
  // P4.9 added an `InsightsService` for the same reason, and this time the
  // mistake lasted about ninety seconds: `tsconfig.typecheck.json` now covers
  // spec files, so `npm run typecheck` reported "Expected 7 arguments, but got
  // 6" before the suite was ever run. That is the entire argument for the gate.
  relay = new OutboxRelay(
    db,
    new ProfileClient(),
    metricsStub(),
    receiptsSvc,
    new MoneyClient(),
    new SavingsService(db, new MoneyClient(), paymentsMetrics()),
    new InsightsService(db, new MoneyClient(), activity),
  );
}, 60_000);

/**
 * Subject ids of receipts these tests cause the relay to queue.
 *
 * They have to be removed, and the reason is specific rather than tidiness.
 * `generateDue()` claims **25** pending receipts per pass, this suite shares one
 * database with every other spec, and a queued receipt here points at a subject
 * that no activity query will ever resolve. Left behind, they sit `pending`
 * forever and crowd the batch — which is exactly what happened: the receipts
 * suite started failing with `expected 'pending' to be 'ready'` and *no error
 * recorded*, because its own rows never made it into the worker's 25.
 *
 * The same hazard `docs/known-gaps.md` describes, and the second test in this
 * chunk to cause it. Cleaned up in `afterAll` rather than inline so a failing
 * assertion cannot skip it.
 */
const queuedReceiptSubjects: string[] = [];

afterAll(async () => {
  relay.onModuleDestroy();
  if (queuedReceiptSubjects.length) {
    // `inArray`, not a raw `= ANY(${array}::uuid[])`: postgres.js binds a JS
    // array in that position as a *record*, and Postgres answers "cannot cast
    // type record to uuid[]". Drizzle parameterises the list correctly.
    await db.db.delete(receipts).where(inArray(receipts.subjectId, queuedReceiptSubjects));
  }
  await notifier.close();
  await profile.close();
  await money.close();
  await closePaymentsDb();
});

beforeEach(async () => {
  notifier.received.length = 0;
  notifier.failNext.count = 0;
  notifier.failNext.status = 503;

  // The outbox is one shared table: the P2P suite leaves real events in it, and
  // a test that deliberately leaves a row unpublished hands that row to the
  // next test's drain. Parking everything still pending means each test below
  // observes only the rows it created — which is the difference between
  // asserting on the relay and asserting on execution order.
  await db.db
    .update(outbox)
    .set({ publishedAt: new Date(), lastError: 'parked by relay spec isolation' })
    .where(isNull(outbox.publishedAt));
});

/** Writes one settled-payment event to the outbox and returns its row id. */
async function enqueueP2pSent(over: Record<string, unknown> = {}): Promise<{
  rowId: string;
  from: string;
  to: string;
}> {
  const from = newUserId();
  const to = newUserId();
  profile.names.set(from, 'Bilal Ahmed');
  profile.names.set(to, 'Ayesha Khan');

  const paymentId = randomUUID();
  const [row] = await db.db
    .insert(outbox)
    .values({
      topic: Topics.pay.p2pSent,
      payload: buildEvent({
        type: Topics.pay.p2pSent,
        aggregateId: paymentId,
        traceId: randomUUID(),
        actor: from,
        payload: {
          paymentId,
          fromUserId: from,
          toUserId: to,
          asset: 'USD',
          amount: '25.00',
          fee: '0.00',
          channel: 'tag',
          entryId: randomUUID(),
          ...over,
        },
      }),
    })
    .returning();
  return { rowId: row.id, from, to };
}

describe('Payments outbox relay', () => {
  it('notifies both parties, each in their own words', async () => {
    const { rowId, from, to } = await enqueueP2pSent();
    await relay.drainOnce();

    const mine = notifier.received.filter((d) => d.userId === from || d.userId === to);
    expect(mine).toHaveLength(2);

    const sent = mine.find((d) => d.userId === from);
    const received = mine.find((d) => d.userId === to);

    // The sender is told who they paid; the recipient is told who paid them.
    // One shared "money moved" message would read as nonsense to one of them.
    expect(sent?.templateKey).toBe('pay.p2p.sent');
    expect(sent?.vars.counterparty).toBe('Ayesha Khan');
    expect(received?.templateKey).toBe('pay.p2p.received');
    expect(received?.vars.counterparty).toBe('Bilal Ahmed');
    expect(received?.vars.amount).toBe('25.00');

    const [row] = await db.db.select().from(outbox).where(eq(outbox.id, rowId));
    expect(row?.publishedAt).not.toBeNull();
  });

  it('quotes the note when there is one and says nothing when there is not', async () => {
    const withNote = await enqueueP2pSent({ note: 'Lunch' });
    await relay.drainOnce();
    const noted = notifier.received.find((d) => d.userId === withNote.from);
    expect(noted?.vars.noteSuffix).toBe(' "Lunch"');

    notifier.received.length = 0;
    const withoutNote = await enqueueP2pSent();
    await relay.drainOnce();
    const plain = notifier.received.find((d) => d.userId === withoutNote.from);
    expect(plain?.vars.noteSuffix).toBe('');
  });

  it('falls back to generic wording rather than dropping the notification', async () => {
    // Names the profile service has never heard of.
    const paymentId = randomUUID();
    const from = newUserId();
    const to = newUserId();
    await db.db.insert(outbox).values({
      topic: Topics.pay.p2pSent,
      payload: buildEvent({
        type: Topics.pay.p2pSent,
        aggregateId: paymentId,
        traceId: randomUUID(),
        actor: from,
        payload: {
          paymentId,
          fromUserId: from,
          toUserId: to,
          asset: 'USD',
          amount: '1.00',
          fee: '0.00',
          channel: 'tag',
          entryId: randomUUID(),
        },
      }),
    });

    await relay.drainOnce();
    const mine = notifier.received.filter((d) => d.userId === from || d.userId === to);
    expect(mine).toHaveLength(2);
    // Knowing money arrived matters more than knowing whose name to print.
    expect(mine.every((d) => d.vars.counterparty === 'a FinFusion user')).toBe(true);
  });

  it('leaves a row unpublished and counts the attempt when the sink is down', async () => {
    const { rowId } = await enqueueP2pSent();
    notifier.failNext.count = 5;

    await relay.drainOnce();

    const [row] = await db.db.select().from(outbox).where(eq(outbox.id, rowId));
    expect(row?.publishedAt).toBeNull();
    expect(row?.attempts).toBe(1);
    expect(row?.lastError).toMatch(/503/);
  });

  it('tells each participant what they owe, not what the bill was', async () => {
    const requester = newUserId();
    const [a, b] = [newUserId(), newUserId()];
    profile.names.set(requester, 'Ayesha Khan');
    const requestId = randomUUID();

    await db.db.insert(outbox).values({
      topic: Topics.pay.requestCreated,
      payload: buildEvent({
        type: Topics.pay.requestCreated,
        aggregateId: requestId,
        traceId: randomUUID(),
        actor: requester,
        payload: {
          requestId,
          fromUserId: requester,
          toUserIds: [a, b],
          asset: 'USD',
          amount: '100.00',
          splitId: requestId,
          shares: [
            { payeeUserId: a, amount: '50.00' },
            { payeeUserId: b, amount: '50.00' },
          ],
          note: 'Dinner',
        },
      }),
    });

    await relay.drainOnce();

    const mine = notifier.received.filter((d) => d.userId === a || d.userId === b);
    expect(mine).toHaveLength(2);
    expect(mine.every((d) => d.templateKey === 'pay.request.created')).toBe(true);
    // "You owe 50.00" is actionable; "the bill was 100.00" is trivia.
    expect(mine.every((d) => d.vars.amount === '50.00')).toBe(true);
    expect(mine[0]?.vars.requester).toBe('Ayesha Khan');
    expect(mine[0]?.vars.noteSuffix).toBe(' "Dinner"');

    // The organiser is not told what they themselves just did.
    expect(notifier.received.some((d) => d.userId === requester)).toBe(false);
  });

  it('delivers a reminder to the one person being chased', async () => {
    const payee = newUserId();
    await db.db.insert(outbox).values({
      topic: Topics.pay.requestReminded,
      payload: buildEvent({
        type: Topics.pay.requestReminded,
        aggregateId: randomUUID(),
        traceId: randomUUID(),
        payload: {
          requestId: randomUUID(),
          itemId: randomUUID(),
          payeeUserId: payee,
          requesterName: 'Bilal Ahmed',
          asset: 'USD',
          amount: '15.00',
        },
      }),
    });

    await relay.drainOnce();

    // A reminder that reaches nobody is not a reminder — this is the check that
    // stops the topic being silently acked.
    const mine = notifier.received.filter((d) => d.userId === payee);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.templateKey).toBe('pay.request.reminded');
    expect(mine[0]?.vars).toMatchObject({ requester: 'Bilal Ahmed', amount: '15.00' });
  });

  it('tells the payee a guest paid their link, without repeating the stranger’s name', async () => {
    const payee = newUserId();
    await db.db.insert(outbox).values({
      topic: Topics.pay.linkPaid,
      payload: buildEvent({
        type: Topics.pay.linkPaid,
        aggregateId: randomUUID(),
        traceId: randomUUID(),
        actor: 'guest',
        payload: {
          linkId: randomUUID(),
          payeeUserId: payee,
          payerUserId: null,
          guest: true,
          asset: 'USD',
          amount: '25.00',
          entryId: randomUUID(),
        },
      }),
    });

    await relay.drainOnce();
    const mine = notifier.received.filter((d) => d.userId === payee);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.templateKey).toBe('pay.link.paid');
    expect(mine[0]?.vars.amount).toBe('25.00');
    // A guest's declared name is unverified, so the copy says "Someone" rather
    // than repeating a string a stranger typed as though it were a fact.
    expect(mine[0]?.vars.payer).toBe('Someone');
    expect(mine[0]?.vars.via).toContain('payment link');
  });

  it('names a signed-in payer, and does not notify them twice', async () => {
    const payee = newUserId();
    const payer = newUserId();
    profile.names.set(payer, 'Ayesha Khan');

    await db.db.insert(outbox).values({
      topic: Topics.pay.linkPaid,
      payload: buildEvent({
        type: Topics.pay.linkPaid,
        aggregateId: randomUUID(),
        traceId: randomUUID(),
        actor: payer,
        payload: {
          linkId: randomUUID(),
          payeeUserId: payee,
          payerUserId: payer,
          guest: false,
          asset: 'USD',
          amount: '40.00',
          entryId: randomUUID(),
        },
      }),
    });

    await relay.drainOnce();
    expect(notifier.received.filter((d) => d.userId === payee)).toHaveLength(1);
    expect(notifier.received.find((d) => d.userId === payee)?.vars.payer).toBe('Ayesha Khan');
    // The payer already got "you sent" from the P2P path that moved their
    // money; a second message about the same payment is the system talking to
    // itself.
    expect(notifier.received.filter((d) => d.userId === payer)).toHaveLength(0);
  });

  it('tells the sender their transfer is on its way', async () => {
    const me = newUserId();
    await db.db.insert(outbox).values({
      topic: Topics.transfer.bankInitiated,
      payload: buildEvent({
        type: Topics.transfer.bankInitiated,
        aggregateId: randomUUID(),
        traceId: randomUUID(),
        actor: me,
        payload: {
          transferId: randomUUID(),
          userId: me,
          rail: 'wire',
          asset: 'USD',
          amount: '500.00',
          fee: '5.00',
          beneficiaryIban: 'PK24HABB0000001234567890',
          beneficiaryTitle: 'Ayesha Khan',
          estimatedSettlementAt: new Date().toISOString(),
        },
      }),
    });

    await relay.drainOnce();
    const mine = notifier.received.filter((d) => d.userId === me);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.templateKey).toBe('transfer.bank.initiated');
    expect(mine[0]?.vars).toMatchObject({ amount: '500.00', beneficiary: 'Ayesha Khan' });
  });

  it('says the money came back when a transfer is returned', async () => {
    const me = newUserId();
    const [transfer] = await db.db
      .insert(transfers)
      .values({
        userId: me,
        rail: 'wire',
        status: 'returned',
        asset: 'USD',
        amountMinor: '50000',
        feeMinor: '500',
        beneficiaryIban: 'PK24HABB0000001234560000',
        beneficiaryTitle: 'Ayesha Khan',
        idempotencyKey: `relay-${randomUUID()}`,
        requestHash: 'h',
        returnEntryId: randomUUID(),
      })
      .returning();

    await db.db.insert(outbox).values({
      topic: Topics.transfer.bankStatusChanged,
      payload: buildEvent({
        type: Topics.transfer.bankStatusChanged,
        aggregateId: transfer.id,
        traceId: randomUUID(),
        actor: me,
        payload: {
          transferId: transfer.id,
          userId: me,
          from: 'processing',
          to: 'returned',
          reason: 'Returned by beneficiary bank',
          asset: 'USD',
          amount: '500.00',
        },
      }),
    });

    await relay.drainOnce();
    const mine = notifier.received.filter((d) => d.userId === me);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.templateKey).toBe('transfer.bank.returned');
    // The name is read back from the transfer — the catalogued event does not
    // carry it.
    expect(mine[0]?.vars.beneficiary).toBe('Ayesha Khan');
    expect(mine[0]?.vars.reason).toMatch(/Returned/);
  });

  it('stays quiet about a transfer merely moving to processing', async () => {
    const me = newUserId();
    await db.db.insert(outbox).values({
      topic: Topics.transfer.bankStatusChanged,
      payload: buildEvent({
        type: Topics.transfer.bankStatusChanged,
        aggregateId: randomUUID(),
        traceId: randomUUID(),
        actor: me,
        payload: {
          transferId: randomUUID(),
          userId: me,
          from: 'initiated',
          to: 'processing',
          reason: null,
        },
      }),
    });

    await relay.drainOnce();
    // "Your wire is processing" answers a question nobody asked.
    expect(notifier.received.filter((d) => d.userId === me)).toHaveLength(0);
  });

  it('tells the payer their standing order went out — and only the payer', async () => {
    const me = newUserId();
    await db.db.insert(outbox).values({
      topic: Topics.pay.scheduledExecuted,
      payload: buildEvent({
        type: Topics.pay.scheduledExecuted,
        aggregateId: randomUUID(),
        traceId: randomUUID(),
        actor: me,
        payload: {
          scheduleId: randomUUID(),
          userId: me,
          paymentId: randomUUID(),
          asset: 'USD',
          amount: '1200.00',
          occurrence: '2026-08-01T09:00:00.000Z',
          nextRunAt: '2026-09-01T09:00:00.000Z',
          name: 'Rent',
        },
      }),
    });

    await relay.drainOnce();
    const mine = notifier.received.filter((d) => d.userId === me);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.templateKey).toBe('pay.scheduled.executed');
    // "Rent went out" is worth reading; "a payment of 1200.00 was made" is not.
    expect(mine[0]?.vars).toMatchObject({ name: 'Rent', amount: '1200.00' });
    // The payee already heard about this from the P2P send underneath — the
    // schedule is the payer's arrangement, not a second event for the recipient.
    expect(notifier.received).toHaveLength(1);
  });

  it('tells the payer when a standing order did NOT go out', async () => {
    const me = newUserId();
    await db.db.insert(outbox).values({
      topic: Topics.pay.scheduledFailed,
      payload: buildEvent({
        type: Topics.pay.scheduledFailed,
        aggregateId: randomUUID(),
        traceId: randomUUID(),
        actor: me,
        payload: {
          scheduleId: randomUUID(),
          userId: me,
          occurrence: '2026-08-01T09:00:00.000Z',
          reason: 'Insufficient funds',
          paused: true,
          name: 'Rent',
        },
      }),
    });

    await relay.drainOnce();
    const mine = notifier.received.filter((d) => d.userId === me);
    // Every other notification in this service confirms something that
    // happened. This is the only one that reports an absence, and a rent
    // payment that quietly stopped is discovered by the landlord otherwise.
    expect(mine).toHaveLength(1);
    expect(mine[0]?.templateKey).toBe('pay.scheduled.failed');
    expect(mine[0]?.vars).toMatchObject({ name: 'Rent', reason: 'Insufficient funds' });
    expect(mine[0]?.vars.paused).toBe('paused');
  });

  it('queues a receipt for each party to a settled payment', async () => {
    const { from, to } = await enqueueP2pSent();
    await relay.drainOnce();

    const queued = await db.db.select().from(receipts);
    const mine = queued.filter((r) => r.userId === from || r.userId === to);
    // Two documents for one payment: it is "sent" to one of them and
    // "received" by the other, and a shared PDF would be wrong for one reader.
    expect(mine).toHaveLength(2);
    expect(mine.every((r) => r.subjectKind === 'payment')).toBe(true);
    expect(mine.every((r) => r.status === 'pending')).toBe(true);
  });

  it('does not queue a second receipt when a row is retried', async () => {
    // The relay retries whole rows, so queueing has to be idempotent or a
    // notification failure would mint duplicate documents.
    const { from } = await enqueueP2pSent();
    notifier.failNext.count = 1;
    await relay.drainOnce(); // notification fails, row stays unpublished
    notifier.failNext.count = 0;
    await relay.drainOnce(); // retried

    const mine = (await db.db.select().from(receipts)).filter((r) => r.userId === from);
    expect(mine).toHaveLength(1);
  });

  /**
   * Bills reached the relay with no case at all until the P4.3 audit.
   *
   * `deliver()` ends in `default: return`, which acks the row — so a paid bill
   * produced no notification and no receipt, silently, while every bills test
   * stayed green. P04 §Backend names the flow "fetch -> details -> pay -> PDF
   * receipt -> history"; two thirds of the last two steps were missing.
   */
  describe('bill paid', () => {
    async function enqueueBillPaid(over: Record<string, unknown> = {}) {
      const me = newUserId();
      profile.names.set(me, 'Bilal Ahmed');
      const billId = randomUUID();
      await db.db.insert(outbox).values({
        topic: Topics.bill.paid,
        payload: buildEvent({
          type: Topics.bill.paid,
          aggregateId: billId,
          traceId: randomUUID(),
          actor: me,
          payload: {
            billId,
            userId: me,
            billerId: 'metro-power',
            category: 'electricity',
            reference: '04001234567890',
            asset: 'USD',
            amount: '42.75',
            fee: '0.00',
            entryId: randomUUID(),
            autopayRuleId: null,
            ...over,
          },
        }),
      });
      return { me, billId };
    }

    it('tells the user, naming the bill in words they can read on a lock screen', async () => {
      const { me } = await enqueueBillPaid();
      await relay.drainOnce();

      const mine = notifier.received.filter((d) => d.userId === me);
      expect(mine).toHaveLength(1);
      expect(mine[0].templateKey).toBe('bill.paid');
      // The reference has to survive the trip: it is what a person quotes when
      // a biller later says they were never paid.
      expect(mine[0].vars.reference).toBe('04001234567890');
      expect(mine[0].vars.category).toBe('electricity');
    });

    it('queues exactly one receipt — the other party is a utility company', async () => {
      const { me, billId } = await enqueueBillPaid();
      await relay.drainOnce();

      const mine = (await db.db.select().from(receipts)).filter((r) => r.userId === me);
      expect(mine).toHaveLength(1);
      expect(mine[0].subjectKind).toBe('bill');
      expect(mine[0].subjectId).toBe(billId);
    });

    it('says nothing when a bill is merely looked up', async () => {
      // A notification about what you are doing right now is how a tray becomes
      // noise, and the message that matters later gets lost in it.
      const me = newUserId();
      const billId = randomUUID();
      await db.db.insert(outbox).values({
        topic: Topics.bill.fetched,
        payload: buildEvent({
          type: Topics.bill.fetched,
          aggregateId: billId,
          traceId: randomUUID(),
          actor: me,
          payload: {
            billId,
            userId: me,
            billerId: 'metro-power',
            category: 'electricity',
            reference: '04001234567890',
            asset: 'USD',
            amount: '42.75',
            surcharge: '0.00',
            dueDate: new Date().toISOString(),
            alreadyPaid: false,
          },
        }),
      });
      await relay.drainOnce();

      expect(notifier.received.filter((d) => d.userId === me)).toHaveLength(0);
      expect((await db.db.select().from(receipts)).filter((r) => r.userId === me)).toHaveLength(0);
    });
  });

  it('waits for a transfer to settle before promising a receipt', async () => {
    const me = newUserId();
    const transferId = randomUUID();
    // A receipt for a transfer still in flight would be a document asserting
    // something that has not happened yet.
    await db.db.insert(outbox).values({
      topic: Topics.transfer.bankStatusChanged,
      payload: buildEvent({
        type: Topics.transfer.bankStatusChanged,
        aggregateId: transferId,
        traceId: randomUUID(),
        actor: me,
        payload: { transferId, userId: me, from: 'initiated', to: 'processing', reason: null },
      }),
    });

    await relay.drainOnce();
    expect((await db.db.select().from(receipts)).filter((r) => r.userId === me)).toHaveLength(0);
  });

  it('acks a topic nothing subscribes to instead of jamming the queue behind it', async () => {
    const [row] = await db.db
      .insert(outbox)
      .values({
        // A money-service topic: payments neither emits nor consumes it, which
        // is exactly the "unknown topic" case the default branch exists for.
        topic: Topics.ledger.entryPosted,
        payload: buildEvent({
          type: Topics.ledger.entryPosted,
          aggregateId: randomUUID(),
          traceId: randomUUID(),
          payload: { nothing: 'subscribes here' },
        }),
      })
      .returning();

    await relay.drainOnce();

    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after?.publishedAt).not.toBeNull();
    expect(notifier.received).toHaveLength(0);
  });

  it('ignores an event with no parties rather than throwing', async () => {
    const [row] = await db.db
      .insert(outbox)
      .values({
        topic: Topics.pay.p2pSent,
        payload: buildEvent({
          type: Topics.pay.p2pSent,
          aggregateId: randomUUID(),
          traceId: randomUUID(),
          payload: { asset: 'USD', amount: '1.00' },
        }),
      })
      .returning();

    await relay.drainOnce();
    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after?.publishedAt).not.toBeNull();
  });

  it('never re-delivers a row it has already published', async () => {
    const { from } = await enqueueP2pSent();
    await relay.drainOnce();
    const firstPass = notifier.received.filter((d) => d.userId === from).length;
    expect(firstPass).toBe(1);

    notifier.received.length = 0;
    await relay.drainOnce();
    expect(notifier.received.filter((d) => d.userId === from)).toHaveLength(0);
  });

  it('stops retrying a row that has exhausted its attempts', async () => {
    const { rowId } = await enqueueP2pSent();
    await db.db.update(outbox).set({ attempts: 8 }).where(eq(outbox.id, rowId));

    await relay.drainOnce();

    // Left unpublished on purpose so it shows up in the dead-letter gauge
    // rather than disappearing or looping forever.
    const [row] = await db.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.id, rowId), isNull(outbox.publishedAt)));
    expect(row).toBeTruthy();
    expect(row?.attempts).toBe(8);
    expect(notifier.received).toHaveLength(0);
  });
});

/**
 * The M04 handlers — bills, top-ups, donations, vouchers.
 *
 * Also added in the P4.6 audit. Coverage showed `deliverBillReminder`,
 * `deliverAutopayFailed`, `deliverTopup`, `deliverDonation` and `deliverVoucher`
 * at **zero**: three chunks (P4.3, P4.4, P4.5) each added a relay handler and a
 * notification template, and each was verified through the live walk and never
 * through a test. The templates were checked (the key gate reads source), and
 * whether the relay picked the right one for a given event was not.
 *
 * These are short because the handlers are short. What they pin is the mapping —
 * which event becomes which template, with which variables — because that is the
 * part a refactor silently gets wrong and a passing suite would not notice.
 */
describe('M04 notification handlers', () => {
  /** One event on `topic`, for a fresh user, ready to drain. */
  async function enqueue(topic: string, payload: Record<string, unknown>): Promise<string> {
    const userId = newUserId();
    await db.db.insert(outbox).values({
      topic,
      payload: buildEvent({
        type: topic,
        aggregateId: randomUUID(),
        traceId: randomUUID(),
        actor: userId,
        payload: { userId, ...payload },
      }),
    });
    return userId;
  }

  const sentTo = (userId: string) => notifier.received.filter((d) => d.userId === userId);

  it('reminds about a bill that is still to come', async () => {
    const userId = await enqueue(Topics.bill.dueReminder, {
      billerName: 'Metro Power',
      reference: '04001234567890',
      asset: 'USD',
      amount: '42.50',
      daysUntilDue: 3,
      dueDate: '2026-09-01T00:00:00.000Z',
    });
    await relay.drainOnce();

    const [msg] = sentTo(userId);
    expect(msg?.templateKey).toBe('bill.due_reminder');
    expect(msg?.vars.billerName).toBe('Metro Power');
    expect(msg?.vars.days).toBe('3');
    // Trimmed to a date. A timestamp in a sentence about a due date is noise.
    expect(msg?.vars.dueDate).toBe('2026-09-01');
  });

  it('says "0 days" for a bill already late, rather than "-2"', async () => {
    // The clamp, asserted. "Due in -2 days" is the kind of line that makes a
    // person distrust every other number in the app.
    const userId = await enqueue(Topics.bill.dueReminder, {
      billerName: 'Metro Power',
      reference: '04001234567890',
      asset: 'USD',
      amount: '42.50',
      daysUntilDue: -2,
      dueDate: '2026-08-24T00:00:00.000Z',
    });
    await relay.drainOnce();
    expect(sentTo(userId)[0]?.vars.days).toBe('0');
  });

  it('turns an auto-pay failure code into advice a person can act on', async () => {
    const userId = await enqueue(Topics.bill.autopayFailed, {
      billerName: 'Metro Power',
      reason: 'over_cap',
      asset: 'USD',
      amount: '120.00',
      cap: '100.00',
      paused: false,
    });
    await relay.drainOnce();

    const [msg] = sentTo(userId);
    expect(msg?.templateKey).toBe('bill.autopay.failed');
    // The sentence names both numbers and what to do — not the enum value.
    expect(msg?.vars.reason).toContain('120.00');
    expect(msg?.vars.reason).toContain('100.00');
    expect(msg?.vars.reason).not.toContain('over_cap');
    expect(msg?.vars.pausedSuffix).toBe('');
  });

  it('says so when auto-pay has switched itself off', async () => {
    // "It did not pay this month" and "it will not pay again until you act" are
    // different situations, and the second must not be discoverable only by
    // opening the app and noticing a toggle has moved.
    const userId = await enqueue(Topics.bill.autopayFailed, {
      billerName: 'Metro Power',
      reason: 'attempts_exhausted',
      asset: 'USD',
      amount: '120.00',
      paused: true,
    });
    await relay.drainOnce();
    expect(sentTo(userId)[0]?.vars.pausedSuffix).toContain('paused');
  });

  it('falls back to a plain sentence for a reason it does not recognise', async () => {
    // A new failure code must not produce an empty message. The template
    // interpolates `{{reason}}`, so an unmapped code would render a sentence
    // with a hole in it.
    const userId = await enqueue(Topics.bill.autopayFailed, {
      billerName: 'Metro Power',
      reason: 'something_new',
      asset: 'USD',
      amount: '10.00',
    });
    await relay.drainOnce();
    expect(sentTo(userId)[0]?.vars.reason.length).toBeGreaterThan(10);
  });

  it('confirms a top-up by the number, and queues its receipt', async () => {
    // `topupId` is on the event a real producer sends, and it is what the relay
    // keys the receipt on. Omitting it — as the first draft of this test did —
    // left the receipt branch unexecuted while the notification assertion
    // passed, which is the narrower half of what this handler does.
    const topupId = randomUUID();
    queuedReceiptSubjects.push(topupId);
    const userId = await enqueue(Topics.topup.completed, {
      topupId,
      amount: '5.00',
      asset: 'USD',
      msisdn: '03001234567',
      operatorId: 'jazz',
    });
    await relay.drainOnce();

    const [msg] = sentTo(userId);
    expect(msg?.templateKey).toBe('topup.completed');
    // The payer is frequently not the person holding the phone.
    expect(msg?.vars.msisdn).toBe('03001234567');
    expect(msg?.vars.what).toBe('balance');

    const queued = await db.db
      .select()
      .from(receipts)
      .where(eq(receipts.subjectId, topupId));
    expect(queued, 'no receipt was queued for a completed top-up').toHaveLength(1);
    expect(queued[0]?.subjectKind).toBe('topup');
  });

  it('names the bundle when one was bought', async () => {
    const userId = await enqueue(Topics.topup.completed, {
      amount: '12.00',
      asset: 'USD',
      msisdn: '03001234567',
      bundleId: 'jazz-monthly-15gb',
    });
    await relay.drainOnce();
    expect(sentTo(userId)[0]?.vars.what).toBe('jazz-monthly-15gb');
  });

  it('thanks a donor by the cause name, and queues the receipt they will keep', async () => {
    const donationId = randomUUID();
    queuedReceiptSubjects.push(donationId);
    const userId = await enqueue(Topics.topup.donationMade, {
      donationId,
      amount: '20.00',
      asset: 'USD',
      causeId: 'edhi-foundation',
      causeName: 'Edhi Foundation',
    });
    await relay.drainOnce();

    const [msg] = sentTo(userId);
    expect(msg?.templateKey).toBe('topup.donation.made');
    expect(msg?.vars.cause).toBe('Edhi Foundation');

    // The one receipt in this subsystem with a life outside the app — donations
    // get filed, forwarded, and claimed against tax.
    const queued = await db.db
      .select()
      .from(receipts)
      .where(eq(receipts.subjectId, donationId));
    expect(queued, 'no receipt was queued for a donation').toHaveLength(1);
    expect(queued[0]?.subjectKind).toBe('donation');
  });

  it('tells a buyer their voucher is ready — and never puts the code in it', async () => {
    /*
     * The absence is the assertion.
     *
     * A notification is stored, pushed, and often mirrored to email. Putting a
     * bearer instrument in one would undo the entire reason only a hash of it is
     * in the database — so this checks not just that the message is right, but
     * that nothing resembling a code rides along in any variable.
     */
    const userId = await enqueue(Topics.topup.voucherIssued, {
      amount: '25.00',
      asset: 'USD',
      action: 'purchase',
      code: 'FF-SHOULD-NEVER-APPEAR',
      codePrefix: 'FF-1234',
    });
    await relay.drainOnce();

    const [msg] = sentTo(userId);
    expect(msg?.templateKey).toBe('voucher.purchased');
    const everything = JSON.stringify(msg?.vars ?? {});
    expect(everything).not.toContain('SHOULD-NEVER-APPEAR');
    expect(everything).not.toContain('FF-1234');
  });

  it('tells a redeemer money arrived, using the other half of the same handler', async () => {
    const userId = await enqueue(Topics.topup.voucherIssued, {
      amount: '25.00',
      asset: 'USD',
      action: 'redeem',
    });
    await relay.drainOnce();
    expect(sentTo(userId)[0]?.templateKey).toBe('voucher.redeemed');
  });

  it.each([
    [Topics.bill.dueReminder, 'bill.due_reminder'],
    [Topics.bill.autopayFailed, 'bill.autopay.failed'],
    [Topics.topup.completed, 'topup.completed'],
    [Topics.topup.donationMade, 'topup.donation.made'],
    [Topics.topup.voucherIssued, 'voucher.redeemed'],
  ])('never renders "undefined" into %s when a producer omits a field', async (topic, key) => {
    /*
     * Every handler is written as `String(p.x ?? 'something')`, and until now
     * only the `p.x is present` side of each of those was ever executed —
     * branch coverage on this file sat at 58%.
     *
     * The fallback side is the one that reaches a person on a bad day: a
     * producer that drops a field renders "Your Metro Power bill for undefined
     * is due", which is worse than either a correct message or no message. So
     * this sends the minimum a handler accepts — a user id and nothing else —
     * and asserts the result is still a sentence.
     */
    const userId = await enqueue(topic, {});
    await relay.drainOnce();

    const [msg] = sentTo(userId);
    expect(msg, `${topic} produced no notification at all`).toBeDefined();
    expect(msg.templateKey).toBe(key);
    const rendered = Object.values(msg.vars).join(' ');
    expect(rendered, `${topic} leaked a JS value into user-facing text`).not.toMatch(
      /undefined|null|NaN|\[object/,
    );
  });

  it('leaves a failed delivery visible as pending, which is what the gauge reports', async () => {
    /*
     * `refreshGauges` turns "the notification service is down" into a number on
     * a dashboard instead of a silence nobody notices. It ran on every tick and
     * was never once executed by a test.
     *
     * What is asserted is the *observable* the gauge reads — a row still
     * unpublished after a failed attempt — rather than the metric value itself.
     * The relay is constructed here with a throwaway registry, so reading the
     * counter would be reading this test's own scaffolding. The row is the fact;
     * the gauge is a view of it.
     *
     * No second drain: the retry is deliberately spaced, so an immediate one
     * would not pick the row up and asserting that it did would be asserting the
     * opposite of the backoff.
     */
    await enqueue(Topics.topup.completed, { amount: '5.00', asset: 'USD', msisdn: '03001234567' });

    notifier.failNext.count = 1;
    await relay.drainOnce();

    const pending = await db.db.select().from(outbox).where(isNull(outbox.publishedAt));
    expect(pending, 'a failed delivery vanished instead of staying queued').toHaveLength(1);
    expect(pending[0]?.attempts).toBe(1);
    expect(pending[0]?.lastError, 'nothing recorded why it failed').toBeTruthy();
  });

  it('acks an event with no user rather than retrying it forever', async () => {
    // Every handler starts with `if (!userId) return`. Without this, a malformed
    // producer would park a row that can never succeed at the head of the queue.
    const [row] = await db.db
      .insert(outbox)
      .values({
        topic: Topics.topup.completed,
        payload: buildEvent({
          type: Topics.topup.completed,
          aggregateId: randomUUID(),
          traceId: randomUUID(),
          actor: newUserId(),
          payload: { amount: '5.00', asset: 'USD', msisdn: '03001234567' },
        }),
      })
      .returning();

    await relay.drainOnce();
    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after?.publishedAt).toBeTruthy();
  });
});

/**
 * Remittance status events (P4.6).
 *
 * Added in the P4.6 audit, when running `vitest --coverage` for the first time
 * showed this file at 70% statements and 55% branches — under P04 §Testing's
 * ≥80%/70% — with **every line P4.6 added to the relay uncovered**. The service
 * suite asserted that a status change writes an outbox row; nothing asserted
 * that the relay then does anything with it. That is the same "a subsystem's
 * tests say nothing about whether it is plugged in" gap this phase keeps
 * finding, and the live walk was the only thing covering it.
 *
 * It also hid a broken constructor call — see the `beforeAll` above.
 */
describe('remittance status events', () => {
  /** A remittance row and a status event for it, in the shape the relay reads. */
  async function enqueueRemittance(
    to: 'delivered' | 'compliance_hold' | 'refunded' | 'failed' | 'funded' | 'processing',
    over: { reason?: string; recipientName?: string } = {},
  ): Promise<{ rowId: string; remittanceId: string; userId: string }> {
    const userId = newUserId();
    const quoteId = randomUUID();
    const remittanceId = randomUUID();
    // Registered unconditionally. Only `delivered` queues a receipt today, but
    // a future state that also did would otherwise start littering silently,
    // and deleting an id that has no receipt costs nothing.
    queuedReceiptSubjects.push(remittanceId);

    await db.db.execute(sql`
      INSERT INTO payments.remittance_quotes
        (id, user_id, corridor_id, send_asset, receive_asset, delivery,
         send_minor, fee_minor, receive_minor, mid_rate_minor, rate_minor,
         spread_bps, estimated_minutes, usd_minor, expires_at)
      VALUES (${quoteId}::uuid, ${userId}::uuid, 'US-PK', 'USD', 'PKR', 'cash_pickup',
              '10000', '415', '2740000', '27766', '27544', 80, 180, '10000',
              now() + interval '1 hour')
    `);

    // The terminal states carry the entry ids their CHECK constraints require —
    // writing a "delivered" row with no legs would be refused by the schema,
    // which is the schema doing its job and not what this test is about.
    const outId = to === 'delivered' ? randomUUID() : null;
    const inId = to === 'delivered' ? randomUUID() : null;
    const refundId = to === 'refunded' ? randomUUID() : null;

    await db.db.execute(sql`
      INSERT INTO payments.remittances
        (id, user_id, quote_id, corridor_id, send_asset, receive_asset, delivery,
         send_minor, fee_minor, receive_minor, rate_minor, usd_minor,
         recipient_name, recipient_detail, status,
         out_entry_id, in_entry_id, refund_entry_id,
         compliance_reason, failure_reason, idempotency_key)
      VALUES (${remittanceId}::uuid, ${userId}::uuid, ${quoteId}::uuid, 'US-PK',
              'USD', 'PKR', 'cash_pickup',
              '10000', '415', '2740000', '27544', '10000',
              ${over.recipientName ?? 'Fatima Noor'}, '+923001234567',
              ${to}::payments.remittance_status,
              ${outId}::uuid, ${inId}::uuid, ${refundId}::uuid,
              ${to === 'compliance_hold' ? (over.reason ?? 'Screening match') : null},
              ${to === 'refunded' || to === 'failed' ? (over.reason ?? 'Partner declined') : null},
              ${'relay-' + remittanceId})
    `);

    const [row] = await db.db
      .insert(outbox)
      .values({
        topic: Topics.remittance.statusChanged,
        payload: buildEvent({
          type: Topics.remittance.statusChanged,
          aggregateId: remittanceId,
          traceId: randomUUID(),
          actor: userId,
          payload: {
            remittanceId,
            userId,
            corridor: 'US-PK',
            from: 'processing',
            to,
            reason: over.reason ?? null,
          },
        }),
      })
      .returning();

    return { rowId: row.id, remittanceId, userId };
  }

  it('tells the sender when the money arrives, naming the recipient', async () => {
    const { userId } = await enqueueRemittance('delivered');
    await relay.drainOnce();

    const mine = notifier.received.filter((d) => d.userId === userId);
    expect(mine).toHaveLength(1);
    expect(mine[0].templateKey).toBe('remittance.delivered');
    // The recipient leads. "GB-PK transfer complete" is written for the system.
    expect(mine[0].vars.recipient).toBe('Fatima Noor');
    // What *arrived*, in the receive currency — 2,740,000 paisa at scale 2.
    expect(mine[0].vars.amount).toBe('27400.00');
    expect(mine[0].vars.asset).toBe('PKR');
  });

  it('says why a transfer is held, and that the money is safe', async () => {
    const { userId } = await enqueueRemittance('compliance_hold', {
      reason: 'Name matched a screening list',
    });
    await relay.drainOnce();

    const mine = notifier.received.filter((d) => d.userId === userId);
    expect(mine).toHaveLength(1);
    expect(mine[0].templateKey).toBe('remittance.held');
    expect(mine[0].vars.reason).toContain('screening');
  });

  it('reports a refund as the gross, fee included', async () => {
    /*
     * The number is the assertion. 100.00 sent with a 4.15 fee comes back as
     * 104.15 — a sender told "100.00 returned" would reasonably conclude they
     * had been charged 4.15 for a delivery that never happened, and would be
     * right to complain about a message that was technically true.
     */
    const { userId } = await enqueueRemittance('refunded', { reason: 'Partner declined' });
    await relay.drainOnce();

    const mine = notifier.received.filter((d) => d.userId === userId);
    expect(mine).toHaveLength(1);
    expect(mine[0].templateKey).toBe('remittance.refunded');
    expect(mine[0].vars.sent).toBe('104.15');
    expect(mine[0].vars.sentAsset).toBe('USD');
  });

  it('tells the sender when it could not be sent at all', async () => {
    const { userId } = await enqueueRemittance('failed', { reason: 'Not enough funds' });
    await relay.drainOnce();

    const mine = notifier.received.filter((d) => d.userId === userId);
    expect(mine[0].templateKey).toBe('remittance.failed');
  });

  it.each(['funded', 'processing'] as const)(
    'stays quiet on %s, because the sender is looking at the tracking screen',
    async (state) => {
      // The silent half of `REMITTANCE_TEMPLATES`, asserted rather than assumed.
      // Notifying somebody about something they are currently watching is how a
      // tray becomes noise people stop reading — the argument `bill.fetched`
      // lost, and it should not be re-litigated by accident.
      const { rowId, userId } = await enqueueRemittance(state);
      await relay.drainOnce();

      expect(notifier.received.filter((d) => d.userId === userId)).toHaveLength(0);
      // Acked, not retried: silence is the intended outcome, not a failure.
      const [row] = await db.db.select().from(outbox).where(eq(outbox.id, rowId));
      expect(row?.publishedAt).toBeTruthy();
    },
  );

  it('queues a receipt on delivery, and only on delivery', async () => {
    const delivered = await enqueueRemittance('delivered');
    const refunded = await enqueueRemittance('refunded');
    await relay.drainOnce();

    const rows = await db.db
      .select()
      .from(receipts)
      .where(eq(receipts.subjectKind, 'remittance'));
    const ids = rows.map((r) => r.subjectId);

    expect(ids).toContain(delivered.remittanceId);
    // A receipt for a refund would be a proof of payment for a payment that was
    // returned. The ledger's release entry is the record of that.
    expect(ids).not.toContain(refunded.remittanceId);
  });

  it('acks a status event for a remittance that no longer exists', async () => {
    // The relay reads the row to format the message. A deleted or not-yet-
    // visible remittance must not wedge the queue behind it — every later event
    // for every other user is stuck behind a row that will never succeed.
    const userId = newUserId();
    const orphanId = randomUUID();
    // Delivered, so the relay queues a receipt before it finds no row to format
    // from. That receipt is litter like any other — see `queuedReceiptSubjects`.
    queuedReceiptSubjects.push(orphanId);
    const [row] = await db.db
      .insert(outbox)
      .values({
        topic: Topics.remittance.statusChanged,
        payload: buildEvent({
          type: Topics.remittance.statusChanged,
          aggregateId: orphanId,
          traceId: randomUUID(),
          actor: userId,
          payload: {
            remittanceId: orphanId,
            userId,
            corridor: 'US-PK',
            from: 'processing',
            to: 'delivered',
            reason: null,
          },
        }),
      })
      .returning();

    await relay.drainOnce();

    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after?.publishedAt, 'a missing remittance wedged the queue').toBeTruthy();
    expect(notifier.received.filter((d) => d.userId === userId)).toHaveLength(0);
  });
});

/**
 * Payout batch events (P4.7).
 *
 * Added in the P4.7 audit, and the reason is uncomfortable: this is the *second*
 * chunk in a row to add a relay handler with no test for it. P4.6 found every
 * line it had added to this file uncovered; P4.7 then added
 * `deliverPayoutBatch` and did the same thing. The service suite asserts that
 * finishing a batch writes an outbox row, and nothing asserted the relay then
 * turned it into the one message the uploader actually receives.
 *
 * The batch-completion notification matters more than most. A payroll run takes
 * minutes, the person who uploaded it has closed the tab, and "8,950 of 9,000
 * sent" is the only way they learn about the fifty that did not.
 */
describe('payout batch events', () => {
  /** A batch row and an event for it, in the shape the relay reads. */
  async function enqueueBatch(
    topic: string,
    over: {
      status?: string;
      itemCount?: number;
      paidCount?: number;
      failedCount?: number;
    } = {},
  ): Promise<{ rowId: string; batchId: string; userId: string }> {
    const userId = newUserId();
    const batchId = randomUUID();

    await db.db.execute(sql`
      INSERT INTO payments.payout_batches
        (id, user_id, source, asset, status, item_count, paid_count, failed_count,
         total_minor, paid_minor, usd_minor, idempotency_key)
      VALUES (${batchId}::uuid, ${userId}::uuid, 'csv', 'USD',
              ${over.status ?? 'completed'}::payments.payout_batch_status,
              ${over.itemCount ?? 3}, ${over.paidCount ?? 2}, ${over.failedCount ?? 1},
              '3000', '2000', '3000', ${'relay-' + batchId})
    `);

    const payload =
      topic === Topics.payout.batchCompleted
        ? {
            batchId,
            userId,
            asset: 'USD',
            itemCount: over.itemCount ?? 3,
            paidCount: over.paidCount ?? 2,
            failedCount: over.failedCount ?? 1,
            skippedCount: 0,
            paidAmount: '20.00',
            requestedAmount: '30.00',
          }
        : {
            batchId,
            userId,
            itemCount: over.itemCount ?? 3,
            asset: 'USD',
            totalAmount: '30.00',
            source: 'csv',
          };

    const [row] = await db.db
      .insert(outbox)
      .values({
        topic,
        payload: buildEvent({
          type: topic,
          aggregateId: batchId,
          traceId: randomUUID(),
          actor: userId,
          payload,
        }),
      })
      .returning();

    return { rowId: row.id, batchId, userId };
  }

  it('reports a partial run by leading with what was paid', async () => {
    const { userId } = await enqueueBatch(Topics.payout.batchCompleted);
    await relay.drainOnce();

    const [msg] = notifier.received.filter((d) => d.userId === userId);
    expect(msg?.templateKey).toBe('payout.batch.completed');
    expect(msg?.vars.paid).toBe('2');
    expect(msg?.vars.total).toBe('3');
    // What actually left, not what was requested.
    expect(msg?.vars.amount).toBe('20.00');
    // And the part they have to act on.
    expect(msg?.vars.failedSuffix).toMatch(/1 could not be sent/);
  });

  it('says nothing about failures when there were none', async () => {
    /*
     * The suffix is empty rather than "and 0 failed", for the reason
     * `bill.autopay.failed` appends its pause notice conditionally: a clean run
     * should read as a clean sentence. A batch that always mentioned failures
     * would train people to skim past the times it mattered.
     */
    const { userId } = await enqueueBatch(Topics.payout.batchCompleted, {
      itemCount: 5,
      paidCount: 5,
      failedCount: 0,
    });
    await relay.drainOnce();

    const [msg] = notifier.received.filter((d) => d.userId === userId);
    expect(msg?.vars.failedSuffix).toBe('');
    expect(msg?.vars.paid).toBe('5');
  });

  it('tells the creator when a batch is waiting on somebody else', async () => {
    // The failure mode of dual approval is a payroll everybody assumes has run.
    const { userId } = await enqueueBatch(Topics.payout.batchCreated, {
      status: 'awaiting_approval',
    });
    await relay.drainOnce();

    const [msg] = notifier.received.filter((d) => d.userId === userId);
    expect(msg?.templateKey).toBe('payout.batch.awaiting_approval');
    expect(msg?.vars.total).toBe('3');
    expect(msg?.vars.amount).toBe('30.00');
  });

  it('stays quiet about a batch that queued straight away', async () => {
    /*
     * `payout.batch.created` fires for *every* batch, but only the ones actually
     * waiting on a second person are worth a message — the rest were created by
     * somebody looking at the screen that created them.
     *
     * This is the branch that reads the batch row rather than trusting the
     * event, and it is the reason the handler does a database read at all.
     */
    const { rowId, userId } = await enqueueBatch(Topics.payout.batchCreated, {
      status: 'queued',
    });
    await relay.drainOnce();

    expect(notifier.received.filter((d) => d.userId === userId)).toHaveLength(0);
    // Acked, not retried: silence is the intended outcome.
    const [row] = await db.db.select().from(outbox).where(eq(outbox.id, rowId));
    expect(row?.publishedAt).toBeTruthy();
  });

  it('acks an event for a batch that no longer exists', async () => {
    // The handler reads the batch to decide whether to speak. A deleted or
    // not-yet-visible batch must not wedge the queue behind it.
    const userId = newUserId();
    const [row] = await db.db
      .insert(outbox)
      .values({
        topic: Topics.payout.batchCreated,
        payload: buildEvent({
          type: Topics.payout.batchCreated,
          aggregateId: randomUUID(),
          traceId: randomUUID(),
          actor: userId,
          payload: {
            batchId: randomUUID(),
            userId,
            itemCount: 1,
            asset: 'USD',
            totalAmount: '1.00',
            source: 'api',
          },
        }),
      })
      .returning();

    await relay.drainOnce();

    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after?.publishedAt, 'a missing batch wedged the queue').toBeTruthy();
    expect(notifier.received.filter((d) => d.userId === userId)).toHaveLength(0);
  });

  it('never renders "undefined" when a producer omits a count', async () => {
    /*
     * Every field in this handler is `String(p.x ?? …)`, and until now only the
     * present side of each was executed.
     *
     * The fallback side is the one that reaches a person: a producer that
     * dropped `paidCount` would send "undefined of 3 payments sent", which is
     * worse than either a correct message or no message at all.
     */
    const userId = newUserId();
    const batchId = randomUUID();
    await db.db.execute(sql`
      INSERT INTO payments.payout_batches
        (id, user_id, source, asset, status, item_count, total_minor, usd_minor, idempotency_key)
      VALUES (${batchId}::uuid, ${userId}::uuid, 'api', 'USD', 'completed', 0, '0', '0',
              ${'relay-' + batchId})
    `);
    await db.db.insert(outbox).values({
      topic: Topics.payout.batchCompleted,
      payload: buildEvent({
        type: Topics.payout.batchCompleted,
        aggregateId: batchId,
        traceId: randomUUID(),
        actor: userId,
        // Only what the relay needs to find the user. Everything else absent.
        payload: { batchId, userId },
      }),
    });

    await relay.drainOnce();

    const [msg] = notifier.received.filter((d) => d.userId === userId);
    expect(msg, 'no notification at all').toBeDefined();
    const rendered = Object.values(msg.vars).join(' ');
    expect(rendered, 'a JS value leaked into user-facing text').not.toMatch(
      /undefined|null|NaN|\[object/,
    );
    // Zero failures means no suffix, even when the count was missing entirely.
    expect(msg.vars.failedSuffix).toBe('');
  });

  it('ignores an event carrying no user, rather than retrying it forever', async () => {
    // Every handler starts with `if (!userId) return`. Without it a malformed
    // producer parks a row that can never succeed at the head of the queue.
    const [row] = await db.db
      .insert(outbox)
      .values({
        topic: Topics.payout.batchCompleted,
        payload: buildEvent({
          type: Topics.payout.batchCompleted,
          aggregateId: randomUUID(),
          traceId: randomUUID(),
          actor: newUserId(),
          payload: { batchId: randomUUID(), asset: 'USD' },
        }),
      })
      .returning();

    await relay.drainOnce();
    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after?.publishedAt).toBeTruthy();
  });

  it('never sends one notification per item', async () => {
    /*
     * `payout.item.completed` is deliberately absent from `PAYOUT_TEMPLATES`.
     * Ten thousand items would mean ten thousand notifications for one payroll
     * run, which is how a notification tray becomes something people mute.
     *
     * Asserted rather than assumed, because adding the topic to that table
     * would look like an improvement to somebody who had not thought about the
     * arithmetic.
     */
    const userId = newUserId();
    await db.db.insert(outbox).values({
      topic: Topics.payout.itemCompleted,
      payload: buildEvent({
        type: Topics.payout.itemCompleted,
        aggregateId: randomUUID(),
        traceId: randomUUID(),
        actor: userId,
        payload: {
          batchId: randomUUID(),
          itemId: randomUUID(),
          userId,
          rowNumber: 42,
          status: 'paid',
          asset: 'USD',
          amount: '50.00',
          error: null,
          entryId: randomUUID(),
        },
      }),
    });

    await relay.drainOnce();
    expect(notifier.received.filter((d) => d.userId === userId)).toHaveLength(0);
  });

  afterAll(async () => {
    // These tests insert batch rows into the shared database. They are inert —
    // `runDue` only claims `queued` and `processing`, and these are `completed`
    // or `awaiting_approval` — but leaving rows behind is the habit that has
    // twice now broken an unrelated suite.
    await db.db.execute(
      sql`DELETE FROM payments.payout_batches WHERE idempotency_key LIKE 'relay-%'`,
    );
  });
});

/**
 * The budgeting seam — "consumes payment events" (M04 §4).
 *
 * A relay handler has now shipped uncovered in three chunks running, so this
 * exists before anything else in P4.9 is called done. The seam is also, by
 * design, structurally incapable of failing loudly: a categorisation that threw
 * would retry the outbox row forever, so every call swallows its own errors.
 * Only a test can see whether it worked.
 *
 * What is asserted here is the relay's half — *which* movement, for *whom*.
 * What the numbers then do is the insights suite's job.
 */
describe('insights events', () => {
  /** Every categorised row for a user, regardless of kind. */
  const filed = async (userId: string) =>
    db.db.select().from(transactionCategories).where(eq(transactionCategories.userId, userId));

  /**
   * A *settled* payment plus the event announcing it.
   *
   * `enqueueP2pSent` above writes only the outbox row, which is all the
   * notification tests need. This seam is different: the relay deliberately
   * asks the activity feed what the movement was, so there has to be a real
   * payment for the feed to find. That is the cost of having one definition of
   * a movement instead of two, and it is worth paying.
   */
  async function settledPayment(): Promise<{ from: string; to: string; paymentId: string }> {
    const from = newUserId();
    const to = newUserId();
    profile.names.set(from, 'Bilal Ahmed');
    profile.names.set(to, 'Ayesha Khan');

    const paymentId = randomUUID();
    await db.db.insert(payments).values({
      id: paymentId,
      kind: 'p2p',
      fromUserId: from,
      toUserId: to,
      asset: 'USD',
      amountMinor: '2500',
      feeMinor: '0',
      usdMinor: '2500',
      status: 'settled',
      channel: 'tag',
      note: 'lunch',
      entryId: randomUUID(),
      idempotencyKey: `insights-${paymentId}`,
      requestHash: paymentId,
    });

    await db.db.insert(outbox).values({
      topic: Topics.pay.p2pSent,
      payload: buildEvent({
        type: Topics.pay.p2pSent,
        aggregateId: paymentId,
        traceId: randomUUID(),
        actor: from,
        payload: {
          paymentId,
          fromUserId: from,
          toUserId: to,
          asset: 'USD',
          amount: '25.00',
          fee: '0.00',
          channel: 'tag',
          entryId: randomUUID(),
        },
      }),
    });

    return { from, to, paymentId };
  }

  it('files a P2P payment for both parties, not just the sender', async () => {
    /*
     * The one that would be easiest to get half right. A send is spending for
     * one person and income for the other; filing only the sender leaves every
     * recipient's cashflow chart showing outgoings with nothing coming in.
     */
    const { from, to } = await settledPayment();
    await relay.drainOnce();

    expect((await filed(from)).length, 'the sender was not filed').toBeGreaterThan(0);
    expect((await filed(to)).length, 'the recipient was not filed').toBeGreaterThan(0);
  });

  it('files the sender as spending and the recipient as income', async () => {
    // Direction comes from the feed, per party, which is the whole reason the
    // relay asks the feed rather than reading it off the event.
    const { from, to } = await settledPayment();
    await relay.drainOnce();

    expect((await filed(from))[0]?.direction).toBe('out');
    expect((await filed(to))[0]?.direction).toBe('in');
  });

  it('carries the amount and counterparty through, so a chart has something to draw', async () => {
    const { from, to } = await settledPayment();
    await relay.drainOnce();

    const [row] = await filed(from);
    expect(row?.amountMinor).toBe('2500');
    expect(row?.asset).toBe('USD');
    expect(row?.counterparty, 'the merchant breakdown would be empty').toBe('Ayesha Khan');
    void to;
  });

  it('files a savings accrual against its ledger entry, not its pocket', async () => {
    /*
     * A pocket has many movements — a year of daily accruals is 365 of them.
     * Keyed on the pocket, every accrual would upsert over the last and a year
     * of profit would show as one row worth a single day.
     */
    const userId = newUserId();
    const pocketId = randomUUID();
    const entries = [randomUUID(), randomUUID()];

    for (const entryId of entries) {
      await db.db.insert(outbox).values({
        topic: Topics.savings.accrued,
        payload: buildEvent({
          type: Topics.savings.accrued,
          aggregateId: pocketId,
          traceId: randomUUID(),
          actor: userId,
          payload: {
            pocketId,
            userId,
            asset: 'USD',
            amount: '0.22',
            source: 'profit',
            balanceAfter: '1000.22',
            entryId,
          },
        }),
      });
    }

    await relay.drainOnce();

    const rows = await filed(userId);
    expect(rows, 'two accruals collapsed into one row').toHaveLength(2);
    expect(new Set(rows.map((r) => r.txId)).size).toBe(2);
    // Profit is income, and it is not spending — a pocket earning money must
    // never appear in a spend chart.
    expect(rows.every((r) => r.direction === 'in')).toBe(true);
    expect(rows.every((r) => r.category === 'profit')).toBe(true);
  });

  it('never files a payout item, because it is already filed as a payment', async () => {
    /*
     * Each payout item is an ordinary payment or transfer in its own right and
     * arrives here under that topic too. Filing it again would count a
     * nine-thousand-row payroll run twice — once per item, once per payment —
     * and every insight built on it would be double.
     */
    const userId = newUserId();
    await db.db.insert(outbox).values({
      topic: Topics.payout.itemCompleted,
      payload: buildEvent({
        type: Topics.payout.itemCompleted,
        aggregateId: randomUUID(),
        traceId: randomUUID(),
        actor: userId,
        payload: {
          batchId: randomUUID(),
          itemId: randomUUID(),
          userId,
          rowNumber: 1,
          status: 'paid',
          asset: 'USD',
          amount: '50.00',
          error: null,
          entryId: randomUUID(),
        },
      }),
    });

    await relay.drainOnce();
    expect(await filed(userId)).toHaveLength(0);
  });

  it('acks a row whose movement it cannot see, rather than retrying forever', async () => {
    /*
     * The property that keeps this seam from becoming an outage. The feed
     * lookup 404s for a movement that is not the caller's, or has been removed
     * — and a categorisation failure that failed the row would park it at the
     * head of the queue and starve every event behind it.
     */
    const userId = newUserId();
    const [row] = await db.db
      .insert(outbox)
      .values({
        topic: Topics.bill.paid,
        payload: buildEvent({
          type: Topics.bill.paid,
          aggregateId: randomUUID(),
          traceId: randomUUID(),
          actor: userId,
          payload: {
            billId: randomUUID(), // nothing behind it
            userId,
            billerId: 'metro-power',
            billerName: 'Metro Power',
            category: 'electricity',
            reference: '00000000000000',
            asset: 'USD',
            amount: '10.00',
            fee: '0.00',
            entryId: randomUUID(),
          },
        }),
      })
      .returning();

    await relay.drainOnce();

    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after?.publishedAt, 'an uncategorisable movement wedged the queue').toBeTruthy();
    expect(await filed(userId)).toHaveLength(0);
  });

  afterAll(async () => {
    // Categorised rows are inert, but the habit is what matters — see the
    // payout suite's note above.
    await db.db.execute(sql`
      DELETE FROM payments.transaction_categories
       WHERE created_at > now() - interval '1 hour'
         AND tx_kind IN ('savings', 'bill')
    `);
  });
});

/**
 * The internal drain route.
 *
 * Added in P4.8's audit, when it turned out the relay was the only timed worker
 * in this service with no way to be forced. Its absence was not cosmetic: the
 * savings live walk slept twelve seconds waiting for a round-up and reported
 * that it never arrived, when in fact the relay was working through 2,698 rows
 * queued by integration runs and the walk's own event was minutes away.
 *
 * Two properties, and they are the same two every internal route here has.
 */
describe('outbox drain route', () => {
  const controller = () => new OutboxInternalController(relay);

  it('refuses a drain without the internal key', async () => {
    process.env.INTERNAL_API_KEY = 'dev-internal-key';
    await expect(controller().drain(undefined)).rejects.toThrow(/internal key/i);
    await expect(controller().drain('wrong')).rejects.toThrow(/internal key/i);
  });

  it('runs a pass and reports what is left, so a caller can loop', async () => {
    /*
     * The return value is the point. Without it a script has to guess how many
     * passes a backlog needs, which is the same guess — dressed differently —
     * that made the walk flaky in the first place.
     */
    process.env.INTERNAL_API_KEY = 'dev-internal-key';
    const userId = newUserId();
    const [queued] = await db.db
      .insert(outbox)
      .values({
        topic: Topics.savings.accrued,
        payload: buildEvent({
          type: Topics.savings.accrued,
          aggregateId: randomUUID(),
          traceId: randomUUID(),
          actor: userId,
          payload: { userId, asset: 'USD', amount: '1.00' }, // no pocketId: acked, not delivered
        }),
      })
      .returning({ id: outbox.id });

    const before = await controller().drain('dev-internal-key');
    expect(typeof before.pending, 'no backlog reported').toBe('number');
    expect(typeof before.deadLettered).toBe('number');

    /*
     * Drain until *this* row is settled — not until the table is empty.
     *
     * The assertion used to be `backlog().pending === 0`, and it failed roughly
     * one full-suite run in three while passing every time in isolation.
     * `backlog()` counts `payments.outbox` globally, vitest runs spec files in
     * parallel, and every integration spec in this service emits events into
     * that same table. So the test was asserting that forty other files had
     * stopped working — a condition it neither controls nor cares about.
     *
     * The property that actually matters, and the one the drain route exists
     * for, is that a caller can loop until *its own* work is done. That is what
     * is checked now: the row is published (or dead-lettered after
     * `MAX_ATTEMPTS`), and `pending` is still a number a caller can loop on.
     */
    let settled = false;
    for (let i = 0; i < 200 && !settled; i++) {
      await controller().drain('dev-internal-key');
      const [row] = await db.db
        .select({ publishedAt: outbox.publishedAt, attempts: outbox.attempts })
        .from(outbox)
        .where(eq(outbox.id, queued.id));
      settled = row === undefined || row.publishedAt !== null || row.attempts >= 5;
    }

    expect(settled, 'the relay never settled the row this test queued').toBe(true);
  }, 120_000);
});

/**
 * Savings notifications — almost entirely about what is *not* sent.
 *
 * `savings.accrued` fires on every arriving movement: each daily accrual on
 * every term deposit, every round-up, every auto-save. A handler that notified
 * on each would produce several messages a day per pocket, each saying a number
 * went up by pennies. So the interesting assertions here are the silences.
 *
 * These tests exist because a relay handler has now shipped uncovered twice in a
 * row — the P4.6 remittance path, where a missing constructor argument left
 * `this.money` undefined and nothing noticed, and the P4.7 payout path. Round-up
 * failures are swallowed on purpose so a savings feature can never break
 * somebody's payment, which means this seam is *structurally* incapable of
 * failing loudly. Only a test can see it.
 */
describe('savings events', () => {
  /** A pocket row plus an `savings.accrued` event for a movement on it. */
  async function enqueueAccrual(over: {
    kind?: 'goal' | 'term';
    goalMinor?: string | null;
    amount?: string;
    balanceAfter?: string;
    source?: string;
  }): Promise<{ userId: string; pocketId: string; name: string }> {
    const userId = newUserId();
    const pocketId = randomUUID();
    const label = `relay-pocket-${pocketId.slice(0, 8)}`;

    const kind = over.kind ?? 'goal';

    await db.db.insert(savingsPockets).values({
      id: pocketId,
      userId,
      name: label,
      kind,
      asset: 'USD',
      goalMinor: over.goalMinor === undefined ? '100000' : over.goalMinor,
      status: 'open',
      // `savings_term_is_complete` refuses a term pocket missing any of these,
      // which is the constraint working: a deposit with no rate or maturity
      // date is one nothing could ever accrue on or close out. Supplied here so
      // the fixture is a row the product could actually have written.
      ...(kind === 'term'
        ? {
            principalMinor: '100000',
            rateBps: 800,
            termDays: 365,
            maturesAt: new Date(Date.now() + 365 * 86_400_000),
            accruedThrough: new Date().toISOString().slice(0, 10),
          }
        : {}),
    });

    await db.db.insert(outbox).values({
      topic: Topics.savings.accrued,
      payload: buildEvent({
        type: Topics.savings.accrued,
        aggregateId: pocketId,
        traceId: randomUUID(),
        actor: userId,
        payload: {
          pocketId,
          userId,
          asset: 'USD',
          amount: over.amount ?? '10.00',
          source: over.source ?? 'manual',
          balanceAfter: over.balanceAfter ?? '50.00',
          entryId: randomUUID(),
        },
      }),
    });

    return { userId, pocketId, name: label };
  }

  it('says nothing about an ordinary deposit into a goal', async () => {
    // 500.00 of a 1000.00 goal. Halfway is not an event in anybody's life.
    const { userId } = await enqueueAccrual({ balanceAfter: '500.00', amount: '10.00' });
    await relay.drainOnce();
    expect(notifier.received.filter((d) => d.userId === userId)).toHaveLength(0);
  });

  it('tells somebody the moment their goal is met', async () => {
    // 990.00 + 10.00 = 1000.00, exactly the target. The crossing.
    const { userId, name } = await enqueueAccrual({
      balanceAfter: '1000.00',
      amount: '10.00',
    });
    await relay.drainOnce();

    const [msg] = notifier.received.filter((d) => d.userId === userId);
    expect(msg?.templateKey).toBe('savings.goal.reached');
    expect(msg?.vars.name).toBe(name);
    expect(msg?.vars.target).toBe('1000.00');
  });

  it('stays quiet on a top-up of an already-funded goal', async () => {
    /*
     * The assertion that makes the previous one worth anything. Detection is
     * "the balance is at or above target and was not before", so a pocket
     * already over its goal has to be silent — otherwise every subsequent
     * round-up would re-announce the same achievement.
     */
    const { userId } = await enqueueAccrual({ balanceAfter: '1200.00', amount: '10.00' });
    await relay.drainOnce();
    expect(notifier.received.filter((d) => d.userId === userId)).toHaveLength(0);
  });

  it('never announces a goal for a term deposit', async () => {
    // A term deposit has a maturity date, not a target. `goalMinor` is NULL on
    // one by database constraint, and the handler checks `kind` besides.
    const { userId } = await enqueueAccrual({
      kind: 'term',
      goalMinor: null,
      balanceAfter: '5000.00',
    });
    await relay.drainOnce();
    expect(notifier.received.filter((d) => d.userId === userId)).toHaveLength(0);
  });

  it('does not notify daily for a term deposit accrual', async () => {
    /*
     * The one that matters most, and the reason this handler is mostly a
     * `return`. A one-year deposit accrues 365 times. Notifying on each would
     * be 365 messages saying "you earned 0.22", which is the clearest possible
     * way to teach somebody to swipe this app's notifications away unread.
     */
    const { userId } = await enqueueAccrual({
      kind: 'term',
      goalMinor: null,
      source: 'profit',
      amount: '0.22',
      balanceAfter: '1000.22',
    });
    await relay.drainOnce();
    expect(notifier.received.filter((d) => d.userId === userId)).toHaveLength(0);
  });

  it('tells a depositor their term has matured, with principal and profit apart', async () => {
    /*
     * The one savings message worth interrupting somebody for: the day the
     * money stops earning. Nobody opens a banking app to check whether
     * something they committed to a year ago has come due.
     */
    const userId = newUserId();
    const pocketId = randomUUID();
    const label = `relay-pocket-${pocketId.slice(0, 8)}`;

    await db.db.insert(savingsPockets).values({
      id: pocketId,
      userId,
      name: label,
      kind: 'term',
      asset: 'USD',
      status: 'matured',
      principalMinor: '100000',
      accruedMinor: '8000',
      rateBps: 800,
      termDays: 365,
      maturesAt: new Date(),
      accruedThrough: new Date().toISOString().slice(0, 10),
    });

    await db.db.insert(outbox).values({
      topic: Topics.savings.matured,
      payload: buildEvent({
        type: Topics.savings.matured,
        aggregateId: pocketId,
        traceId: randomUUID(),
        actor: userId,
        payload: { pocketId, userId, asset: 'USD', principal: '1000.00', profit: '80.00' },
      }),
    });

    await relay.drainOnce();

    const [msg] = notifier.received.filter((d) => d.userId === userId);
    expect(msg?.templateKey).toBe('savings.matured');
    expect(msg?.vars.name).toBe(label);
    expect(msg?.vars.principal).toBe('1000.00');
    expect(msg?.vars.profit).toBe('80.00');
    // Summed in minor units off the row, never by adding the decimal strings.
    expect(msg?.vars.total).toBe('1080.00');
  });

  it('acks an event whose pocket no longer exists', async () => {
    // Both handlers read the pocket. A deleted or not-yet-visible one must not
    // wedge every later row behind it.
    const userId = newUserId();
    const [row] = await db.db
      .insert(outbox)
      .values({
        topic: Topics.savings.matured,
        payload: buildEvent({
          type: Topics.savings.matured,
          aggregateId: randomUUID(),
          traceId: randomUUID(),
          actor: userId,
          payload: {
            pocketId: randomUUID(),
            userId,
            asset: 'USD',
            principal: '100.00',
            profit: '1.00',
          },
        }),
      })
      .returning();

    await relay.drainOnce();

    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after?.publishedAt, 'a missing pocket wedged the queue').toBeTruthy();
    expect(notifier.received.filter((d) => d.userId === userId)).toHaveLength(0);
  });

  it('never renders "undefined" when a producer omits the amounts', async () => {
    // The fallback side of every `?? …` in the matured handler — the side that
    // reaches a person. "Your undefined deposit earned NaN" is worse than
    // silence.
    const userId = newUserId();
    const pocketId = randomUUID();
    await db.db.insert(savingsPockets).values({
      id: pocketId,
      userId,
      name: `relay-pocket-${pocketId.slice(0, 8)}`,
      kind: 'term',
      asset: 'USD',
      status: 'matured',
      principalMinor: '100000',
      rateBps: 800,
      termDays: 365,
      maturesAt: new Date(),
    });

    await db.db.insert(outbox).values({
      topic: Topics.savings.matured,
      payload: buildEvent({
        type: Topics.savings.matured,
        aggregateId: pocketId,
        traceId: randomUUID(),
        actor: userId,
        // Only what the relay needs to find the pocket and the person.
        payload: { pocketId, userId },
      }),
    });

    await relay.drainOnce();

    const [msg] = notifier.received.filter((d) => d.userId === userId);
    expect(msg, 'no notification at all').toBeDefined();
    const rendered = Object.values(msg.vars).join(' ');
    expect(rendered, 'a JS value leaked into user-facing text').not.toMatch(
      /undefined|null|NaN|\[object/,
    );
    // Never accrued, so the profit is a real zero rather than a missing value.
    expect(msg.vars.profit).toBe('0.00');
    expect(msg.vars.total).toBe('1000.00');
  });

  it('ignores an event carrying no pocket, rather than retrying it forever', async () => {
    const [row] = await db.db
      .insert(outbox)
      .values({
        topic: Topics.savings.accrued,
        payload: buildEvent({
          type: Topics.savings.accrued,
          aggregateId: randomUUID(),
          traceId: randomUUID(),
          actor: newUserId(),
          payload: { userId: newUserId(), asset: 'USD', amount: '1.00' },
        }),
      })
      .returning();

    await relay.drainOnce();
    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after?.publishedAt).toBeTruthy();
  });

  afterAll(async () => {
    // Same habit as the payout suite above. An `open` pocket left behind is
    // worse than an inert batch row: the accrual job walks every one of them.
    await db.db.execute(sql`DELETE FROM payments.savings_pockets WHERE name LIKE 'relay-pocket-%'`);
  });
});
