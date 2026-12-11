/**
 * Creates a KYC-approved, demo-funded user and prints the credentials, so a
 * human (or a browser test) can sign in to the web/mobile app immediately.
 *   node scripts/demo-user.js
 */
const GW = 'http://localhost:8080/api/v1';
const PASSWORD = 'Sup3rSecret!23';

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
  const email = `demo${Date.now()}@finfusion.local`;
  const s = await j(`${GW}/auth/signup`, {
    method: 'POST',
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const H = { authorization: `Bearer ${s.tokens.accessToken}` };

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
  for (let i = 0; i < 12; i++) {
    const l = await j(`${GW}/kyc/cases/${c.id}/liveness`, {
      method: 'POST', headers: H, body: JSON.stringify({ selfieKey: `s-${i}-${Math.random()}` }),
    });
    if (l.passed) break;
  }
  await j(`${GW}/kyc/cases/${c.id}/submit`, { method: 'POST', headers: H, body: '{}' });
  await new Promise((r) => setTimeout(r, 3000));

  const w = await j(`${GW}/wallets`, { headers: H });
  console.log(JSON.stringify({
    email,
    password: PASSWORD,
    wallets: w.data.map((x) => `${x.asset} ${x.available}`),
  }, null, 2));
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
