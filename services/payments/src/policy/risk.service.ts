import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { MoneyClient } from '../clients/money.client.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { loadPaymentsEnv } from '../config/env.js';
import { limitsFor } from './tier-limits.js';
import { ALLOW, FraudScorer, type FraudAssessment } from './fraud.js';

export interface SendRiskInput {
  senderId: string;
  tier: string | undefined;
  recipientId: string;
  asset: string;
  amountMinor: bigint;
  /** Whether the caller's token carries a fresh `stepUp` claim. */
  hasStepUp: boolean;
  /** How the sender identified the recipient — a fraud signal (M03 §6). */
  channel?: string;
  /** p2p, scheduled, link, bank… */
  kind?: string;
  /**
   * This send is returning a payment to whoever made it.
   *
   * Separate from `kind` because `kind` is also the DB enum on the payment row,
   * and a refund is stored as an ordinary `p2p`. This is a *policy* fact, and it
   * exempts the send from the tier and velocity limits — see `assess`.
   */
  isRefund?: boolean;
}

export interface RiskDecision {
  /** USD cents at the mid rate, snapshotted onto the payment row. */
  usdMinor: bigint;
  firstTimeRecipient: boolean;
  /** True when step-up was required *and* satisfied. */
  steppedUp: boolean;
  /** What the fraud hook said. `allow` with score 0 until M12 lands. */
  fraud: FraudAssessment;
}

// Which statuses count against a limit used to live here as a single list,
// which only worked while `payments` was the only outbound table. It now varies
// per source — a returned bank transfer should not consume a daily allowance,
// and a merely *fetched* bill has moved nothing — so the answer lives in the
// `outbound_usd` view alongside the union it qualifies. See 0009.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MONTH_MS = 30 * DAY_MS;

/**
 * The gate every outgoing payment passes through: tier limits, velocity, and
 * step-up (doc 16 §3 and §9; M03 §1 "step-up for large/first-to-new-recipient;
 * velocity checks").
 *
 * Two ordering decisions worth stating:
 *
 *  1. Limits are checked *before* step-up. Asking someone to produce a TOTP
 *     code and only then telling them the payment was never going to be allowed
 *     is a bad experience and teaches people to reach for their authenticator
 *     reflexively — which is exactly the habit phishing exploits.
 *
 *  2. Anything that cannot be evaluated fails closed. If the money service
 *     cannot value the amount in USD, the send is refused rather than allowed
 *     unlimited: an unavailable risk check is not a passed risk check.
 */
@Injectable()
export class RiskService {
  private readonly logger = new Logger(RiskService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly metrics: PaymentsMetrics,
    /**
     * Optional so every existing construction site keeps working and tests can
     * build a RiskService without wiring a scorer. Nest injects the real
     * provider; absent one, scoring is skipped entirely rather than defaulted to
     * something that might block.
     */
    private readonly fraud?: FraudScorer,
  ) {}

  /**
   * Counts a refusal, then throws it.
   *
   * Every refusal here is a normal 4xx, so none of them appear in error logs —
   * a limit set too low is invisible until someone complains. The counter is
   * the only place that shows it.
   */
  private refuse(error: DomainError, reason: string): never {
    this.metrics.refusals.inc({ reason });
    throw error;
  }

  private get db() {
    return this.handle.db;
  }

  async assess(input: SendRiskInput): Promise<RiskDecision> {
    const usdMinor = await this.valueInUsd(input.asset, input.amountMinor);
    const limits = limitsFor(input.tier);

    /**
     * A refund is exempt from tier and velocity limits, and that is deliberate.
     *
     * These limits cap how much value an account can push out **to others** —
     * they exist for account takeover and fraud. A refund can only go to the
     * person who sent the money, for no more than they sent, and only once
     * (the idempotency key is derived from the original payment). There is no
     * destination for an attacker to choose and no amount for them to inflate,
     * so the limit protects nobody here.
     *
     * What it *does* do if applied is trap money: somebody who receives a
     * mistaken payment larger than their daily allowance cannot give it back.
     * That was the live behaviour until a verification run hit
     * "Daily limit of $500.00 would be exceeded" on a $33 refund.
     *
     * Everything else still runs — the fraud hook below, and the ledger's own
     * balance check, which is what stops a refund of money already spent.
     */
    if (input.isRefund) {
      const fraud = await this.scoreFraud({
        senderId: input.senderId,
        recipientId: input.recipientId,
        asset: input.asset,
        amountMinor: input.amountMinor,
        usdMinor,
        channel: input.channel ?? 'refund',
        // Never a first-time recipient: they paid you, which is how there is
        // something to refund.
        firstTimeRecipient: false,
        sendsThisHour: 0,
        kind: 'refund',
      });

      if (fraud.action === 'block') {
        this.logger.warn(
          `blocked refund ${input.senderId} -> ${input.recipientId}: ` +
            `score=${fraud.score} reasons=${fraud.reasons.join(',')}`,
        );
        this.refuse(
          new DomainError(
            ErrorCode.FORBIDDEN,
            'This refund cannot be completed right now. Please contact support.',
            [{ issue: 'risk_declined' }],
          ),
          'risk_declined',
        );
      }

      return { usdMinor, firstTimeRecipient: false, steppedUp: input.hasStepUp, fraud };
    }

    if (usdMinor > limits.perTransactionUsdMinor) {
      this.refuse(
        new DomainError(
          ErrorCode.LIMIT_EXCEEDED,
          `Single payment limit for ${input.tier ?? 'tier0'} is ` +
            `${usdFormat(limits.perTransactionUsdMinor)}; this send is ${usdFormat(usdMinor)}. ` +
            'Complete the next verification tier to raise it.',
          [{ field: 'amount', issue: 'per_transaction_limit' }],
        ),
        'per_transaction_limit',
      );
    }

    const now = Date.now();
    const [sentToday, sentThisMonth, sendsThisHour] = await Promise.all([
      this.sumUsdSince(input.senderId, new Date(now - DAY_MS)),
      this.sumUsdSince(input.senderId, new Date(now - MONTH_MS)),
      this.countSince(input.senderId, new Date(now - HOUR_MS)),
    ]);

    if (sentToday + usdMinor > limits.dailyUsdMinor) {
      this.refuse(
        new DomainError(
          ErrorCode.LIMIT_EXCEEDED,
          `Daily limit of ${usdFormat(limits.dailyUsdMinor)} would be exceeded ` +
            `(${usdFormat(sentToday)} already sent in the last 24 hours).`,
          [{ field: 'amount', issue: 'daily_limit' }],
        ),
        'daily_limit',
      );
    }

    if (sentThisMonth + usdMinor > limits.monthlyUsdMinor) {
      this.refuse(
        new DomainError(
          ErrorCode.LIMIT_EXCEEDED,
          `30-day limit of ${usdFormat(limits.monthlyUsdMinor)} would be exceeded ` +
            `(${usdFormat(sentThisMonth)} already sent).`,
          [{ field: 'amount', issue: 'monthly_limit' }],
        ),
        'monthly_limit',
      );
    }

    // Velocity is a *count*, not a value: the pattern that matters here is many
    // small sends in quick succession (card-testing, account draining), which a
    // value-based limit alone would not catch.
    if (sendsThisHour >= this.env.VELOCITY_MAX_SENDS_PER_HOUR) {
      this.refuse(
        new DomainError(
          ErrorCode.LIMIT_EXCEEDED,
          `Too many payments in the last hour (${sendsThisHour}). ` +
            'Please wait a few minutes before sending again.',
          [{ issue: 'velocity' }],
        ),
        'velocity',
      );
    }

    const firstTimeRecipient = !(await this.hasPaidBefore(input.senderId, input.recipientId));
    const large = usdMinor >= BigInt(Math.round(this.env.STEP_UP_USD_THRESHOLD * 100));

    // M03 §6's hook. Runs *after* the deterministic checks so a payment that was
    // never going to be allowed does not consume a model call, and so the scorer
    // receives `firstTimeRecipient` and the hourly count already computed rather
    // than querying for them again.
    const fraud = await this.scoreFraud({
      senderId: input.senderId,
      recipientId: input.recipientId,
      asset: input.asset,
      amountMinor: input.amountMinor,
      usdMinor,
      channel: input.channel ?? 'unknown',
      firstTimeRecipient,
      sendsThisHour,
      kind: input.kind ?? 'p2p',
    });

    if (fraud.action === 'block') {
      // Deliberately vague, and deliberately not "fraud". Naming the model tells
      // an attacker they tripped it; telling a legitimate customer they look
      // like a criminal is worse still. Support can read the score from the log.
      this.logger.warn(
        `blocked send ${input.senderId} -> ${input.recipientId}: ` +
          `score=${fraud.score} reasons=${fraud.reasons.join(',')}`,
      );
      this.refuse(
        new DomainError(
          ErrorCode.FORBIDDEN,
          'This payment cannot be completed right now. Please contact support.',
          [{ issue: 'risk_declined' }],
        ),
        'risk_declined',
      );
    }

    // `review` escalates to step-up rather than refusing. A model confident
    // enough to block is rare; one that is merely suspicious is common, and the
    // useful answer to suspicion is friction that a legitimate user can clear.
    /*
     * A verified merchant is not a stranger (M06). The first-time-recipient
     * step-up exists for push-payment fraud — money sent to a person the sender
     * has never paid, who may be an impostor. A payment to a KYB-verified
     * business, made at its own checkout, is not that; asking for a
     * re-authentication on the first purchase at every shop would be friction
     * that buys nothing. Size and the fraud hook still apply exactly as before.
     */
    // The same holds for cash-out at a FinFusion agent (P7.2): the agent is
    // reviewed and approved, and the customer is standing at their counter.
    const newRecipientMatters = input.kind !== 'merchant' && input.kind !== 'agent_cash';
    const needsStepUp = large || (firstTimeRecipient && newRecipientMatters) || fraud.action === 'review';

    if (needsStepUp && !input.hasStepUp) {
      // One condition, used by all three, so the reason, the message and the
      // issue can never describe different causes.
      const newRecipient = firstTimeRecipient && newRecipientMatters;
      const reason = large ? 'step_up_large' : newRecipient ? 'step_up_new_recipient' : 'step_up_risk_review';
      this.refuse(
        new DomainError(
          ErrorCode.STEP_UP_REQUIRED,
          large
            ? `Payments of ${usdFormat(usdMinor)} or more need re-authentication.`
            : newRecipient
              ? 'First payment to this recipient — please confirm it is you.'
              : 'Please confirm it is you before we send this.',
          [{ issue: large ? 'large_amount' : newRecipient ? 'new_recipient' : 'review' }],
        ),
        reason,
      );
    }

    return { usdMinor, firstTimeRecipient, steppedUp: needsStepUp, fraud };
  }

  /**
   * Consults the scorer, treating an unavailable one as `allow`.
   *
   * This is the one place in this service that does **not** fail closed, and the
   * asymmetry is deliberate. A limit check that cannot run leaves the platform
   * exposed to unbounded loss, so refusing is right. A *fraud model* that cannot
   * run leaves the platform exposed to the ordinary, already-bounded risk it ran
   * with before the model existed — while failing closed would take every
   * payment in the system down with one flaky ML service. The scorer is an
   * enhancement over the deterministic gates above, not a replacement for them.
   */
  private async scoreFraud(signal: Parameters<FraudScorer['score']>[0]): Promise<FraudAssessment> {
    if (!this.fraud) return ALLOW;
    try {
      return await this.fraud.score(signal);
    } catch (e) {
      this.logger.error(`fraud scoring unavailable: ${(e as Error).message}`);
      this.metrics.refusals.inc({ reason: 'fraud_scorer_unavailable' });
      return ALLOW;
    }
  }

  private async valueInUsd(asset: string, amountMinor: bigint): Promise<bigint> {
    try {
      return await this.money.usdValueMinor(asset, amountMinor);
    } catch (e) {
      // Fail closed, and say so plainly rather than pretending the payment
      // itself was invalid.
      this.logger.error(`USD valuation failed for ${asset}: ${(e as Error).message}`);
      throw new DomainError(
        ErrorCode.SERVICE_UNAVAILABLE,
        'Cannot check payment limits right now. Please try again shortly.',
      );
    }
  }

  /**
   * All three of the queries below read `payments.outbound_usd`, not the
   * `payments` table.
   *
   * They used to read `payments` directly, which was right when a P2P send was
   * the only way value left an account and silently wrong from the moment bank
   * transfers landed in their own table: a user who had exhausted their daily
   * allowance on P2P was refused the next P2P dollar and could still wire out
   * whatever the rail cap allowed. The view unions every outbound movement, so
   * a new one is added by editing the view rather than by remembering to edit
   * three separate queries — which is exactly what was not remembered.
   *
   * See `0009_outbound_usd.sql` for which statuses count, per source, and why.
   *
   * Dates are bound as ISO strings with an explicit `::timestamptz`, not as
   * `Date` objects. Drizzle's query builder converts a `Date` on the way to the
   * driver; raw `sql` does not, and postgres.js rejects it outright — which is
   * how the first run of these queries failed with an `ERR_INVALID_ARG_TYPE`
   * from deep inside the driver rather than anything resembling a date problem.
   */
  private async sumUsdSince(senderId: string, since: Date): Promise<bigint> {
    const rows = await this.db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(usd_minor), 0)::text AS total
        FROM payments.outbound_usd
       WHERE user_id = ${senderId} AND created_at >= ${since.toISOString()}::timestamptz
    `);
    return BigInt(rows[0]?.total ?? '0');
  }

  private async countSince(senderId: string, since: Date): Promise<number> {
    const rows = await this.db.execute<{ n: string }>(sql`
      SELECT COUNT(*)::text AS n
        FROM payments.outbound_usd
       WHERE user_id = ${senderId} AND created_at >= ${since.toISOString()}::timestamptz
    `);
    return Number(rows[0]?.n ?? '0');
  }

  private async hasPaidBefore(senderId: string, recipientId: string): Promise<boolean> {
    // `counterparty_id` is NULL for transfers written before 0009, and NULL
    // never equals anything — so an old transfer counts as "no prior payment"
    // rather than being wrongly matched. Erring toward one extra step-up is the
    // right side to err on.
    const rows = await this.db.execute<{ id: string }>(sql`
      SELECT id FROM payments.outbound_usd
       WHERE user_id = ${senderId} AND counterparty_id = ${recipientId}
       LIMIT 1
    `);
    return rows.length > 0;
  }
}

/** `123456n` -> `"$1,234.56"`. Used in user-facing limit messages only. */
export function usdFormat(usdMinor: bigint): string {
  const neg = usdMinor < 0n;
  const abs = (neg ? -usdMinor : usdMinor).toString().padStart(3, '0');
  const whole = abs.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}$${whole}.${abs.slice(-2)}`;
}
