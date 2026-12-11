import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { toMajor } from '@finfusion/ledger-kit';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { linkPayments, payments, transfers } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { decodeCursor, encodeCursor, type Page } from '../common/pagination.js';
import { renderStatement } from './statement.js';

export type ActivityKind =
  | 'payment'
  | 'transfer'
  | 'link_payment'
  | 'bill'
  | 'topup'
  | 'donation'
  | 'voucher'
  | 'remittance'
  /** A wallet payment to a FinFusion merchant (M06). */
  | 'merchant_payment'
  /** A merchant's refund of one, arriving back in the wallet. */
  | 'merchant_refund'
  /** A business's settled money, withdrawn by its owner into their own wallet (P6.7, S29). */
  | 'merchant_withdrawal'
  /**
   * A card capture, refund, chargeback, or (P6.8) a chargeback reversed —
   * `category` says which. A capture and a reversal are money leaving the
   * wallet; a refund and a chargeback are money coming back.
   */
  | 'card'
  /**
   * Cash at a FinFusion agent (P7.2) — `category` is `cash_in` (money arriving
   * from the agent's float) or `cash_out` (money leaving for cash in hand, the
   * fee on top).
   */
  | 'agent_cash';
export type ActivityDirection = 'out' | 'in';

/** One side of a movement, named well enough to appear on a receipt. */
export interface ActivityParty {
  name: string;
  /** An @tag, an IBAN, or "unverified" for a guest — whatever qualifies the name. */
  detail: string | null;
  /** True when this side is the person asking. */
  isSelf: boolean;
}

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  /** Which way the money went, from the perspective of the asking user. */
  direction: ActivityDirection;
  status: string;
  asset: string;
  amount: string;
  fee: string;
  /** amount + fee for money leaving, amount for money arriving. */
  total: string;
  /**
   * **Both** sides, always. A movement has two parties and a record that names
   * only one cannot answer "who paid whom" — which is the first question anyone
   * asks of a receipt, and the reason the old single `counterparty` field was
   * wrong rather than merely thin.
   */
  from: ActivityParty;
  to: ActivityParty;
  /** The other side, for a list row that has no room for both. */
  counterparty: string;
  counterpartyDetail: string | null;
  note: string | null;
  occurredAt: string;
  entryId: string | null;
  /** Sub-kind for the UI: p2p, request, link, scheduled, wire, instant… */
  category: string;
}

/**
 * The unified transaction history behind `GET /activity` (M03 §8).
 *
 * ## Why this is a UNION rather than a table
 *
 * Four tables record money moving — `payments`, `transfers`, `link_payments`
 * and `bills` — and a person thinks of all of them as "things that happened
 * to my money". The obvious alternative is an `activity` table written to by
 * every path, but that is a second source of truth for events that already have
 * one: the day it disagrees with `payments`, there is no way to say which is
 * right. A view over the originals cannot drift.
 *
 * The cost is that pagination has to sort across the union, which is why the
 * cursor is `(occurred_at, id)` and every branch of the union produces both.
 *
 * ## Why direction is computed per viewer
 *
 * The same payment row is "sent" to one user and "received" by the other. A
 * feed that stored a direction would have to store it twice, or lie to one of
 * the two people reading it.
 */
@Injectable()
export class ActivityService {
  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly profiles: ProfileClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  async list(userId: string, limit: number, cursor?: string): Promise<Page<ActivityItem>> {
    const after = parseCursor(cursor);

    // One query, three branches. Selecting a fixed column shape from each keeps
    // the UNION legal and the ordering honest — `occurred_at` means the same
    // thing in all three.
    const rows = (await this.db.execute(sql`
      WITH feed AS (
        SELECT
          p.id                              AS id,
          'payment'::text                   AS kind,
          p.kind::text                      AS category,
          p.status::text                    AS status,
          p.asset                           AS asset,
          p.amount_minor                    AS amount_minor,
          p.fee_minor                       AS fee_minor,
          -- Both sides, resolved by the caller. Storing only "the other one"
          -- makes it impossible to say who paid whom.
          p.from_user_id                    AS from_id,
          NULL::text                        AS from_text,
          p.to_user_id                      AS to_id,
          NULL::text                        AS to_text,
          p.note                            AS note,
          p.created_at                      AS occurred_at,
          p.entry_id                        AS entry_id
        FROM payments.payments p
        WHERE p.from_user_id = ${userId} OR p.to_user_id = ${userId}

        UNION ALL

        -- A bank transfer leaves this user and lands at an IBAN that belongs to
        -- nobody in this system, so the "to" side is a title, not an id.
        SELECT
          t.id, 'transfer'::text, t.rail::text, t.status::text,
          t.asset, t.amount_minor, t.fee_minor,
          t.user_id, NULL::text,
          NULL::uuid, COALESCE(t.beneficiary_title, t.beneficiary_iban),
          NULL::text,
          t.created_at, t.settle_entry_id
        FROM payments.transfers t
        WHERE t.user_id = ${userId}

        UNION ALL

        -- Only link payments the *payee* received. A signed-in payer already
        -- appears above through the ordinary payment their send created;
        -- listing both would show one movement twice.
        SELECT
          lp.id, 'link_payment'::text, 'link'::text, 'settled'::text,
          lp.asset, lp.amount_minor, lp.fee_minor,
          lp.payer_user_id,
          CASE WHEN lp.guest THEN COALESCE(lp.guest_name, 'Someone') ELSE NULL END,
          l.payee_user_id, NULL::text,
          NULL::text,
          lp.created_at, lp.entry_id
        FROM payments.link_payments lp
        JOIN payments.payment_links l ON l.id = lp.link_id
        WHERE l.payee_user_id = ${userId}

        UNION ALL

        -- A bill goes to a company, not a user, so the "to" side is a name like
        -- the transfer branch. The amount is what the biller receives — bill
        -- plus any late surcharge — and the fee is the platform's, which is the
        -- same split every other branch uses.
        --
        -- Only bills that were actually paid or actually refused. A fetched
        -- bill is a lookup and an expired one is last month's: neither moved
        -- money, and a feed listing every reference a user typed would bury the
        -- things that did.
        --
        -- (No backticks in these comments on purpose: this is inside a JS
        -- template literal, and one closes the string.)
        SELECT
          b.id, 'bill'::text, b.category, b.status::text,
          b.asset,
          (b.amount_minor + b.surcharge_minor)::numeric, b.fee_minor,
          b.user_id, NULL::text,
          NULL::uuid, COALESCE(b.biller_name, b.biller_id),
          -- The consumer number is what a person recognises the bill by, and
          -- what a support case quotes. It earns the note column.
          b.reference,
          COALESCE(b.paid_at, b.created_at), b.entry_id
        FROM payments.bills b
        WHERE b.user_id = ${userId} AND b.status IN ('paid', 'failed')

        UNION ALL

        -- The "to" side is the number, not the operator: the number is what the
        -- money reached and what a person recognises the row by. The bundle
        -- name rides in the note column when there was one.
        SELECT
          tu.id, 'topup'::text, tu.operator_name, tu.status::text,
          tu.asset, tu.amount_minor, tu.fee_minor,
          tu.user_id, NULL::text,
          NULL::uuid, '+' || tu.msisdn,
          tu.bundle_name,
          COALESCE(tu.completed_at, tu.created_at), tu.entry_id
        FROM payments.topups tu
        WHERE tu.user_id = ${userId} AND tu.status IN ('completed', 'failed')

        UNION ALL

        SELECT
          d.id, 'donation'::text, d.cause_id, d.status::text,
          d.asset, d.amount_minor, '0'::numeric,
          d.user_id, NULL::text,
          NULL::uuid, d.cause_name,
          NULL::text,
          COALESCE(d.completed_at, d.created_at), d.entry_id
        FROM payments.donations d
        WHERE d.user_id = ${userId} AND d.status IN ('completed', 'failed')

        UNION ALL

        -- A voucher appears twice for two different people and never twice for
        -- one: the buyer sees money leaving, the redeemer sees it arriving. So
        -- the row is emitted once per side, with the viewer on the correct end
        -- of it, which is what makes the feed's direction come out right
        -- without storing a direction.
        SELECT
          v.id, 'voucher'::text, 'purchase'::text, v.status::text,
          v.asset, v.amount_minor, '0'::numeric,
          v.buyer_user_id, NULL::text,
          NULL::uuid, 'Voucher ' || v.code_prefix,
          v.note,
          v.created_at, v.purchase_entry_id
        FROM payments.vouchers v
        WHERE v.buyer_user_id = ${userId} AND v.status <> 'void'

        UNION ALL

        SELECT
          v.id, 'voucher'::text, 'redeem'::text, v.status::text,
          v.asset, v.amount_minor, '0'::numeric,
          NULL::uuid, 'Voucher ' || v.code_prefix,
          v.redeemed_by_user_id, NULL::text,
          v.note,
          v.redeemed_at, v.redeem_entry_id
        FROM payments.vouchers v
        WHERE v.redeemed_by_user_id = ${userId} AND v.status = 'redeemed'

        UNION ALL

        -- The "to" side is the recipient's name, and the amount is what *left*
        -- in the send currency — not what arrived. A feed row saying "35,277
        -- PKR" among a column of GBP would be unreadable, and the receive
        -- amount is on the transfer's own screen where the rate explains it.
        --
        -- In-flight states are included, unlike the branches above, which only
        -- show terminal ones. A transfer in flight is money
        -- the sender no longer has, and a feed that hides it until it lands
        -- shows a balance that dropped for no visible reason.
        SELECT
          r.id, 'remittance'::text, r.corridor_id, r.status::text,
          r.send_asset, r.send_minor, r.fee_minor,
          r.user_id, NULL::text,
          r.recipient_user_id, r.recipient_name,
          r.delivery::text,
          COALESCE(r.delivered_at, r.created_at),
          COALESCE(r.out_entry_id, r.fund_entry_id)
        FROM payments.remittances r
        WHERE r.user_id = ${userId}
          AND r.status IN ('funded','compliance_hold','processing','delivered','refunded')

        UNION ALL

        -- The other end of a wallet delivery, on the same principle as the
        -- voucher pair above: emitted once per side, with the viewer on the
        -- correct end, so direction comes out right without storing one.
        --
        -- Without this branch S15's second leg credits a wallet and the person
        -- it belongs to sees a balance rise with nothing in their feed to
        -- explain it. Only wallet deliveries qualify — a bank or cash-pickup
        -- recipient has no account here to show anything in.
        --
        -- The amount is the *receive* asset here, not the send asset: what
        -- arrived is the only figure that means anything to the person it
        -- arrived for, and they were charged no fee.
        SELECT
          r.id, 'remittance'::text, r.corridor_id, r.status::text,
          r.receive_asset, r.receive_minor, '0'::numeric,
          r.user_id, NULL::text,
          r.recipient_user_id, NULL::text,
          r.delivery::text,
          r.delivered_at, r.in_entry_id
        FROM payments.remittances r
        WHERE r.recipient_user_id = ${userId}
          AND r.user_id <> ${userId}
          AND r.status = 'delivered'

        UNION ALL

        -- A wallet payment to a FinFusion merchant (M06). The "to" side is the
        -- shop's name as it was at the time of paying: a receipt that renamed
        -- itself when the shop did would no longer be a record of what
        -- happened. Terminal states only, like bills; a checkout still in
        -- flight is seconds long and already counted against the limits.
        -- The category is the channel (checkout, pos, link, invoice...).
        SELECT
          mp.id, 'merchant_payment'::text, mp.source, mp.status::text,
          mp.asset, mp.amount_minor, '0'::numeric,
          mp.user_id, NULL::text,
          NULL::uuid, mp.merchant_name,
          mp.description,
          COALESCE(mp.completed_at, mp.created_at), mp.entry_id
        FROM payments.merchant_payments mp
        WHERE mp.user_id = ${userId} AND mp.status IN ('completed', 'failed')

        UNION ALL

        -- Its refunds, arriving. The merchant is the "from" side.
        SELECT
          mr.id, 'merchant_refund'::text, 'refund'::text, 'completed'::text,
          mr.asset, mr.amount_minor, '0'::numeric,
          NULL::uuid, mr.merchant_name,
          mr.user_id, NULL::text,
          NULL::text,
          mr.created_at, mr.entry_id
        FROM payments.merchant_refunds mr
        WHERE mr.user_id = ${userId}

        UNION ALL

        -- A business's withdrawal arriving in its owner's wallet (P6.7). The
        -- business is the "from" side, by its name at the time, like a refund.
        SELECT
          mw.id, 'merchant_withdrawal'::text, 'withdrawal'::text, 'completed'::text,
          mw.asset, mw.amount_minor, '0'::numeric,
          NULL::uuid, mw.merchant_name,
          mw.user_id, NULL::text,
          NULL::text,
          mw.created_at, mw.entry_id
        FROM payments.merchant_withdrawals mw
        WHERE mw.user_id = ${userId}

        UNION ALL

        -- Card money movements, projected from card-issuing's events. A capture
        -- is money leaving for the merchant; a refund or a chargeback credit is
        -- money coming back from it — so the viewer sits on the from side for
        -- one and the to side for the other, and direction comes out right
        -- without storing one. The card's last four ride in the note, which is
        -- how a person tells two cards apart in a list.
        SELECT
          ca.event_id, 'card'::text, ca.kind, 'completed'::text,
          ca.asset, ca.amount_minor, '0'::numeric,
          CASE WHEN ca.kind IN ('capture', 'chargeback_reversal') THEN ca.user_id ELSE NULL::uuid END,
          CASE WHEN ca.kind IN ('capture', 'chargeback_reversal') THEN NULL::text ELSE COALESCE(ca.merchant_name, 'Card merchant') END,
          CASE WHEN ca.kind IN ('capture', 'chargeback_reversal') THEN NULL::uuid ELSE ca.user_id END,
          CASE WHEN ca.kind IN ('capture', 'chargeback_reversal') THEN COALESCE(ca.merchant_name, 'Card merchant') ELSE NULL::text END,
          CASE WHEN ca.card_last4 IS NULL THEN NULL::text ELSE '•••• ' || ca.card_last4 END,
          ca.occurred_at, ca.entry_id
        FROM payments.card_activity ca
        WHERE ca.user_id = ${userId}

        UNION ALL

        -- Cash at a FinFusion agent (P7.2). A cash-in comes *from* the agent's
        -- shop to the customer; a cash-out goes *to* it, with the fee on top.
        -- The shop's name and code are as they were at the time.
        SELECT
          ac.id, 'agent_cash'::text, ac.kind, ac.status,
          ac.asset, ac.amount_minor, ac.fee_minor,
          CASE WHEN ac.kind = 'cash_out' THEN ac.user_id ELSE NULL::uuid END,
          CASE WHEN ac.kind = 'cash_out' THEN NULL::text ELSE ac.agent_name END,
          CASE WHEN ac.kind = 'cash_out' THEN NULL::uuid ELSE ac.user_id END,
          CASE WHEN ac.kind = 'cash_out' THEN ac.agent_name ELSE NULL::text END,
          'Agent ' || ac.agent_code,
          COALESCE(ac.completed_at, ac.created_at), ac.entry_id
        FROM payments.agent_cash ac
        WHERE ac.user_id = ${userId} AND ac.status IN ('completed', 'failed')
      )
      SELECT * FROM feed
      ${after ? sql`WHERE (occurred_at, id) < (${after.occurredAt}::timestamptz, ${after.id}::uuid)` : sql``}
      ORDER BY occurred_at DESC, id DESC
      LIMIT ${limit + 1}
    `)) as unknown as FeedRow[];

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items = await this.decorate(userId, page);

    const last = page[page.length - 1];
    return {
      data: items,
      meta: {
        nextCursor:
          hasMore && last
            ? encodeCursor(`${new Date(last.occurred_at).toISOString()}|${last.id}`)
            : null,
        hasMore,
      },
    };
  }

  /**
   * The feed as CSV, for the export on the history screen (P03 outputs) and
   * doc 16 §2's right-to-export.
   *
   * Bounded rather than streamed: an unbounded export is a denial of service
   * against your own database that any signed-in user can trigger by holding
   * down a button. The cap is generous enough to cover a real history and the
   * response says when it was hit, so the client can tell the user rather than
   * silently handing them a truncated file.
   */
  async exportCsv(userId: string, limit = 5_000): Promise<{ csv: string; rows: number; truncated: boolean }> {
    const capped = Math.min(Math.max(limit, 1), 5_000);
    const page = await this.list(userId, capped);

    const header = [
      'id', 'occurred_at', 'kind', 'category', 'direction', 'status',
      'asset', 'amount', 'fee', 'total', 'counterparty', 'note', 'ledger_entry',
    ];
    const lines = [header.join(',')];
    for (const i of page.data) {
      lines.push(
        [
          i.id, i.occurredAt, i.kind, i.category, i.direction, i.status,
          i.asset, i.amount, i.fee, i.total, i.counterparty, i.note ?? '', i.entryId ?? '',
        ]
          .map(csvCell)
          .join(','),
      );
    }

    return { csv: `${lines.join('\r\n')}\r\n`, rows: page.data.length, truncated: page.meta.hasMore };
  }

  /**
   * The same history as a PDF statement (screen 14, "export CSV/PDF").
   *
   * Capped lower than the CSV at 1,000 rows. A CSV of 5,000 lines is a file you
   * open in a spreadsheet; a PDF of 5,000 lines is 125 pages nobody reads, and
   * generating it costs real time on a request. The header says when it was
   * capped so the UI can offer the CSV instead of quietly handing over a partial
   * document.
   */
  async exportPdf(
    userId: string,
    limit = 1_000,
  ): Promise<{ pdf: Buffer; rows: number; truncated: boolean }> {
    const capped = Math.min(Math.max(limit, 1), 1_000);
    const page = await this.list(userId, capped);

    const [names, tags] = await Promise.all([
      this.profiles.displayNames([userId]).catch((): Record<string, string> => ({})),
      this.profiles.tags([userId]),
    ]);

    const pdf = renderStatement({
      ownerName: names[userId] ?? 'FinFusion user',
      ownerTag: tags[userId] ?? null,
      items: page.data,
    });

    return { pdf, rows: page.data.length, truncated: page.meta.hasMore };
  }

  /**
   * One item, by id, visible only to a party to it.
   *
   * The id could belong to any of the three tables, so the lookup runs the same
   * union filtered to one id rather than trying each table in turn — which
   * would leak, through response timing, which table an unknown id was not in.
   */
  async one(userId: string, id: string): Promise<ActivityItem> {
    if (!isUuid(id)) throw new NotFoundException('Activity not found');

    const rows = (await this.db.execute(sql`
      WITH feed AS (
        SELECT
          p.id, 'payment'::text AS kind, p.kind::text AS category,
          p.status::text AS status, p.asset, p.amount_minor, p.fee_minor,
          p.from_user_id AS from_id, NULL::text AS from_text,
          p.to_user_id AS to_id, NULL::text AS to_text,
          p.note, p.created_at AS occurred_at, p.entry_id
        FROM payments.payments p
        WHERE p.id = ${id} AND (p.from_user_id = ${userId} OR p.to_user_id = ${userId})
        UNION ALL
        SELECT t.id, 'transfer'::text, t.rail::text, t.status::text,
          t.asset, t.amount_minor, t.fee_minor,
          t.user_id, NULL::text,
          NULL::uuid, COALESCE(t.beneficiary_title, t.beneficiary_iban),
          NULL::text, t.created_at, t.settle_entry_id
        FROM payments.transfers t
        WHERE t.id = ${id} AND t.user_id = ${userId}
        UNION ALL
        SELECT lp.id, 'link_payment'::text, 'link'::text, 'settled'::text,
          lp.asset, lp.amount_minor, lp.fee_minor,
          lp.payer_user_id,
          CASE WHEN lp.guest THEN COALESCE(lp.guest_name, 'Someone') ELSE NULL END,
          l.payee_user_id, NULL::text,
          NULL::text, lp.created_at, lp.entry_id
        FROM payments.link_payments lp
        JOIN payments.payment_links l ON l.id = lp.link_id
        WHERE lp.id = ${id} AND l.payee_user_id = ${userId}
        UNION ALL
        SELECT b.id, 'bill'::text, b.category, b.status::text,
          b.asset, (b.amount_minor + b.surcharge_minor)::numeric, b.fee_minor,
          b.user_id, NULL::text,
          NULL::uuid, COALESCE(b.biller_name, b.biller_id),
          b.reference, COALESCE(b.paid_at, b.created_at), b.entry_id
        FROM payments.bills b
        WHERE b.id = ${id} AND b.user_id = ${userId} AND b.status IN ('paid', 'failed')
        UNION ALL
        SELECT tu.id, 'topup'::text, tu.operator_name, tu.status::text,
          tu.asset, tu.amount_minor, tu.fee_minor,
          tu.user_id, NULL::text, NULL::uuid, '+' || tu.msisdn,
          tu.bundle_name, COALESCE(tu.completed_at, tu.created_at), tu.entry_id
        FROM payments.topups tu
        WHERE tu.id = ${id} AND tu.user_id = ${userId} AND tu.status IN ('completed', 'failed')
        UNION ALL
        SELECT d.id, 'donation'::text, d.cause_id, d.status::text,
          d.asset, d.amount_minor, '0'::numeric,
          d.user_id, NULL::text, NULL::uuid, d.cause_name,
          NULL::text, COALESCE(d.completed_at, d.created_at), d.entry_id
        FROM payments.donations d
        WHERE d.id = ${id} AND d.user_id = ${userId} AND d.status IN ('completed', 'failed')
        UNION ALL
        -- Both sides, as in the feed. The two conditions are mutually exclusive
        -- for any one viewer, so the LIMIT 1 below is never choosing between
        -- them. Only 'delivered' here, unlike the feed: this query backs the
        -- receipt, and a receipt for a transfer still in flight would be a
        -- document asserting something that has not happened.
        SELECT r.id, 'remittance'::text, r.corridor_id, r.status::text,
          r.send_asset, r.send_minor, r.fee_minor,
          r.user_id, NULL::text, r.recipient_user_id, r.recipient_name,
          r.delivery::text, COALESCE(r.delivered_at, r.created_at),
          COALESCE(r.out_entry_id, r.fund_entry_id)
        FROM payments.remittances r
        WHERE r.id = ${id} AND r.user_id = ${userId} AND r.status = 'delivered'
        UNION ALL
        SELECT r.id, 'remittance'::text, r.corridor_id, r.status::text,
          r.receive_asset, r.receive_minor, '0'::numeric,
          r.user_id, NULL::text, r.recipient_user_id, NULL::text,
          r.delivery::text, r.delivered_at, r.in_entry_id
        FROM payments.remittances r
        WHERE r.id = ${id} AND r.recipient_user_id = ${userId}
          AND r.user_id <> ${userId} AND r.status = 'delivered'
        UNION ALL
        SELECT mp.id, 'merchant_payment'::text, mp.source, mp.status::text,
          mp.asset, mp.amount_minor, '0'::numeric,
          mp.user_id, NULL::text, NULL::uuid, mp.merchant_name,
          mp.description, COALESCE(mp.completed_at, mp.created_at), mp.entry_id
        FROM payments.merchant_payments mp
        WHERE mp.id = ${id} AND mp.user_id = ${userId} AND mp.status IN ('completed', 'failed')
        UNION ALL
        SELECT mr.id, 'merchant_refund'::text, 'refund'::text, 'completed'::text,
          mr.asset, mr.amount_minor, '0'::numeric,
          NULL::uuid, mr.merchant_name, mr.user_id, NULL::text,
          NULL::text, mr.created_at, mr.entry_id
        FROM payments.merchant_refunds mr
        WHERE mr.id = ${id} AND mr.user_id = ${userId}
        UNION ALL
        SELECT mw.id, 'merchant_withdrawal'::text, 'withdrawal'::text, 'completed'::text,
          mw.asset, mw.amount_minor, '0'::numeric,
          NULL::uuid, mw.merchant_name, mw.user_id, NULL::text,
          NULL::text, mw.created_at, mw.entry_id
        FROM payments.merchant_withdrawals mw
        WHERE mw.id = ${id} AND mw.user_id = ${userId}
        UNION ALL
        SELECT ca.event_id, 'card'::text, ca.kind, 'completed'::text,
          ca.asset, ca.amount_minor, '0'::numeric,
          CASE WHEN ca.kind IN ('capture', 'chargeback_reversal') THEN ca.user_id ELSE NULL::uuid END,
          CASE WHEN ca.kind IN ('capture', 'chargeback_reversal') THEN NULL::text ELSE COALESCE(ca.merchant_name, 'Card merchant') END,
          CASE WHEN ca.kind IN ('capture', 'chargeback_reversal') THEN NULL::uuid ELSE ca.user_id END,
          CASE WHEN ca.kind IN ('capture', 'chargeback_reversal') THEN COALESCE(ca.merchant_name, 'Card merchant') ELSE NULL::text END,
          CASE WHEN ca.card_last4 IS NULL THEN NULL::text ELSE '•••• ' || ca.card_last4 END,
          ca.occurred_at, ca.entry_id
        FROM payments.card_activity ca
        WHERE ca.event_id = ${id} AND ca.user_id = ${userId}
        UNION ALL
        SELECT ac.id, 'agent_cash'::text, ac.kind, ac.status,
          ac.asset, ac.amount_minor, ac.fee_minor,
          CASE WHEN ac.kind = 'cash_out' THEN ac.user_id ELSE NULL::uuid END,
          CASE WHEN ac.kind = 'cash_out' THEN NULL::text ELSE ac.agent_name END,
          CASE WHEN ac.kind = 'cash_out' THEN NULL::uuid ELSE ac.user_id END,
          CASE WHEN ac.kind = 'cash_out' THEN ac.agent_name ELSE NULL::text END,
          'Agent ' || ac.agent_code,
          COALESCE(ac.completed_at, ac.created_at), ac.entry_id
        FROM payments.agent_cash ac
        WHERE ac.id = ${id} AND ac.user_id = ${userId} AND ac.status IN ('completed', 'failed')
      )
      SELECT * FROM feed LIMIT 1
    `)) as unknown as FeedRow[];

    const row = rows[0];
    // 404 rather than 403: an id that exists should not be distinguishable from
    // one that does not by anyone who is not a party to it.
    if (!row) throw new NotFoundException('Activity not found');

    const [item] = await this.decorate(userId, [row]);
    return item;
  }

  /** Resolves both parties' names and formats money, in one pass per page. */
  private async decorate(viewerId: string, rows: FeedRow[]): Promise<ActivityItem[]> {
    // Both sides *and* the viewer: a receipt names the reader too, so "From
    // Ayesha Khan" is not left as "From you".
    const ids = [
      ...new Set([viewerId, ...rows.flatMap((r) => [r.from_id, r.to_id])].filter(Boolean)),
    ] as string[];
    // One lookup for the whole page rather than one per row — a 20-item feed
    // would otherwise be 20 round trips to the profile service.
    const names = ids.length
      ? await this.profiles.displayNames(ids).catch((): Record<string, string> => ({}))
      : {};

    const assets = [...new Set(rows.map((r) => r.asset))];
    const scales = new Map<string, number>();
    await Promise.all(
      assets.map(async (a) => scales.set(a, await this.money.assetScale(a).catch(() => 2))),
    );

    const party = (id: string | null, text: string | null, kind: ActivityKind): ActivityParty => ({
      name: text ?? (id ? (names[id] ?? 'a FinFusion user') : 'Unknown'),
      // A guest's name is self-declared and never verified, so it is labelled
      // rather than presented as though the platform vouched for it.
      detail: !id && text && kind === 'link_payment' ? 'unverified' : null,
      isSelf: Boolean(id) && id === viewerId,
    });

    return rows.map((r) => {
      const scale = scales.get(r.asset) ?? 2;
      const amount = BigInt(r.amount_minor);
      const fee = BigInt(r.fee_minor ?? '0');
      // Derived here rather than in SQL, so the three branches of the union do
      // not each need their own CASE — and so it cannot disagree between them.
      const direction: ActivityDirection = r.from_id === viewerId ? 'out' : 'in';
      // Money leaving costs the fee on top; money arriving has it deducted
      // already, so the total a person cares about differs by direction.
      const total = direction === 'out' ? amount + fee : amount - fee;

      const from = party(r.from_id, r.from_text, r.kind);
      const to = party(r.to_id, r.to_text, r.kind);
      const other = direction === 'out' ? to : from;

      return {
        id: r.id,
        kind: r.kind,
        direction,
        status: r.status,
        asset: r.asset,
        amount: toMajor(amount, scale),
        fee: toMajor(fee, scale),
        total: toMajor(total < 0n ? 0n : total, scale),
        from,
        to,
        counterparty: other.name,
        counterpartyDetail: other.detail,
        note: r.note,
        occurredAt: new Date(r.occurred_at).toISOString(),
        entryId: r.entry_id,
        category: r.category,
      };
    });
  }
}

interface FeedRow {
  id: string;
  kind: ActivityKind;
  category: string;
  status: string;
  asset: string;
  amount_minor: string;
  fee_minor: string | null;
  /** Null when the payer is outside the system (a guest). */
  from_id: string | null;
  from_text: string | null;
  /** Null when the payee is outside the system (a bank beneficiary). */
  to_id: string | null;
  to_text: string | null;
  note: string | null;
  occurred_at: string | Date;
  entry_id: string | null;
}

/**
 * Renders one CSV cell, defusing spreadsheet formula injection.
 *
 * A note reading `=HYPERLINK("http://evil","Click")` is just text here, but Excel
 * and Sheets treat a leading `=`, `+`, `-`, `@`, tab or CR as the start of a
 * formula — so an attacker who can set a payment note can execute something in
 * the *recipient's* spreadsheet when they export their history. Since a note is
 * attacker-controlled and lands in a file another person opens, this is a real
 * path and not a theoretical one.
 *
 * Prefixing with a single quote is the conventional defence: spreadsheets treat
 * the rest as literal text, and a plain-text reader sees one stray character
 * rather than a formula.
 */
function csvCell(value: string): string {
  const s = String(value ?? '');
  const defused = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  // Quote whenever the cell could otherwise break the row, and double any
  // embedded quotes per RFC 4180.
  return /[",\r\n]/.test(defused) ? `"${defused.replace(/"/g, '""')}"` : defused;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

function parseCursor(raw?: string): { occurredAt: string; id: string } | null {
  const decoded = decodeCursor(raw);
  if (!decoded) return null;
  const sep = decoded.lastIndexOf('|');
  const occurredAt = sep === -1 ? '' : decoded.slice(0, sep);
  const id = sep === -1 ? '' : decoded.slice(sep + 1);
  if (!occurredAt || !id || Number.isNaN(Date.parse(occurredAt)) || !isUuid(id)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Invalid cursor', [
      { field: 'cursor', issue: 'malformed' },
    ]);
  }
  return { occurredAt, id };
}

void and;
void or;
void eq;
void payments;
void transfers;
void linkPayments;
