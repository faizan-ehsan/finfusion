import { describe, expect, it } from 'vitest';
import { parseHandle, payeeName } from '../profile.service.js';

/**
 * Handle parsing decides *who gets the money*, so the interesting cases are the
 * ambiguous ones — an email that starts with a plus, a phone typed with the
 * spacing a person actually uses, a tag with and without its @.
 */
describe('parseHandle', () => {
  it('reads an explicit @tag and lowercases it', () => {
    expect(parseHandle('@Ayesha')).toEqual({ kind: 'tag', value: 'ayesha' });
    expect(parseHandle('  @bilal_99  ')).toEqual({ kind: 'tag', value: 'bilal_99' });
  });

  it('reads a bare tag with no @', () => {
    expect(parseHandle('ayesha')).toEqual({ kind: 'tag', value: 'ayesha' });
  });

  it('rejects a tag that breaks the format rules', () => {
    expect(parseHandle('@ab')).toBeNull(); // too short
    expect(parseHandle('@' + 'a'.repeat(21))).toBeNull(); // too long
    expect(parseHandle('@has-a-dash')).toBeNull();
    expect(parseHandle('@has space')).toBeNull();
  });

  it('reads an email and lowercases it', () => {
    expect(parseHandle('Ayesha@Example.COM')).toEqual({
      kind: 'email',
      value: 'ayesha@example.com',
    });
  });

  it('treats a plus-addressed email as an email, not a phone number', () => {
    // "+1@x.com" is a legal address; classifying it as a phone would send money
    // to whoever owns +1 instead.
    expect(parseHandle('+1@example.com')).toEqual({ kind: 'email', value: '+1@example.com' });
    expect(parseHandle('ayesha+bills@example.com')).toEqual({
      kind: 'email',
      value: 'ayesha+bills@example.com',
    });
  });

  it('normalises phone numbers people type with separators', () => {
    for (const input of ['+92 300 1234567', '+92-300-1234567', '+92 (300) 1234567']) {
      expect(parseHandle(input)).toEqual({ kind: 'phone', value: '+923001234567' });
    }
  });

  it('adds the missing + so a local-format number matches the stored E.164 one', () => {
    expect(parseHandle('923001234567')).toEqual({ kind: 'phone', value: '+923001234567' });
  });

  it('falls back to a tag for digit strings that are not plausible phone numbers', () => {
    // @tags may be numeric, so an all-digit string that fails phone validation
    // is still worth trying as a tag. The cost of being wrong is a 404; the
    // cost of rejecting outright would be that nobody with a numeric tag can
    // ever be paid.
    expect(parseHandle('123456')).toEqual({ kind: 'tag', value: '123456' }); // too short for a phone
    expect(parseHandle('1'.repeat(16))).toEqual({ kind: 'tag', value: '1'.repeat(16) }); // too long
  });

  it('rejects digit strings too long to be either a phone number or a tag', () => {
    expect(parseHandle('1'.repeat(21))).toBeNull();
  });

  it('rejects empty and oversized input rather than querying on it', () => {
    expect(parseHandle('')).toBeNull();
    expect(parseHandle('   ')).toBeNull();
    expect(parseHandle('a'.repeat(300))).toBeNull();
  });
});

/**
 * `PATCH /contacts/:id` exists because `favorite` used to be settable only at
 * the moment a contact was first saved — which made "favourites" a decision you
 * had to get right before you had ever paid the person, and left the payments
 * service's favourites list permanently empty for anyone who did not.
 *
 * The behaviour is covered end to end by `scripts/verify-requests.js`; this
 * file keeps the pure-function coverage.
 */

/**
 * What the sender reads on the confirmation screen. Title fetch exists to stop
 * a mistyped handle becoming an irreversible payment, so a name that every
 * account shares is worse than no name at all.
 */
describe('payeeName', () => {
  it('uses a real display name when there is one', () => {
    expect(payeeName('Ayesha Khan', 'ayesha')).toBe('Ayesha Khan');
  });

  it('falls back to the @tag when the profile is still the seeded placeholder', () => {
    expect(payeeName('FinFusion User', 'ayesha')).toBe('@ayesha');
  });

  it('does not mistake a real name that merely starts the same way', () => {
    expect(payeeName('FinFusion User Support', 'support')).toBe('FinFusion User Support');
  });

  it('handles a user with neither a name nor a tag', () => {
    expect(payeeName(undefined, null)).toBe('FinFusion user');
    expect(payeeName('FinFusion User', null)).toBe('FinFusion User');
  });
});
