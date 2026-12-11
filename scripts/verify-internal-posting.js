/**
 * M02 §8 verification: POST /internal/ledger/entries.
 * An endpoint that can mint journal entries is a money printer, so this checks
 * the guards as hard as the happy path.
 *   node scripts/verify-internal-posting.js
 */
const MONEY = 'http://localhost:3006/api/v1';
const GW = 'http://localhost:8080/api/v1';
const KEY = process.env.INTERNAL_API_KEY || 'dev-internal-key';

async function call(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const t = await res.text();
  let body = null;
  try { body = t ? JSON.parse(t) : null; } catch { body = t; }
  return { status: res.status, ok: res.ok, body };
}

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const post = (body, headers) =>
  call(`${MONEY}/internal/ledger/entries`, { method: 'POST', body: JSON.stringify(body), headers });

(async () => {
  console.log('== M02 §8: internal ledger posting endpoint ==');

  // A signed-up user gives us a real account code + a real bearer token.
  const email = `ip${Date.now()}@finfusion.local`;
  const s = await call(`${GW}/auth/signup`, {
    method: 'POST', body: JSON.stringify({ email, password: 'Sup3rSecret!23' }),
  });
  const userId = JSON.parse(Buffer.from(s.body.tokens.accessToken.split('.')[1], 'base64url')).sub;
  const userToken = s.body.tokens.accessToken;

  const balanced = {
    type: 'demo_funding',
    postings: [
      { account: `EQUITY:SYSTEM:DEMO_TREASURY:USD`, direction: 'DR', amountMinor: '2500' },
      { account: `LIABILITY:USER:${userId}:USD:AVAILABLE`, direction: 'CR', amountMinor: '2500' },
    ],
  };

  // 1. No key at all.
  let r = await post(balanced, { 'idempotency-key': `t-${Math.random()}` });
  check('rejects a request with no internal key', r.status === 401, `HTTP ${r.status}`);

  // 2. A valid USER bearer token must not be enough.
  r = await post(balanced, { 'idempotency-key': `t-${Math.random()}`, authorization: `Bearer ${userToken}` });
  check('rejects a plain user bearer token', r.status === 401, `HTTP ${r.status}`);

  // 3. Correct key but no Idempotency-Key.
  r = await post(balanced, { 'x-internal-key': KEY });
  check('requires an Idempotency-Key header', r.status === 400, `HTTP ${r.status}`);

  // 4. Unbalanced entry must be refused (invariant I1).
  const idem1 = `verify-unbalanced-${Math.random()}`;
  r = await post(
    {
      type: 'demo_funding',
      postings: [
        { account: `EQUITY:SYSTEM:DEMO_TREASURY:USD`, direction: 'DR', amountMinor: '2500' },
        { account: `LIABILITY:USER:${userId}:USD:AVAILABLE`, direction: 'CR', amountMinor: '2400' },
      ],
    },
    { 'x-internal-key': KEY, 'idempotency-key': idem1 },
  );
  check('refuses an unbalanced entry (I1)', r.status >= 400, `HTTP ${r.status} ${r.body?.error?.message ?? ''}`);

  // 5. Zero-amount posting must be refused (invariant I2).
  r = await post(
    {
      type: 'demo_funding',
      postings: [
        { account: `EQUITY:SYSTEM:DEMO_TREASURY:USD`, direction: 'DR', amountMinor: '0' },
        { account: `LIABILITY:USER:${userId}:USD:AVAILABLE`, direction: 'CR', amountMinor: '0' },
      ],
    },
    { 'x-internal-key': KEY, 'idempotency-key': `z-${Math.random()}` },
  );
  check('refuses a zero-amount posting (I2)', r.status >= 400, `HTTP ${r.status}`);

  // 6. Malformed account code.
  r = await post(
    {
      type: 'demo_funding',
      postings: [
        { account: 'NOT_A_TYPE:SYSTEM:USD', direction: 'DR', amountMinor: '10' },
        { account: `LIABILITY:USER:${userId}:USD:AVAILABLE`, direction: 'CR', amountMinor: '10' },
      ],
    },
    { 'x-internal-key': KEY, 'idempotency-key': `m-${Math.random()}` },
  );
  check('refuses a malformed account code', r.status === 400, `HTTP ${r.status}`);

  // 7. Happy path.
  const idem = `verify-internal-${Math.random()}`;
  r = await post(balanced, { 'x-internal-key': KEY, 'idempotency-key': idem });
  check('posts a balanced entry', r.status === 201 && r.body?.replayed === false, `HTTP ${r.status}`);
  const entryId = r.body?.entryId;

  // 8. Replay returns the SAME entry, never a second one (I5/I6).
  r = await post(balanced, { 'x-internal-key': KEY, 'idempotency-key': idem });
  check('replay returns the original entry', r.body?.entryId === entryId && r.body?.replayed === true,
    `entryId match=${r.body?.entryId === entryId} replayed=${r.body?.replayed}`);

  // 9. The money actually arrived.
  const H = { authorization: `Bearer ${userToken}` };
  const w = await call(`${GW}/wallets`, { headers: H });
  const usd = w.body.data.find((x) => x.asset === 'USD');
  check('user USD balance reflects exactly one posting', usd?.available === '25.00', `available=${usd?.available}`);

  // 10. Not reachable through the public gateway.
  r = await call(`${GW}/internal/ledger/entries`, {
    method: 'POST', body: JSON.stringify(balanced),
    headers: { 'x-internal-key': KEY, 'idempotency-key': `gw-${Math.random()}` },
  });
  check('not exposed through the public gateway', r.status === 404, `HTTP ${r.status}`);

  // 11. Ledger still balanced.
  const hl = await call('http://localhost:3006/api/v1/health/ledger');
  check('ledger invariant holds', hl.body.invariant.ok && hl.body.invariant.drift.length === 0,
    `ok=${hl.body.invariant.ok} drift=${hl.body.invariant.drift.length}`);

  console.log(`\n${failures === 0 ? 'RESULT: PASS' : `RESULT: ${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
