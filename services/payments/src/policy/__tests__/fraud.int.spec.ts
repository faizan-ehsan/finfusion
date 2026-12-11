import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorCode } from '@finfusion/dto';
import { MoneyClient } from '../../clients/money.client.js';
import { payments } from '../../db/schema.js';
import { RiskService } from '../risk.service.js';
import {
  ALLOW,
  FraudScorer,
  type FraudAssessment,
  type FraudSignal,
} from '../fraud.js';
import {
  closePaymentsDb,
  fundFake,
  newUserId,
  paymentsMetrics,
  paymentsDb,
  startFakeMoney,
  type FakeMoney,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

/**
 * M03 §6's fraud hook. The model itself is M12's; what is tested here is the
 * *seam* — that a scorer is consulted, that its three outcomes mean what the
 * interface says, and that a broken scorer cannot take payments down.
 *
 * A seam left untested until the day it is implemented is a seam that will be
 * wrong on that day.
 */

/** Records what it was asked, and answers however the test says. */
class ScriptedScorer extends FraudScorer {
  seen: FraudSignal[] = [];
  constructor(private readonly reply: FraudAssessment | (() => never)) {
    super();
  }
  async score(signal: FraudSignal): Promise<FraudAssessment> {
    this.seen.push(signal);
    if (typeof this.reply === 'function') this.reply(); // returns never — throws
    return this.reply as FraudAssessment;
  }
}

let db: PaymentsDb;
let money: FakeMoney;

const risk = (scorer?: FraudScorer) =>
  new RiskService(db, new MoneyClient(), paymentsMetrics(), scorer);

const input = (over: Record<string, unknown> = {}) => {
  const senderId = newUserId();
  fundFake(money, senderId, 'USD', 1_000_000_00n);
  return {
    senderId,
    tier: 'business' as string | undefined,
    recipientId: newUserId(),
    asset: 'USD',
    amountMinor: 10_00n,
    hasStepUp: true,
    ...over,
  };
};

/** Gives the pair a history, so the sender is no longer new to the recipient. */
async function paidBefore(fromUserId: string, toUserId: string) {
  await db.db.insert(payments).values({
    fromUserId,
    toUserId,
    asset: 'USD',
    amountMinor: '100',
    usdMinor: '100',
    status: 'settled',
    channel: 'tag',
    idempotencyKey: `history-${Math.random().toString(36).slice(2)}`,
    requestHash: 'h',
  });
}

beforeAll(async () => {
  money = await startFakeMoney();
  db = await paymentsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.STEP_UP_USD_THRESHOLD = '1000000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '500';
}, 60_000);

afterAll(async () => {
  await money.close();
  await closePaymentsDb();
});

describe('The fraud seam', () => {
  it('allows everything when no scorer is wired', async () => {
    // The default today. Behaviour must be exactly what it was before the hook
    // existed, or the seam has changed the product while pretending not to.
    const decision = await risk().assess(input());
    expect(decision.fraud).toEqual(ALLOW);
  });

  it('consults the scorer and passes it the signals it needs', async () => {
    const scorer = new ScriptedScorer(ALLOW);
    const i = input({ channel: 'qr', kind: 'link', amountMinor: 250_00n });
    await risk(scorer).assess(i);

    expect(scorer.seen).toHaveLength(1);
    const signal = scorer.seen[0];
    expect(signal).toMatchObject({
      senderId: i.senderId,
      recipientId: i.recipientId,
      asset: 'USD',
      amountMinor: 250_00n,
      channel: 'qr',
      kind: 'link',
      firstTimeRecipient: true,
    });
    // Already computed for the limit checks — a scorer that had to recompute
    // the USD value would double every send's cost for no new information.
    expect(signal.usdMinor).toBe(250_00n);
    expect(typeof signal.sendsThisHour).toBe('number');
  });

  it('refuses a blocked payment without naming the model', async () => {
    const scorer = new ScriptedScorer({
      action: 'block',
      score: 0.97,
      reasons: ['mule_account_pattern'],
    });

    await expect(risk(scorer).assess(input())).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });

    // The message must not leak the score or the reason: one tells an attacker
    // they tripped the model and lets them binary-search the threshold, the
    // other tells a legitimate customer they look like a criminal.
    await risk(scorer)
      .assess(input())
      .catch((e: Error) => {
        expect(e.message).not.toMatch(/0\.97|mule|fraud|score/i);
        expect(e.message).toMatch(/contact support/i);
      });
  });

  it('escalates a review to step-up rather than refusing', async () => {
    const scorer = new ScriptedScorer({ action: 'review', score: 0.6, reasons: ['odd_hour'] });
    // A pair who have transacted before, so `firstTimeRecipient` is false and
    // the *only* thing that can demand step-up is the review. Without this the
    // test would pass for the wrong reason.
    const i = input();
    await paidBefore(i.senderId, i.recipientId);

    const refusal = await risk(scorer)
      .assess({ ...i, hasStepUp: false })
      .then(() => null)
      .catch((e: Error & { code?: string; details?: Array<{ issue?: string }> }) => e);

    // Friction, not refusal — a challenge the legitimate owner can clear.
    expect(refusal?.code).toBe(ErrorCode.STEP_UP_REQUIRED);
    expect(refusal?.details?.[0]?.issue).toBe('review');

    // With step-up satisfied, the same payment goes through.
    const decision = await risk(scorer).assess({ ...i, hasStepUp: true });
    expect(decision.fraud.action).toBe('review');
    expect(decision.steppedUp).toBe(true);
  });

  it('does not consult the scorer for a payment that was never allowed', async () => {
    // Limits first. A send over the tier ceiling should not cost a model call —
    // and more importantly, a scorer must never be able to *rescue* a payment
    // the deterministic rules have already refused.
    process.env.STEP_UP_USD_THRESHOLD = '1000000';
    const scorer = new ScriptedScorer(ALLOW);
    await expect(
      risk(scorer).assess(input({ tier: 'tier0', amountMinor: 100_000_00n })),
    ).rejects.toMatchObject({ code: ErrorCode.LIMIT_EXCEEDED });
    expect(scorer.seen).toHaveLength(0);
  });

  it('keeps paying when the scorer is broken', async () => {
    // The one place this service does not fail closed, on purpose. A limit check
    // that cannot run leaves unbounded loss exposed; a model that cannot run
    // leaves only the ordinary risk the system carried before it existed —
    // whereas failing closed would take every payment down with one flaky ML
    // service.
    const scorer = new ScriptedScorer(() => {
      throw new Error('model service timed out');
    });
    const decision = await risk(scorer).assess(input());
    expect(decision.fraud).toEqual(ALLOW);
  });
});
