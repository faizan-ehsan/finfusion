/**
 * Phase-2 concurrency property test (Node, no deps):
 * N parallel converts on ONE hot account must leave an exact balance
 * (no lost updates) and the global ledger invariant must stay at zero drift.
 *   node scripts/verify-phase2.js [N]
 */
const GW = 'http://localhost:8080/api/v1';
const N = Number(process.argv[2] || 25);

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

async function fundedUser() {
  const email = `conc${Date.now()}${Math.floor(Math.random() * 1e6)}@finfusion.local`;
  const s = await j(`${GW}/auth/signup`, {
    method: 'POST',
    body: JSON.stringify({ email, password: 'Sup3rSecret!23' }),
  });
  const H = { authorization: `Bearer ${s.tokens.accessToken}` };
  // NOTE: submit validates EVERY document on the case, so a failed upload
  // poisons that case. Start a fresh case until the first upload passes.
  let c = null;
  for (let attempt = 0; attempt < 12 && !c; attempt++) {
    const cand = await j(`${GW}/kyc/cases`, {
      method: 'POST', headers: H, body: JSON.stringify({ targetTier: 'tier1', type: 'personal' }),
    });
    const d = await j(`${GW}/kyc/cases/${cand.id}/documents`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ docType: 'cnic_or_passport', storageKey: `n-${attempt}-${Math.random()}` }),
    });
    if (d.qualityOk) c = cand;
  }
  if (!c) throw new Error('could not get a clean KYC document after 12 attempts');
  for (let i = 0; i < 12; i++) {
    const l = await j(`${GW}/kyc/cases/${c.id}/liveness`, {
      method: 'POST', headers: H, body: JSON.stringify({ selfieKey: `s-${i}-${Math.random()}` }),
    });
    if (l.passed) break;
  }
  await j(`${GW}/kyc/cases/${c.id}/submit`, { method: 'POST', headers: H, body: '{}' });
  await new Promise((r) => setTimeout(r, 3000));
  return H;
}

(async () => {
  console.log(`== concurrency property test: ${N} parallel converts on one hot account ==`);
  const H = await fundedUser();
  const before = (await j(`${GW}/wallets`, { headers: H })).data.find((w) => w.asset === 'USD');
  console.log(`  USD before: ${before.available}`);

  const results = await Promise.allSettled(
    Array.from({ length: N }, async (_, i) => {
      const q = await j(`${GW}/fx/quote`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ fromAsset: 'USD', toAsset: 'PKR', amount: '1' }),
      });
      return j(`${GW}/fx/convert`, {
        method: 'POST',
        headers: { ...H, 'idempotency-key': `conc-${i}-${Math.random()}` },
        body: JSON.stringify({ quoteId: q.id }),
      });
    }),
  );
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  await new Promise((r) => setTimeout(r, 1500));

  const after = (await j(`${GW}/wallets`, { headers: H })).data.find((w) => w.asset === 'USD');
  const expected = (Number(before.available) - ok).toFixed(2);
  const exact = Number(after.available).toFixed(2) === expected;
  console.log(`  successful converts: ${ok}/${N}`);
  console.log(`  USD after: ${after.available} | expected: ${expected}`);
  console.log(`  LOST-UPDATE CHECK: ${exact ? 'PASS — balance exact' : 'FAIL — MISMATCH'}`);

  const hl = await j('http://localhost:3006/api/v1/health/ledger');
  console.log(`  INVARIANT: ok=${hl.invariant.ok} drift=${hl.invariant.drift.length} | entries=${hl.counts.entries} postings=${hl.counts.postings}`);
  console.log(exact && hl.invariant.ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
