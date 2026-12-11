/**
 * Live end-to-end verification of payment links + guest checkout (M03 / P3.6).
 *
 *   node scripts/verify-links.js
 *
 * The question this answers that the unit tests cannot: can a complete stranger
 * — no account, no token, nothing but a URL — pay a link and have the money
 * actually land, with the ledger still balanced and the guest path unable to
 * mint more than its cap.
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

async function makeUser() {
  const email = `lk${Date.now()}${Math.floor(Math.random() * 1e6)}@finfusion.local`;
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

async function available(reader, userId) {
  const code = `LIABILITY:USER:${userId}:USD:AVAILABLE`;
  const b = await must(`${MONEY}/api/v1/ledger/accounts/${encodeURIComponent(code)}/balance`, {
    headers: reader.H,
  });
  return BigInt(b.balanceMinor);
}

(async () => {
  console.log('\nFinFusion — payment links & guest checkout live verification (M03 / P3.6)\n');

  console.log('Setting up a payee and a payer...');
  const payee = await makeUser();
  const payer = await makeUser();
  const payerStepped = await stepUp(payer);
  console.log(`  payee ${payee.email}\n`);

  // --- 1. Creating a link --------------------------------------------------
  console.log('1. Creating a link');
  const link = await must(`${GW}/links`, {
    method: 'POST',
    headers: { ...payee.H, 'idempotency-key': idem('create') },
    body: JSON.stringify({ asset: 'USD', amount: '25.00', title: 'Invoice 42' }),
  });
  check('a link is created', Boolean(link.linkId), link.linkId);
  check('with a shareable URL', link.url?.includes('/pay/'), link.url);
  check('and a signed token', link.token?.includes('.'), `${link.token?.slice(0, 24)}...`);
  check('it starts active and unpaid', link.status === 'active' && link.paidCount === 0,
    `${link.status} / ${link.paidCount}`);

  const replay = await must(`${GW}/links`, {
    method: 'POST',
    headers: { ...payee.H, 'idempotency-key': idem('once') },
    body: JSON.stringify({ asset: 'USD', amount: '25.00' }),
  });
  check('a second link is a different link', replay.linkId !== link.linkId, replay.linkId);

  // --- 2. The public page (no auth at all) ---------------------------------
  console.log('\n2. What a stranger sees');
  const publicView = await must(`${GW}/links/${link.token}`);
  check('an unauthenticated visitor can see the link', publicView.amount === '25.00',
    publicView.amount);
  check('it names who they are paying', Boolean(publicView.payeeName), publicView.payeeName);
  check('it states the guest ceiling up front', Boolean(publicView.guestMaxAmount),
    publicView.guestMaxAmount);
  check('it does not leak the payee user id', !JSON.stringify(publicView).includes(payee.userId),
    '');

  const forged = await req(`${GW}/links/${link.token.slice(0, -4)}AAAA`);
  check('a forged token is a 404', forged.status === 404, `${forged.status}`);
  const garbage = await req(`${GW}/links/not-a-token`);
  check('garbage in the path does not crash it', garbage.status === 404, `${garbage.status}`);

  // --- 3. Guest checkout ---------------------------------------------------
  console.log('\n3. A complete stranger pays');
  const payeeBefore = await available(payee, payee.userId);
  const guestPaid = await must(`${GW}/links/${link.token}/pay`, {
    method: 'POST',
    body: JSON.stringify({ guestName: 'Ayesha' }),
  });
  check('a guest with no account can pay', guestPaid.guest === true, `${guestPaid.guest}`);
  check('the amount is the link amount', guestPaid.amount === '25.00', guestPaid.amount);
  check('a payment id comes back for retries', Boolean(guestPaid.paymentId), guestPaid.paymentId);

  const payeeAfter = await available(payee, payee.userId);
  check('the money actually landed', payeeAfter - payeeBefore === 2500n,
    `${payeeBefore} -> ${payeeAfter}`);

  const retried = await must(`${GW}/links/${link.token}/pay`, {
    method: 'POST',
    body: JSON.stringify({ paymentId: guestPaid.paymentId }),
  });
  check('echoing the payment id replays instead of charging again',
    retried.paymentId === guestPaid.paymentId, retried.paymentId);
  check('and moves no more money', (await available(payee, payee.userId)) === payeeAfter, '');

  const closed = await req(`${GW}/links/${link.token}`);
  check('a one-time link closes after being paid', closed.status === 404, `${closed.status}`);

  // --- 4. Guest limits -----------------------------------------------------
  console.log('\n4. The guest path is capped');
  const openLink = await must(`${GW}/links`, {
    method: 'POST',
    headers: { ...payee.H, 'idempotency-key': idem('open') },
    body: JSON.stringify({ asset: 'USD', reusable: true, title: 'Tips' }),
  });
  const overCap = await req(`${GW}/links/${openLink.token}/pay`, {
    method: 'POST',
    body: JSON.stringify({ amount: '5000.00' }),
  });
  check('a guest cannot exceed the cap',
    overCap.status === 422 && overCap.body?.error?.code === 'limit_exceeded',
    `${overCap.status} ${overCap.body?.error?.code}`);

  const noAmount = await req(`${GW}/links/${openLink.token}/pay`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  check('an open link requires an amount', noAmount.status === 400, `${noAmount.status}`);

  const chosen = await must(`${GW}/links/${openLink.token}/pay`, {
    method: 'POST',
    body: JSON.stringify({ amount: '7.50', guestName: 'Bilal' }),
  });
  check('a guest may choose the amount on an open link', chosen.amount === '7.50', chosen.amount);

  const stillOpen = await must(`${GW}/links/${openLink.token}`);
  check('a reusable link stays open after payment', stillOpen.status === 'active',
    stillOpen.status);

  // --- 5. Signed-in checkout ----------------------------------------------
  console.log('\n5. A signed-in user pays');
  const invoice = await must(`${GW}/links`, {
    method: 'POST',
    headers: { ...payee.H, 'idempotency-key': idem('inv') },
    body: JSON.stringify({ asset: 'USD', amount: '40.00' }),
  });
  const beforePayer = await available(payer, payer.userId);
  const beforePayee = await available(payee, payee.userId);

  const signedIn = await must(`${GW}/links/${invoice.token}/pay-signed-in`, {
    method: 'POST',
    headers: { ...payerStepped, 'idempotency-key': idem('pay') },
    body: JSON.stringify({}),
  });
  check('it is not treated as a guest payment', signedIn.guest === false, `${signedIn.guest}`);
  check('the payer was debited', beforePayer - (await available(payer, payer.userId)) === 4000n,
    `${beforePayer}`);
  check('the payee was credited', (await available(payee, payee.userId)) - beforePayee === 4000n,
    `${beforePayee}`);

  const own = await req(`${GW}/links/${openLink.token}/pay-signed-in`, {
    method: 'POST',
    headers: { ...payee.H, 'idempotency-key': idem('own') },
    body: JSON.stringify({ amount: '1.00' }),
  });
  check('you cannot pay your own link', own.status === 400, `${own.status}`);

  // --- 6. Owner views ------------------------------------------------------
  console.log('\n6. What the owner sees');
  const payments = await must(`${GW}/links/${openLink.linkId}/payments`, { headers: payee.H });
  check('the owner sees who paid', payments.data?.length >= 1, `${payments.data?.length}`);
  check('a guest payment is labelled as declared, not verified',
    payments.data.some((p) => p.guest === true && p.declaredName === 'Bilal'),
    JSON.stringify(payments.data[0] ?? {}));

  const list = await must(`${GW}/links?limit=2`, { headers: payee.H });
  check('links are listed with pagination meta',
    list.data?.length === 2 && typeof list.meta?.hasMore === 'boolean',
    JSON.stringify(list.meta));

  const stranger = await makeUser();
  const peek = await req(`${GW}/links/${openLink.linkId}`, { headers: stranger.H });
  check('another user cannot see the link record', peek.status === 404, `${peek.status}`);
  const peekPayments = await req(`${GW}/links/${openLink.linkId}/payments`, {
    headers: stranger.H,
  });
  check('nor who paid it', peekPayments.status === 404, `${peekPayments.status}`);

  // --- 7. Cancellation -----------------------------------------------------
  console.log('\n7. Cancelling');
  await must(`${GW}/links/${openLink.linkId}`, { method: 'DELETE', headers: payee.H });
  const afterCancel = await req(`${GW}/links/${openLink.token}`);
  check('a cancelled link can no longer be viewed', afterCancel.status === 404,
    `${afterCancel.status}`);
  const payCancelled = await req(`${GW}/links/${openLink.token}/pay`, {
    method: 'POST',
    body: JSON.stringify({ amount: '1.00' }),
  });
  check('nor paid — the signature still verifies, the status does not',
    payCancelled.status === 404, `${payCancelled.status}`);

  // --- 8. Ledger integrity -------------------------------------------------
  console.log('\n8. Ledger integrity');
  const invariant = await must(`${MONEY}/api/v1/internal/ledger/invariant/run`, {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
  });
  check('the invariant holds after guest and signed-in payments', invariant.ok === true,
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
