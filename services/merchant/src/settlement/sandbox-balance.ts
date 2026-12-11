import { sql } from 'drizzle-orm';
import type { Executor } from '../db/executor.js';

/**
 * A test-mode business's available balance, derived from its rows.
 *
 * Test mode posts nothing (ADR-014 §7), so there is no `SETTLED` account to
 * read. But the sandbox must behave like live, or it teaches the wrong thing: a
 * refund of a settled payment draws on the available balance, and live refuses
 * one the balance cannot cover. So the sandbox keeps the same books the ledger
 * would, term for term:
 *
 * - **+** what completed test settlement runs made available (S23's net, debts
 *   recovered already taken out);
 * - **−** what test refunds drew from it (S25's `SETTLED` leg);
 * - **−** what dispute freezes took from it (S26's `SETTLED` leg) — every
 *   dispute, because a lost one's frozen money went to the customer;
 * - **+** what won or withdrawn disputes returned to it (S27's `SETTLED` leg,
 *   which includes reserve and pending whose buckets had emptied meanwhile);
 * - **−** dispute fees paid (S28's second entry).
 */
export async function sandboxAvailable(tx: Executor, merchantId: string, asset: string): Promise<bigint> {
  const [row] = (await tx.execute(sql`
    SELECT
      (SELECT COALESCE(sum(s.net_minor), 0) FROM merchant.settlements s
        WHERE s.merchant_id = ${merchantId} AND s.mode = 'test' AND s.asset = ${asset} AND s.status = 'completed')
      -
      (SELECT COALESCE(sum(r.from_settled_minor), 0) FROM merchant.refunds r
        JOIN merchant.payments p ON p.id = r.payment_id
        WHERE r.merchant_id = ${merchantId} AND r.mode = 'test' AND p.asset = ${asset} AND r.status <> 'failed')
      -
      (SELECT COALESCE(sum(d.frozen_settled_minor - COALESCE(d.released_settled_minor, 0) + d.fee_paid_minor), 0)
        FROM merchant.disputes d
        WHERE d.merchant_id = ${merchantId} AND d.mode = 'test' AND d.asset = ${asset})
      AS available
  `)) as unknown as Array<{ available: string }>;
  return BigInt(row?.available ?? '0');
}

/** What test disputes hold frozen right now — the sandbox's `DISPUTED`. */
export async function sandboxDisputed(tx: Executor, merchantId: string, asset: string): Promise<bigint> {
  const [row] = (await tx.execute(sql`
    SELECT COALESCE(sum(frozen_reserve_minor + frozen_pending_minor + frozen_settled_minor), 0) AS disputed
    FROM merchant.disputes
    WHERE merchant_id = ${merchantId} AND mode = 'test' AND asset = ${asset} AND state IN ('open', 'evidence', 'review')
  `)) as unknown as Array<{ disputed: string }>;
  return BigInt(row?.disputed ?? '0');
}
