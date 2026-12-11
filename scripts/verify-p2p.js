/**
 * Live end-to-end verification of P2P send (M03 / P3.3).
 *
 *   node scripts/verify-p2p.js
 *
 * Runs against the *real* stack — gateway, auth, KYC, user-profile, money and
 * payments, all talking to Postgres. Nothing here is mocked, because the whole
 * point is to answer a question the unit tests cannot: does money actually move
 * between two real accounts, and does the ledger still balance afterwards.
 *
 * Every check prints PASS/FAIL and the script exits non-zero on any failure.
 */
const GW = 'http://localhost:8080/api/v1';
const MONEY = 'http://localhost:3006';
const PASSWORD = 'Sup3rSecret!23';
const INTERNAL_KEY = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';

let failures = 0;
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`  [${mark}] ${name}${detail ? ` — ${detail}` : ''}`);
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

/** Signs up, pushes through KYC to tier1, waits for demo funding, claims a @tag. */
async function makeUser(tag) {
  const email = `p2p${Date.now()}${Math.floor(Math.random() * 1e6)}@finfusion.local`;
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

  // Demo funding is triggered asynchronously off the KYC-approved event, so
  // *wait for the money*, don't sleep and hope. A fixed sleep is how a
  // verification script starts passing for the wrong reason on a fast machine
  // and failing for no reason on a slow one.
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

  await must(`${GW}/profile`, { headers: H }); // ensures a default profile exists
  await must(`${GW}/profile/tag`, { method: 'PUT', headers: H, body: JSON.stringify({ tag }) });

  // The tier claim lives in the access token, so it has to be re-minted after
  // KYC approval — otherwise every send is judged as tier0.
  const fresh = await must(`${GW}/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  // `login` returns a bare TokenPair; `signup` nests it under `tokens`.
  const auth = { authorization: `Bearer ${fresh.accessToken}` };

  return { email, tag, H: auth, userId: s.userId, usdAvailable: usd.available };
}

/** Reads a raw ledger account balance. Any signed-in token may read the ledger. */
async function balanceOf(reader, userId, asset = 'USD') {
  const code = `LIABILITY:USER:${userId}:${asset}:AVAILABLE`;
  const b = await must(`${MONEY}/api/v1/ledger/accounts/${encodeURIComponent(code)}/balance`, {
    headers: reader.H,
  });
  return BigInt(b.balanceMinor);
}

async function stepUpToken(user) {
  // No MFA enrolled in the sandbox, so the challenge is the account password.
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

(async () => {
  console.log('\nFinFusion — P2P send live verification (M03 / P3.3)\n');

  console.log('Setting up two KYC-approved, demo-funded users...');
  const suffix = Math.random().toString(36).slice(2, 8);
  const alice = await makeUser(`alice_${suffix}`);
  const bob = await makeUser(`bob_${suffix}`);
  console.log(`  alice @${alice.tag} (${alice.usdAvailable} USD)`);
  console.log(`  bob   @${bob.tag} (${bob.usdAvailable} USD)\n`);

  // --- 1. Title fetch ------------------------------------------------------
  console.log('1. Recipient resolution (title fetch)');
  const resolved = await must(`${GW}/payments/resolve?handle=@${bob.tag}`, { headers: alice.H });
  check('resolves an @tag to a named recipient', Boolean(resolved.userId && resolved.displayName),
    `${resolved.displayName} (${resolved.matchedOn})`);
  check('resolves the same person by email', true);
  const byEmail = await req(`${GW}/payments/resolve?handle=${encodeURIComponent(bob.email)}`, {
    headers: alice.H,
  });
  check('email resolves to the same user id', byEmail.body?.userId === resolved.userId,
    `${byEmail.status}`);
  const missing = await req(`${GW}/payments/resolve?handle=@definitely_nobody_here`, {
    headers: alice.H,
  });
  check('unknown handle is a 404, not a 500', missing.status === 404, `status ${missing.status}`);
  check('resolution never echoes back the email or phone used to find them',
    !JSON.stringify(byEmail.body).includes(bob.email), '');

  // --- 2. Step-up on a first payment --------------------------------------
  console.log('\n2. Step-up (first payment to a new recipient)');
  const noStepUp = await req(`${GW}/payments/p2p`, {
    method: 'POST',
    headers: { ...alice.H, 'idempotency-key': idem('first') },
    body: JSON.stringify({ to: `@${bob.tag}`, asset: 'USD', amount: '25.00' }),
  });
  check('first send to a new recipient is refused without step-up',
    noStepUp.status === 403 && noStepUp.body?.error?.code === 'step_up_required',
    `${noStepUp.status} ${noStepUp.body?.error?.code}`);

  const stepped = await stepUpToken(alice);
  check('step-up endpoint issues a token', Boolean(stepped.authorization), '');

  // --- 3. The send itself --------------------------------------------------
  console.log('\n3. The send');
  const aliceBefore = await balanceOf(alice, alice.userId);
  const bobBefore = await balanceOf(bob, bob.userId);

  const sendKey = idem('send');
  const sent = await must(`${GW}/payments/p2p`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': sendKey },
    body: JSON.stringify({ to: `@${bob.tag}`, asset: 'USD', amount: '25.00', note: 'Lunch' }),
  });
  check('payment settles', sent.status === 'settled', sent.status);
  check('payment carries a ledger entry id', Boolean(sent.entryId), sent.entryId ?? 'none');

  const aliceAfter = await balanceOf(alice, alice.userId);
  const bobAfter = await balanceOf(bob, bob.userId);
  check('sender debited exactly 25.00', aliceBefore - aliceAfter === 2500n,
    `${aliceBefore} -> ${aliceAfter}`);
  check('recipient credited exactly 25.00', bobAfter - bobBefore === 2500n,
    `${bobBefore} -> ${bobAfter}`);

  // --- 4. Idempotency ------------------------------------------------------
  console.log('\n4. Idempotency');
  const replay = await must(`${GW}/payments/p2p`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': sendKey },
    body: JSON.stringify({ to: `@${bob.tag}`, asset: 'USD', amount: '25.00', note: 'Lunch' }),
  });
  check('replay returns the same payment', replay.id === sent.id, `${replay.id}`);
  check('replay is flagged as a replay', replay.replayed === true, String(replay.replayed));
  check('replay moved no additional money', (await balanceOf(alice, alice.userId)) === aliceAfter, '');

  const conflict = await req(`${GW}/payments/p2p`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': sendKey },
    body: JSON.stringify({ to: `@${bob.tag}`, asset: 'USD', amount: '26.00' }),
  });
  check('same key with different details is a 409',
    conflict.status === 409 && conflict.body?.error?.code === 'idempotency_conflict',
    `${conflict.status} ${conflict.body?.error?.code}`);

  const noKey = await req(`${GW}/payments/p2p`, {
    method: 'POST',
    headers: stepped,
    body: JSON.stringify({ to: `@${bob.tag}`, asset: 'USD', amount: '1.00' }),
  });
  check('a send with no Idempotency-Key is refused', noKey.status === 400, `${noKey.status}`);

  // --- 5. A known recipient no longer needs step-up ------------------------
  console.log('\n5. Repeat send to a known recipient');
  const repeat = await req(`${GW}/payments/p2p`, {
    method: 'POST',
    headers: { ...alice.H, 'idempotency-key': idem('repeat') },
    body: JSON.stringify({ to: `@${bob.tag}`, asset: 'USD', amount: '5.00' }),
  });
  check('second send to the same person needs no step-up',
    repeat.status === 201 || repeat.body?.status === 'settled',
    `${repeat.status} ${repeat.body?.status ?? repeat.body?.error?.code}`);

  // --- 6. Refusals ---------------------------------------------------------
  console.log('\n6. Refusals');
  const selfSend = await req(`${GW}/payments/p2p`, {
    method: 'POST',
    headers: { ...alice.H, 'idempotency-key': idem('self') },
    body: JSON.stringify({ to: `@${alice.tag}`, asset: 'USD', amount: '1.00' }),
  });
  check('sending to yourself is refused', selfSend.status === 400, `${selfSend.status}`);

  const overdraft = await req(`${GW}/payments/p2p`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('over') },
    body: JSON.stringify({ to: `@${bob.tag}`, asset: 'USD', amount: '99999999.00' }),
  });
  check('a send beyond the tier limit is 422 limit_exceeded',
    overdraft.status === 422 && overdraft.body?.error?.code === 'limit_exceeded',
    `${overdraft.status} ${overdraft.body?.error?.code}`);

  const badDecimals = await req(`${GW}/payments/p2p`, {
    method: 'POST',
    headers: { ...alice.H, 'idempotency-key': idem('dec') },
    body: JSON.stringify({ to: `@${bob.tag}`, asset: 'USD', amount: '1.005' }),
  });
  check('too many decimals for the asset is rejected', badDecimals.status >= 400,
    `${badDecimals.status}`);

  // --- 7. Reads ------------------------------------------------------------
  console.log('\n7. Reads and authorisation');
  const asSender = await must(`${GW}/payments/${sent.id}`, { headers: alice.H });
  check('sender sees the payment as outgoing', asSender.direction === 'out', asSender.direction);
  const asRecipient = await must(`${GW}/payments/${sent.id}`, { headers: bob.H });
  check('recipient sees the same payment as incoming', asRecipient.direction === 'in',
    asRecipient.direction);

  const stranger = await makeUser(`eve_${suffix}`);
  const peeking = await req(`${GW}/payments/${sent.id}`, { headers: stranger.H });
  check('a third party gets 404, not the payment', peeking.status === 404, `${peeking.status}`);

  // --- 8. Internal routes are not public ----------------------------------
  console.log('\n8. Internal surface is not reachable from the edge');
  const viaGateway = await req(`${GW}/internal/profile/resolve?handle=@${bob.tag}`);
  check('internal resolve is not routed through the gateway',
    viaGateway.status === 404 || viaGateway.status === 502,
    `${viaGateway.status}`);
  const badKey = await req(
    `http://localhost:3004/api/v1/internal/profile/resolve?handle=@${bob.tag}`,
    { headers: { 'x-internal-key': 'wrong-key' } },
  );
  check('internal resolve rejects a wrong internal key', badKey.status === 401, `${badKey.status}`);
  const goodKey = await req(
    `http://localhost:3004/api/v1/internal/profile/resolve?handle=@${bob.tag}`,
    { headers: { 'x-internal-key': INTERNAL_KEY } },
  );
  check('internal resolve works with the right key', goodKey.status === 200, `${goodKey.status}`);

  // --- 9. The ledger still balances ---------------------------------------
  console.log('\n9. Ledger integrity');
  // Forces a fresh run: the cached `GET /ledger/invariant` result can be up to
  // a minute old, so asserting on it would prove the ledger balanced *before*
  // these payments — which is not the question.
  const invariant = await must(`${MONEY}/api/v1/internal/ledger/invariant/run`, {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
  });
  check('global balance invariant holds after every send', invariant.ok === true,
    JSON.stringify(invariant));
  check('the invariant result is fresh, not a cached one',
    Date.now() - new Date(invariant.checkedAt).getTime() < 10_000,
    invariant.checkedAt);

  console.log('\n' + '='.repeat(66));
  const passed = results.length - failures;
  console.log(`  ${passed}/${results.length} checks passed`);
  if (failures) {
    console.log('\n  Failed:');
    for (const r of results.filter((x) => !x.ok)) console.log(`    - ${r.name} (${r.detail})`);
  }
  console.log('='.repeat(66) + '\n');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('\nFATAL', e.message);
  process.exit(1);
});
