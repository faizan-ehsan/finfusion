import { describe, expect, it } from 'vitest';
import { fmt, walletCloseBlocker } from '../money';

type Wallet = Parameters<typeof walletCloseBlocker>[0];

const wallet = (over: Partial<Wallet> = {}): Wallet =>
  ({ asset: 'USD', available: '0', held: '0', pending: '0', isPrimary: false, ...over }) as Wallet;

describe('fmt', () => {
  it('groups thousands so large balances are readable at a glance', () => {
    expect(fmt('1234567.89')).toBe('1,234,567.89');
  });

  it('keeps the caller-chosen precision for high-scale assets', () => {
    // Crypto wallets carry 8 decimals. Truncating to 2 would display a real
    // balance as 0.00 and look like an empty wallet.
    expect(fmt('0.00000001', 8)).toBe('0.00000001');
  });

  it('returns the input untouched when it is not a number', () => {
    // Better a raw string than "NaN" where money goes. If the server ever sends
    // something unexpected, showing it verbatim is honest; showing NaN is not.
    expect(fmt('n/a')).toBe('n/a');
    expect(fmt('')).toBe('');
  });

  it('formats the same value identically on repeat calls', () => {
    // The formatter is memoized in a module-level Map. A cache keyed wrongly
    // would return a formatter with someone else's precision — this is the
    // cheap guard on that.
    expect(fmt('1000.5', 2)).toBe(fmt('1000.5', 2));
    expect(fmt('1000.5', 6)).toBe('1,000.5');
  });
});

describe('walletCloseBlocker', () => {
  it('allows closing an empty non-primary wallet', () => {
    expect(walletCloseBlocker(wallet())).toBeNull();
  });

  // The blocker returns a message *key* (Phase 0–7 audit: the reason used to
  // be an English sentence, shown verbatim on the Urdu wallets page). The
  // dictionaries' own parity test covers the words; this covers which reason.
  it('blocks while any money remains, including held and pending', () => {
    // Held and pending are the ones that get forgotten. Money on hold is still
    // the user's money, and closing the wallet would strand it.
    expect(walletCloseBlocker(wallet({ available: '5' }))).toBe('m.w.blockBalance');
    expect(walletCloseBlocker(wallet({ held: '5' }))).toBe('m.w.blockBalance');
    expect(walletCloseBlocker(wallet({ pending: '5' }))).toBe('m.w.blockBalance');
  });

  it('blocks the primary wallet even when empty', () => {
    expect(walletCloseBlocker(wallet({ isPrimary: true }))).toBe('m.w.blockPrimary');
  });

  it('reports the balance first when a wallet is both primary and funded', () => {
    // Order matters for the message the user reads: they must move the money
    // before the primary flag is even relevant, so leading with "make another
    // primary" would send them down the wrong path.
    expect(walletCloseBlocker(wallet({ isPrimary: true, available: '5' }))).toBe('m.w.blockBalance');
  });
});
