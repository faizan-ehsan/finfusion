/**
 * Live end-to-end verification of scheduled payments (M03 / P3.7).
 *
 *   node scripts/verify-schedules.js
 *
 * The question this answers that the unit tests cannot: when the real stack is
 * running — gateway, auth, payments, money, its own timer ticking in the
 * background — does a standing instruction actually move money, exactly once,
 * with the ledger still balanced afterwards?
 *
 * The exactly-once check here is the one that matters most. The integration
 * suite races several executors inside one process against one database. This
 * races the HTTP endpoint *while the service's own scheduler is also ticking*,
 * which is the arrangement that exists in production.
 */
const GW = 'http://localhost:8080/api/v1';
const PAYMENTS = 'http://localhost:3007';
const MONEY = 'http://localhost:3006';
const PASSWORD = 'Sup3rSecret!23';
const INTERNAL_KEY = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';

let failures = 0;
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
}

async function req(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

async function must(url, opts = {}) {
  const { status, body } = await req(url, opts);
  if (status >= 400) {
    throw new Error(`${opts.method ?? 'GET'} ${url} -> ${status} ${JSON.stringify(body)}`);
  }
  return body;
}

const idem = (p) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function makeUser(prefix, tag) {
  const email = `${prefix}${Date.now()}${Math.floor(Math.random() * 1e6)}@finfusion.local`;
  const s = await must(`${GW}/auth/signup`, {
    method: 'POST',
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const H = { authorization: `Bearer ${s.tokens.accessToken}` };

  let c = null;
  for (let attempt = 0; attempt < 15 && !c; attempt++) {
    const cand = await must(`${GW}/kyc/cases`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ targetTier: 'tier1', type: 'personal' }),
    });
    const d = await must(`${GW}/kyc/cases/${cand.id}/documents`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        docType: 'cnic_or_passport',
        storageKey: `n-${attempt}-${Math.random()}`,
      }),
    });
    if (d.qualityOk) c = cand;
  }
  if (!c) throw new Error('KYC document quality never passed');
  for (let i = 0; i < 15; i++) {
    const l = await must(`${GW}/kyc/cases/${c.id}/liveness`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ selfieKey: `s-${i}-${Math.random()}` }),
    });
    if (l.passed) break;
  }
  await must(`${GW}/kyc/cases/${c.id}/submit`, { method: 'POST', headers: H, body: '{}' });

  let usd = null;
  // Demo funding is asynchronous: KYC approval → outbox → relay tick → money.
  // The relay ticks every 5s and backs off on failure, so after a dozen users
  // in quick succession a 15s window is genuinely too tight. A verification
  // script that fails because of its own impatience is one people stop
  // trusting — the same lesson the step-up throttle taught.
  for (let i = 0; i < 90 && !usd; i++) {
    await sleep(500);
    const w = await must(`${GW}/wallets`, { headers: H });
    const cand = w.data.find((x) => x.asset === 'USD');
    if (cand && Number(cand.available) > 0) usd = cand;
  }
  if (!usd) throw new Error(`demo funding never arrived for ${email}`);

  await must(`${GW}/profile/tag`, {
    method: 'PUT',
    headers: H,
    body: JSON.stringify({ tag }),
  });
  const fresh = await must(`${GW}/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  return {
    email,
    H: { authorization: `Bearer ${fresh.accessToken}` },
    userId: s.userId,
    handle: `@${tag}`,
  };
}

async function stepUp(user) {
  const challenge = await must(`${GW}/auth/step-up`, { headers: user.H });
  const body = JSON.stringify(
    challenge.method === 'password' ? { password: PASSWORD } : { totp: '000000' },
  );
  // 5/min per IP on purpose — running several verification scripts in sequence
  // from one machine trips it honestly, so wait rather than report a failure
  // the product does not have.
  for (let attempt = 0; attempt < 6; attempt++) {
    const { status, body: res } = await req(`${GW}/auth/step-up`, {
      method: 'POST',
      headers: user.H,
      body,
    });
    if (status < 400) return { authorization: `Bearer ${res.accessToken}` };
    if (status !== 429) throw new Error(`step-up failed: ${status} ${JSON.stringify(res)}`);
    await sleep(12_000);
  }
  throw new Error('step-up still throttled after several attempts');
}

async function available(reader, userId) {
  const code = `LIABILITY:USER:${userId}:USD:AVAILABLE`;
  const b = await must(`${MONEY}/api/v1/ledger/accounts/${encodeURIComponent(code)}/balance`, {
    headers: reader.H,
  });
  return BigInt(b.balanceMinor);
}

const runScheduler = () =>
  req(`${PAYMENTS}/api/v1/internal/scheduler/run`, {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
    body: '{}',
  });

/**
 * Waits for a schedule to have fired, rather than assuming one tick did it.
 *
 * The service's own scheduler is ticking the whole time this script runs, so
 * the occurrence may well be claimed by that timer a millisecond before the
 * explicit call. Polling for the *outcome* rather than trusting one trigger is
 * the difference between testing the scheduler and testing the timing.
 */
async function waitForRun(user, scheduleId, want = 1, tries = 20) {
  for (let i = 0; i < tries; i++) {
    await runScheduler();
    const s = await must(`${GW}/scheduled/${scheduleId}`, { headers: user.H });
    if (s.occurrences >= want) return s;
    await sleep(500);
  }
  return must(`${GW}/scheduled/${scheduleId}`, { headers: user.H });
}

(async () => {
  console.log('\nFinFusion — scheduled payments live verification (M03 / P3.7)\n');

  console.log('Setting up a payer and a payee...');
  const stamp = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const payer = await makeUser('sc', `payer_${stamp}`);
  const payee = await makeUser('sr', `payee_${stamp}`);
  const stepped = await stepUp(payer);
  console.log(`  payer ${payer.email}\n  payee ${payee.handle}\n`);

  // --- 1. Creating a standing instruction ----------------------------------
  console.log('1. Creating a schedule');
  const monthly = await must(`${GW}/scheduled`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('create') },
    body: JSON.stringify({
      to: payee.handle,
      asset: 'USD',
      amount: '12.00',
      freq: 'monthly',
      dayOfMonth: 1,
      timezone: 'Asia/Karachi',
      name: 'Rent',
    }),
  });
  check('a schedule is created', Boolean(monthly.id), monthly.id);
  check('it is active', monthly.status === 'active', monthly.status);
  check('it has a human summary', /Monthly on the 1st/.test(monthly.summary ?? ''), monthly.summary);
  check(
    'its next run is in the future',
    new Date(monthly.nextRunAt).getTime() > Date.now(),
    monthly.nextRunAt,
  );

  const replay = await must(`${GW}/scheduled`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('create2') },
    body: JSON.stringify({
      to: payee.handle,
      asset: 'USD',
      amount: '12.00',
      freq: 'monthly',
      dayOfMonth: 1,
      timezone: 'Asia/Karachi',
    }),
  });
  check('a different key makes a different schedule', replay.id !== monthly.id);
  await must(`${GW}/scheduled/${replay.id}`, { method: 'DELETE', headers: payer.H });

  // --- 2. A future-dated payment actually pays -----------------------------
  console.log('\n2. A future-dated payment fires');
  const beforeBalance = await available(payer, payer.userId);
  const payeeBefore = await available(payee, payee.userId);

  const once = await must(`${GW}/scheduled`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('once') },
    body: JSON.stringify({
      to: payee.handle,
      asset: 'USD',
      amount: '7.50',
      freq: 'once',
      timezone: 'UTC',
      // Two seconds out: far enough to be genuinely future-dated, near enough
      // that the script does not sit here.
      startAt: new Date(Date.now() + 2000).toISOString(),
    }),
  });
  check('a one-off is scheduled', Boolean(once.id), once.nextRunAt);
  check(
    'a one-off runs at the instant asked for, not at the default hour',
    Math.abs(new Date(once.nextRunAt).getTime() - (Date.now() + 2000)) < 5000,
    once.nextRunAt,
  );

  await sleep(2500);
  const fired = await waitForRun(payer, once.id);
  check('it fired', fired.occurrences === 1, `occurrences=${fired.occurrences}`);
  check('and then completed', fired.status === 'completed', fired.status);
  check('with no next run', fired.nextRunAt === null, String(fired.nextRunAt));

  const payeeAfter = await available(payee, payee.userId);
  check(
    'the money actually landed',
    payeeAfter - payeeBefore === 750n,
    `${payeeAfter - payeeBefore} minor units`,
  );
  const payerAfter = await available(payer, payer.userId);
  check('and left the payer', beforeBalance - payerAfter === 750n, `${beforeBalance - payerAfter}`);

  const runs = await must(`${GW}/scheduled/${once.id}/runs`, { headers: payer.H });
  check('the run is recorded', runs.data.length === 1, `${runs.data.length} runs`);
  check('as succeeded', runs.data[0]?.status === 'succeeded', runs.data[0]?.status);
  check('with the payment it made', Boolean(runs.data[0]?.paymentId), runs.data[0]?.paymentId);

  // --- 3. Exactly-once, against the live service ---------------------------
  console.log('\n3. Exactly-once under a concurrent burst');
  const raceBefore = await available(payee, payee.userId);
  const racer = await must(`${GW}/scheduled`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('race') },
    body: JSON.stringify({
      to: payee.handle,
      asset: 'USD',
      amount: '3.00',
      freq: 'once',
      timezone: 'UTC',
      startAt: new Date(Date.now() + 1500).toISOString(),
    }),
  });
  await sleep(2000);

  // Eight concurrent triggers, while the service's own timer is also running.
  // If exactly-once rested on the advisory lock rather than the unique index,
  // this is where it would show.
  await Promise.all(Array.from({ length: 8 }, () => runScheduler()));
  await sleep(750);

  const raceAfter = await available(payee, payee.userId);
  check(
    'eight concurrent executors pay exactly once',
    raceAfter - raceBefore === 300n,
    `${raceAfter - raceBefore} minor units (expected 300)`,
  );
  const raceRuns = await must(`${GW}/scheduled/${racer.id}/runs`, { headers: payer.H });
  check('and record exactly one run', raceRuns.data.length === 1, `${raceRuns.data.length} runs`);

  // --- 3b. The payer is actually told --------------------------------------
  //
  // The relay has silently acked a brand-new topic three phases running, and
  // the symptom is always the same: everything passes, nobody is notified. So
  // the loop is closed here rather than assumed.
  console.log('\n3b. The payer hears about it');
  let executedNote = null;
  for (let i = 0; i < 20 && !executedNote; i++) {
    const inbox = await must(`${GW}/notifications`, { headers: payer.H });
    executedNote = (inbox.data ?? []).find((n) =>
      /scheduled/i.test(`${n.templateKey ?? ''}${n.title ?? ''}${n.body ?? ''}`),
    );
    if (!executedNote) await sleep(1500);
  }
  check(
    'a notification about the scheduled payment reaches the payer',
    Boolean(executedNote),
    executedNote ? executedNote.title : 'nothing arrived within 30s',
  );

  // --- 4. Pause, resume, cancel --------------------------------------------
  console.log('\n4. Lifecycle');
  const paused = await must(`${GW}/scheduled/${monthly.id}`, {
    method: 'PATCH',
    headers: payer.H,
    body: JSON.stringify({ status: 'paused' }),
  });
  check('a schedule can be paused', paused.status === 'paused', paused.status);

  const resumed = await must(`${GW}/scheduled/${monthly.id}`, {
    method: 'PATCH',
    headers: payer.H,
    body: JSON.stringify({ status: 'active' }),
  });
  check('and resumed', resumed.status === 'active', resumed.status);
  check(
    'resuming does not fire the backlog it missed',
    new Date(resumed.nextRunAt).getTime() > Date.now(),
    resumed.nextRunAt,
  );

  const cancelled = await must(`${GW}/scheduled/${monthly.id}`, {
    method: 'DELETE',
    headers: payer.H,
  });
  check('and cancelled', cancelled.status === 'cancelled', cancelled.status);
  const afterCancel = await req(`${GW}/scheduled/${monthly.id}`, {
    method: 'PATCH',
    headers: payer.H,
    body: JSON.stringify({ status: 'active' }),
  });
  check('a cancelled schedule cannot be revived', afterCancel.status === 409, `${afterCancel.status}`);

  // --- 5. Authorisation ------------------------------------------------------
  console.log('\n5. Authorisation');
  const stranger = await req(`${GW}/scheduled/${once.id}`, { headers: payee.H });
  check(
    'someone else’s schedule is not found, not forbidden',
    stranger.status === 404,
    `${stranger.status}`,
  );

  const noKey = await req(`${PAYMENTS}/api/v1/internal/scheduler/run`, {
    method: 'POST',
    body: '{}',
  });
  check('the internal runner rejects a missing key', noKey.status === 401, `${noKey.status}`);

  const listed = await must(`${GW}/scheduled?limit=2`, { headers: payer.H });
  check('the list is paginated per api-standards §4', Array.isArray(listed.data) && 'hasMore' in (listed.meta ?? {}), JSON.stringify(listed.meta));

  // --- 6. The ledger still balances ----------------------------------------
  console.log('\n6. Ledger integrity');
  const invariant = await must(`${MONEY}/api/v1/internal/ledger/invariant/run`, {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
  });
  check(
    'the invariant holds after every scheduled movement',
    invariant.ok === true,
    JSON.stringify(invariant).slice(0, 200),
  );

  // --- Summary ---------------------------------------------------------------
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${'='.repeat(64)}`);
  console.log(`  ${passed}/${results.length} checks passed`);
  if (failures) {
    console.log('\n  Failures:');
    for (const r of results.filter((x) => !x.ok)) console.log(`    - ${r.name} ${r.detail}`);
  }
  console.log(`${'='.repeat(64)}\n`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('\nverify-schedules crashed:', e.message);
  process.exit(1);
});
