/**
 * Live check for P4.7 — mass payouts, through the gateway.
 *
 *   node scripts/verify-payouts.mjs
 *
 * The integration suite proves the service against fakes. This proves what a
 * fake cannot: that `/payouts` resolves through the **gateway**, that a CSV
 * uploaded over HTTP really pays people, that a batch with a bad row reports it
 * against the uploader's own line number, that dual approval actually blocks,
 * and that the reconciliation report downloads as a file whose paid rows name
 * real ledger entries.
 *
 * Every chunk that skipped this step had something waiting in it. P4.6's first
 * run found three things in ten minutes.
 */
const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PAYMENTS = process.env.PAYMENTS_URL ?? 'http://localhost:3007/api/v1';
import { freshUser, uniqueTag } from './lib/fresh-user.mjs';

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
  return { status: res.status, body, headers: res.headers };
};

const login = async (tag) => {
  const { body } = await req('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: `${tag}@finfusion.local`, password: PASSWORD }),
  });
  if (!body?.accessToken) throw new Error(`login ${tag} failed`);
  return { authorization: `Bearer ${body.accessToken}` };
};

/** Step-up, honouring `retry-after` the way P4.6 taught the other scripts to. */
const stepUp = async (H) => {
  for (let i = 0; ; i++) {
    const res = await fetch(`${GW}/auth/step-up`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...H },
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (res.ok) return { authorization: `Bearer ${(await res.json()).accessToken}` };
    if (res.status !== 429 || i >= 5) throw new Error(`step-up ${res.status}`);
    const wait = Number(res.headers.get('retry-after') ?? 3) * 1000;
    await new Promise((r) => setTimeout(r, wait + 250));
  }
};

const idem = (p) => ({
  'idempotency-key': `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
});

/**
 * Creates a batch, waiting out the throttle rather than tripping over it.
 *
 * Batch creation is capped at ten a minute on purpose: validating a batch
 * resolves every recipient in it, so an unthrottled endpoint is a way to ask
 * "do these ten thousand handles belong to FinFusion users?" over and over
 * (ADR-011). This walk makes six batches in a few seconds and, run twice in a
 * minute, exceeds it.
 *
 * Honouring `retry-after` is what a client should do, and it keeps the control
 * intact — the first draft of this script instead reported six unrelated
 * failures because a 429 left `body.id` undefined and every later assertion
 * addressed `/payouts/batches/undefined/...`.
 */
const createBatch = async (path, headers, body) => {
  for (let i = 0; ; i++) {
    const res = await req(path, { method: 'POST', headers, body: JSON.stringify(body) });
    if (res.status !== 429 || i >= 3) return res;
    const wait = Number(res.headers.get('retry-after') ?? 20) * 1000;
    console.log(`  ..   throttled, waiting ${wait / 1000}s (ten batches a minute, by design)`);
    await new Promise((r) => setTimeout(r, wait + 500));
  }
};

const wallet = async (H, asset = 'USD') => {
  const { body } = await req('/wallets', { headers: H });
  const w = (body?.data ?? []).find((x) => x.asset === asset);
  return Number(w?.available ?? 0);
};

/** Drives the worker directly — the job ticks every 2s and this must not wait. */
const run = async (times = 12) => {
  for (let i = 0; i < times; i++) {
    await req('/internal/payouts/run', {
      method: 'POST',
      headers: { 'x-internal-key': INTERNAL_KEY },
    }, PAYMENTS);
  }
};

/**
 * Reports a batch whose items all failed on a tier limit, and stops.
 *
 * Worth its own message because the failure is invisible otherwise: the batch
 * *completes*, the reconciliation report is correct, and every assertion about
 * paying somebody fails for a reason that has nothing to do with payouts.
 *
 * It happens because the walk moves real money and the rolling 24-hour window
 * is shared with every other verification script. That is also why the payer
 * below is chosen for headroom rather than by habit.
 */
const stopIfLimited = (items) => {
  const limited = (items ?? []).filter((i) => /limit/i.test(i.error ?? ''));
  if (limited.length && limited.length === (items ?? []).length) {
    console.log(
      `\nStopped: every item failed on a tier limit — "${limited[0].error}"\n` +
        'The walk pays real money, and the payer has spent its rolling 24-hour\n' +
        'allowance on earlier verification runs. Wait for the window to roll, or\n' +
        'run the battery against an account with headroom.\n',
    );
    process.exit(2);
  }
};

const stopIfThrottled = (res) => {
  const err = res.body?.error;
  if (err?.code === 'limit_exceeded' && err.details?.[0]?.issue === 'velocity') {
    console.log(
      '\nStopped: this account has spent its hourly send allowance.\n' +
        'The walk pays several real recipients, so back-to-back runs hit the cap.\n' +
        'Wait for the window to roll, or raise VELOCITY_MAX_SENDS_PER_HOUR in .env.\n',
    );
    process.exit(2);
  }
};

const main = async () => {
  console.log('\nP4.7 — mass payouts (live, through the gateway)\n');

  /*
   * One payer and two recipients, all created by this walk.
   *
   * The previous version signed in as the seeded `ayesha@`, `sana@` and
   * `bilal@`, and the comment here used to explain *which* seeded account to
   * use — Ayesha, because Bilal is the payer in the P4.5 and P4.6 walks and has
   * spent his rolling allowance by the time the battery reaches this script.
   *
   * That was careful reasoning about a problem that should not exist. Tier
   * limits are a rolling 24-hour window over all outbound movement and the
   * seeded balance is spent once and never refilled, so "which account has
   * budget left" depends on what ran before — which is the definition of an
   * order-dependent gate. On the P5.10 battery this one failed on
   * `bilal +4.000000000000001` against an account with 6.14 USD left.
   *
   * Fresh accounts have a clear velocity window *and* a full wallet, so the
   * scheduling puzzle disappears rather than being solved again.
   */
  console.log('  setting up a payer and two recipients…');
  const payerUser = await freshUser({ prefix: 'payout-from', minUsd: 50 });
  const sanaUser = await freshUser({ prefix: 'payout-to-a', tag: uniqueTag('payouta') });
  const bilalUser = await freshUser({ prefix: 'payout-to-b', tag: uniqueTag('payoutb') });

  const payer = await stepUp(payerUser.H);
  const sana = sanaUser.H;
  const bilal = bilalUser.H;

  /*
   * `/profile`, not `/profile/me` — the latter does not exist and returns 404.
   *
   * This read `/profile/me` and fell back to a hard-coded `@sana` / `@bilal`
   * when it 404'd, which is to say it has been passing on a coincidence: the
   * fallbacks happen to be the seeded tags. Found by P4.8's walk, which asked
   * the same wrong route for a user id and had no lucky fallback to hide it.
   */
  /*
   * Handles come from `/payments/resolve`, not from a profile route.
   *
   * This asked `/profile/me` — which does not exist and 404s — and fell back to
   * a hard-coded `@sana` / `@bilal`, so it has been passing on a coincidence:
   * the fallbacks happen to match the seeded tags. `/profile` would not have
   * helped either; it is the profile record and carries no tag. The tag lives
   * on the directory entry, which is what a payment screen resolves against.
   *
   * Found by P4.8's walk, which asked the same wrong route for a user id and
   * had no lucky fallback to hide it.
   */
  const tagFor = async (H, email) => {
    const { body } = await req(`/payments/resolve?handle=${encodeURIComponent(email)}`, {
      headers: H,
    });
    return body?.tag ? `@${body.tag}` : null;
  };
  /*
   * Resolved through the directory, not taken from the signup response.
   *
   * `freshUser` knows both handles, so this round trip looks redundant — and it
   * is the one that matters. A payout CSV addresses recipients by handle, the
   * service resolves each through `/payments/resolve`, and a handle that is
   * claimed but not yet in the directory is the failure this catches: every item
   * would be rejected as an unknown recipient, and the batch would complete with
   * an accurate report of nothing happening.
   */
  const sanaTag = await tagFor(bilal, sanaUser.email);
  const bilalTag = await tagFor(sana, bilalUser.email);
  if (!sanaTag || !bilalTag) {
    console.log(
      '\nStopped: the recipients this walk just created are not resolvable through\n' +
        '/payments/resolve. Their tags were claimed on signup, so this is the\n' +
        'directory projection lagging or broken rather than a seeding problem.\n',
    );
    process.exit(2);
  }

  // --- CSV intake -----------------------------------------------------------

  const csv =
    'employee,handle,net pay\r\n' +
    `"Khan, Ayesha",${bilalTag},4.00\r\n` +
    `Sana,${sanaTag},6.00\r\n` +
    'Ghost,@definitely-not-a-real-handle,5.00\r\n' +
    'Bad Amount,@whoever,ten pounds\r\n';

  const before = { sana: await wallet(sana), bilal: await wallet(bilal) };

  const created = await createBatch('/payouts/batches/csv', { ...payer, ...idem('po') }, {
      asset: 'USD',
      csv,
      mapping: { recipient: 'handle', amount: 'net pay', name: 'employee' },
      filename: 'march payroll.csv',
    });
  stopIfThrottled(created);
  check('POST /payouts/batches/csv resolves through the gateway', created.status === 201,
    `status ${created.body?.status}`);

  const batchId = created.body?.id;
  check('accepts the good rows', created.body?.itemCount === 2, `${created.body?.itemCount} items`);
  check('rejects the bad ones against the uploader’s own line numbers',
    (created.body?.rejected ?? []).map((r) => r.rowNumber).join(',') === '4,5',
    (created.body?.rejected ?? []).map((r) => `row ${r.rowNumber}`).join(', '));
  check('names a column mapping’s columns, so a payroll export need not be rewritten',
    created.body?.total === '10.00', `total ${created.body?.total}`);

  const dup = await createBatch('/payouts/batches/csv', { ...payer, ...idem('po-dup') }, {
      asset: 'USD',
      csv: `recipient,amount\r\n${sanaTag},1.00\r\n${sanaTag},2.00\r\n`,
    });
  check('refuses the same destination twice in one file',
    (dup.body?.rejected ?? []).length === 1 && /row 2/.test(dup.body.rejected[0].error),
    dup.body?.rejected?.[0]?.error ?? '');

  // Cancelled before the worker runs. This batch exists only to prove the
  // duplicate rule, and its surviving row is a real payment — left queued it
  // pays Sana an extra 1.00 and the balance assertion below reads +7 for
  // reasons that have nothing to do with what it is testing.
  if (dup.body?.id) {
    await req(`/payouts/batches/${dup.body.id}/cancel`, { method: 'POST', headers: payer });
  }

  /*
   * A batch where nothing can be paid is a 422 carrying the rows, and creates
   * no batch — M04 §APIs. Partial rejection above stayed a 201, which is the
   * distinction that matters: one throws away valid work, the other does not.
   *
   * Both rows are *well-formed* and merely unpayable. That is deliberate: on
   * the JSON path a malformed amount never reaches the service, because
   * class-validator refuses the request body first and returns 400 for the
   * whole request. 422 is for rows the service understood and cannot act on —
   * an unknown recipient, a duplicate, the uploader's own account. The CSV path
   * is where free text reaches the row validator, and its bad amounts appear in
   * `rejected[]` above.
   */
  const allBad = await createBatch('/payouts/batches', { ...payer, ...idem('po-bad') }, {
    asset: 'USD',
    rows: [
      { recipient: '@definitely-not-real-1', amount: '1.00' },
      { recipient: '@definitely-not-real-2', amount: '2.00' },
    ],
  });
  check('a batch where nothing can be paid is a 422, not a created batch',
    allBad.status === 422 && allBad.body?.error?.code === 'unprocessable_rows',
    `status ${allBad.status} ${allBad.body?.error?.code ?? ''}`);
  check('and the 422 names the rows, so a large file is fixable',
    (allBad.body?.error?.details ?? []).map((d) => d.row).join(',') === '2,3',
    (allBad.body?.error?.details ?? []).map((d) => `row ${d.row}`).join(', '));

  // --- Execution ------------------------------------------------------------

  await run();
  const done = await req(`/payouts/batches/${batchId}`, { headers: payer });
  check('the batch completes', done.body?.status === 'completed', `status ${done.body?.status}`);
  check('every accepted row was paid', done.body?.paidCount === 2, `${done.body?.paidCount} paid`);
  check('and the money really moved',
    (await wallet(bilal)) - before.bilal === 4 && (await wallet(sana)) - before.sana === 6,
    `bilal +${(await wallet(bilal)) - before.bilal}, sana +${(await wallet(sana)) - before.sana}`);

  const items = await req(`/payouts/batches/${batchId}/items`, { headers: payer });
  stopIfLimited(items.body?.data);
  check('GET items lists per-row status (screen 47)',
    (items.body?.data ?? []).length === 2 && items.body.data.every((i) => i.status === 'paid'));
  check('every paid item names a ledger entry',
    (items.body?.data ?? []).every((i) => /[0-9a-f-]{36}/.test(i.entryId ?? '')),
    (items.body?.data ?? []).map((i) => `${i.rowNumber}:${i.status}`).join(' '));

  // --- Reconciliation -------------------------------------------------------

  const rec = await fetch(`${GW}/payouts/batches/${batchId}/reconciliation`, { headers: payer });
  const recCsv = await rec.text();
  check('GET reconciliation downloads a CSV', rec.status === 200 &&
    (rec.headers.get('content-type') ?? '').includes('text/csv'),
    rec.headers.get('content-disposition') ?? '');
  check('the filename echoes the upload, sanitised',
    (rec.headers.get('content-disposition') ?? '').includes('march payroll-reconciliation.csv'));
  check('the totals ride in headers, so a screen need not parse the file',
    rec.headers.get('x-payout-paid') === '2' && rec.headers.get('x-payout-paid-total') === '10.00',
    `paid=${rec.headers.get('x-payout-paid')} total=${rec.headers.get('x-payout-paid-total')}`);
  check('every paid line in the report names an entry id',
    recCsv.trim().split('\r\n').slice(1).filter((l) => l.includes(',paid,'))
      .every((l) => /[0-9a-f-]{36}/.test(l)));
  check('a name with a comma survives the round trip', recCsv.includes('"Khan, Ayesha"'));

  // --- Formula injection ----------------------------------------------------

  const evil = await createBatch('/payouts/batches', { ...payer, ...idem('po-evil') }, {
      asset: 'USD',
      rows: [{ recipient: bilalTag, amount: '1.00', name: "=cmd|'/c calc'!A1" }],
    });
  await run(4);
  const evilRec = await (await fetch(`${GW}/payouts/batches/${evil.body.id}/reconciliation`, {
    headers: payer,
  })).text();
  check('a formula in an uploaded name is neutralised in the report',
    !/(^|,|")=cmd/.test(evilRec) && evilRec.includes("'=cmd"));

  // --- Dual approval --------------------------------------------------------

  const held = await createBatch('/payouts/batches', { ...payer, ...idem('po-appr') }, {
      asset: 'USD',
      rows: [{ recipient: sanaTag, amount: '2.00' }],
      requireApproval: true,
    });
  check('a batch can ask for a second pair of eyes',
    held.body?.status === 'awaiting_approval', held.body?.status ?? '');

  const beforeHeld = await wallet(sana);
  await run();
  const stillHeld = await req(`/payouts/batches/${held.body.id}`, { headers: payer });
  check('and nothing is paid while it waits',
    stillHeld.body?.status === 'awaiting_approval' && (await wallet(sana)) === beforeHeld);

  const selfApprove = await req(`/payouts/batches/${held.body.id}/approve`, {
    method: 'POST',
    headers: payer,
    body: JSON.stringify({ decision: 'approve' }),
  });
  check('the creator cannot approve their own batch', selfApprove.status === 403,
    selfApprove.body?.error?.code ?? `status ${selfApprove.status}`);

  const approved = await req(`/payouts/batches/${held.body.id}/approve`, {
    method: 'POST',
    headers: sana,
    body: JSON.stringify({ decision: 'approve', note: 'Checked against the register' }),
  });
  check('a second person can', approved.status === 200 && approved.body?.status === 'queued');

  await run();
  check('and it then pays', (await wallet(sana)) - beforeHeld === 2,
    `sana +${(await wallet(sana)) - beforeHeld}`);

  // --- Idempotency and access ----------------------------------------------

  const noKey = await req('/payouts/batches', {
    method: 'POST',
    headers: payer,
    body: JSON.stringify({ asset: 'USD', rows: [{ recipient: sanaTag, amount: '1.00' }] }),
  });
  check('creating a batch without an idempotency key is refused', noKey.status === 400);

  const key = idem('po-replay');
  const body = { asset: 'USD', rows: [{ recipient: bilalTag, amount: '1.00' }] };
  const one = await req('/payouts/batches', { method: 'POST', headers: { ...payer, ...key }, body: JSON.stringify(body) });
  const two = await req('/payouts/batches', { method: 'POST', headers: { ...payer, ...key }, body: JSON.stringify(body) });
  check('a replayed key returns the same batch, not a second payroll',
    one.body?.id === two.body?.id, one.body?.id ?? '');

  const stranger = await req(`/payouts/batches/${batchId}`, { headers: sana });
  check('one account cannot read another’s batch', stranger.status === 404);

  const noInternal = await req('/internal/payouts/run', { method: 'POST' }, PAYMENTS);
  check('the worker endpoint refuses an unauthenticated caller', noInternal.status === 401);

  const list = await req('/payouts/batches', { headers: payer });
  check('GET /payouts/batches lists this account’s batches',
    list.status === 200 && (list.body?.data ?? []).length >= 4,
    `${list.body?.data?.length ?? 0} batches`);

  console.log(failures === 0 ? '\nAll checks passed.\n' : `\n${failures} check(s) failed.\n`);
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((e) => {
  console.error(`\nverify-payouts crashed: ${e.message}\n`);
  process.exit(1);
});
