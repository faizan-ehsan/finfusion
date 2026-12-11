import { describe, expect, it } from 'vitest';
import { ApiError } from '../api';
import { CHECKOUT_FAILURE_KEYS, checkoutErrorText, failureText } from '../checkout';
import { translate } from '../i18n/translate';
import { en } from '../i18n/en';

/*
 * The checkout explains a failure in the reader's language when it knows the
 * code, and falls back to the server's words when it does not. These pin both
 * halves: a known code never shows the English server sentence in Urdu, and an
 * unknown one is never swallowed into something vaguer.
 */
const ur = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate('ur', key, vars);
const enT = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate('en', key, vars);

describe('checkout failure text', () => {
  it('every mapped key exists in the dictionaries', () => {
    for (const key of Object.values(CHECKOUT_FAILURE_KEYS)) expect(en[key], key).toBeTruthy();
  });

  it('translates a known decline code from the error details', () => {
    const e = new ApiError(402, 'declined', 'The test wallet has too little money.', [{ issue: 'insufficient_funds' }]);
    expect(checkoutErrorText(ur, e)).toBe(ur('checkout.fail.insufficientFunds'));
    expect(checkoutErrorText(ur, e)).not.toContain('test wallet');
  });

  it('shows the server message for a code it does not know', () => {
    const e = new ApiError(422, 'validation_error', 'Card limit reached for today.', [{ issue: 'daily_limit' }]);
    expect(checkoutErrorText(enT, e)).toBe('Card limit reached for today.');
  });

  it('says the network is down for anything that is not an API answer', () => {
    expect(checkoutErrorText(ur, new TypeError('fetch failed'))).toBe(ur('error.network'));
  });

  it('translates a session’s last error by its code, and falls back to its message', () => {
    expect(failureText(enT, 'card_declined', 'The test card was declined.')).toBe(enT('checkout.fail.cardDeclined'));
    expect(failureText(enT, 'mystery', 'Something specific.')).toBe('Something specific.');
    expect(failureText(enT, null, null)).toBe(enT('error.generic'));
  });
});
