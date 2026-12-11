import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PAYLOAD_CONTRACTS, envelopeSchema, validateEvent } from '../contracts.js';
import { TOPICS, envelope } from '../envelope.js';

/**
 * Contract tests (doc 14 §4). These pin the *published* shape of every event.
 * If a producer change breaks one, the break surfaces here — not in a
 * downstream service six weeks later.
 */
const uuid = () => randomUUID();

describe('event envelope', () => {
  it('accepts a well-formed envelope', () => {
    const e = envelope({ type: TOPICS.walletOpened, aggregateId: 'w1', payload: { a: 1 } });
    expect(envelopeSchema.safeParse(e).success).toBe(true);
  });

  it('defaults version to 1 and actor to system', () => {
    const e = envelope({ type: TOPICS.walletOpened, aggregateId: 'w1', payload: {} });
    expect(e.version).toBe(1);
    expect(e.actor).toBe('system');
    expect(e.traceId).toBeNull();
  });

  it('gives every event a distinct id (the consumer dedupe key)', () => {
    const ids = new Set(
      Array.from({ length: 50 }, () =>
        envelope({ type: TOPICS.walletOpened, aggregateId: 'w', payload: {} }).id,
      ),
    );
    expect(ids.size).toBe(50);
  });

  it('rejects an envelope missing any required field', () => {
    const good = envelope({ type: TOPICS.walletOpened, aggregateId: 'w1', payload: {} });
    for (const key of ['id', 'type', 'version', 'occurredAt', 'aggregateId', 'actor', 'payload']) {
      const broken = { ...good } as Record<string, unknown>;
      delete broken[key];
      expect(envelopeSchema.safeParse(broken).success, `missing ${key} should fail`).toBe(false);
    }
  });
});

describe('catalogue coverage', () => {
  it('every topic has a payload contract, with no orphans either way', () => {
    const topics = new Set<string>(Object.values(TOPICS));
    const contracted = new Set(Object.keys(PAYLOAD_CONTRACTS));
    expect([...topics].filter((t) => !contracted.has(t))).toEqual([]);
    expect([...contracted].filter((t) => !topics.has(t))).toEqual([]);
  });
});

/** One valid sample per topic — these double as the documented example payloads. */
const SAMPLES: Record<string, Record<string, unknown>> = {
  [TOPICS.ledgerEntryPosted]: {
    entryId: uuid(),
    type: 'fx_convert_out',
    userIds: ['u1'],
    assets: ['USD'],
  },
  [TOPICS.ledgerInvariantBreached]: {
    checkedAt: new Date().toISOString(),
    drift: [{ asset: 'USD', delta: '100' }],
  },
  [TOPICS.walletOpened]: { userId: 'u1', asset: 'EUR' },
  [TOPICS.walletClosed]: { userId: 'u1', asset: 'EUR' },
  [TOPICS.fxQuoteIssued]: {
    quoteId: uuid(),
    userId: 'u1',
    pair: 'USD/PKR',
    rate: '277.50',
    spreadBps: 50,
    expiresAt: new Date().toISOString(),
  },
  [TOPICS.fxConverted]: {
    auto: false,
    quoteId: uuid(),
    userId: 'u1',
    pair: 'USD/PKR',
    fromAsset: 'USD',
    toAsset: 'PKR',
    fromAmount: '100.00',
    toAmount: '27612.00',
    rate: '277.50',
  },
  [TOPICS.fxAlertTriggered]: {
    alertId: uuid(),
    userId: 'u1',
    pair: 'USD/PKR',
    rate: '277.50',
    threshold: '250.00',
    direction: 'above',
  },
  [TOPICS.walletDemoFunded]: {
    userId: 'u1',
    funded: [{ asset: 'USD', amount: '10000' }],
  },
};

describe('payload contracts', () => {
  for (const [topic, payload] of Object.entries(SAMPLES)) {
    it(`${topic} accepts its documented payload`, () => {
      const e = envelope({ type: topic, aggregateId: 'agg', actor: 'u1', payload });
      const result = validateEvent(topic, e);
      expect(result.ok, result.ok ? '' : JSON.stringify(result.error)).toBe(true);
    });

    it(`${topic} tolerates an added field (BACKWARD compatible)`, () => {
      const e = envelope({
        type: topic,
        aggregateId: 'agg',
        payload: { ...payload, someFutureField: 'x' },
      });
      expect(validateEvent(topic, e).ok).toBe(true);
    });

    it(`${topic} rejects a payload with a required field removed`, () => {
      const [firstKey, ...rest] = Object.keys(payload);
      const trimmed = Object.fromEntries(rest.map((k) => [k, payload[k]]));
      const e = envelope({ type: topic, aggregateId: 'agg', payload: trimmed });
      expect(validateEvent(topic, e).ok, `dropping ${firstKey} should fail`).toBe(false);
    });
  }
});

describe('violations that would break a consumer', () => {
  it('rejects an amount sent as a number instead of a decimal string (ADR-006)', () => {
    const e = envelope({
      type: TOPICS.fxConverted,
      aggregateId: 'q',
      payload: { ...SAMPLES[TOPICS.fxConverted], fromAmount: 100 },
    });
    expect(validateEvent(TOPICS.fxConverted, e).ok).toBe(false);
  });

  it('rejects an unknown alert direction', () => {
    const e = envelope({
      type: TOPICS.fxAlertTriggered,
      aggregateId: 'a',
      payload: { ...SAMPLES[TOPICS.fxAlertTriggered], direction: 'sideways' },
    });
    expect(validateEvent(TOPICS.fxAlertTriggered, e).ok).toBe(false);
  });

  it('rejects an envelope whose type disagrees with its topic', () => {
    const e = envelope({
      type: TOPICS.walletOpened,
      aggregateId: 'w',
      payload: SAMPLES[TOPICS.walletOpened],
    });
    const result = validateEvent(TOPICS.walletClosed, e);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.where).toBe('envelope');
  });

  it('rejects the old off-catalog topic name outright', () => {
    const e = envelope({ type: 'fx.alert.fired', aggregateId: 'x', payload: {} });
    const result = validateEvent('fx.alert.fired', e);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.where).toBe('topic');
  });
});
