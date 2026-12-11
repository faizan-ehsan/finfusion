#!/usr/bin/env node
/**
 * Opens a test-mode invoice to look at — the hosted invoice page in a browser.
 *
 *   node scripts/demo-invoice.mjs
 *
 * Creates a fresh owner, a business, and a sent invoice with taxed lines, a
 * fractional quantity, part-payments allowed and one part already paid, then
 * prints the link the customer would get. Test mode: nothing moves, nobody is
 * emailed (ADR-014 §7).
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

const owner = await freshUser({ prefix: 'demo-inv', tag: uniqueTag('demoinv') });
const shop = await call(owner, 'POST', '/merchants', { displayName: 'Studio Noor', country: 'PK', defaultAsset: 'USD' });
await call(owner, 'PUT', `/merchants/${shop.id}/checkout-settings`, { accentColor: '#7C3AED' });
const inv = await call(owner, 'POST', `/merchants/${shop.id}/invoices?mode=test`, {
  customer: { email: 'ayesha@example.com', name: 'Ayesha Khan' },
  items: [
    { description: 'Brand identity — logo, palette and type system', unitAmount: '400.00', taxRate: '16' },
    { description: 'Design hours', quantity: '2.5', unitAmount: '40.00', taxRate: '16' },
    { description: 'Stock photography licence', unitAmount: '35.00' },
  ],
  taxLabel: 'GST',
  merchantTaxId: 'NTN 7788990-1',
  allowPartial: true,
  notes: 'Thank you for your business. Payment is due within 14 days.',
  footer: 'Studio Noor · Gulberg III, Lahore',
  send: true,
});
const token = inv.url.split('/invoice/')[1];
const part = await call(null, 'POST', `/checkout/invoices/${token}/pay`, { amount: '150.00' });
await call(null, 'POST', `/checkout/sessions/${part.id}/test-pay`, { method: 'wallet', outcome: 'succeed' });
console.log(inv.url);
