#!/usr/bin/env node
/**
 * Opens a test-mode checkout to look at — the hosted checkout page in a browser.
 *
 *   node scripts/demo-checkout-session.mjs
 *
 * Creates a fresh owner, a business (test mode works before verification), and
 * a session with line items, then prints the hosted-checkout url. Nothing here
 * moves money: test mode posts nothing (ADR-014 §7).
 */
import { freshUser, uniqueTag } from './lib/fresh-user.mjs';
import { gatewayApi } from './ports.mjs';

const GW = gatewayApi();

async function call(user, method, path, body) {
  const res = await fetch(`${GW}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...user.H },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const owner = await freshUser({ prefix: 'demo-shop', tag: uniqueTag('demoshop') });
const shop = await call(owner, 'POST', '/merchants', { displayName: 'Chai & Co', country: 'PK', defaultAsset: 'USD' });
await call(owner, 'PUT', `/merchants/${shop.id}/checkout-settings`, {
  accentColor: '#0EA5E9',
  customMessage: 'Freshly brewed in Lahore. Thank you for ordering!',
  collectEmail: true,
});
const session = await call(owner, 'POST', `/merchants/${shop.id}/checkout/sessions?mode=test`, {
  lineItems: [
    { name: 'Masala chai', quantity: 2, unitAmount: '3.50' },
    { name: 'Samosa', quantity: 3, unitAmount: '1.25' },
  ],
  orderReference: 'DEMO-1001',
  successUrl: 'http://localhost:3000/home',
  cancelUrl: 'http://localhost:3000/home',
});
console.log(session.url);
