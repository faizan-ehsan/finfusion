/**
 * M02 §4 verification: the outbox relay actually delivers.
 *
 * Before this existed, evaluateAlerts() wrote `fx.alert.fired` into the outbox
 * and nothing ever read it — a user could set a rate alert, watch it cross, and
 * never hear about it. This proves the whole chain now works end to end:
 *   money job -> outbox row -> relay -> notification service -> user inbox
 *
 *   node scripts/verify-notifications.js
 */
const GW = 'http://localhost:8080/api/v1';
const INTERNAL_KEY = process.env.INTERNAL_API_KEY || 'dev-internal-key';

async function j(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const t = await res.text();
  const b = t ? JSON.parse(t) : null;
  if (!res.ok) throw Object.assign(new Error(b?.error?.message || res.status), { status: res.status });
  return b;
}

/*
 * A funded account, from `scripts/lib/fresh-user.mjs` — the third copy of this
 * flow in the repo, converted in P5.10 with the second (`verify-activity.js`).
 *
 * This one had drifted furthest: twelve attempts rather than fifteen, no
 * sanctions-screening retry, and a fixed three-second sleep in place of waiting
 * for funding — so it would report "demo-funding notification not delivered"
 * for an account whose KYC was merely still in review. The shared module waits
 * for the money itself, which is what this walk's first check then looks for in
 * the inbox.
 */
async function fundedUser() {
  const { freshUser } = await import('./lib/fresh-user.mjs');
  const user = await freshUser({ prefix: 'notif' });
  return user.H;
}

async function waitForInbox(H, predicate, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const inbox = await j(`${GW}/notifications`, { headers: H });
    const hit = (inbox.data || []).find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

(async () => {
  console.log('== M02 §4: outbox relay -> notification delivery ==');
  const H = await fundedUser();

  // 1. Demo funding fires wallet.demo_funded during KYC approval above.
  const funding = await waitForInbox(H, (n) => /sandbox wallets/i.test(n.title || ''));
  check('demo-funding notification delivered', Boolean(funding), funding ? `"${funding.title}"` : 'not in inbox after 30s');

  // 2. Create a rate alert guaranteed to cross immediately (threshold 0, above).
  const rates = await j(`${GW}/fx/rates?pairs=USD-PKR`, { headers: H });
  const live = Number(rates.data[0].rate);
  await j(`${GW}/fx/alerts`, {
    method: 'POST', headers: H,
    body: JSON.stringify({
      fromAsset: 'USD', toAsset: 'PKR', direction: 'above',
      thresholdRate: (live * 0.5).toFixed(4),
    }),
  });
  console.log(`  created USD/PKR alert above ${(live * 0.5).toFixed(4)} (live ${live.toFixed(4)}) — must fire`);

  const alert = await waitForInbox(H, (n) => /hit your target/i.test(n.title || ''), 60_000);
  check('rate-alert notification delivered', Boolean(alert), alert ? `"${alert.body}"` : 'not in inbox after 60s');

  // 3. The internal send endpoint must reject a plain user bearer token.
  const spoof = await fetch(`http://localhost:3005/api/v1/notifications/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...H },
    body: JSON.stringify({ userId: '00000000-0000-0000-0000-000000000000', templateKey: 'generic' }),
  });
  check('internal send rejects a user token', spoof.status === 401, `HTTP ${spoof.status}`);

  // 4. ...and accepts the internal key.
  const legit = await fetch(`http://localhost:3005/api/v1/notifications/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-key': INTERNAL_KEY },
    body: JSON.stringify({ userId: '00000000-0000-0000-0000-000000000000', templateKey: 'generic', vars: { title: 'probe', body: 'probe' } }),
  });
  check('internal send accepts the internal key', legit.ok, `HTTP ${legit.status}`);

  // 5. Relay metrics + no dead letters.
  const metrics = await (await fetch('http://localhost:3006/metrics')).text();
  const line = (n) => metrics.split('\n').find((l) => l.startsWith(n) && !l.startsWith('#')) || '';
  const dead = Number((line('finfusion_outbox_dead_lettered').split(' ')[1]) || 0);
  console.log(`  ${line('finfusion_outbox_pending').trim() || 'finfusion_outbox_pending (absent)'}`);
  console.log(`  ${line('finfusion_outbox_dead_lettered').trim()}`);
  metrics.split('\n').filter((l) => l.startsWith('finfusion_outbox_delivered_total{')).forEach((l) => console.log(`  ${l.trim()}`));
  check('no dead-lettered outbox rows', dead === 0, `dead=${dead}`);

  console.log(`\n${failures === 0 ? 'RESULT: PASS' : `RESULT: ${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
