import { randomInt } from 'node:crypto';
import { bpsOf } from '../common/money.js';

/**
 * The rewards arithmetic, apart from the database so every rule can be read —
 * and tested — on its own. Every amount is PKR paisa (ADR-006: never a float).
 */

/** S36: a percentage of what was paid, never more than the campaign's cap. */
export function cashbackFor(amountMinor: bigint, percentBps: number, capMinor: bigint): bigint {
  const pct = bpsOf(amountMinor, percentBps);
  return pct < capMinor ? pct : capMinor;
}

/**
 * S37: whole points for whole units of spend — Rs 1,550 is 15 points, not 15.5
 * — and what they are worth.
 */
export function pointsFor(amountMinor: bigint, unitMinor: bigint, pointValueMinor: bigint): { points: bigint; valueMinor: bigint } {
  if (amountMinor <= 0n || unitMinor <= 0n) return { points: 0n, valueMinor: 0n };
  const points = amountMinor / unitMinor;
  return { points, valueMinor: points * pointValueMinor };
}

/**
 * The inviter's reward for one more friend (ADR-019 §2): Rs 200 for the 1st to
 * 4th, Rs 300 for the 5th to 9th, Rs 500 from the 10th. `rewardedBefore` is how
 * many of their referrals had already paid out.
 */
export function referralInviterReward(rewardedBefore: number, tiers: readonly bigint[]): bigint {
  const [first = 0n, second = first, third = second] = tiers;
  const nth = rewardedBefore + 1;
  if (nth >= 10) return third;
  if (nth >= 5) return second;
  return first;
}

/** The referral tiers as the screen shows them. */
export function referralTiers(tiers: readonly bigint[]): Array<{ from: number; to: number | null; amountMinor: bigint }> {
  const [first = 0n, second = first, third = second] = tiers;
  return [
    { from: 1, to: 4, amountMinor: first },
    { from: 5, to: 9, amountMinor: second },
    { from: 10, to: null, amountMinor: third },
  ];
}

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

/**
 * The Pakistan week `at` falls in, Monday to Sunday, as an ISO week key
 * ("2026-W45"), and when it began. Missions with a weekly target reset at
 * Monday 00:00 in Pakistan.
 */
export function pktWeek(at: Date): { key: string; start: Date } {
  const local = new Date(at.getTime() + PKT_OFFSET_MS);
  const dow = (local.getUTCDay() + 6) % 7; // Monday = 0
  const mondayLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - dow * DAY_MS;
  const start = new Date(mondayLocal - PKT_OFFSET_MS);
  // ISO week number: the week with the year's first Thursday is week 1.
  const thursday = new Date(mondayLocal + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const jan1 = Date.UTC(year, 0, 1);
  const week = Math.floor((thursday.getTime() - jan1) / DAY_MS / 7) + 1;
  return { key: `${year}-W${String(week).padStart(2, '0')}`, start };
}

/** The week before `key`'s week — for counting a streak backwards. */
export function previousWeek(start: Date): { key: string; start: Date } {
  return pktWeek(new Date(start.getTime() - DAY_MS));
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I: read aloud, typed by hand

/** A referral code: FF and six characters nobody misreads. */
export function newReferralCode(): string {
  let out = 'FF';
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
  return out;
}

/** A promo code as people type it: trimmed, upper-case, spaces and dashes dropped. */
export function normalisePromo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase().replace(/[\s-]+/g, '');
  return /^[A-Z0-9]{4,20}$/.test(code) ? code : null;
}

/** A decimal string from an event payload ("1500.00") to paisa — PKR only; anything else is not a rupee. */
export function pkrMinor(asset: unknown, amount: unknown): bigint {
  if (asset !== 'PKR' || typeof amount !== 'string') return 0n;
  const m = /^(\d{1,15})(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!m) return 0n;
  return BigInt(m[1] + (m[2] ?? '').padEnd(2, '0'));
}
