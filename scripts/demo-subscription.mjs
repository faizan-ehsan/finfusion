#!/usr/bin/env node
/**
 * Opens test-mode subscriptions to look at — the hosted subscription page in a
 * browser, in each of the states a customer meets.
 *
 *   node scripts/demo-subscription.mjs
 *
 * Creates a fresh owner and business, a monthly plan with a 14-day trial and
 * one without, and prints three links:
 *
 *   - an offer with a free trial, waiting to be started;
 *   - an offer to subscribe and pay the first period;
 *   - a subscription whose renewal was declined — past due, with a retry
 *     scheduled and "pay now" offered.
 *
 * Test mode: nothing moves, nobody is told anything (ADR-014 §7).
 */
import { freshUser, uniqueTag } from './lib/fresh-user.mjs';
import { gatewayApi } from './ports.mjs';

const GW = gatewayApi();

async function call(user, method, path, body) {
  const res = await fetch(`${GW}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user?.H ?? {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const owner = await freshUser({ prefix: 'demo-sub', tag: uniqueTag('demosub') });
const shop = await call(owner, 'POST', '/merchants', { displayName: 'Streamly', country: 'PK', defaultAsset: 'USD' });
const base = `/merchants/${shop.id}`;
await call(owner, 'PUT', `${base}/checkout-settings`, { accentColor: '#0EA5E9' });

const premium = await call(owner, 'POST', `${base}/plans?mode=test`, {
  name: 'Premium',
  description: 'Every film and series, in 4K, on four screens at once.',
  amount: '12.99',
  interval: 'month',
  trialDays: 14,
});
const basic = await call(owner, 'POST', `${base}/plans?mode=test`, { name: 'Basic', amount: '4.99', interval: 'month' });

const trial = await call(owner, 'POST', `${base}/subscriptions?mode=test`, { planId: premium.id, customer: { email: 'ayesha@example.com', name: 'Ayesha Khan' } });
const offer = await call(owner, 'POST', `${base}/subscriptions?mode=test`, { planId: basic.id, quantity: 2, customer: { email: 'bilal@example.com', name: 'Bilal' } });

// A third, started and then declined at renewal. The billing job retries a
// test subscription on its own (and a test retry succeeds), so the schedule is
// stretched to keep this one past due for a while: 10 sandbox days is ten minutes.
await call(owner, 'PUT', `${base}/subscription-settings`, { retryDays: [10, 20, 30] });
const late = await call(owner, 'POST', `${base}/subscriptions?mode=test`, { planId: basic.id, customer: { email: 'sana@example.com', name: 'Sana' } });
const token = late.url.split('/subscribe/')[1];
const session = await call(null, 'POST', `/checkout/subscriptions/${token}/checkout`, {});
await call(null, 'POST', `/checkout/sessions/${session.id}/test-pay`, { method: 'card', outcome: 'succeed' });
await call(owner, 'POST', `${base}/subscriptions/${late.id}/test-advance?mode=test`, { outcome: 'decline' });

console.log(`trial offer:   ${trial.url}`);
console.log(`subscribe:     ${offer.url}`);
console.log(`past due:      ${late.url}`);
