/**
 * Moves money for an existing user from OUTSIDE the browser, so you can watch
 * the web app's balance update live (SSE) with no refresh.
 *   node scripts/push-convert.js <email> [amount]
 */
const GW = 'http://localhost:8080/api/v1';
const email = process.argv[2];
const amount = process.argv[3] || '25';

async function j(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) throw Object.assign(new Error(body?.error?.message || res.status), { status: res.status });
  return body;
}

(async () => {
  if (!email) throw new Error('usage: node scripts/push-convert.js <email> [amount]');
  const l = await j(`${GW}/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ email, password: 'Sup3rSecret!23' }),
  });
  const H = { authorization: `Bearer ${l.tokens.accessToken}` };
  const before = (await j(`${GW}/wallets`, { headers: H })).data.find((w) => w.asset === 'USD');
  const q = await j(`${GW}/fx/quote`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ fromAsset: 'USD', toAsset: 'PKR', amount }),
  });
  await j(`${GW}/fx/convert`, {
    method: 'POST',
    headers: { ...H, 'idempotency-key': `push-${Math.random()}` },
    body: JSON.stringify({ quoteId: q.id }),
  });
  const after = (await j(`${GW}/wallets`, { headers: H })).data.find((w) => w.asset === 'USD');
  console.log(`USD ${before.available} -> ${after.available}  (converted ${amount} to PKR)`);
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
