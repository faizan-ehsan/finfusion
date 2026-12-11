import { describe, expect, it } from 'vitest';
import { REASON_TEXT, render } from '../templates.js';

/**
 * Why a subscription charge failed, in the reader's language (P6.11).
 *
 * The failure notice used to put the payment's own message — English — inside
 * the Urdu sentence. The event now carries the failure's code beside it, and a
 * known code is explained in the reader's language; an unknown one keeps the
 * service's words rather than being swallowed into something vaguer.
 */
const vars = {
  planName: 'Daily brew',
  merchantName: 'Chai & Co',
  amount: '2.00',
  asset: 'USD',
  retryOn: '2026-10-20',
  manageUrl: 'http://localhost:3000/subscribe/Tok3n',
};

describe('a failed subscription charge, explained', () => {
  it('says why in Urdu when the code is known', () => {
    const r = render('merchant.subscription_payment_failed', 'ur', { ...vars, reasonCode: 'insufficient_funds', reason: 'Your FinFusion balance is too low for this payment.' });
    expect(r.body).toContain(REASON_TEXT.insufficient_funds.ur);
    expect(r.body).not.toContain('balance is too low');
  });

  it('and in English, in the same words for every reader', () => {
    const r = render('merchant.subscription_payment_failed', 'en', { ...vars, reasonCode: 'card_declined', reason: 'Declined (test outcome).' });
    expect(r.body).toContain('The card was declined.');
  });

  it('keeps the service’s words for a code it does not know', () => {
    const r = render('merchant.subscription_payment_failed', 'ur', { ...vars, reasonCode: 'capture_failed', reason: 'The card payment could not be completed.' });
    expect(r.body).toContain('The card payment could not be completed.');
  });

  it('works for an event sent before the code existed', () => {
    const r = render('merchant.subscription_payment_failed', 'en', { ...vars, reason: 'Something specific.' });
    expect(r.body).toContain('Something specific.');
  });

  it('has both languages for every code, each a finished sentence', () => {
    for (const [code, text] of Object.entries(REASON_TEXT)) {
      expect(text.en, code).toMatch(/\.$/);
      expect(text.ur, code).toMatch(/۔$/);
    }
  });
});
