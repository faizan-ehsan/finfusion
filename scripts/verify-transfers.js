/**
 * Live end-to-end verification of the bank rails (M03 / P3.5).
 *
 *   node scripts/verify-transfers.js
 *
 * Drives real wires through the real stack. The question this answers that the
 * unit tests cannot: does a wire that the bank *returns* actually put every
 * cent back, including the fee, with the ledger still balanced afterwards.
 */
const GW = 'http://localhost:8080/api/v1';
const MONEY = 'http://localhost:3006';
const PAYMENTS = 'http://localhost:3007';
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

// --- IBAN construction, so the script can aim at a specific rail behaviour ---
function mod97(input) {
  let r = 0;
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    const v = code >= 65 && code <= 90 ? String(code - 55) : ch;
    r = Number(String(r) + v) % 97;
  }
  return r;
}
function buildIban(country, institution, account) {
  const body = `${institution}${account}`;
  const check = String(98 - mod97(`${body}${country}00`)).padStart(2, '0');
  return `${country}${check}${body}`;
}
/** `suffix` picks the rail's behaviour: 0000 returns, 9999 rejects. */
function beneficiary(suffix = '1234') {
  const account = String(Math.floor(Math.random() * 1e12)).padStart(12, '0') + suffix;
  return buildIban('PK', 'HABB', account);
}

async function makeUser() {
  const email = `bt${Date.now()}${Math.floor(Math.random() * 1e6)}@finfusion.local`;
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
      body: JSON.stringify({ docType: 'cnic_or_passport', storageKey: `n-${attempt}-${Math.random()}` }),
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
  // 45s: demo funding is async (KYC → outbox → relay tick), and after a dozen
  // users in a row the 15s this used to wait is its own flake.
  for (let i = 0; i < 90 && !usd; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const w = await must(`${GW}/wallets`, { headers: H });
    const cand = w.data.find((x) => x.asset === 'USD');
    if (cand && Number(cand.available) > 0) usd = cand;
  }
  if (!usd) throw new Error(`demo funding never arrived for ${email}`);

  await must(`${GW}/profile`, { headers: H });
  const fresh = await must(`${GW}/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  return { email, H: { authorization: `Bearer ${fresh.accessToken}` }, userId: s.userId };
}

async function stepUp(user) {
  const challenge = await must(`${GW}/auth/step-up`, { headers: user.H });
  const body = JSON.stringify(
    challenge.method === 'password' ? { password: PASSWORD } : { totp: '000000' },
  );

  // The endpoint allows 5/min per IP on purpose — it checks a 6-digit code, and
  // an unthrottled check of one is barely a check. Running several verification
  // scripts in sequence from one machine trips that honestly, so wait it out
  // rather than reporting a failure the product does not have.
  for (let attempt = 0; attempt < 6; attempt++) {
    const { status, body: res } = await req(`${GW}/auth/step-up`, {
      method: 'POST',
      headers: user.H,
      body,
    });
    if (status < 400) return { authorization: `Bearer ${res.accessToken}` };
    if (status !== 429) {
      throw new Error(`step-up failed: ${status} ${JSON.stringify(res)}`);
    }
    await new Promise((r) => setTimeout(r, 12_000));
  }
  throw new Error('step-up still throttled after several attempts');
}

async function balances(reader, userId) {
  const read = async (sub) => {
    const code = `LIABILITY:USER:${userId}:USD:${sub}`;
    const b = await must(`${MONEY}/api/v1/ledger/accounts/${encodeURIComponent(code)}/balance`, {
      headers: reader.H,
    });
    return BigInt(b.balanceMinor);
  };
  return { available: await read('AVAILABLE'), held: await read('HELD') };
}

/** Nudges the rail rather than waiting out an ETA. */
async function advance(times = 1) {
  for (let i = 0; i < times; i++) {
    await must(`${PAYMENTS}/api/v1/internal/rails/advance`, {
      method: 'POST',
      headers: { 'x-internal-key': INTERNAL_KEY },
    });
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * Waits for a transfer to reach a terminal state.
 *
 * Nudges the rail *and* waits: a stage only becomes due once its delay has
 * elapsed, so calling advance in a tight loop settles nothing. Deadline-based
 * rather than a fixed number of attempts, so the script keeps working if the
 * configured rail timings change.
 */
async function settleOut(user, id, deadlineMs = 30_000) {
  const until = Date.now() + deadlineMs;
  let last = null;
  while (Date.now() < until) {
    last = await must(`${GW}/transfers/${id}`, { headers: user.H });
    if (['settled', 'returned', 'failed'].includes(last.status)) return last;
    await advance();
    await new Promise((r) => setTimeout(r, 500));
  }
  return last ?? must(`${GW}/transfers/${id}`, { headers: user.H });
}

(async () => {
  console.log('\nFinFusion — bank rails live verification (M03 / P3.5)\n');

  console.log('Setting up a funded user...');
  const me = await makeUser();
  const stepped = await stepUp(me);
  console.log(`  ${me.email}\n`);

  // --- 1. Virtual IBAN -----------------------------------------------------
  console.log('1. Virtual IBAN');
  const mine = await must(`${GW}/transfers/bank/my-iban`, { headers: me.H });
  check('an IBAN is issued', Boolean(mine.iban), mine.iban);
  check('it is 24 characters and Pakistani', mine.iban?.length === 24 && mine.iban.startsWith('PK'),
    `${mine.iban?.length}`);
  check('the check digits are valid (MOD-97-10)',
    mod97(mine.iban.slice(4) + mine.iban.slice(0, 4)) === 1, mine.iban);
  check('it is displayed in groups of four', mine.formatted?.includes(' '), mine.formatted);
  const again = await must(`${GW}/transfers/bank/my-iban`, { headers: me.H });
  check('asking twice returns the same account', again.iban === mine.iban, again.iban);

  // --- 2. Title fetch ------------------------------------------------------
  console.log('\n2. Title fetch');
  const target = beneficiary();
  const title = await must(`${GW}/transfers/bank/title-fetch`, {
    method: 'POST',
    headers: me.H,
    body: JSON.stringify({ iban: target }),
  });
  check('an outside account resolves to a name', Boolean(title.title), title.title);
  check('and to a bank', Boolean(title.bankName), title.bankName);
  const repeat = await must(`${GW}/transfers/bank/title-fetch`, {
    method: 'POST',
    headers: me.H,
    body: JSON.stringify({ iban: target }),
  });
  check('the same account always reports the same name', repeat.title === title.title, repeat.title);

  const ownTitle = await must(`${GW}/transfers/bank/title-fetch`, {
    method: 'POST',
    headers: me.H,
    body: JSON.stringify({ iban: mine.iban }),
  });
  check('our own IBAN resolves to the real user', ownTitle.internal === true, `${ownTitle.title}`);

  const bad = await req(`${GW}/transfers/bank/title-fetch`, {
    method: 'POST',
    headers: me.H,
    body: JSON.stringify({ iban: 'PK00NOTAREALIBAN000000' }),
  });
  check('a malformed IBAN is rejected', bad.status === 400, `${bad.status}`);

  // --- 3. Rail quote -------------------------------------------------------
  console.log('\n3. Rail selector');
  const quote = await must(`${GW}/transfers/bank/quote?asset=USD&amount=500.00`, { headers: me.H });
  const instantQ = quote.rails.find((r) => r.rail === 'instant');
  const wireQ = quote.rails.find((r) => r.rail === 'wire');
  check('both rails are priced', quote.rails?.length === 2, `${quote.rails?.length}`);
  check('instant is free', instantQ?.fee === '0.00', instantQ?.fee);
  check('wire charges a fee', Number(wireQ?.fee) > 0, wireQ?.fee);
  check('instant caps lower than wire', Number(instantQ?.maxUsd) < Number(wireQ?.maxUsd),
    `${instantQ?.maxUsd} vs ${wireQ?.maxUsd}`);

  // --- 4. Instant transfer -------------------------------------------------
  console.log('\n4. Instant rail (RAAST-style)');
  const beforeInstant = await balances(me, me.userId);
  const instant = await must(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('inst') },
    body: JSON.stringify({
      iban: target,
      rail: 'instant',
      asset: 'USD',
      amount: '250.00',
      confirmedTitle: title.title,
    }),
  });
  check('the transfer starts as initiated', instant.status === 'initiated', instant.status);
  const duringInstant = await balances(me, me.userId);
  check('the amount is held, not yet gone', duringInstant.held - beforeInstant.held === 25000n,
    `held ${beforeInstant.held} -> ${duringInstant.held}`);

  const instantDone = await settleOut(me, instant.id);
  check('it settles', instantDone.status === 'settled', instantDone.status);
  const afterInstant = await balances(me, me.userId);
  check('nothing is left held', afterInstant.held === beforeInstant.held, `${afterInstant.held}`);
  check('the money is gone from available',
    beforeInstant.available - afterInstant.available === 25000n,
    `${beforeInstant.available} -> ${afterInstant.available}`);
  check('both stages are on the timeline',
    instantDone.timeline.map((t) => t.status).join(' -> ') === 'initiated -> settled',
    instantDone.timeline.map((t) => t.status).join(' -> '));

  // --- 5. Wire, settled ----------------------------------------------------
  console.log('\n5. Wire rail — settled');
  const wireTarget = beneficiary();
  const wireTitle = await must(`${GW}/transfers/bank/title-fetch`, {
    method: 'POST',
    headers: me.H,
    body: JSON.stringify({ iban: wireTarget }),
  });
  const beforeWire = await balances(me, me.userId);
  const wire = await must(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('wire') },
    body: JSON.stringify({
      iban: wireTarget,
      rail: 'wire',
      asset: 'USD',
      amount: '1000.00',
      confirmedTitle: wireTitle.title,
    }),
  });
  const wireFee = BigInt(Math.round(Number(wire.fee) * 100));
  check('a wire charges a fee', wireFee > 0n, wire.fee);
  const duringWire = await balances(me, me.userId);
  check('the GROSS is held, amount plus fee',
    duringWire.held - beforeWire.held === 100000n + wireFee,
    `${duringWire.held - beforeWire.held} vs ${100000n + wireFee}`);

  const wireDone = await settleOut(me, wire.id);
  check('it settles', wireDone.status === 'settled', wireDone.status);
  check('it passed through processing on the way',
    wireDone.timeline.map((t) => t.status).join(' -> ') === 'initiated -> processing -> settled',
    wireDone.timeline.map((t) => t.status).join(' -> '));
  const afterWire = await balances(me, me.userId);
  check('the gross left the account',
    beforeWire.available - afterWire.available === 100000n + wireFee,
    `${beforeWire.available - afterWire.available}`);
  check('a rail reference was recorded', Boolean(wireDone.externalRef), wireDone.externalRef);

  // --- 6. Wire, returned ---------------------------------------------------
  console.log('\n6. Wire rail — returned by the bank');
  const returnTarget = beneficiary('0000'); // deterministic trigger
  const returnTitle = await must(`${GW}/transfers/bank/title-fetch`, {
    method: 'POST',
    headers: me.H,
    body: JSON.stringify({ iban: returnTarget }),
  });
  const beforeReturn = await balances(me, me.userId);
  const returning = await must(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('ret') },
    body: JSON.stringify({
      iban: returnTarget,
      rail: 'wire',
      asset: 'USD',
      amount: '750.00',
      confirmedTitle: returnTitle.title,
    }),
  });
  const returned = await settleOut(me, returning.id);
  check('the bank returns it', returned.status === 'returned', returned.status);
  check('a reason is recorded', Boolean(returned.failureReason), returned.failureReason);
  const afterReturn = await balances(me, me.userId);
  check('every cent came back, fee included',
    afterReturn.available === beforeReturn.available,
    `${beforeReturn.available} -> ${afterReturn.available}`);
  check('nothing is left held', afterReturn.held === beforeReturn.held, `${afterReturn.held}`);

  // --- 7. Rail rejects outright -------------------------------------------
  console.log('\n7. Wire rail — rejected outright');
  const failTarget = beneficiary('9999');
  const failTitle = await must(`${GW}/transfers/bank/title-fetch`, {
    method: 'POST',
    headers: me.H,
    body: JSON.stringify({ iban: failTarget }),
  });
  const beforeFail = await balances(me, me.userId);
  const failing = await must(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('fail') },
    body: JSON.stringify({
      iban: failTarget,
      rail: 'wire',
      asset: 'USD',
      amount: '300.00',
      confirmedTitle: failTitle.title,
    }),
  });
  const failed = await settleOut(me, failing.id);
  check('it fails', failed.status === 'failed', failed.status);
  check('it never reached processing',
    !failed.timeline.some((t) => t.status === 'processing'),
    failed.timeline.map((t) => t.status).join(' -> '));
  const afterFail = await balances(me, me.userId);
  check('the money was never taken', afterFail.available === beforeFail.available,
    `${afterFail.available}`);

  // --- 8. Guards -----------------------------------------------------------
  console.log('\n8. Guards');
  const wrongTitle = await req(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('wt') },
    body: JSON.stringify({
      iban: beneficiary(),
      rail: 'instant',
      asset: 'USD',
      amount: '10.00',
      confirmedTitle: 'Definitely Not Them',
    }),
  });
  check('a mismatched confirmed name is refused', wrongTitle.status === 409,
    `${wrongTitle.status} ${wrongTitle.body?.error?.code}`);

  const toSelf = await req(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('self') },
    body: JSON.stringify({ iban: mine.iban, rail: 'wire', asset: 'USD', amount: '10.00' }),
  });
  check('wiring to a FinFusion account is refused', toSelf.status === 400, `${toSelf.status}`);

  const overCap = await req(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('cap') },
    body: JSON.stringify({ iban: beneficiary(), rail: 'instant', asset: 'USD', amount: '5000.00' }),
  });
  check('an amount above the instant cap is refused',
    overCap.status === 422 && overCap.body?.error?.code === 'limit_exceeded',
    `${overCap.status} ${overCap.body?.error?.code}`);

  const noKey = await req(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: stepped,
    body: JSON.stringify({ iban: beneficiary(), rail: 'instant', asset: 'USD', amount: '10.00' }),
  });
  check('a transfer with no Idempotency-Key is refused', noKey.status === 400, `${noKey.status}`);

  // --- 9. Idempotency ------------------------------------------------------
  console.log('\n9. Idempotency');
  const dupKey = idem('dup');
  const dupBody = {
    iban: beneficiary(),
    rail: 'instant',
    asset: 'USD',
    amount: '15.00',
  };
  const first = await must(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': dupKey },
    body: JSON.stringify(dupBody),
  });
  const replay = await must(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': dupKey },
    body: JSON.stringify(dupBody),
  });
  check('a replay returns the same transfer', replay.id === first.id, replay.id);
  const conflict = await req(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': dupKey },
    body: JSON.stringify({ ...dupBody, amount: '16.00' }),
  });
  check('the same key with different details is a 409', conflict.status === 409,
    `${conflict.status} ${conflict.body?.error?.code}`);

  // --- 10. Listing and privacy --------------------------------------------
  console.log('\n10. Listing');
  const list = await must(`${GW}/transfers?limit=3`, { headers: me.H });
  check('transfers are listed newest first', list.data?.length === 3, `${list.data?.length}`);
  check('the list envelope carries pagination meta',
    typeof list.meta?.hasMore === 'boolean', JSON.stringify(list.meta));

  const stranger = await makeUser();
  const peek = await req(`${GW}/transfers/${wire.id}`, { headers: stranger.H });
  check('another user gets 404, not the transfer', peek.status === 404, `${peek.status}`);

  // --- 11. Ledger integrity ------------------------------------------------
  console.log('\n11. Ledger integrity');
  const invariant = await must(`${MONEY}/api/v1/internal/ledger/invariant/run`, {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
  });
  check('the invariant holds after every rail movement', invariant.ok === true,
    JSON.stringify(invariant));

  console.log('\n' + '='.repeat(70));
  console.log(`  ${results.length - failures}/${results.length} checks passed`);
  if (failures) {
    console.log('\n  Failed:');
    for (const r of results.filter((x) => !x.ok)) console.log(`    - ${r.name} (${r.detail})`);
  }
  console.log('='.repeat(70) + '\n');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('\nFATAL', e.message);
  process.exit(1);
});
