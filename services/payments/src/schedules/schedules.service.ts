import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, isNotNull, lte, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { outbox, scheduledPayments, scheduledRuns } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { P2pService, type SendContext } from '../p2p/p2p.service.js';
import { RiskService } from '../policy/risk.service.js';
import { KycClient } from '../clients/kyc.client.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { loadPaymentsEnv } from '../config/env.js';
import { decodeCursor, toPage, type Page } from '../common/pagination.js';
import {
  assertValidRecurrence,
  describe as describeRule,
  nextRun,
  occurrenceKey,
  wallClockIn,
  type Recurrence,
} from './recurrence.js';
import type { CreateScheduleDto, UpdateScheduleDto } from './schedules.dto.js';

export type ScheduleStatus = 'active' | 'paused' | 'completed' | 'cancelled';

export interface ScheduleView {
  id: string;
  status: ScheduleStatus;
  name: string | null;
  /** The rule in English, for API callers and logs. Screens describe `rule` in their own language. */
  summary: string;
  /**
   * The rule itself, so a client can phrase it in the reader's language.
   *
   * Added in the Phase 0–7 audit: `summary` is English, and both apps printed
   * it verbatim inside Urdu screens ("Monthly on the 1st at 09:00" under an
   * Urdu heading). Translating a sentence the server composed would mean
   * parsing it back; sending the fields it was composed from is the honest fix.
   */
  rule: Recurrence;
  asset: string;
  amount: string;
  recipient: { handle: string; displayName: string | null };
  startAt: string;
  endAt: string | null;
  maxOccurrences: number | null;
  occurrences: number;
  nextRunAt: string | null;
  /**
   * `nextRunAt` as wall-clock time in the schedule's own zone, `YYYY-MM-DDTHH:mm`
   * with no offset — deliberately not an instant.
   *
   * Clients were rendering `nextRunAt` with the *device's* timezone, which
   * produced a schedule captioned "Monthly on the 1st at 09:00" sitting directly
   * above the line "Next on 31/8". Both came from this object and they
   * contradicted each other, because 09:00 Asia/Karachi is 04:00Z and any
   * reviewer west of UTC+4 sees the previous day.
   *
   * The zone is the whole reason this service stores an IANA name instead of an
   * instant, so the conversion belongs here, next to `describe()`, and not in
   * three separate clients each free to get it wrong differently.
   */
  nextRunLocal: string | null;
  /** IANA zone the schedule runs in, so a client can say *which* 9am it means. */
  timezone: string;
  lastRunAt: string | null;
  note: string | null;
  createdAt: string;
}

/** `2026-09-01T09:00` in `timezone`. Not an instant — see `nextRunLocal`. */
function wallClockString(timezone: string, instant: Date | null | undefined): string | null {
  if (!instant) return null;
  const w = wallClockIn(timezone, instant);
  const p = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${p(w.year, 4)}-${p(w.month)}-${p(w.day)}T${p(w.hour)}:${p(w.minute)}`;
}

@Injectable()
export class SchedulesService {
  private readonly logger = new Logger(SchedulesService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly profiles: ProfileClient,
    private readonly p2p: P2pService,
    private readonly risk: RiskService,
    private readonly metrics: PaymentsMetrics,
    /**
     * Optional so every existing construction site keeps working, including the
     * tests that build this service by hand. Absent, runs fall back to the M03
     * behaviour of judging at tier0 — conservative, never permissive.
     */
    private readonly kyc?: KycClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Creation -------------------------------------------------------------

  /**
   * Creates a standing instruction.
   *
   * **Step-up is checked here, not at execution.** A run happens with nobody
   * present, so a re-authentication prompt is unanswerable then. If the check
   * were simply skipped at run time, "schedule it for one minute from now"
   * would become a way to send money that would otherwise require step-up.
   * Requiring it at creation authorises the whole instruction once, with the
   * same rigour a single send of that size would get.
   *
   * Tier limits and velocity are still evaluated on every run, because those
   * protect against a compromised account draining through a schedule.
   */
  async create(
    ctx: { userId: string; tier: string | undefined; hasStepUp: boolean; idempotencyKey: string },
    dto: CreateScheduleDto,
  ): Promise<ScheduleView> {
    const asset = dto.asset.toUpperCase();
    const scale = await this.money.assetScale(asset);
    const amountMinor = toMinor(dto.amount, scale);
    if (amountMinor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Amount must be greater than zero', [
        { field: 'amount', issue: 'must_be_positive' },
      ]);
    }

    const recurrence: Recurrence = {
      freq: dto.freq,
      interval: dto.interval ?? 1,
      hour: dto.hour ?? 9,
      minute: dto.minute ?? 0,
      timezone: dto.timezone,
      ...(dto.weekday !== undefined ? { weekday: dto.weekday } : {}),
      ...(dto.dayOfMonth !== undefined ? { dayOfMonth: dto.dayOfMonth } : {}),
      ...(dto.month !== undefined ? { month: dto.month } : {}),
    };
    assertValidRecurrence(recurrence);

    const recipient = await this.profiles.resolve(dto.to);
    if (recipient.userId === ctx.userId) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'You cannot schedule a payment to yourself', [
        { field: 'to', issue: 'self_payment' },
      ]);
    }

    const existing = await this.findByKey(ctx.userId, ctx.idempotencyKey);
    if (existing) return this.view(ctx.userId, existing.id);

    // Runs the same gate a single send of this size would face. It throws
    // `step_up_required` when appropriate, which is the point: the user is here
    // and can satisfy it.
    await this.risk.assess({
      senderId: ctx.userId,
      tier: ctx.tier,
      recipientId: recipient.userId,
      asset,
      amountMinor,
      hasStepUp: ctx.hasStepUp,
      channel: 'contact',
      kind: 'scheduled',
    });

    const startAt = dto.startAt ? new Date(dto.startAt) : new Date();
    const endAt = dto.endAt ? new Date(dto.endAt) : null;
    if (endAt && endAt.getTime() <= startAt.getTime()) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'The end date must be after the start', [
        { field: 'endAt', issue: 'before_start' },
      ]);
    }

    const first = nextRun(
      recurrence,
      { startAt, endAt, maxOccurrences: dto.maxOccurrences ?? null, occurrencesSoFar: 0 },
      new Date(Math.min(Date.now(), startAt.getTime()) - 1),
    );
    if (!first) {
      // Better to refuse than to store an instruction that can never fire and
      // let the user believe their rent is handled.
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'That schedule would never run — check the dates and frequency.',
        [{ field: 'startAt', issue: 'no_occurrences' }],
      );
    }

    const [created] = await this.db
      .insert(scheduledPayments)
      .values({
        userId: ctx.userId,
        status: 'active',
        recurrence,
        template: {
          kind: 'p2p',
          to: dto.to,
          toUserId: recipient.userId,
          note: dto.note ?? null,
        },
        asset,
        amountMinor: amountMinor.toString(),
        startAt,
        endAt,
        maxOccurrences: dto.maxOccurrences ?? null,
        nextRunAt: first,
        authorisedWithStepUp: ctx.hasStepUp,
        name: dto.name ?? null,
        note: dto.note ?? null,
        idempotencyKey: ctx.idempotencyKey,
        traceId: TraceContext.get()?.traceId ?? null,
      })
      .returning();

    return this.view(ctx.userId, created.id);
  }

  // --- Lifecycle ------------------------------------------------------------

  async update(userId: string, id: string, dto: UpdateScheduleDto): Promise<ScheduleView> {
    const schedule = await this.owned(userId, id);
    if (schedule.status === 'cancelled' || schedule.status === 'completed') {
      throw new DomainError(ErrorCode.CONFLICT, `Cannot change a ${schedule.status} schedule`);
    }

    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.note !== undefined) patch.note = dto.note;
    if (dto.endAt !== undefined) patch.endAt = dto.endAt ? new Date(dto.endAt) : null;

    if (dto.status === 'paused' && schedule.status === 'active') {
      patch.status = 'paused';
      // Keeps `next_run_at` so resuming does not need to recompute from
      // scratch; the executor only looks at active schedules.
    }
    if (dto.status === 'active' && schedule.status === 'paused') {
      patch.status = 'active';
      patch.consecutiveFailures = 0;
      // Recomputed from *now*: a schedule paused for three months should not
      // fire three months of back-payments the moment it resumes.
      const resumed = nextRun(
        schedule.recurrence as Recurrence,
        await this.windowOf(schedule),
        new Date(),
      );
      if (!resumed) {
        patch.status = 'completed';
        patch.nextRunAt = null;
      } else {
        patch.nextRunAt = resumed;
      }
    }

    await this.db
      .update(scheduledPayments)
      .set(patch)
      .where(eq(scheduledPayments.id, id));
    return this.view(userId, id);
  }

  async cancel(userId: string, id: string): Promise<ScheduleView> {
    await this.owned(userId, id);
    await this.db
      .update(scheduledPayments)
      .set({ status: 'cancelled', nextRunAt: null, updatedAt: new Date() })
      .where(eq(scheduledPayments.id, id));
    return this.view(userId, id);
  }

  // --- Execution ------------------------------------------------------------

  /**
   * Runs everything due, plus any retries whose backoff has elapsed.
   *
   * Called on a timer by `SchedulerJobs`, and directly by tests so they never
   * wait on wall-clock.
   */
  async runDue(now = new Date()): Promise<{ executed: number; retried: number }> {
    let executed = 0;
    let retried = 0;

    const due = (await this.db
      .select()
      .from(scheduledPayments)
      .where(
        and(
          eq(scheduledPayments.status, 'active'),
          isNotNull(scheduledPayments.nextRunAt),
          lte(scheduledPayments.nextRunAt, now),
        ),
      )
      // Most overdue first. Without an ORDER BY, `LIMIT 100` returns whichever
      // hundred rows the planner finds cheapest — which can be the *same*
      // hundred on every tick, leaving a backlog of 101 schedules where one is
      // never paid and nothing reports it. Ordering makes a backlog drain
      // instead of starve, and makes the queue's behaviour reproducible.
      .orderBy(asc(scheduledPayments.nextRunAt))
      .limit(100)) as unknown as ScheduleRow[];

    for (const schedule of due) {
      try {
        if (await this.executeOccurrence(schedule, schedule.nextRunAt!)) executed++;
      } catch (e) {
        this.logger.error(`schedule ${schedule.id} failed: ${(e as Error).message}`);
      }
    }

    // Retries: runs still pending whose backoff has elapsed.
    const retries = (await this.db
      .select()
      .from(scheduledRuns)
      .where(
        and(
          eq(scheduledRuns.status, 'pending'),
          isNotNull(scheduledRuns.nextAttemptAt),
          lte(scheduledRuns.nextAttemptAt, now),
        ),
      )
      // Oldest retry first, for the same reason as above.
      .orderBy(asc(scheduledRuns.nextAttemptAt))
      .limit(100)) as unknown as RunRow[];

    for (const run of retries) {
      try {
        const [schedule] = (await this.db
          .select()
          .from(scheduledPayments)
          .where(eq(scheduledPayments.id, run.scheduleId))
          .limit(1)) as unknown as ScheduleRow[];
        if (!schedule || schedule.status === 'cancelled') continue;
        if (await this.attempt(schedule, run)) retried++;
      } catch (e) {
        this.logger.error(`run ${run.id} retry failed: ${(e as Error).message}`);
      }
    }

    await this.refreshBacklogGauge();
    return { executed, retried };
  }

  /**
   * Claims an occurrence and executes it.
   *
   * The claim is an INSERT against a unique `(schedule_id, occurrence)` index.
   * That is the whole exactly-once mechanism: two executors racing on the same
   * due schedule both try to insert, one succeeds and one gets a constraint
   * violation and returns. No lock, lease or queue delivery guarantee is
   * load-bearing — they only stop the loser wasting effort.
   */
  private async executeOccurrence(schedule: ScheduleRow, scheduledFor: Date): Promise<boolean> {
    const occurrence = occurrenceKey(scheduledFor);

    let run: RunRow;
    try {
      const [claimed] = await this.db
        .insert(scheduledRuns)
        .values({ scheduleId: schedule.id, occurrence, scheduledFor, status: 'pending' })
        .returning();
      run = claimed;
    } catch (e) {
      if (/scheduled_runs_occurrence_uq|duplicate key/i.test((e as Error).message)) {
        // Somebody else has this occurrence. Advancing the schedule is still
        // safe and idempotent, and skipping it would leave `next_run_at` in the
        // past forever.
        await this.advanceSchedule(schedule, scheduledFor);
        return false;
      }
      throw e;
    }

    // Advance *before* attempting, so a slow or failing payment cannot make the
    // executor pick the same occurrence again on the next tick.
    await this.advanceSchedule(schedule, scheduledFor);
    return this.attempt(schedule, run);
  }

  /** One attempt at a claimed run, with retry scheduling on failure. */
  private async attempt(schedule: ScheduleRow, run: RunRow): Promise<boolean> {
    if (run.status !== 'pending') return false;

    const template = schedule.template as { to: string; toUserId: string; note: string | null };
    const scale = await this.money.assetScale(schedule.asset);
    const amountMinor = BigInt(schedule.amountMinor);

    const names = await this.profiles
      .displayNames([template.toUserId])
      .catch((): Record<string, string> => ({}));

    const ctx: SendContext = {
      userId: schedule.userId,
      // Read live, so a user who has since been upgraded or downgraded is
      // judged at the tier they hold now.
      //
      // This line was `tier: undefined` under that same comment, and the two
      // disagreed: `limitsFor(undefined)` resolves to **tier0**, so every
      // unattended run was judged at the most restrictive tier regardless of
      // who owned the schedule. Nothing broke, because being too strict fails
      // safely. It surfaced in M04, where a tier0 ceiling of $200 per payment
      // would have refused most electricity bills and made auto-pay look simply
      // broken. `KycClient` is the lookup the comment had been assuming; it
      // falls back to tier0 when KYC is unreachable, so the failure mode is
      // still the old behaviour rather than an open door.
      tier: this.kyc ? await this.kyc.tierOf(schedule.userId) : undefined,
      // Authorised when the instruction was created — nobody is present now to
      // satisfy a prompt. Tier limits and velocity still apply below.
      hasStepUp: true,
      idempotencyKey: `schedule:${schedule.id}:${run.occurrence}`,
    };

    try {
      const payment = await this.p2p.sendResolved(
        ctx,
        {
          userId: template.toUserId,
          displayName: names[template.toUserId] ?? 'a FinFusion user',
          tag: null,
          avatarKey: null,
          matchedOn: 'direct',
        },
        {
          asset: schedule.asset,
          amountMinor,
          note: template.note ?? schedule.name ?? undefined,
          channel: 'contact',
          kind: 'scheduled',
        },
      );

      await this.db.transaction(async (tx) => {
        await tx
          .update(scheduledRuns)
          .set({
            status: 'succeeded',
            paymentId: payment.id,
            entryId: payment.entryId,
            attempts: sql`${scheduledRuns.attempts} + 1`,
            nextAttemptAt: null,
            updatedAt: new Date(),
          })
          .where(and(eq(scheduledRuns.id, run.id), eq(scheduledRuns.status, 'pending')));

        await tx
          .update(scheduledPayments)
          .set({
            lastRunAt: new Date(),
            consecutiveFailures: 0,
            occurrences: sql`${scheduledPayments.occurrences} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(scheduledPayments.id, schedule.id));

        const [fresh] = await tx
          .select({ nextRunAt: scheduledPayments.nextRunAt })
          .from(scheduledPayments)
          .where(eq(scheduledPayments.id, schedule.id));

        await tx.insert(outbox).values({
          topic: Topics.pay.scheduledExecuted,
          payload: buildEvent({
            type: Topics.pay.scheduledExecuted,
            aggregateId: schedule.id,
            traceId: schedule.traceId ?? schedule.id,
            actor: schedule.userId,
            payload: {
              scheduleId: schedule.id,
              userId: schedule.userId,
              paymentId: payment.id,
              asset: schedule.asset,
              amount: toMajor(amountMinor, scale),
              occurrence: run.occurrence,
              nextRunAt: fresh?.nextRunAt?.toISOString() ?? null,
              name: schedule.name,
            },
          }),
        });
      });

      this.metrics.payments.inc({ asset: schedule.asset, kind: 'scheduled', status: 'settled' });
      return true;
    } catch (e) {
      await this.recordFailure(schedule, run, (e as Error).message);
      return false;
    }
  }

  /**
   * Records a failed attempt and decides whether to retry.
   *
   * Backoff is exponential from a configurable base. After the last attempt the
   * run is marked failed and the schedule's consecutive-failure count grows; a
   * schedule that keeps failing is paused rather than left retrying forever
   * against an account that plainly cannot pay — and the user is told, because
   * a standing order that has quietly stopped is worse than one that visibly
   * failed.
   */
  private async recordFailure(schedule: ScheduleRow, run: RunRow, reason: string): Promise<void> {
    const attempts = run.attempts + 1;
    const exhausted = attempts >= this.env.SCHEDULE_MAX_ATTEMPTS;
    const backoffMs = this.env.SCHEDULE_RETRY_BASE_SECONDS * 1000 * 2 ** (attempts - 1);

    await this.db.transaction(async (tx) => {
      await tx
        .update(scheduledRuns)
        .set({
          attempts,
          status: exhausted ? 'failed' : 'pending',
          nextAttemptAt: exhausted ? null : new Date(Date.now() + backoffMs),
          failureReason: reason.slice(0, 300),
          updatedAt: new Date(),
        })
        .where(eq(scheduledRuns.id, run.id));

      if (exhausted) {
        const failures = schedule.consecutiveFailures + 1;
        const pause = failures >= this.env.SCHEDULE_PAUSE_AFTER_FAILURES;
        await tx
          .update(scheduledPayments)
          .set({
            consecutiveFailures: failures,
            ...(pause ? { status: 'paused' as const } : {}),
            updatedAt: new Date(),
          })
          .where(eq(scheduledPayments.id, schedule.id));

        // `pay.scheduled.failed` is an addition beyond doc 13 §2, catalogued in
        // `@finfusion/events` for the same reason `pay.request.reminded` was: a
        // standing order that has quietly stopped paying is worse than one that
        // visibly failed, and the user has to be told.
        await tx.insert(outbox).values({
          topic: Topics.pay.scheduledFailed,
          payload: buildEvent({
            type: Topics.pay.scheduledFailed,
            aggregateId: schedule.id,
            traceId: schedule.traceId ?? schedule.id,
            actor: schedule.userId,
            payload: {
              scheduleId: schedule.id,
              userId: schedule.userId,
              occurrence: run.occurrence,
              reason: reason.slice(0, 300),
              paused: pause,
              name: schedule.name,
            },
          }),
        });
      }
    });

    this.metrics.payments.inc({ asset: schedule.asset, kind: 'scheduled', status: 'failed' });
  }

  /** Moves `next_run_at` on, completing the schedule when the window closes. */
  private async advanceSchedule(schedule: ScheduleRow, after: Date): Promise<void> {
    const upcoming = nextRun(
      schedule.recurrence as Recurrence,
      await this.windowOf(schedule),
      after,
    );
    await this.db
      .update(scheduledPayments)
      .set(
        upcoming
          ? { nextRunAt: upcoming, updatedAt: new Date() }
          : { nextRunAt: null, status: 'completed' as const, updatedAt: new Date() },
      )
      .where(
        and(
          eq(scheduledPayments.id, schedule.id),
          // Guarded on the value we advanced from, so two executors cannot both
          // move it and skip an occurrence between them.
          eq(scheduledPayments.nextRunAt, after),
        ),
      );
  }

  /**
   * The window a next-run calculation is made against.
   *
   * `occurrencesSoFar` counts **claimed runs**, not the `occurrences` column.
   * Two reasons, and the difference is not cosmetic:
   *
   * - `occurrences` only counts *successes*, and it is incremented after the
   *   payment returns. `advanceSchedule` deliberately runs before that, so
   *   reading the column there sees a count that does not yet include the
   *   occurrence being executed — every schedule then gets one run too many.
   *   For `freq: 'once'` that is not an off-by-one, it is a second payment: the
   *   schedule stays active and fires its `startAt` again. The occurrence key
   *   cannot save us because it genuinely is a different occurrence.
   * - Counting claims rather than successes keeps the *dates* predictable. If a
   *   failure did not consume a slot, "twelve monthly instalments" would
   *   silently run into January whenever one month failed.
   */
  private async windowOf(schedule: ScheduleRow) {
    const [row] = await this.db
      .select({ n: sql<string>`COUNT(*)::text` })
      .from(scheduledRuns)
      .where(eq(scheduledRuns.scheduleId, schedule.id));
    return {
      startAt: schedule.startAt,
      endAt: schedule.endAt,
      maxOccurrences: schedule.maxOccurrences,
      occurrencesSoFar: Number(row?.n ?? 0),
    };
  }

  private async refreshBacklogGauge(): Promise<void> {
    const [row] = await this.db
      .select({ n: sql<string>`COUNT(*)::text` })
      .from(scheduledPayments)
      .where(
        and(
          eq(scheduledPayments.status, 'active'),
          isNotNull(scheduledPayments.nextRunAt),
          lte(scheduledPayments.nextRunAt, new Date()),
        ),
      );
    this.metrics.scheduledBacklog.set(Number(row?.n ?? 0));
  }

  // --- Reads ----------------------------------------------------------------

  async list(userId: string, limit: number, cursor?: string): Promise<Page<ScheduleView>> {
    const after = parseCursor(cursor);
    const rows = await this.db
      .select({ id: scheduledPayments.id, createdAt: scheduledPayments.createdAt })
      .from(scheduledPayments)
      .where(
        after
          ? and(
              eq(scheduledPayments.userId, userId),
              sql`(${scheduledPayments.createdAt}, ${scheduledPayments.id}) < (${after.createdAt}, ${after.id})`,
            )
          : eq(scheduledPayments.userId, userId),
      )
      .orderBy(desc(scheduledPayments.createdAt), desc(scheduledPayments.id))
      .limit(limit + 1);

    const page = toPage(rows, limit, (r) => `${r.createdAt.toISOString()}|${r.id}`);
    const data = await Promise.all(page.data.map((r) => this.view(userId, r.id)));
    return { data, meta: page.meta };
  }

  /** The run history of one schedule — what fired, what failed and why. */
  async runs(userId: string, id: string) {
    await this.owned(userId, id);
    const rows = await this.db
      .select()
      .from(scheduledRuns)
      .where(eq(scheduledRuns.scheduleId, id))
      .orderBy(desc(scheduledRuns.scheduledFor))
      .limit(100);

    return {
      data: rows.map((r) => ({
        occurrence: r.occurrence,
        scheduledFor: r.scheduledFor.toISOString(),
        status: r.status,
        attempts: r.attempts,
        paymentId: r.paymentId,
        failureReason: r.failureReason,
      })),
      meta: { nextCursor: null, hasMore: false },
    };
  }

  async view(userId: string, id: string): Promise<ScheduleView> {
    const schedule = await this.owned(userId, id);
    const scale = await this.money.assetScale(schedule.asset);
    const template = schedule.template as { to: string; toUserId: string };
    const names = await this.profiles
      .displayNames([template.toUserId])
      .catch((): Record<string, string> => ({}));

    return {
      id: schedule.id,
      status: schedule.status,
      name: schedule.name,
      summary: describeRule(schedule.recurrence as Recurrence),
      rule: schedule.recurrence as Recurrence,
      asset: schedule.asset,
      amount: toMajor(BigInt(schedule.amountMinor), scale),
      recipient: { handle: template.to, displayName: names[template.toUserId] ?? null },
      startAt: schedule.startAt.toISOString(),
      endAt: schedule.endAt?.toISOString() ?? null,
      maxOccurrences: schedule.maxOccurrences,
      occurrences: schedule.occurrences,
      nextRunAt: schedule.nextRunAt?.toISOString() ?? null,
      nextRunLocal: wallClockString(
        (schedule.recurrence as Recurrence).timezone,
        schedule.nextRunAt,
      ),
      timezone: (schedule.recurrence as Recurrence).timezone,
      lastRunAt: schedule.lastRunAt?.toISOString() ?? null,
      note: schedule.note,
      createdAt: schedule.createdAt.toISOString(),
    };
  }

  private async owned(userId: string, id: string): Promise<ScheduleRow> {
    const [row] = (await this.db
      .select()
      .from(scheduledPayments)
      .where(eq(scheduledPayments.id, id))
      .limit(1)) as unknown as ScheduleRow[];
    // 404 rather than 403 — an id that exists should not be distinguishable.
    if (!row || row.userId !== userId) throw new NotFoundException('Schedule not found');
    return row;
  }

  private async findByKey(userId: string, key: string) {
    const [row] = await this.db
      .select()
      .from(scheduledPayments)
      .where(
        and(eq(scheduledPayments.userId, userId), eq(scheduledPayments.idempotencyKey, key)),
      )
      .limit(1);
    return row;
  }
}

export interface ScheduleRow {
  id: string;
  userId: string;
  status: ScheduleStatus;
  recurrence: unknown;
  template: unknown;
  asset: string;
  amountMinor: string;
  startAt: Date;
  endAt: Date | null;
  maxOccurrences: number | null;
  occurrences: number;
  nextRunAt: Date | null;
  lastRunAt: Date | null;
  consecutiveFailures: number;
  authorisedWithStepUp: boolean;
  name: string | null;
  note: string | null;
  idempotencyKey: string;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RunRow {
  id: string;
  scheduleId: string;
  occurrence: string;
  status: 'pending' | 'succeeded' | 'failed' | 'skipped';
  attempts: number;
  nextAttemptAt: Date | null;
  paymentId: string | null;
  entryId: string | null;
  failureReason: string | null;
  scheduledFor: Date;
  createdAt: Date;
  updatedAt: Date;
}

function parseCursor(raw?: string): { createdAt: string; id: string } | null {
  const decoded = decodeCursor(raw);
  if (!decoded) return null;
  const sep = decoded.lastIndexOf('|');
  const createdAt = sep === -1 ? '' : decoded.slice(0, sep);
  const id = sep === -1 ? '' : decoded.slice(sep + 1);
  if (!createdAt || !id || Number.isNaN(Date.parse(createdAt))) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Invalid cursor', [
      { field: 'cursor', issue: 'malformed' },
    ]);
  }
  return { createdAt, id };
}
