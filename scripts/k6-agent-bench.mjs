/**
 * Prepares the counter `k6/agent-cash-in.js` measures: an approved agent with
 * float, and a verified customer to serve.
 *
 *   node scripts/k6-agent-bench.mjs && k6 run k6/agent-cash-in.js
 *
 * A separate step because becoming an agent is a document upload (multipart),
 * a reviewer's decision and a step-up top-up — a page of code k6 would have
 * to re-implement, and the same code `verify-agents.mjs` already walks. The
 * accounts are fresh each time (`lib/fresh-user.mjs`), so a bench run never
 * spends anybody else's balance. What it writes, `k6/.agent-bench.json`, is two
 * sandbox e-mail addresses and an @tag — never a token, never a password; k6
 * signs in itself with the seeded test password.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { freshUser } from './lib/fresh-user.mjs';
import { gatewayApi } from './ports.mjs';

const GW = gatewayApi();
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const OUT = fileURLToPath(new URL('../k6/.agent-bench.json', import.meta.url));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(1)]);

async function req(path, opts = {}) {
  const isForm = opts.body instanceof FormData;
  const res = await fetch(`${GW}${path}`, { ...opts, headers: { ...(isForm ? {} : { 'content-type': 'application/json' }), ...(opts.headers ?? {}) } });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (res.status >= 300) throw new Error(`${opts.method ?? 'GET'} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return body;
}

const owner = await freshUser({ prefix: 'k6agent' });
await req('/agents/onboard', {
  method: 'POST',
  headers: owner.headers,
  body: JSON.stringify({ businessName: 'k6 bench counter', shopAddress: 'Shop 1, Bench Road', city: 'Lahore', phone: '0300 0000000' }),
});
for (const kind of ['cnic_front', 'cnic_back', 'shop_photo']) {
  const form = new FormData();
  form.append('kind', kind);
  form.append('file', new Blob([PNG], { type: 'image/png' }), `${kind}.png`);
  await req('/agents/onboard/documents', { method: 'POST', headers: owner.headers, body: form });
}
const submitted = await req('/agents/onboard/submit', { method: 'POST', headers: owner.headers, body: JSON.stringify({ agreementAccepted: true }) });
const reviewer = await freshUser({ prefix: 'k6reviewer' });
await req(`/admin/agents/${submitted.id}/decide`, { method: 'POST', headers: reviewer.headers, body: JSON.stringify({ decision: 'approve', kind: 'agent' }) });

const stepped = await req('/auth/step-up', { method: 'POST', headers: owner.headers, body: JSON.stringify({ password: PASSWORD }) });
await req('/agents/float/topup', {
  method: 'POST',
  headers: { authorization: `Bearer ${stepped.accessToken}`, 'idempotency-key': `k6-topup-${Date.now()}` },
  body: JSON.stringify({ amount: '20000' }),
});

const tag = `k6cust${Date.now().toString(36)}`;
const customer = await freshUser({ prefix: 'k6cust', tag });
writeFileSync(OUT, JSON.stringify({ agentEmail: owner.email, agentCode: submitted.agentCode, customerEmail: customer.email, customerTag: `@${tag}` }, null, 2));
console.log(`agent ${submitted.agentCode} with Rs 20,000 float, customer @${tag} — written to k6/.agent-bench.json`);
