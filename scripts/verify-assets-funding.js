/**
 * P02 acceptance: asset registry breadth + demo-funding amounts "per config".
 *   node scripts/verify-assets-funding.js
 */
const GW = 'http://localhost:8080/api/v1';

const SPEC_GRANTS = { USD: '10000', PKR: '2500000', EUR: '5000', BTC: '0.5', ETH: '5', USDT: '10000' };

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

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

(async () => {
  console.log('== P02 acceptance: asset registry + demo funding ==');

  const email = `af${Date.now()}@finfusion.local`;
  const s = await j('/auth/signup', {
    method: 'POST', body: JSON.stringify({ email, password: 'Sup3rSecret!23' }),
  });
  const H = { authorization: `Bearer ${s.tokens.accessToken}` };

  // 1. Registry breadth: P02 wants "fiat (20+) + crypto".
  const assets = (await j('/assets', { headers: H })).data;
  const fiat = assets.filter((a) => a.type === 'fiat');
  const crypto = assets.filter((a) => a.type === 'crypto');
  check('20+ fiat assets registered', fiat.length >= 20, `${fiat.length} fiat, ${crypto.length} crypto`);

  // 2. Every asset must be quotable, or net worth breaks for anyone holding it.
  const pairs = assets.filter((a) => a.code !== 'USD').map((a) => `${a.code}-USD`).join(',');
  const rates = (await j(`/fx/rates?pairs=${pairs}`, { headers: H })).data;
  const bad = rates.filter((r) => !(Number(r.rate) > 0));
  check('every registered asset quotes against USD', bad.length === 0,
    bad.length ? `no rate for ${bad.map((b) => b.from).join(',')}` : `${rates.length} pairs priced`);

  // 3. Non-2-decimal currencies keep their real scale.
  const scaleOf = (c) => assets.find((a) => a.code === c)?.scale;
  check('zero- and three-decimal scales are correct',
    scaleOf('JPY') === 0 && scaleOf('KRW') === 0 && scaleOf('KWD') === 3 && scaleOf('USD') === 2,
    `JPY=${scaleOf('JPY')} KRW=${scaleOf('KRW')} KWD=${scaleOf('KWD')} USD=${scaleOf('USD')}`);

  // 4. Demo funding must match the P02 grant table exactly.
  let c = null;
  for (let a = 0; a < 12 && !c; a++) {
    const cand = await j('/kyc/cases', {
      method: 'POST', headers: H, body: JSON.stringify({ targetTier: 'tier1', type: 'personal' }),
    });
    const d = await j(`/kyc/cases/${cand.id}/documents`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ docType: 'cnic_or_passport', storageKey: `a-${a}-${Math.random()}` }),
    });
    if (d.qualityOk) c = cand;
  }
  if (!c) throw new Error('no clean KYC document after 12 attempts');
  for (let i = 0; i < 12; i++) {
    const l = await j(`/kyc/cases/${c.id}/liveness`, {
      method: 'POST', headers: H, body: JSON.stringify({ selfieKey: `s-${i}-${Math.random()}` }),
    });
    if (l.passed) break;
  }
  await j(`/kyc/cases/${c.id}/submit`, { method: 'POST', headers: H, body: '{}' });
  await new Promise((r) => setTimeout(r, 3000));

  const wallets = (await j('/wallets', { headers: H })).data;
  const funded = Object.fromEntries(wallets.filter((w) => Number(w.available) > 0).map((w) => [w.asset, w.available]));

  for (const [code, expected] of Object.entries(SPEC_GRANTS)) {
    const got = funded[code];
    const ok = got !== undefined && Number(got) === Number(expected);
    check(`granted ${code} = ${expected}`, ok, `got ${got ?? 'nothing'}`);
  }
  const extra = Object.keys(funded).filter((c2) => !(c2 in SPEC_GRANTS));
  check('no unexpected grants', extra.length === 0, extra.join(',') || 'none');

  // 5. Ledger still balanced after funding six assets.
  const hl = await (await fetch('http://localhost:3006/api/v1/health/ledger')).json();
  check('ledger invariant holds', hl.invariant.ok && hl.invariant.drift.length === 0,
    `ok=${hl.invariant.ok} drift=${hl.invariant.drift.length} assets=${hl.counts.assets}`);

  console.log(`\n${failures === 0 ? 'RESULT: PASS' : `RESULT: ${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
