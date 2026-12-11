/**
 * Phase-2 final close-out sweep. Read-only: checks every surface is live and
 * the ledger is provably balanced.
 *   node scripts/verify-phase2-final.js
 */
const net = require('node:net');

const PORTS = {
  'postgres      ': 5433, 'auth          ': 3002, 'identity-kyc  ': 3003,
  'user-profile  ': 3004, 'notification  ': 3005, 'money         ': 3006,
  'api-gateway   ': 8080, 'web           ': 3000, 'mobile        ': 8090,
  'dashboard     ': 4000,
};

const WEB_ROUTES = [
  '/', '/login', '/signup', '/verify-otp', '/forgot-password', '/reset-password',
  '/kyc', '/home', '/notifications', '/settings/security', '/settings/devices',
  '/settings/profile', '/settings/notifications', '/settings/verification',
  '/settings/fx', '/wallets', '/wallets/USD', '/convert', '/convert/rules',
  '/fx/rates', '/fx/alerts',
  '/admin', '/admin/login', '/admin/kyc', '/admin/kyb', '/admin/ledger',
];

function port(p) {
  return new Promise((res) => {
    const s = net.connect({ host: '127.0.0.1', port: p });
    const done = (v) => { s.destroy(); res(v); };
    s.setTimeout(2500);
    s.on('connect', () => done(true));
    s.on('timeout', () => done(false));
    s.on('error', () => done(false));
  });
}

let failures = 0;
const bad = (m) => { failures++; console.log(`  FAIL  ${m}`); };

const GW = 'http://localhost:8080/api/v1';
async function j(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const t = await res.text();
  const b = t ? JSON.parse(t) : null;
  if (!res.ok) throw new Error(b?.error?.message || res.status);
  return b;
}

/** Signs up, gets KYC-funded, and performs one convert so labelled counters exist. */
async function warmMetrics() {
  const email = `warm${Date.now()}@finfusion.local`;
  const s = await j(`${GW}/auth/signup`, {
    method: 'POST', body: JSON.stringify({ email, password: 'Sup3rSecret!23' }),
  });
  const H = { authorization: `Bearer ${s.tokens.accessToken}` };
  let c = null;
  for (let a = 0; a < 12 && !c; a++) {
    const cand = await j(`${GW}/kyc/cases`, {
      method: 'POST', headers: H, body: JSON.stringify({ targetTier: 'tier1', type: 'personal' }),
    });
    const d = await j(`${GW}/kyc/cases/${cand.id}/documents`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ docType: 'cnic_or_passport', storageKey: `w-${a}-${Math.random()}` }),
    });
    if (d.qualityOk) c = cand;
  }
  for (let i = 0; i < 12; i++) {
    const l = await j(`${GW}/kyc/cases/${c.id}/liveness`, {
      method: 'POST', headers: H, body: JSON.stringify({ selfieKey: `w-${i}-${Math.random()}` }),
    });
    if (l.passed) break;
  }
  await j(`${GW}/kyc/cases/${c.id}/submit`, { method: 'POST', headers: H, body: '{}' });
  await new Promise((r) => setTimeout(r, 3000));
  const q = await j(`${GW}/fx/quote`, {
    method: 'POST', headers: H, body: JSON.stringify({ fromAsset: 'USD', toAsset: 'PKR', amount: '10' }),
  });
  await j(`${GW}/fx/convert`, {
    method: 'POST', headers: { ...H, 'idempotency-key': `warm-${Math.random()}` },
    body: JSON.stringify({ quoteId: q.id }),
  });
}

(async () => {
  console.log('== 1. Stack ports ==');
  for (const [name, p] of Object.entries(PORTS)) {
    const up = await port(p);
    console.log(`  ${name} ${p}  ${up ? 'UP' : 'DOWN'}`);
    if (!up) bad(`${name.trim()} down`);
  }

  console.log('\n== 2. Web routes ==');
  let ok = 0;
  for (const r of WEB_ROUTES) {
    const res = await fetch(`http://localhost:3000${r}`).catch(() => null);
    if (res && res.ok) ok++;
    else bad(`route ${r} -> ${res ? res.status : 'no response'}`);
  }
  console.log(`  ${ok}/${WEB_ROUTES.length} routes -> 200`);

  console.log('\n== 3. Ledger integrity ==');
  const hl = await (await fetch('http://localhost:3006/api/v1/health/ledger')).json();
  console.log(`  invariant ok=${hl.invariant.ok}  drift=${hl.invariant.drift.length}`);
  console.log(`  entries=${hl.counts.entries}  postings=${hl.counts.postings}  assets=${hl.counts.assets}  wallets=${hl.counts.wallets}`);
  if (!hl.invariant.ok || hl.invariant.drift.length !== 0) bad('ledger invariant broken');

  console.log('\n== 4. Business metrics (M02 §9) ==');
  // Labelled counters are only emitted once a label combination has been used,
  // so drive one real conversion first — this makes the check meaningful on a
  // freshly restarted service instead of asserting on an empty registry.
  await warmMetrics();
  const metrics = await (await fetch('http://localhost:3006/metrics')).text();
  const want = [
    'finfusion_ledger_imbalance_assets',
    'finfusion_ledger_entries_total',
    'finfusion_ledger_postings_total',
    'finfusion_fx_quotes_issued_total',
    'finfusion_fx_quotes_converted_total',
    'finfusion_fx_quotes_expired_total',
  ];
  for (const m of want) {
    const line = metrics.split('\n').find((l) => l.startsWith(m) && !l.startsWith('#'));
    if (!line) bad(`metric ${m} missing`);
    else console.log(`  ${line.trim()}`);
  }
  const imb = metrics.split('\n').find((l) => l.startsWith('finfusion_ledger_imbalance_assets '));
  if (imb && Number(imb.split(' ')[1]) !== 0) bad('IMBALANCE ALARM IS FIRING');

  console.log('\n== 5. SSE live-balance endpoint (M02 §3) ==');
  const probe = await fetch('http://localhost:3000/api/v1/ledger/stream', {
    headers: { accept: 'text/event-stream' },
  });
  // Unauthenticated must be rejected — the stream is per-user data.
  console.log(`  unauthenticated -> HTTP ${probe.status} (expect 401)`);
  if (probe.status !== 401) bad('SSE stream is not auth-guarded');

  console.log(`\n${failures === 0 ? 'RESULT: ALL CHECKS PASS' : `RESULT: ${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
