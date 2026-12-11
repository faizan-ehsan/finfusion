import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api';
import { CHECKOUT_FAILURE_KEYS, checkoutErrorText, DISPUTE_REASONS, DISPUTE_WINDOW_DAYS, everyText, subscriptionPath } from '../checkout';
import { hrefFor } from '../notification-links';
import { translate } from '../i18n/translate';

/*
 * The customer's side of the merchant suite (P6.11): the pieces with rules in
 * them — which refusals are translated, the constants that mirror the service,
 * the cadence wording, and where a business's notice takes the customer.
 *
 * Several of these read the service's source rather than restating it. A
 * mirror that is only checked against itself drifts the day the original
 * changes, and nothing fails.
 */

/** The repository root: the nearest folder up from where the tests run that holds the workspace file. */
function repoRoot(): string {
  let dir = process.cwd();
  while (!existsSync(join(dir, 'pnpm-workspace.yaml'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error('pnpm-workspace.yaml not found above ' + process.cwd());
    dir = up;
  }
  return dir;
}
const ROOT = repoRoot();
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const ur = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate('ur', key, vars);
const en = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate('en', key, vars);

describe('dispute refusals', () => {
  const disputeCodes = Object.entries(CHECKOUT_FAILURE_KEYS)
    .filter(([, key]) => key.startsWith('c.fail.'))
    .map(([code]) => code);

  it('are only codes the disputes service actually sends', () => {
    // known-gaps.md's warning, as a test: a table filled in without reading the
    // service translates codes that never arrive and misses the ones that do.
    const service = read('services/merchant/src/disputes/disputes.service.ts');
    expect(disputeCodes.length).toBeGreaterThan(10);
    for (const code of disputeCodes) expect(service, code).toContain(`issue: '${code}'`);
  });

  it('reach an Urdu reader in Urdu', () => {
    const e = new ApiError(422, 'validation_error', 'amount is more than can be disputed (40.00)', [{ field: 'amount', issue: 'exceeds_disputable' }]);
    expect(checkoutErrorText(ur, e)).toBe(ur('c.fail.exceedsDisputable'));
    expect(checkoutErrorText(ur, e)).not.toContain('disputed');
    const window = new ApiError(409, 'conflict', 'The dispute window closed.', [{ issue: 'dispute_window_closed' }]);
    expect(checkoutErrorText(en, window)).toBe(en('c.fail.windowClosed'));
  });
});

describe('mirrors of the service', () => {
  it('offers exactly the reasons the service accepts from a customer', () => {
    const math = read('services/merchant/src/disputes/math.ts');
    const list = /CUSTOMER_REASONS = \[([^\]]+)\]/.exec(math)?.[1] ?? '';
    const server = [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect([...DISPUTE_REASONS]).toEqual(server);
  });

  it('states the dispute window the service enforces', () => {
    const math = read('services/merchant/src/disputes/math.ts');
    expect(Number(/DISPUTE_WINDOW_DAYS = (\d+)/.exec(math)?.[1])).toBe(DISPUTE_WINDOW_DAYS);
  });
});

describe('a subscription', () => {
  it('says how often it bills, in either language', () => {
    expect(everyText(en, 'month', 1)).toBe('every month');
    expect(everyText(en, 'week', 2)).toBe('every 2 weeks');
    expect(everyText(en, 'year', 1)).toBe('every year');
    expect(everyText(ur, 'month', 3)).toBe(ur('subscribe.every.months', { count: 3 }));
  });

  it('is managed on its hosted page, reached by path on this origin', () => {
    expect(subscriptionPath('http://localhost:3000/subscribe/AbC123')).toBe('/subscribe/AbC123');
    expect(subscriptionPath('https://pay.example/subscribe/x')).toBe('/subscribe/x');
  });
});

describe('where a business’s notice takes its customer', () => {
  const id = '7f9c2b1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';

  it('opens the dispute it is about', () => {
    expect(hrefFor({ templateKey: 'merchant.dispute_business_replied', data: { disputeId: id } })).toBe(`/disputes/${id}`);
    expect(hrefFor({ templateKey: 'merchant.dispute_refunded_customer', data: { disputeId: id } })).toBe(`/disputes/${id}`);
  });

  it('does not send the business’s team to the customer’s page', () => {
    expect(hrefFor({ templateKey: 'merchant.dispute_opened', data: { disputeId: id } })).toBeNull();
  });

  it('never builds a path from something that is not an id', () => {
    expect(hrefFor({ templateKey: 'merchant.dispute_business_replied', data: { disputeId: '../admin' } })).toBeNull();
    expect(hrefFor({ templateKey: 'merchant.refund_received', data: { method: 'wallet', paymentId: '../../x' } })).toBe('/activity');
  });

  it('opens a subscription or an invoice on this origin, whatever host the link names', () => {
    expect(hrefFor({ templateKey: 'merchant.subscription_payment_failed', data: { manageUrl: 'http://localhost:3000/subscribe/Tok3n' } })).toBe('/subscribe/Tok3n');
    expect(hrefFor({ templateKey: 'merchant.invoice_sent', data: { invoiceUrl: 'https://evil.example/invoice/abc' } })).toBe('/invoice/abc');
    expect(hrefFor({ templateKey: 'merchant.invoice_sent', data: { invoiceUrl: 'https://evil.example/login?next=x' } })).toBeNull();
    expect(hrefFor({ templateKey: 'merchant.subscription_charged', data: {} })).toBe('/settings/subscriptions');
  });

  it('takes a wallet refund to the purchase it refunds', () => {
    expect(hrefFor({ templateKey: 'merchant.refund_received', data: { method: 'wallet', paymentId: id } })).toBe(`/activity/${id}`);
    expect(hrefFor({ templateKey: 'merchant.refund_received', data: { method: 'card', paymentId: id } })).toBe('/activity');
  });

  it('names only templates the notification service has, and that go to the customer', () => {
    const templates = read('services/notification/src/templates/templates.ts');
    const relay = read('services/merchant/src/events/outbox.relay.ts');
    const between = (a: string, b: string) => relay.slice(relay.indexOf(a), relay.indexOf(b));
    const toCustomer = between('const CUSTOMER_TEMPLATES', 'const EMAIL_TEMPLATES');
    const disputeToCustomer =
      between('const DISPUTE_UPDATE_CUSTOMER_TEMPLATES', 'const DISPUTE_OUTCOME_TEAM_TEMPLATES') + toCustomer;
    const disputeToTeam = between('const DISPUTE_UPDATE_TEAM_TEMPLATES', 'const DISPUTE_UPDATE_CUSTOMER_TEMPLATES');

    const disputes = ['merchant.dispute_business_replied', 'merchant.dispute_submitted_customer', 'merchant.dispute_refunded_customer', 'merchant.dispute_declined_customer'];
    const others = [
      'merchant.subscription_charged',
      'merchant.subscription_payment_failed',
      'merchant.subscription_ended_unpaid',
      'merchant.subscription_trial_ending',
      'merchant.charged_you',
      'merchant.refund_received',
      'merchant.invoice_sent',
      'merchant.invoice_reminder',
    ];
    for (const key of [...disputes, ...others]) expect(templates, key).toContain(`'${key}':`);
    for (const key of disputes) {
      expect(disputeToCustomer, key).toContain(`'${key}'`);
      expect(disputeToTeam, key).not.toContain(`'${key}'`);
    }
    for (const key of others) expect(toCustomer, key).toContain(`'${key}'`);
  });
});
