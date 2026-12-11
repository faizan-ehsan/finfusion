import { describe, expect, it } from 'vitest';
import {
  ALERT_COOLDOWN_MS,
  RULE_COOLDOWN_MS,
  autoConvertIdempotencyKey,
  cooledDown,
  crossed,
  shouldFireAlert,
  shouldRunRule,
  type AlertLike,
  type RuleLike,
} from '../rule.evaluator.js';

const NOW = Date.UTC(2026, 6, 29, 12, 0, 0);
const alert = (over: Partial<AlertLike> = {}): AlertLike => ({
  active: true,
  direction: 'above',
  thresholdRate: '280',
  lastFiredAt: null,
  ...over,
});
const rule = (over: Partial<RuleLike> = {}): RuleLike => ({
  enabled: true,
  direction: 'above',
  thresholdRate: '280',
  lastRunAt: null,
  ...over,
});

describe('crossed', () => {
  it('fires "above" only when strictly above', () => {
    expect(crossed('above', 281, 280)).toBe(true);
    expect(crossed('above', 279, 280)).toBe(false);
  });

  it('fires "below" only when strictly below', () => {
    expect(crossed('below', 279, 280)).toBe(true);
    expect(crossed('below', 281, 280)).toBe(false);
  });

  it('does NOT fire when the rate sits exactly on the threshold', () => {
    // Using >= here would make a flat market re-fire every tick.
    expect(crossed('above', 280, 280)).toBe(false);
    expect(crossed('below', 280, 280)).toBe(false);
  });
});

describe('cooledDown', () => {
  it('is true when it has never run', () => {
    expect(cooledDown(null, NOW, ALERT_COOLDOWN_MS)).toBe(true);
  });

  it('is false inside the window and true at the boundary', () => {
    const justFired = new Date(NOW - ALERT_COOLDOWN_MS + 1);
    expect(cooledDown(justFired, NOW, ALERT_COOLDOWN_MS)).toBe(false);
    const exactly = new Date(NOW - ALERT_COOLDOWN_MS);
    expect(cooledDown(exactly, NOW, ALERT_COOLDOWN_MS)).toBe(true);
  });
});

describe('shouldFireAlert', () => {
  it('fires when active, crossed and cooled down', () => {
    expect(shouldFireAlert(alert(), 285, NOW)).toBe(true);
  });

  it('never fires an inactive alert, even when crossed', () => {
    expect(shouldFireAlert(alert({ active: false }), 285, NOW)).toBe(false);
  });

  it('respects the 10-minute cooldown', () => {
    const recent = alert({ lastFiredAt: new Date(NOW - 60_000) });
    expect(shouldFireAlert(recent, 285, NOW)).toBe(false);
    const old = alert({ lastFiredAt: new Date(NOW - ALERT_COOLDOWN_MS - 1) });
    expect(shouldFireAlert(old, 285, NOW)).toBe(true);
  });

  it('does not fire when the threshold is not crossed', () => {
    expect(shouldFireAlert(alert(), 275, NOW)).toBe(false);
    expect(shouldFireAlert(alert({ direction: 'below' }), 285, NOW)).toBe(false);
  });

  it('refuses to act on a non-numeric threshold or rate', () => {
    // A corrupt row must be inert, not throw and not fire.
    expect(shouldFireAlert(alert({ thresholdRate: 'abc' }), 285, NOW)).toBe(false);
    expect(shouldFireAlert(alert(), Number.NaN, NOW)).toBe(false);
  });
});

describe('shouldRunRule', () => {
  it('runs when enabled, crossed and cooled down', () => {
    expect(shouldRunRule(rule(), 285, NOW)).toBe(true);
  });

  it('never runs a disabled rule', () => {
    expect(shouldRunRule(rule({ enabled: false }), 285, NOW)).toBe(false);
  });

  it('respects the 1-hour cooldown', () => {
    const recent = rule({ lastRunAt: new Date(NOW - 30 * 60 * 1000) });
    expect(shouldRunRule(recent, 285, NOW)).toBe(false);
    const old = rule({ lastRunAt: new Date(NOW - RULE_COOLDOWN_MS - 1) });
    expect(shouldRunRule(old, 285, NOW)).toBe(true);
  });

  it('handles "below" rules symmetrically', () => {
    const below = rule({ direction: 'below', thresholdRate: '250' });
    expect(shouldRunRule(below, 240, NOW)).toBe(true);
    expect(shouldRunRule(below, 260, NOW)).toBe(false);
  });
});

describe('autoConvertIdempotencyKey', () => {
  it('is stable within a cooldown window', () => {
    const a = autoConvertIdempotencyKey('rule-1', NOW);
    const b = autoConvertIdempotencyKey('rule-1', NOW + RULE_COOLDOWN_MS - 1);
    expect(a).toBe(b);
  });

  it('changes in the next window', () => {
    const a = autoConvertIdempotencyKey('rule-1', NOW);
    const b = autoConvertIdempotencyKey('rule-1', NOW + RULE_COOLDOWN_MS);
    expect(a).not.toBe(b);
  });

  it('is distinct per rule', () => {
    expect(autoConvertIdempotencyKey('rule-1', NOW)).not.toBe(
      autoConvertIdempotencyKey('rule-2', NOW),
    );
  });

  it('duplicate ticks in one window collapse to a single key', () => {
    // This is what stops a restart or an overlapping tick converting twice:
    // the ledger dedupes on this key.
    const keys = new Set(
      [0, 1_000, 60_000, RULE_COOLDOWN_MS - 1].map((d) =>
        autoConvertIdempotencyKey('rule-1', NOW - (NOW % RULE_COOLDOWN_MS) + d),
      ),
    );
    expect(keys.size).toBe(1);
  });
});
