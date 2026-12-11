/**
 * M02 §3 verification: live balance invalidation.
 * Opens the SSE stream through the GATEWAY as a real signed-in user, performs
 * an FX convert, and asserts a `ledger.entry.posted` frame arrives for that
 * user carrying the right assets — i.e. the web client would refresh balances
 * with no polling and no manual reload.
 *   node scripts/verify-live-stream.js
 */
// Default: go through the Next.js rewrite exactly as the browser does
// (:3000/api/v1 -> gateway -> money). Pass --gateway to hit the gateway direct.
const GW = process.argv.includes('--gateway')
  ? 'http://localhost:8080/api/v1'
  : 'http://localhost:3000/api/v1';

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
  const email = `sse${Date.now()}${Math.floor(Math.random() * 1e6)}@finfusion.local`;
  const s = await j(`${GW}/auth/signup`, {
    method: 'POST',
    body: JSON.stringify({ email, password: 'Sup3rSecret!23' }),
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
  if (!c) throw new Error('could not get a clean KYC document after 12 attempts');
  for (let i = 0; i < 12; i++) {
    const l = await j(`${GW}/kyc/cases/${c.id}/liveness`, {
      method: 'POST', headers: H, body: JSON.stringify({ selfieKey: `s-${i}-${Math.random()}` }),
    });
    if (l.passed) break;
  }
  await j(`${GW}/kyc/cases/${c.id}/submit`, { method: 'POST', headers: H, body: '{}' });
  await new Promise((r) => setTimeout(r, 3000));
  return { H, userId: JSON.parse(Buffer.from(s.tokens.accessToken.split('.')[1], 'base64url')).sub };
}

/** Reads SSE frames off a fetch body stream. */
async function* sseFrames(body, signal) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (!signal.aborted) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let cut;
    while ((cut = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      let event = 'message';
      const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trim());
      }
      if (data.length) yield { event, data: data.join('\n') };
    }
  }
}

(async () => {
  console.log(`== M02 §3: live balance invalidation (SSE via ${GW}) ==`);
  const { H, userId } = await fundedUser();
  console.log(`  user ${userId} funded`);

  const ctrl = new AbortController();
  const res = await fetch(`${GW}/ledger/stream`, {
    headers: { ...H, accept: 'text/event-stream' },
    signal: ctrl.signal,
  });
  console.log(`  stream HTTP ${res.status} | content-type: ${res.headers.get('content-type')}`);
  if (!res.ok || !res.body) throw new Error(`stream failed (${res.status})`);

  const received = [];
  const collector = (async () => {
    for await (const f of sseFrames(res.body, ctrl.signal)) {
      if (f.event === 'ledger.entry.posted') received.push(JSON.parse(f.data));
    }
  })().catch(() => {});

  // Give the stream a moment, then move money.
  await new Promise((r) => setTimeout(r, 800));
  const q = await j(`${GW}/fx/quote`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ fromAsset: 'USD', toAsset: 'PKR', amount: '5' }),
  });
  await j(`${GW}/fx/convert`, {
    method: 'POST',
    headers: { ...H, 'idempotency-key': `sse-${Math.random()}` },
    body: JSON.stringify({ quoteId: q.id }),
  });
  console.log('  convert posted — waiting for push…');

  const deadline = Date.now() + 8000;
  while (received.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  ctrl.abort();
  await collector;

  if (received.length === 0) {
    console.log('\nRESULT: FAIL — no ledger.entry.posted frame arrived');
    process.exit(1);
  }
  for (const e of received) console.log(`  <- ${e.topic} type=${e.type} assets=${e.assets.join(',')}`);
  const mine = received.every((e) => e.userIds.includes(userId));
  const hasAssets = received.some((e) => e.assets.includes('USD') || e.assets.includes('PKR'));
  console.log(`  scoped to this user: ${mine ? 'PASS' : 'FAIL'}`);
  console.log(`  carries touched assets: ${hasAssets ? 'PASS' : 'FAIL'}`);
  console.log(mine && hasAssets ? '\nRESULT: PASS' : '\nRESULT: FAIL');
  process.exit(mine && hasAssets ? 0 : 1);
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
