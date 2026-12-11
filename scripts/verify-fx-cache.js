/**
 * M02 §1/§4 verification: Redis rate cache + quote store.
 * The important property is not "it is fast" but "it cannot change the answer" —
 * a cache in a ledger system must be invisible except for latency.
 *   node scripts/verify-fx-cache.js
 */
const { execFileSync } = require('node:child_process');
const GW = 'http://localhost:8080/api/v1';

async function j(path, opts = {}) {
  const res = await fetch(`${GW}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const t = await res.text();
  const b = t ? JSON.parse(t) : null;
  if (!res.ok) throw Object.assign(new Error(b?.error?.message || res.status), { status: res.status });
  return b;
}

function redis(...args) {
  return execFileSync('docker', ['exec', 'finfusion-redis-1', 'redis-cli', ...args], {
    encoding: 'utf8',
  }).trim();
}

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

(async () => {
  console.log('== M02 §1/§4: Redis rate cache + quote store ==');

  const email = `cache${Date.now()}@finfusion.local`;
  const s = await j('/auth/signup', {
    method: 'POST', body: JSON.stringify({ email, password: 'Sup3rSecret!23' }),
  });
  const H = { authorization: `Bearer ${s.tokens.accessToken}` };

  // 1. Rate keys appear after a rates call.
  redis('--scan', '--pattern', 'fx:rate:*') && null;
  await j('/fx/rates?pairs=USD-PKR,EUR-USD', { headers: H });
  const rateKeys = redis('--scan', '--pattern', 'fx:rate:*').split('\n').filter(Boolean);
  check('rate cache populated', rateKeys.length > 0, `${rateKeys.length} key(s), e.g. ${rateKeys[0] ?? '-'}`);

  // 2. Two calls in the same second return the identical rate (bucketed key).
  const [a, b] = await Promise.all([
    j('/fx/rates?pairs=USD-PKR', { headers: H }),
    j('/fx/rates?pairs=USD-PKR', { headers: H }),
  ]);
  check('same-second calls agree exactly', a.data[0].rate === b.data[0].rate, `${a.data[0].rate} vs ${b.data[0].rate}`);

  // 3. Rate keys carry a TTL (they must never be permanent).
  const ttl = Number(redis('ttl', rateKeys[0]));
  check('rate key has a TTL', ttl > 0 && ttl <= 5, `ttl=${ttl}s`);

  // 4. Quote is mirrored with a TTL matching its 30s life.
  const q = await j('/fx/quote', {
    method: 'POST', headers: H,
    body: JSON.stringify({ fromAsset: 'USD', toAsset: 'PKR', amount: '5' }),
  });
  const qTtl = Number(redis('ttl', `fx:quote:${q.id}`));
  check('quote mirrored into Redis with TTL', qTtl > 0 && qTtl <= 31, `ttl=${qTtl}s (quote ttl ${q.ttlSeconds}s)`);

  // 5. Flushing the cache must NOT let an expired/consumed quote be reused, and
  //    must NOT break a valid conversion — Postgres is authoritative.
  redis('flushall');
  check('cache flushed', redis('--scan', '--pattern', 'fx:*') === '', 'no fx:* keys remain');

  // The user has no balance (never KYC'd), so a convert must fail on FUNDS,
  // proving the quote was still accepted from the DB after the cache vanished.
  let convertError = '';
  try {
    await j('/fx/convert', {
      method: 'POST',
      headers: { ...H, 'idempotency-key': `cache-${Math.random()}` },
      body: JSON.stringify({ quoteId: q.id }),
    });
  } catch (e) {
    convertError = e.message;
  }
  check(
    'quote survives a cache flush (DB is authoritative)',
    /insufficient|funds|balance/i.test(convertError),
    convertError || 'converted unexpectedly',
  );

  // 6. Rates still work with a cold cache.
  const cold = await j('/fx/rates?pairs=USD-PKR', { headers: H });
  check('rates still served with a cold cache', Number(cold.data[0].rate) > 0, `rate=${cold.data[0].rate}`);

  // 7. Ledger untouched.
  const hl = await (await fetch('http://localhost:3006/api/v1/health/ledger')).json();
  check('ledger invariant holds', hl.invariant.ok && hl.invariant.drift.length === 0,
    `ok=${hl.invariant.ok} drift=${hl.invariant.drift.length}`);

  console.log(`\n${failures === 0 ? 'RESULT: PASS' : `RESULT: ${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
