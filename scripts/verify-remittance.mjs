/**
 * Live check for P4.6 — corridors, quotes, funding, delivery and tracking.
 *
 *   node scripts/verify-remittance.mjs
 *
 * The integration suite proves the service against fakes. This proves what a
 * fake cannot: that `/remit` resolves through the **gateway**, that the money
 * really leaves the sender's wallet and lands in the recipient's, that a
 * compliance hold actually stops and an operator decision actually restarts it,
 * and that the tracking timeline says something a person could read.
 *
 * Every chunk that skipped this step had something waiting in it — routes the
 * gateway could not reach, a stale `dist`, an endpoint with no auth header. So
 * it is a script with a pass/fail count, not a paragraph of instructions.
 *
 * The US-PK corridor is used throughout because it sends **USD**, which is what
 * the seeded accounts hold. A GBP corridor would need funding this script has
 * no business doing.
 */
import { freshUser, uniqueTag } from './lib/fresh-user.mjs';

const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PAYMENTS = process.env.PAYMENTS_URL ?? 'http://localhost:3007/api/v1';
const INTERNAL_KEY = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const req = async (path, opts = {}, base = GW) => {
  const res = await fetch(`${base}${path}`, {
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
 * Re-authenticates, honouring the throttle instead of racing it.
 *
 * Step-up is rate-limited on purpose — it takes a password, so an unthrottled
 * one is a re-auth oracle. The earlier version retried four times at a flat 2.5
 * seconds and then gave up, which was fine when this script ran alone and
 * failed the moment it ran inside `verify-all`: nine walks stepping up two or
 * three accounts each exhaust the window, and the whole battery reported
 * "FAIL (exit 1)" for what was really "wait a moment".
 *
 * A 429 is the server saying *when* to come back, so this reads that rather
 * than guessing. Waiting is the correct behaviour; raising the limit to make a
 * test pass would have removed the control instead of respecting it.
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

    // The throttler states both; `retry-after` is seconds, and the reset header
    // is what NestJS's throttler emits. Capped so a misread header cannot hang
    // the run, floored so a `0` does not become a busy loop.
    const told = Number(res.headers.get('retry-after') ?? res.headers.get('x-ratelimit-reset') ?? 0);
    const waitMs = Math.min(Math.max(told, 2) * 1000, 20_000);
    await new Promise((r) => setTimeout(r, waitMs));
  }
};

const idem = (p) => ({
  'idempotency-key': `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
});

const wallet = async (H, asset = 'USD') => {
  const { body } = await req('/wallets', { headers: H });
  const w = (body?.data ?? []).find((x) => x.asset === asset);
  return Number(w?.available ?? 0);
};

/**
 * Drives the corridor directly on the payments service.
 *
 * Not through the gateway, and not a wait: the job ticks every 15 seconds, and
 * a verification script that slept through several of them to watch a
 * simulation would be slow for no added confidence. The endpoint takes no
 * clock — see the controller for why.
 */
const advance = async (times = 6) => {
  for (let i = 0; i < times; i++) {
    await req('/internal/remit/advance', {
      method: 'POST',
      headers: { 'x-internal-key': INTERNAL_KEY },
    }, PAYMENTS);
  }
};

const quote = async (H, body) =>
  req('/remit/quote', { method: 'POST', headers: H, body: JSON.stringify(body) });

/**
 * Stops the run when the account has no send budget left.
 *
 * Every check after a velocity refusal fails for the same reason, and a wall of
 * twenty unrelated-looking failures hides the one fact that matters. This
 * happened on the second consecutive run: the walk really moves money, so the
 * hourly cap counts it, and the aggregate battery drives several walks through
 * the same three seed accounts.
 */
const stopIfThrottled = (res) => {
  const err = res.body?.error;
  if (err?.code === 'limit_exceeded' && err.details?.[0]?.issue === 'velocity') {
    console.log(
      '\nStopped: this account has spent its hourly send allowance.\n' +
        'The walk funds four real transfers, so back-to-back runs hit the cap.\n' +
        'Wait for the window to roll, or raise VELOCITY_MAX_SENDS_PER_HOUR in .env\n' +
        '(the dev stack sets 200 for exactly this reason) and restart the services.\n',
    );
    process.exit(2);
  }
};

/**
 * Stops the run when the account cannot afford the transfers it is about to make.
 *
 * Same argument as `stopIfThrottled` above, and found the same way: the walk
 * moves real money out of a seeded wallet, and by the end of a long session
 * other walks have spent most of it. On the P5.10 battery this account was down
 * to **14.64 USD** against a ~104 USD first transfer, and the run reported
 * **23 failures** — "status undefined", "the transfer is delivered", "a partner
 * reference is issued" — none of which mentions money.
 *
 * Twenty-three failures that all mean one thing is worse than one failure,
 * because the reader goes looking for a regression in the delivery state
 * machine. Demo funding is idempotent per user, so this cannot top itself up;
 * saying so precisely is the most it can honestly do.
 */
const stopIfBroke = (balance, needed) => {
  if (balance >= needed) return;
  console.log(
    `\nStopped: this account has ${balance.toFixed(2)} USD and the walk needs about ` +
      `${needed.toFixed(2)}.\n\n` +
      'The account was created by this run and funded through KYC approval, so\n' +
      'this is not the drained-shared-wallet problem it was written for — it means\n' +
      'the demo grant itself is smaller than the walk assumes.\n\n' +
      'Either DEMO_FUNDING_USD in .env has been lowered, or the four transfer\n' +
      'amounts below have grown. Raise one or lower the other; the guard is here\n' +
      'so the answer is one sentence rather than twenty-three failures about\n' +
      'delivery states.\n',
  );
  process.exit(2);
};

const run = async () => {
  console.log('\nP4.6 — international remittance (live, through the gateway)\n');

  /*
   * Two accounts this walk created, not two it borrowed.
   *
   * It used to sign in as the seeded `bilal@` and `ayesha@`. Those are funded
   * once, on KYC approval, and cannot be topped up — so the balance is a shared
   * resource that only ever goes down, and by the end of a long session there is
   * nothing left. On the P5.10 battery this walk reported **23 failures** about
   * delivery states and partner references, and the whole cause was 14.64 USD
   * against four transfers of ~104.
   *
   * `freshUser` signs up, passes KYC and waits for funding, the way
   * `verify-activity.js` always has. The walk is now independent of whatever ran
   * before it.
   */
  console.log('  setting up two funded accounts…');
  const sender = await freshUser({ prefix: 'remit-from', minUsd: 400 });
  const payee = await freshUser({ prefix: 'remit-to', tag: uniqueTag('remitto') });

  const bilal = await stepUp(sender.H);
  const ayesha = payee.H;
  const ayeshaTag = payee.handle;

  // --- Corridors ------------------------------------------------------------

  const cor = await req('/remit/corridors', { headers: bilal });
  check('GET /remit/corridors resolves through the gateway', cor.status === 200,
    `${cor.body?.data?.length ?? 0} corridors`);
  check('offers the five corridors the roadmap asks for', cor.body?.data?.length === 5);

  const ae = (cor.body?.data ?? []).find((c) => c.id === 'AE-PK');
  const aeBank = (ae?.delivery ?? []).find((d) => d.method === 'bank');
  check('a switched-off method is still listed, so the UI can grey it out',
    aeBank !== undefined && aeBank.available === false);

  const filtered = await req('/remit/corridors?sendAsset=USD', { headers: bilal });
  const usd = filtered.body?.data ?? [];
  // The length check is not padding: `[].every(...)` is true, so filtering to
  // nothing would have reported a pass — and did, on the run where the route
  // was not deployed at all.
  check('filters by send currency',
    usd.length > 0 && usd.every((c) => c.sendAsset === 'USD'), `${usd.length} USD corridors`);

  // --- Quotes ---------------------------------------------------------------

  const q = await quote(bilal, { corridorId: 'US-PK', sendAmount: '100.00' });
  check('POST /remit/quote', q.status === 200, `${q.body?.options?.length ?? 0} options`);
  check('prices every delivery method, so there is something to compare',
    q.body?.options?.length === 3);

  const cash = (q.body?.options ?? []).find((o) => o.delivery === 'cash_pickup');
  const walletOpt = (q.body?.options ?? []).find((o) => o.delivery === 'wallet');
  check('shows the market rate beside ours',
    cash && Number(cash.midRate) > Number(cash.rate),
    cash ? `mid ${cash.midRate}, ours ${cash.rate}` : '');
  check('the corridor spread is stated, not buried in the rate',
    cash?.spreadBps > 0, `${cash?.spreadBps} bps`);
  check('a slower method is cheaper than a faster one, or the choice is fake',
    walletOpt && cash && Number(cash.fee) !== Number(walletOpt.fee),
    walletOpt ? `wallet ${walletOpt.fee}, cash ${cash.fee}` : '');
  check('each option is separately fundable',
    new Set((q.body?.options ?? []).map((o) => o.quoteId)).size === 3);

  const tooSmall = await quote(bilal, { corridorId: 'US-PK', sendAmount: '1.00' });
  check('refuses an amount below the corridor minimum', tooSmall.status === 400);

  const byPair = await quote(bilal, { sendAsset: 'USD', receiveCountry: 'PK', sendAmount: '50.00' });
  check('quotes by currency and destination, not only by corridor id', byPair.status === 200);

  // --- Funding --------------------------------------------------------------

  const before = await wallet(bilal);
  /*
   * Checked before the first transfer, not after it fails.
   *
   * The walk funds four transfers of roughly this size, so a balance that
   * covers one is not enough — the estimate is deliberately the whole walk
   * rather than the next step, because stopping at transfer three with a wall
   * of failures is the outcome this guard exists to avoid.
   */
  stopIfBroke(before, (Number(cash.sendAmount) + Number(cash.fee)) * 4);

  const fund = await req('/remit', {
    method: 'POST',
    headers: { ...bilal, ...idem('remit') },
    body: JSON.stringify({
      quoteId: cash.quoteId,
      recipientName: 'Fatima Noor',
      recipientDetail: '+923001234567',
    }),
  });
  stopIfThrottled(fund);
  check('POST /remit funds a quoted transfer', fund.status === 201, `status ${fund.body?.status}`);

  const gross = Number(cash.sendAmount) + Number(cash.fee);
  const afterFund = await wallet(bilal);
  check('the gross leaves the wallet — amount and fee together',
    Math.abs((before - afterFund) - gross) < 0.005,
    `${before} → ${afterFund}, expected -${gross.toFixed(2)}`);

  const reuse = await req('/remit', {
    method: 'POST',
    headers: { ...bilal, ...idem('remit') },
    body: JSON.stringify({
      quoteId: cash.quoteId,
      recipientName: 'Fatima Noor',
      recipientDetail: '+923001234567',
    }),
  });
  check('refuses to fund the same quote twice', reuse.status === 409);

  // --- Delivery -------------------------------------------------------------

  await advance();
  const tracked = await req(`/remit/${fund.body.id}`, { headers: bilal });
  check('GET /remit/:id after the machine runs', tracked.status === 200,
    `status ${tracked.body?.status}`);
  check('the transfer is delivered', tracked.body?.status === 'delivered');
  check('a partner reference is issued', Boolean(tracked.body?.partnerRef),
    tracked.body?.partnerRef ?? '');
  check('the timeline names the corridor’s own stages, not just the enum',
    (tracked.body?.timeline ?? []).some((t) => t.stage === 'Ready for collection'),
    (tracked.body?.timeline ?? []).map((t) => t.stage).join(' → '));

  // --- Wallet delivery, both sides -----------------------------------------

  const ayeshaBefore = await wallet(ayesha, 'PKR');
  const wq = await quote(bilal, { corridorId: 'US-PK', sendAmount: '60.00', delivery: 'wallet' });
  const wFund = await req('/remit', {
    method: 'POST',
    headers: { ...bilal, ...idem('remit-w') },
    body: JSON.stringify({
      quoteId: wq.body.options[0].quoteId,
      recipientName: 'Ayesha Khan',
      recipientDetail: ayeshaTag,
    }),
  });
  check('funds a wallet delivery to a FinFusion account', wFund.status === 201);

  await advance();
  const ayeshaAfter = await wallet(ayesha, 'PKR');
  check('the recipient’s wallet is actually credited', ayeshaAfter > ayeshaBefore,
    `PKR ${ayeshaBefore} → ${ayeshaAfter}`);

  const theirFeed = await req('/activity?limit=20', { headers: ayesha });
  const theirRow = (theirFeed.body?.data ?? []).find((i) => i.id === wFund.body?.id);
  check('the recipient can see where the money came from',
    theirRow !== undefined && theirRow.direction === 'in',
    theirRow ? `${theirRow.asset} ${theirRow.amount}` : 'not in their feed');

  // --- Compliance -----------------------------------------------------------

  const hq = await quote(bilal, { corridorId: 'US-PK', sendAmount: '75.00', delivery: 'cash_pickup' });
  const held = await req('/remit', {
    method: 'POST',
    headers: { ...bilal, ...idem('remit-h') },
    body: JSON.stringify({
      quoteId: hq.body.options[0].quoteId,
      recipientName: 'REVIEW Malik',
      recipientDetail: '+923339876543',
    }),
  });
  await advance();
  const heldView = await req(`/remit/${held.body.id}`, { headers: bilal });
  check('a flagged transfer stops for review', heldView.body?.status === 'compliance_hold');
  check('and says why, in words a sender could act on',
    Boolean(heldView.body?.complianceReason), heldView.body?.complianceReason ?? '');

  await advance();
  const stillHeld = await req(`/remit/${held.body.id}`, { headers: bilal });
  check('and stays held rather than being shrugged off by a background job',
    stillHeld.body?.status === 'compliance_hold');

  const released = await req(`/internal/remit/${held.body.id}/decision`, {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
    body: JSON.stringify({ decision: 'release', note: 'Documents verified' }),
  }, PAYMENTS);
  check('an operator can release it', released.status === 200);
  await advance();
  const afterRelease = await req(`/remit/${held.body.id}`, { headers: bilal });
  check('and it then delivers', afterRelease.body?.status === 'delivered');

  const noKey = await req(`/internal/remit/${held.body.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'release' }),
  }, PAYMENTS);
  check('the decision endpoint refuses an unauthenticated caller', noKey.status === 401);

  // --- Refunds --------------------------------------------------------------

  const beforeReject = await wallet(bilal);
  const rq = await quote(bilal, { corridorId: 'US-PK', sendAmount: '40.00', delivery: 'cash_pickup' });
  const rejected = await req('/remit', {
    method: 'POST',
    headers: { ...bilal, ...idem('remit-r') },
    body: JSON.stringify({
      quoteId: rq.body.options[0].quoteId,
      recipientName: 'REJECT Traders',
      recipientDetail: '+923005550000',
    }),
  });
  await advance();
  const refunded = await req(`/remit/${rejected.body.id}`, { headers: bilal });
  check('a partner rejection refunds rather than failing silently',
    refunded.body?.status === 'refunded', refunded.body?.failureReason ?? '');

  const afterRefund = await wallet(bilal);
  check('the refund returns the fee too', Math.abs(afterRefund - beforeReject) < 0.005,
    `${beforeReject} → ${afterRefund}`);

  // --- Feed and receipt -----------------------------------------------------

  const feed = await req('/activity?limit=30', { headers: bilal });
  const row = (feed.body?.data ?? []).find((i) => i.id === fund.body.id);
  check('the transfer reaches the sender’s activity feed', row !== undefined);
  check('shown in the currency that left, not the one that arrived',
    row?.asset === 'USD', `${row?.asset} ${row?.amount}`);

  const history = await req('/remit/history', { headers: bilal });
  check('GET /remit/history lists what this account has sent',
    history.status === 200 && (history.body?.data ?? []).length >= 4,
    `${history.body?.data?.length ?? 0} transfers`);

  /*
   * Generation is asynchronous, so this polls to a *finished* document rather
   * than accepting the 202.
   *
   * Accepting "pending" was the first version, and it would have passed while
   * the receipt job failed forever: the `receipts` row could not be inserted at
   * all until 0016 widened `receipts_subject_kind_check`, and the endpoint's
   * honest answer to "not made yet" is the same 202 either way. A check that
   * cannot tell those apart is not checking the thing its label claims.
   */
  /*
   * The two workers in the chain are **driven**, not waited on.
   *
   * Delivery writes an outbox row; the relay picks it up and asks for a
   * receipt; the receipt worker renders it. Two ticks, and the middle one
   * stretches arbitrarily when the relay has a backlog — so the earlier
   * versions of this check raised the timeout, first to thirty seconds and then
   * to sixty, and it still failed inside the full battery while passing when
   * run alone. That is the definition of a flaky check, and raising a timeout
   * has never once been the fix.
   *
   * Both workers now have internal routes (`/internal/outbox/drain` came with
   * P4.8's audit for exactly this reason), so the loop is bounded by *work*
   * rather than by the clock: each pass pushes the chain forward one stage and
   * asks again.
   */
  const push = async () => {
    await fetch(`${PAYMENTS}/internal/outbox/drain`, {
      method: 'POST',
      headers: { 'x-internal-key': INTERNAL_KEY },
    }).catch(() => undefined);
    await fetch(`${PAYMENTS}/internal/receipts/run`, {
      method: 'POST',
      headers: { 'x-internal-key': INTERNAL_KEY },
    }).catch(() => undefined);
  };

  let receipt = { status: 0 };
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${GW}/activity/${fund.body.id}/receipt`, { headers: bilal });
    if (res.status === 200) {
      const bytes = Buffer.from(await res.arrayBuffer());
      receipt = {
        status: 200,
        pdf: bytes.subarray(0, 5).toString() === '%PDF-',
        size: bytes.length,
      };
      break;
    }
    receipt = { status: res.status };
    // Anything other than "not yet" is a real answer — stop and report it.
    if (res.status !== 202) break;
    await push();
  }
  check('a delivered transfer has a receipt a person can produce',
    receipt.status === 200 && receipt.pdf === true,
    receipt.status === 200 ? `${receipt.size} bytes of PDF` : `status ${receipt.status}`);

  // --- Saved payees (screen 45) --------------------------------------------

  const detail = `+92300${String(Date.now()).slice(-7)}`;
  const saved = await req('/remit/recipients', {
    method: 'POST',
    headers: bilal,
    body: JSON.stringify({
      corridorId: 'US-PK',
      delivery: 'cash_pickup',
      nickname: 'Ammi',
      fullName: 'Nasreen Bibi',
      detail,
    }),
  });
  check('POST /remit/recipients saves a payee abroad', saved.status === 201,
    `${saved.body?.nickname ?? ''}`);
  check('the destination is masked in the response',
    typeof saved.body?.detail === 'string' && !saved.body.detail.includes(detail.slice(0, 8)),
    saved.body?.detail ?? '');

  const dupe = await req('/remit/recipients', {
    method: 'POST',
    headers: bilal,
    body: JSON.stringify({
      corridorId: 'US-PK', delivery: 'cash_pickup', nickname: 'Again',
      fullName: 'Nasreen Bibi', detail,
    }),
  });
  check('refuses the same destination twice on one corridor', dupe.status === 409);

  const listed = await req('/remit/recipients?corridorId=US-PK', { headers: bilal });
  check('GET /remit/recipients lists them', listed.status === 200 &&
    (listed.body?.data ?? []).some((r) => r.id === saved.body.id),
    `${listed.body?.data?.length ?? 0} payees`);

  const savedQuote = await quote(bilal, {
    corridorId: 'US-PK', sendAmount: '25.00', delivery: 'cash_pickup',
  });
  const fromSaved = await req('/remit', {
    method: 'POST',
    headers: { ...bilal, ...idem('remit-s') },
    body: JSON.stringify({
      quoteId: savedQuote.body.options[0].quoteId,
      recipientId: saved.body.id,
      // Deliberately contradictory: a saved id must win, or the address book
      // could be made to lie about where money went.
      recipientName: 'Somebody Else',
      recipientDetail: '+920000000000',
    }),
  });
  stopIfThrottled(fromSaved);
  check('funds from a saved payee', fromSaved.status === 201);
  check('a body detail cannot override a saved payee',
    fromSaved.body?.recipientName === 'Nasreen Bibi',
    fromSaved.body?.recipientName ?? '');

  const renamed = await req(`/remit/recipients/${saved.body.id}`, {
    method: 'PATCH', headers: bilal, body: JSON.stringify({ nickname: 'Ammi (Karachi)' }),
  });
  check('renames a payee', renamed.status === 200 && renamed.body?.nickname === 'Ammi (Karachi)');
  check('renaming cannot redirect it', renamed.body?.detail === saved.body.detail);

  const notMine = await req(`/remit/recipients/${saved.body.id}`, {
    method: 'DELETE', headers: ayesha,
  });
  check('one account cannot forget another’s payee', notMine.status === 404);

  const forgotten = await req(`/remit/recipients/${saved.body.id}`, {
    method: 'DELETE', headers: bilal,
  });
  check('forgets a payee', forgotten.status === 204);

  const afterForget = await req(`/remit/${fromSaved.body.id}`, { headers: bilal });
  check('the transfer survives forgetting the payee',
    afterForget.status === 200 && afterForget.body?.recipientName === 'Nasreen Bibi');

  // --- Limits ---------------------------------------------------------------

  const stranger = await req('/remit/' + fund.body.id, { headers: ayesha });
  check('one account cannot read another’s transfer', stranger.status === 404);

  console.log(
    failures === 0
      ? '\nAll checks passed.\n'
      : `\n${failures} check(s) failed.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
};

run().catch((e) => {
  console.error(`\nverify-remittance crashed: ${e.message}\n`);
  process.exit(1);
});
