/**
 * Live check for P4.5 — top-ups, bundles, donations and vouchers.
 *
 *   node scripts/verify-topups.mjs
 *
 * The integration suite covers the services against fakes. This covers the
 * things a fake cannot: that the paths resolve through the *gateway*, that the
 * money really leaves and arrives where a person would look for it, that a
 * voucher bought by one account can be redeemed by another and not by a third,
 * and that all of it reaches the activity feed.
 *
 * Every previous chunk that skipped this step had something waiting in it — a
 * receipt endpoint with no auth header, bill routes the gateway could not
 * reach, a stale dist build. So it is a script rather than a paragraph of
 * instructions, and it runs in CI-ish fashion with a pass/fail count.
 */
import { freshUser } from './lib/fresh-user.mjs';

const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const req = async (path, opts = {}) => {
  const res = await fetch(`${GW}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
};

const login = async (tag) => {
  const { body } = await req('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: `${tag}@finfusion.local`, password: PASSWORD }),
  });
  if (!body?.accessToken) throw new Error(`login ${tag} failed`);
  return { authorization: `Bearer ${body.accessToken}` };
};

/**
 * Step-up, waiting as long as the throttle asks.
 *
 * Four flat retries were enough when this ran alone and not enough inside
 * `verify-all`, where nine walks step up two or three accounts each and
 * exhaust the window. A 429 says *when* to come back; reading that is the
 * correct client behaviour, and raising the limit would have removed a control
 * that exists because this endpoint takes a password.
 */
const stepUp = async (H) => {
  for (let i = 0; ; i++) {
    const res = await fetch(`${GW}/auth/step-up`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...H },
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (res.ok) return { authorization: `Bearer ${(await res.json()).accessToken}` };
    if (res.status !== 429 || i >= 8) throw new Error(`step-up ${res.status}`);

    const told = Number(res.headers.get('retry-after') ?? res.headers.get('x-ratelimit-reset') ?? 0);
    await new Promise((r) => setTimeout(r, Math.min(Math.max(told, 2) * 1000, 20_000)));
  }
};

const idem = (p) => ({ 'idempotency-key': `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}` });
const balance = async (H) => {
  const { body } = await req('/wallets', { headers: H });
  const usd = (body?.data ?? []).find((w) => w.asset === 'USD');
  return Number(usd?.available ?? 0);
};

const run = async () => {
  console.log('\nP4.5 — top-ups, donations, vouchers (live, through the gateway)\n');

  /*
   * Three accounts this walk created.
   *
   * It signed in as the seeded cast, whose wallets are funded once on KYC
   * approval and cannot be topped up. On the P5.10 battery, with 6.14 USD left
   * between them, this walk did not report "no money" — it reported four
   * unrelated-looking failures and then *crashed*:
   *
   *   FAIL international top-up — undefined undefined
   *   FAIL POST /donations — undefined to undefined
   *   verify-topups crashed: Cannot read properties of undefined (reading 'toLowerCase')
   *
   * A refused purchase returns an error body, the walk read a field off it that
   * only exists on success, and the TypeError buried the cause entirely. Fresh
   * funded accounts remove the cause; the walk should still be read as fragile
   * on the error path, and that is noted in known-gaps.
   */
  console.log('  setting up three funded accounts…');
  const [payerUser, donorUser, recipientUser] = await Promise.all([
    freshUser({ prefix: 'topup-a', minUsd: 50 }),
    freshUser({ prefix: 'topup-b', minUsd: 50 }),
    freshUser({ prefix: 'topup-c' }),
  ]);

  const bilal = await stepUp(payerUser.H);
  const sana = await stepUp(donorUser.H);
  const ayesha = recipientUser.H;

  // --- Catalogue ----------------------------------------------------------
  const ops = await req('/topups/operators', { headers: bilal });
  check('GET /topups/operators', ops.status === 200 && ops.body.data.length > 0,
    `${ops.body?.data?.length ?? 0} operators`);

  const bundles = await req('/topups/bundles?operatorId=jazz', { headers: bilal });
  check('GET /topups/bundles', bundles.status === 200 && bundles.body.data.length > 0,
    `${bundles.body?.data?.length ?? 0} Jazz bundles`);

  const det = await req('/topups/detect?msisdn=03551234567', { headers: bilal });
  check('operator detection is longest-prefix', det.body?.operator?.id === 'scom',
    `03551234567 → ${det.body?.operator?.name}`);

  const guess = await req('/topups/detect?msisdn=03991234567', { headers: bilal });
  check('admits when it is guessing', guess.body?.confident === false);

  // --- Top-up -------------------------------------------------------------
  const before = await balance(bilal);
  const topup = await req('/topups', {
    method: 'POST',
    headers: { ...bilal, ...idem('tu') },
    body: JSON.stringify({ msisdn: '03001234561', amount: '5.00', saveAs: 'Test number' }),
  });
  check('POST /topups', topup.status === 201 && topup.body.status === 'completed',
    `${topup.body?.amount} to ${topup.body?.msisdn} via ${topup.body?.operatorName}`);
  check('top-up has an operator reference', /^TX[0-9A-F]{10}$/.test(topup.body?.operatorRef ?? ''),
    topup.body?.operatorRef);

  const afterTopup = await balance(bilal);
  check('wallet fell by the top-up', Math.abs(before - afterTopup - 5) < 0.001,
    `${before} → ${afterTopup}`);

  const saved = await req('/topups/numbers', { headers: bilal });
  check('number was saved', (saved.body?.data ?? []).some((n) => n.label === 'Test number'));

  // A bundle is a different path: the price is copied from the catalogue rather
  // than taken from the request, and the number is checked without an amount
  // range. Walking only the balance top-up left both untested on real services.
  const jazzBundle = (bundles.body?.data ?? []).find((b) => b.id === 'jazz-weekly-hybrid');
  const beforeBundle = await balance(bilal);
  const byBundle = await req('/topups', {
    method: 'POST',
    headers: { ...bilal, ...idem('tb') },
    body: JSON.stringify({ msisdn: '03001234561', bundleId: jazzBundle.id }),
  });
  check('POST /topups with a bundle', byBundle.status === 201 && byBundle.body.status === 'completed',
    `${byBundle.body?.bundleName} at ${byBundle.body?.amount}`);
  check('charged the catalogue price, not the request',
    byBundle.body?.amount === jazzBundle.price, `catalogue ${jazzBundle.price}`);
  const afterBundle = await balance(bilal);
  check('wallet fell by the bundle price',
    Math.abs(beforeBundle - afterBundle - Number(jazzBundle.price)) < 0.001);

  const wrongNet = await req('/topups', {
    method: 'POST',
    headers: { ...bilal, ...idem('tw') },
    body: JSON.stringify({ msisdn: '03001234561', bundleId: 'zong-weekly-data' }),
  });
  check('a bundle from another network is refused', wrongNet.status >= 400);

  // International has its own price floor and a separate flag on the row.
  const intl = await req('/topups', {
    method: 'POST',
    headers: { ...bilal, ...idem('ti') },
    body: JSON.stringify({ msisdn: '+971501234561', amount: '10.00' }),
  });
  check('international top-up', intl.status === 201 && intl.body.international === true,
    `${intl.body?.operatorName} ${intl.body?.msisdn}`);

  const tooSmall = await req('/topups', {
    method: 'POST',
    headers: { ...bilal, ...idem('ts') },
    body: JSON.stringify({ msisdn: '+971501234561', amount: '1.00' }),
  });
  check('below the international floor is refused', tooSmall.status >= 400);

  // --- Donation -----------------------------------------------------------
  const beforeDon = await balance(bilal);
  const recurring = await req('/donations', {
    method: 'POST',
    headers: { ...bilal, ...idem('dr') },
    body: JSON.stringify({ causeId: 'clean-water', amount: '5.00', recurring: true }),
  });
  check('a recurring donation is refused, not silently ignored', recurring.status >= 400,
    recurring.body?.error?.message?.slice(0, 60));

  const don = await req('/donations', {
    method: 'POST',
    headers: { ...bilal, ...idem('dn') },
    body: JSON.stringify({ causeId: 'clean-water', amount: '10.00' }),
  });
  check('POST /donations', don.status === 201 && don.body.status === 'completed',
    `${don.body?.amount} to ${don.body?.causeName}`);
  const afterDon = await balance(bilal);
  check('donation took exactly the amount, no fee',
    Math.abs(beforeDon - afterDon - 10) < 0.001, `${beforeDon} → ${afterDon}`);

  // --- Voucher ------------------------------------------------------------
  const buy = await req('/vouchers', {
    method: 'POST',
    headers: { ...bilal, ...idem('vc') },
    body: JSON.stringify({ amount: '25.00', note: 'live walk' }),
  });
  const code = buy.body?.code;
  check('POST /vouchers returns a code', buy.status === 201 && /^FIN(-[A-Z0-9]{4}){3}$/.test(code ?? ''),
    buy.body?.maskedCode);

  const listed = await req('/vouchers', { headers: bilal });
  const leaks = JSON.stringify(listed.body).includes(code?.slice(8) ?? '@@@');
  check('the code is not readable again afterwards', !leaks);

  const sanaBefore = await balance(sana);
  const redeem = await req('/vouchers/redeem', {
    method: 'POST',
    headers: sana,
    body: JSON.stringify({ code: code.toLowerCase().replace(/-/g, ' ') }),
  });
  check('a different account redeems it (the gift case)',
    redeem.status === 200 && redeem.body.status === 'redeemed');
  const sanaAfter = await balance(sana);
  check('redeemer was credited', Math.abs(sanaAfter - sanaBefore - 25) < 0.001,
    `${sanaBefore} → ${sanaAfter}`);

  const again = await req('/vouchers/redeem', {
    method: 'POST',
    headers: ayesha,
    body: JSON.stringify({ code }),
  });
  check('a third account cannot redeem it again', again.status >= 400,
    `${again.status} ${again.body?.error?.message ?? ''}`);

  const bogus = await req('/vouchers/redeem', {
    method: 'POST',
    headers: ayesha,
    body: JSON.stringify({ code: 'FIN-AAAA-BBBB-CCCC' }),
  });
  check('a bad code says the same thing as a used one',
    bogus.body?.error?.message === again.body?.error?.message);

  // One voucher left deliberately unredeemed, so the expiry sweep has
  // something real to act on. Its id is printed because backdating `expires_at`
  // needs database access the script does not have — and should not have, since
  // an endpoint that could age a voucher on demand would be an endpoint that
  // could destroy every outstanding one.
  const keep = await req('/vouchers', {
    method: 'POST',
    headers: { ...bilal, ...idem('vk') },
    body: JSON.stringify({ amount: '5.00', note: 'left for the expiry sweep' }),
  });
  check('bought a voucher to leave outstanding', keep.status === 201);
  console.log(`       -> voucher ${keep.body?.id} for expiry testing`);

  // --- The feed -----------------------------------------------------------
  const feed = await req('/activity?limit=50', { headers: bilal });
  const items = feed.body?.data ?? [];
  check('top-up is in the activity feed', items.some((i) => i.id === topup.body?.id && i.kind === 'topup'));
  check('donation is in the activity feed', items.some((i) => i.id === don.body?.id && i.kind === 'donation'));
  check('voucher purchase is in the buyer feed',
    items.some((i) => i.id === buy.body?.id && i.direction === 'out'));

  const sanaFeed = await req('/activity?limit=50', { headers: sana });
  check('and arrives in the redeemer feed',
    (sanaFeed.body?.data ?? []).some((i) => i.id === buy.body?.id && i.direction === 'in'));

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`);
  process.exit(failures === 0 ? 0 : 1);
};

run().catch((e) => {
  console.error(`\nverify-topups crashed: ${e.message}\n`);
  process.exit(1);
});
