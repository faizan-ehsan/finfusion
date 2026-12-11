/**
 * M02 §2/§8 verification: wallet open / close / reopen / primary.
 * The endpoints existed but had no UI; this proves the rules the UI relies on
 * are actually enforced by the server.
 *   node scripts/verify-wallet-lifecycle.js
 */
const GW = 'http://localhost:8080/api/v1';

async function call(path, opts = {}) {
  const res = await fetch(`${GW}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const t = await res.text();
  return { status: res.status, body: t ? JSON.parse(t) : null, ok: res.ok };
}
async function j(path, opts) {
  const r = await call(path, opts);
  if (!r.ok) throw Object.assign(new Error(r.body?.error?.message || r.status), { status: r.status });
  return r.body;
}

async function fundedUser() {
  const email = `wl${Date.now()}${Math.floor(Math.random() * 1e6)}@finfusion.local`;
  const s = await j('/auth/signup', {
    method: 'POST', body: JSON.stringify({ email, password: 'Sup3rSecret!23' }),
  });
  const H = { authorization: `Bearer ${s.tokens.accessToken}` };
  let c = null;
  for (let a = 0; a < 12 && !c; a++) {
    const cand = await j('/kyc/cases', {
      method: 'POST', headers: H, body: JSON.stringify({ targetTier: 'tier1', type: 'personal' }),
    });
    const d = await j(`/kyc/cases/${cand.id}/documents`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ docType: 'cnic_or_passport', storageKey: `w-${a}-${Math.random()}` }),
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
  return H;
}

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const walletOf = (list, asset) => list.find((w) => w.asset === asset);

(async () => {
  console.log('== M02 §2/§8: wallet lifecycle (open / close / reopen / primary) ==');
  const H = await fundedUser();

  // GBP is deliberately NOT in the demo-funding table, so it is guaranteed to
  // be empty. (EUR used to be used here and silently started failing the moment
  // EUR joined the grants — an empty-wallet test must pick an unfunded asset.)
  const EMPTY = 'GBP';

  // 1. Open a brand-new empty wallet.
  await j('/wallets', { method: 'POST', headers: H, body: JSON.stringify({ asset: EMPTY }) });
  let list = (await j('/wallets', { headers: H })).data;
  const w = walletOf(list, EMPTY);
  check(`opened ${EMPTY} wallet`, Boolean(w) && w.status === 'open', `status=${w?.status}`);
  check(`${EMPTY} is genuinely empty`, Number(w?.available ?? -1) === 0, `available=${w?.available}`);

  // 2. A funded wallet must NOT be closable.
  const usdClose = await call('/wallets/USD/close', { method: 'POST', headers: H });
  check('funded USD wallet refuses to close', usdClose.status === 409, `HTTP ${usdClose.status} ${usdClose.body?.error?.message ?? ''}`);

  // 3. Empty, non-primary wallet closes cleanly.
  const emptyClose = await call(`/wallets/${EMPTY}/close`, { method: 'POST', headers: H });
  check(`empty ${EMPTY} wallet closes`, emptyClose.ok, `HTTP ${emptyClose.status}`);
  list = (await j('/wallets', { headers: H })).data;
  check(`${EMPTY} now reports status=closed`, walletOf(list, EMPTY)?.status === 'closed', `status=${walletOf(list, EMPTY)?.status}`);

  // 4. Reopen restores it.
  await j('/wallets', { method: 'POST', headers: H, body: JSON.stringify({ asset: EMPTY }) });
  list = (await j('/wallets', { headers: H })).data;
  check(`${EMPTY} reopens`, walletOf(list, EMPTY)?.status === 'open', `status=${walletOf(list, EMPTY)?.status}`);

  // 5. Primary moves, and only one wallet is ever primary.
  await j('/wallets/primary', { method: 'PUT', headers: H, body: JSON.stringify({ asset: 'PKR' }) });
  list = (await j('/wallets', { headers: H })).data;
  const primaries = list.filter((w) => w.isPrimary).map((w) => w.asset);
  check('exactly one primary wallet', primaries.length === 1 && primaries[0] === 'PKR', `primary=[${primaries.join(',')}]`);

  // 6. Closing a wallet must not disturb the ledger.
  const hl = await (await fetch('http://localhost:3006/api/v1/health/ledger')).json();
  check('ledger invariant still holds', hl.invariant.ok && hl.invariant.drift.length === 0, `ok=${hl.invariant.ok} drift=${hl.invariant.drift.length}`);

  console.log(`\n${failures === 0 ? 'RESULT: PASS' : `RESULT: ${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
