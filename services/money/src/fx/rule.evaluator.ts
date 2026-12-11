/**
 * Pure decision logic for rate alerts and auto-convert rules (M02 §4/§10).
 *
 * Extracted from `fx.jobs.ts` so the "should this fire?" question can be tested
 * exhaustively without a database, a clock, or a running service. The job class
 * keeps the I/O; this file keeps the rules.
 */

export type Direction = 'above' | 'below';

/** Don't re-fire the same alert within this window. */
export const ALERT_COOLDOWN_MS = 10 * 60 * 1000;
/** At most one auto-convert per rule per window. */
export const RULE_COOLDOWN_MS = 60 * 60 * 1000;

export interface AlertLike {
  active: boolean;
  direction: Direction;
  thresholdRate: string;
  lastFiredAt: Date | null;
}

export interface RuleLike {
  enabled: boolean;
  direction: Direction;
  thresholdRate: string;
  lastRunAt: Date | null;
}

/**
 * Has the rate crossed the threshold?
 *
 * Strict comparison on purpose: a rate sitting exactly on the threshold has not
 * gone "above" it. Using `>=` would make an alert fire repeatedly on a flat
 * market the moment the rate touched the line.
 */
export function crossed(direction: Direction, rate: number, threshold: number): boolean {
  return direction === 'above' ? rate > threshold : rate < threshold;
}

/** True once `cooldownMs` has elapsed since `last` (or if it never ran). */
export function cooledDown(last: Date | null, now: number, cooldownMs: number): boolean {
  if (!last) return true;
  return now - last.getTime() >= cooldownMs;
}

/** Should this alert fire on this tick? */
export function shouldFireAlert(alert: AlertLike, rate: number, now: number): boolean {
  if (!alert.active) return false;
  if (!cooledDown(alert.lastFiredAt, now, ALERT_COOLDOWN_MS)) return false;
  const threshold = Number(alert.thresholdRate);
  if (!Number.isFinite(threshold) || !Number.isFinite(rate)) return false;
  return crossed(alert.direction, rate, threshold);
}

/** Should this auto-convert rule run on this tick? */
export function shouldRunRule(rule: RuleLike, rate: number, now: number): boolean {
  if (!rule.enabled) return false;
  if (!cooledDown(rule.lastRunAt, now, RULE_COOLDOWN_MS)) return false;
  const threshold = Number(rule.thresholdRate);
  if (!Number.isFinite(threshold) || !Number.isFinite(rate)) return false;
  return crossed(rule.direction, rate, threshold);
}

/**
 * Stable idempotency key for an auto-convert.
 *
 * Bucketing by the cooldown window is what makes the rule safe against
 * duplicate ticks, service restarts and clock jitter: two evaluations inside the
 * same hour produce the same key, so the ledger's replay guard collapses them
 * into one entry rather than converting twice.
 */
export function autoConvertIdempotencyKey(ruleId: string, now: number): string {
  return `auto-rule:${ruleId}:${Math.floor(now / RULE_COOLDOWN_MS)}`;
}
