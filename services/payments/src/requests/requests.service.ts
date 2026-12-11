import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { outbox, paymentRequestItems, paymentRequests } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { P2pService, type PaymentView, type SendContext } from '../p2p/p2p.service.js';
import { decodeCursor, toPage, type Page } from '../common/pagination.js';
import { splitAmounts, type SplitMethod } from './split.js';
import type { CreateRequestDto, CreateSplitDto } from './requests.dto.js';

/** How long a request stays open when the caller does not say. */
const DEFAULT_EXPIRY_DAYS = 30;

/** Minimum gap between reminders for the same participant. */
const REMINDER_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/** Reminders per participant, total. */
const MAX_REMINDERS = 3;

export interface RequestItemView {
  id: string;
  payeeUserId: string | null;
  payeeName: string | null;
  amount: string;
  status: string;
  paymentId: string | null;
  reminderCount: number;
}

export interface RequestView {
  id: string;
  kind: string;
  status: string;
  asset: string;
  total: string;
  splitMethod: string | null;
  note: string | null;
  requesterUserId: string;
  requesterName: string | null;
  expiresAt: string | null;
  createdAt: string;
  items: RequestItemView[];
  /** Settled so far, for the progress bar on `/request/[id]`. */
  paidTotal: string;
}

@Injectable()
export class RequestsService {
  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly profiles: ProfileClient,
    private readonly p2p: P2pService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Creation -------------------------------------------------------------

  /**
   * "Each of you owes me X."
   *
   * Every participant is asked for the same amount, so the total is
   * `amount × participants`. That is stored rather than recomputed, because the
   * progress bar on the detail screen compares settled-against-total and the
   * two must not be able to disagree.
   */
  async createRequest(
    userId: string,
    idempotencyKey: string,
    dto: CreateRequestDto,
  ): Promise<RequestView> {
    const asset = dto.asset.toUpperCase();
    const scale = await this.money.assetScale(asset);
    const each = this.parseAmount(dto.amount, scale);

    const payees = await this.resolveAll(userId, dto.from);
    const amounts = payees.map(() => each);

    return this.persist(userId, idempotencyKey, {
      asset,
      scale,
      kind: 'single',
      splitMethod: null,
      totalMinor: each * BigInt(payees.length),
      payees,
      amounts,
      note: dto.note,
      expiresInDays: dto.expiresInDays,
    });
  }

  /**
   * "This bill, split between us."
   *
   * The difference from a plain request is where the numbers came from: a split
   * starts with a total and derives shares, so the shares are guaranteed to add
   * back up to it (see `split.ts`). Storing the method means the detail screen
   * can explain *why* someone owes 33.34 when everyone else owes 33.33.
   */
  async createSplit(
    userId: string,
    idempotencyKey: string,
    dto: CreateSplitDto,
  ): Promise<RequestView> {
    const asset = dto.asset.toUpperCase();
    const scale = await this.money.assetScale(asset);
    const totalMinor = this.parseAmount(dto.total, scale);

    const payees = await this.resolveAll(
      userId,
      dto.participants.map((p) => p.from),
    );

    const method = (dto.method ?? 'even');
    const shares = dto.participants.map((p) => ({
      ...(p.amount !== undefined ? { amountMinor: this.parseAmount(p.amount, scale) } : {}),
      ...(p.shares !== undefined ? { shares: p.shares } : {}),
    }));

    /**
     * The organiser's own share is part of the division but never a request.
     *
     * They are prepended rather than appended so that `evenShares` — which hands
     * the leftover minor units to whoever is listed first — gives the stray
     * penny to them. Charging a friend an extra cent to make the arithmetic
     * close is the wrong way round, and it is the organiser's bill.
     *
     * `custom` is excluded: there the organiser typed every share themselves,
     * so their own is already among the numbers and must sum exactly as given.
     */
    const includeMe = (dto.includeMe ?? false) && method !== 'custom';
    const amounts = splitAmounts({
      totalMinor,
      method,
      participants: includeMe ? [{ shares: 1 }, ...shares] : shares,
    });
    if (includeMe) amounts.shift();

    return this.persist(userId, idempotencyKey, {
      asset,
      scale,
      kind: 'split',
      splitMethod: method,
      // What is *owed to the organiser*, which is not the bill when they are in
      // the split. The detail screen's progress bar compares settled against
      // this, so billing 400 and only ever asking for 300 would leave a fully
      // paid split showing 75%.
      totalMinor: amounts.reduce((a, b) => a + b, 0n),
      payees,
      amounts,
      note: dto.note,
      expiresInDays: dto.expiresInDays,
    });
  }

  private async persist(
    userId: string,
    idempotencyKey: string,
    input: {
      asset: string;
      scale: number;
      kind: 'single' | 'split';
      splitMethod: SplitMethod | null;
      totalMinor: bigint;
      payees: Array<{ userId: string; displayName: string }>;
      amounts: bigint[];
      note?: string | undefined;
      expiresInDays?: number | undefined;
    },
  ): Promise<RequestView> {
    const requestHash = fingerprint(
      input.asset,
      input.totalMinor,
      input.payees.map((p) => p.userId),
      input.amounts,
      input.note,
    );

    const existing = await this.findByKey(userId, idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new DomainError(
          ErrorCode.IDEMPOTENCY_CONFLICT,
          'This Idempotency-Key was already used for a different request.',
        );
      }
      return this.view(userId, existing.id);
    }

    const usdMinor = await this.money
      .usdValueMinor(input.asset, input.totalMinor)
      .catch(() => 0n); // A request moves no money; valuation is for reporting only.

    const expiresAt = new Date(
      Date.now() + (input.expiresInDays ?? DEFAULT_EXPIRY_DAYS) * 24 * 60 * 60 * 1000,
    );

    const requestId = await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(paymentRequests)
        .values({
          requesterUserId: userId,
          kind: input.kind,
          asset: input.asset,
          totalMinor: input.totalMinor.toString(),
          usdMinor: usdMinor.toString(),
          splitMethod: input.splitMethod,
          status: 'pending',
          note: input.note ?? null,
          expiresAt,
          idempotencyKey,
          requestHash,
          traceId: TraceContext.get()?.traceId ?? null,
        })
        .returning();

      await tx.insert(paymentRequestItems).values(
        input.payees.map((p, i) => ({
          requestId: created.id,
          payeeUserId: p.userId,
          amountMinor: input.amounts[i].toString(),
          position: i,
        })),
      );

      // Same transaction as the state change, per the outbox contract.
      await tx.insert(outbox).values({
        topic: Topics.pay.requestCreated,
        payload: buildEvent({
          type: Topics.pay.requestCreated,
          aggregateId: created.id,
          traceId: TraceContext.get()?.traceId ?? created.id,
          actor: userId,
          payload: {
            requestId: created.id,
            fromUserId: userId,
            toUserIds: input.payees.map((p) => p.userId),
            asset: input.asset,
            amount: toMajor(input.totalMinor, input.scale),
            /**
             * Per-person shares, beyond the catalogued fields (the contract is
             * `.passthrough()`, so this is a backward-compatible addition).
             *
             * Carried because the notification each participant receives has to
             * say what *they* owe: "you owe 33.34" is actionable, "the bill was
             * 100.00" is trivia. Without it the relay would need a second
             * database read per event to say anything useful.
             */
            shares: input.payees.map((p, i) => ({
              payeeUserId: p.userId,
              amount: toMajor(input.amounts[i], input.scale),
            })),
            ...(input.note ? { note: input.note } : {}),
            // The catalogue lets a split be identified separately from the
            // request that carries it. In this product a split with no request
            // is not a thing that exists, so the request *is* the split and the
            // two ids are the same — stated here rather than left to be
            // inferred by a consumer.
            ...(input.kind === 'split' ? { splitId: created.id } : {}),
          },
        }),
      });

      return created.id;
    });

    return this.view(userId, requestId);
  }

  // --- Settlement -----------------------------------------------------------

  /**
   * Pays the caller's share.
   *
   * Runs through `P2pService.sendResolved`, so a request payment gets the same
   * idempotency, risk assessment and crash recovery as a direct send — it *is*
   * a direct send, with a reason attached. The ledger key is derived from the
   * item id, so a double-tap or a network retry settles once.
   */
  async pay(ctx: SendContext, requestId: string): Promise<{ payment: PaymentView; request: RequestView }> {
    const request = await this.load(requestId);
    const item = await this.myItem(requestId, ctx.userId);

    if (request.status === 'cancelled') {
      throw new DomainError(ErrorCode.CONFLICT, 'This request was cancelled');
    }
    if (request.status === 'expired' || this.isExpired(request)) {
      throw new DomainError(ErrorCode.CONFLICT, 'This request has expired');
    }
    if (item.status === 'declined') {
      throw new DomainError(ErrorCode.CONFLICT, 'You already declined this request');
    }

    const [requester] = await this.namesFor([request.requesterUserId]);
    const payment = await this.p2p.sendResolved(
      // Derived from the item, not supplied by the caller: two taps on "Pay"
      // must settle once, and the client cannot be trusted to reuse a key.
      { ...ctx, idempotencyKey: `request-item:${item.id}` },
      {
        userId: request.requesterUserId,
        displayName: requester?.name ?? 'FinFusion user',
        tag: null,
        avatarKey: null,
        // The requester's id came from the request, not from a handle lookup.
        matchedOn: 'direct',
      },
      {
        asset: request.asset,
        amountMinor: BigInt(item.amountMinor),
        note: request.note ?? undefined,
        channel: 'contact',
        kind: 'request',
      },
    );

    // Only mark the item paid once the money has actually settled. A payment
    // left `pending` by an unreachable ledger must not close out the request —
    // the organiser would stop chasing someone who has not paid.
    if (payment.status === 'settled' && item.status !== 'paid') {
      await this.db
        .update(paymentRequestItems)
        .set({ status: 'paid', paymentId: payment.id, updatedAt: new Date() })
        .where(and(eq(paymentRequestItems.id, item.id), eq(paymentRequestItems.status, 'pending')));
      await this.rollUpStatus(requestId);
    }

    return { payment, request: await this.view(ctx.userId, requestId) };
  }

  async decline(userId: string, requestId: string): Promise<RequestView> {
    const item = await this.myItem(requestId, userId);
    if (item.status === 'paid') {
      throw new DomainError(ErrorCode.CONFLICT, 'You already paid this request');
    }
    await this.db
      .update(paymentRequestItems)
      .set({ status: 'declined', declinedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(paymentRequestItems.id, item.id), eq(paymentRequestItems.status, 'pending')));
    await this.rollUpStatus(requestId);
    return this.view(userId, requestId);
  }

  async cancel(userId: string, requestId: string): Promise<RequestView> {
    const request = await this.load(requestId);
    if (request.requesterUserId !== userId) {
      throw new ForbiddenException('Only the requester can cancel this');
    }
    if (request.status === 'completed') {
      throw new DomainError(ErrorCode.CONFLICT, 'This request is already fully paid');
    }

    await this.db.transaction(async (tx) => {
      await tx
        .update(paymentRequests)
        .set({ status: 'cancelled', cancelledAt: new Date(), updatedAt: new Date() })
        .where(eq(paymentRequests.id, requestId));
      // Outstanding shares are cancelled; shares already paid stay paid,
      // because that money moved and cancelling cannot un-move it.
      await tx
        .update(paymentRequestItems)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(
          and(
            eq(paymentRequestItems.requestId, requestId),
            eq(paymentRequestItems.status, 'pending'),
          ),
        );
    });

    return this.view(userId, requestId);
  }

  /**
   * Nudges the participants who have not settled.
   *
   * Rate-limited per participant, and capped. A reminder the recipient cannot
   * turn off is indistinguishable from harassment, and "remind" is a button the
   * organiser can press repeatedly while annoyed.
   */
  async remind(userId: string, requestId: string): Promise<{ reminded: number; skipped: number }> {
    const request = await this.load(requestId);
    if (request.requesterUserId !== userId) {
      throw new ForbiddenException('Only the requester can send reminders');
    }
    if (request.status === 'completed' || request.status === 'cancelled') {
      throw new DomainError(ErrorCode.CONFLICT, `Cannot remind on a ${request.status} request`);
    }

    const items = await this.itemsOf(requestId);
    const now = Date.now();
    const due = items.filter(
      (i) =>
        i.status === 'pending' &&
        i.payeeUserId !== null &&
        i.reminderCount < MAX_REMINDERS &&
        (!i.remindedAt || now - i.remindedAt.getTime() >= REMINDER_COOLDOWN_MS),
    );

    if (due.length > 0) {
      const [requester] = await this.namesFor([userId]);
      const scale = await this.money.assetScale(request.asset);

      await this.db.transaction(async (tx) => {
        await tx
          .update(paymentRequestItems)
          .set({
            remindedAt: new Date(),
            reminderCount: sql`${paymentRequestItems.reminderCount} + 1`,
            updatedAt: new Date(),
          })
          .where(
            inArray(
              paymentRequestItems.id,
              due.map((i) => i.id),
            ),
          );

        await tx.insert(outbox).values(
          due.map((i) => ({
            topic: Topics.pay.requestReminded,
            payload: buildEvent({
              type: Topics.pay.requestReminded,
              aggregateId: requestId,
              traceId: TraceContext.get()?.traceId ?? requestId,
              actor: userId,
              payload: {
                requestId,
                itemId: i.id,
                payeeUserId: i.payeeUserId!,
                requesterName: requester?.name ?? 'Someone',
                asset: request.asset,
                amount: toMajor(BigInt(i.amountMinor), scale),
              },
            }),
          })),
        );
      });
    }

    return { reminded: due.length, skipped: items.length - due.length };
  }

  // --- Reads ----------------------------------------------------------------

  /**
   * Requests I sent (`outgoing`) or was asked to pay (`incoming`).
   *
   * Real cursor pagination per api-standards §4 — an earlier version returned
   * `hasMore: false` unconditionally, which is worse than no pagination at all:
   * a client with thirty requests would receive twenty and be told, in the
   * response envelope, that there were no more.
   *
   * The cursor is `createdAt|id`. Timestamps alone are not a safe cursor,
   * because two requests created in the same millisecond would make one of them
   * unreachable — the id breaks the tie and makes the ordering total.
   */
  async list(
    userId: string,
    direction: 'incoming' | 'outgoing',
    limit: number,
    cursor?: string,
  ): Promise<Page<RequestView>> {
    const after = parseRequestCursor(cursor);
    const keyed =
      direction === 'outgoing'
        ? await this.outgoingPage(userId, limit, after)
        : await this.incomingPage(userId, limit, after);

    const page = toPage(keyed, limit, (r) => `${r.createdAt.toISOString()}|${r.id}`);
    const views = await Promise.all(page.data.map((r) => this.view(userId, r.id)));
    return { data: views, meta: page.meta };
  }

  /** `limit + 1` rows so `toPage` can answer `hasMore` without a second COUNT. */
  private outgoingPage(userId: string, limit: number, after: RequestCursor | null) {
    return this.db
      .select({ id: paymentRequests.id, createdAt: paymentRequests.createdAt })
      .from(paymentRequests)
      .where(
        after
          ? and(
              eq(paymentRequests.requesterUserId, userId),
              sql`(${paymentRequests.createdAt}, ${paymentRequests.id}) < (${after.createdAt}, ${after.id})`,
            )
          : eq(paymentRequests.requesterUserId, userId),
      )
      .orderBy(desc(paymentRequests.createdAt), desc(paymentRequests.id))
      .limit(limit + 1);
  }

  /**
   * Incoming pages on the *request's* timestamp, not the item's, so both
   * directions order the same way and a request cannot appear in a different
   * position depending on which list you are looking at.
   */
  private incomingPage(userId: string, limit: number, after: RequestCursor | null) {
    const mine = eq(paymentRequestItems.payeeUserId, userId);
    return this.db
      .select({ id: paymentRequests.id, createdAt: paymentRequests.createdAt })
      .from(paymentRequests)
      .innerJoin(paymentRequestItems, eq(paymentRequestItems.requestId, paymentRequests.id))
      .where(
        after
          ? and(
              mine,
              sql`(${paymentRequests.createdAt}, ${paymentRequests.id}) < (${after.createdAt}, ${after.id})`,
            )
          : mine,
      )
      .orderBy(desc(paymentRequests.createdAt), desc(paymentRequests.id))
      .limit(limit + 1);
  }

  async view(viewerId: string, requestId: string): Promise<RequestView> {
    const request = await this.load(requestId);
    const items = await this.itemsOf(requestId);

    const isParticipant =
      request.requesterUserId === viewerId || items.some((i) => i.payeeUserId === viewerId);
    // 404 rather than 403: confirming that an id exists is itself a leak.
    if (!isParticipant) throw new NotFoundException('Request not found');

    // Persist the expiry the moment it is observed. Expiry is *derived* on read
    // so it can never be wrong, but leaving the row saying `pending` while the
    // API says `expired` means any reporting query disagrees with what users
    // were told. One idempotent write, and the two agree.
    if (this.isExpired(request)) await this.markExpired(request.id);

    const scale = await this.money.assetScale(request.asset);
    const names = await this.namesFor([
      request.requesterUserId,
      ...items.map((i) => i.payeeUserId).filter((x): x is string => Boolean(x)),
    ]);
    const nameOf = new Map(names.map((n) => [n.userId, n.name]));

    const paidTotal = items
      .filter((i) => i.status === 'paid')
      .reduce((sum, i) => sum + BigInt(i.amountMinor), 0n);

    return {
      id: request.id,
      kind: request.kind,
      status: this.isExpired(request) ? 'expired' : request.status,
      asset: request.asset,
      total: toMajor(BigInt(request.totalMinor), scale),
      splitMethod: request.splitMethod,
      note: request.note,
      requesterUserId: request.requesterUserId,
      requesterName: nameOf.get(request.requesterUserId) ?? null,
      expiresAt: request.expiresAt?.toISOString() ?? null,
      createdAt: request.createdAt.toISOString(),
      paidTotal: toMajor(paidTotal, scale),
      items: items.map((i) => ({
        id: i.id,
        payeeUserId: i.payeeUserId,
        payeeName: i.payeeUserId ? (nameOf.get(i.payeeUserId) ?? null) : null,
        amount: toMajor(BigInt(i.amountMinor), scale),
        status: i.status,
        paymentId: i.paymentId,
        reminderCount: i.reminderCount,
      })),
    };
  }

  // --- Internals ------------------------------------------------------------

  /**
   * Recomputes the request status from its items.
   *
   * Derived rather than incremented: an "add one to the paid count" update is
   * one lost race away from a request that says complete while somebody still
   * owes money. Counting is cheap; being wrong about who has paid is not.
   */
  private async rollUpStatus(requestId: string): Promise<void> {
    const items = await this.itemsOf(requestId);
    const open = items.filter((i) => i.status === 'pending');
    const paid = items.filter((i) => i.status === 'paid');

    let status: 'pending' | 'partial' | 'completed';
    if (open.length === 0) status = 'completed';
    else if (paid.length > 0) status = 'partial';
    else status = 'pending';

    await this.db
      .update(paymentRequests)
      .set({ status, updatedAt: new Date() })
      .where(
        and(
          eq(paymentRequests.id, requestId),
          // Never resurrect a cancelled request by settling a straggler.
          inArray(paymentRequests.status, ['pending', 'partial']),
        ),
      );
  }

  private async markExpired(requestId: string): Promise<void> {
    await this.db
      .update(paymentRequests)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          eq(paymentRequests.id, requestId),
          // Never overwrite a terminal state: a request that completed or was
          // cancelled before its date is not expired, whatever the clock says.
          inArray(paymentRequests.status, ['pending', 'partial']),
        ),
      );
  }

  private isExpired(request: { expiresAt: Date | null; status: string }): boolean {
    if (request.status === 'completed' || request.status === 'cancelled') return false;
    return Boolean(request.expiresAt && request.expiresAt.getTime() < Date.now());
  }

  private parseAmount(major: string, scale: number): bigint {
    let minor: bigint;
    try {
      minor = toMinor(major, scale);
    } catch (e) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, (e as Error).message, [
        { field: 'amount', issue: 'invalid_for_asset_scale' },
      ]);
    }
    if (minor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Amount must be greater than zero', [
        { field: 'amount', issue: 'must_be_positive' },
      ]);
    }
    return minor;
  }

  /** Resolves every handle, refusing self-requests and duplicates up front. */
  private async resolveAll(
    requesterId: string,
    handles: string[],
  ): Promise<Array<{ userId: string; displayName: string }>> {
    if (handles.length === 0) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Ask at least one person', [
        { field: 'from', issue: 'empty' },
      ]);
    }
    const resolved = await Promise.all(handles.map((h) => this.profiles.resolve(h)));

    if (resolved.some((r) => r.userId === requesterId)) {
      throw new BadRequestException('You cannot request money from yourself');
    }
    const ids = new Set(resolved.map((r) => r.userId));
    if (ids.size !== resolved.length) {
      // Two handles for one person — the detail screen would show them twice
      // and the progress bar would double-count.
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'The same person appears more than once',
        [{ field: 'from', issue: 'duplicate_participant' }],
      );
    }
    return resolved.map((r) => ({ userId: r.userId, displayName: r.displayName }));
  }

  private async namesFor(userIds: string[]): Promise<Array<{ userId: string; name: string }>> {
    const unique = [...new Set(userIds)];
    const map = await this.profiles.displayNames(unique).catch((): Record<string, string> => ({}));
    return unique.map((id) => ({ userId: id, name: map[id] ?? 'FinFusion user' }));
  }

  private async load(requestId: string) {
    const [row] = await this.db
      .select()
      .from(paymentRequests)
      .where(eq(paymentRequests.id, requestId))
      .limit(1);
    if (!row) throw new NotFoundException('Request not found');
    return row;
  }

  private itemsOf(requestId: string) {
    return this.db
      .select()
      .from(paymentRequestItems)
      .where(eq(paymentRequestItems.requestId, requestId))
      .orderBy(paymentRequestItems.position);
  }

  private async myItem(requestId: string, userId: string) {
    const [item] = await this.db
      .select()
      .from(paymentRequestItems)
      .where(
        and(
          eq(paymentRequestItems.requestId, requestId),
          eq(paymentRequestItems.payeeUserId, userId),
        ),
      )
      .limit(1);
    if (!item) throw new NotFoundException('You were not asked to pay this request');
    return item;
  }

  private async findByKey(userId: string, key: string) {
    const [row] = await this.db
      .select()
      .from(paymentRequests)
      .where(
        and(eq(paymentRequests.requesterUserId, userId), eq(paymentRequests.idempotencyKey, key)),
      )
      .limit(1);
    return row;
  }
}

interface RequestCursor {
  createdAt: string;
  id: string;
}

/**
 * Decodes a `createdAt|id` cursor.
 *
 * A malformed cursor is a 400 rather than a silent reset to page one: quietly
 * restarting the list would make a client's paging bug invisible to them while
 * they loop over the same twenty rows forever.
 */
function parseRequestCursor(raw?: string): RequestCursor | null {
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

/** Fingerprint of what was asked, so a replayed key is verifiably the same ask. */
function fingerprint(
  asset: string,
  totalMinor: bigint,
  payeeIds: string[],
  amounts: bigint[],
  note: string | undefined,
): string {
  return createHash('sha256')
    .update(
      [asset, totalMinor.toString(), payeeIds.join(','), amounts.join(','), note ?? ''].join(' '),
    )
    .digest('hex');
}

/** Re-exported so the controller can build a list envelope without importing drizzle. */
export { or };
