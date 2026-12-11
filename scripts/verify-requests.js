/**
 * Live end-to-end verification of request money + split bills (M03 / P3.4).
 *
 *   node scripts/verify-requests.js
 *
 * Runs against the real stack. The question these checks answer that the unit
 * tests cannot: when three people split a bill through the actual HTTP API and
 * each pays their share, does the organiser end up with exactly the bill — and
 * does the ledger still balance?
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

async function makeUser(tag) {
  const email = `rq${Date.now()}${Math.floor(Math.random() * 1e6)}@finfusion.local`;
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
  await must(`${GW}/profile/tag`, { method: 'PUT', headers: H, body: JSON.stringify({ tag }) });

  const fresh = await must(`${GW}/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  return { email, tag, H: { authorization: `Bearer ${fresh.accessToken}` }, userId: s.userId };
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

async function balanceOf(reader, userId) {
  const code = `LIABILITY:USER:${userId}:USD:AVAILABLE`;
  const b = await must(`${MONEY}/api/v1/ledger/accounts/${encodeURIComponent(code)}/balance`, {
    headers: reader.H,
  });
  return BigInt(b.balanceMinor);
}

(async () => {
  console.log('\nFinFusion — request money & split bills live verification (M03 / P3.4)\n');

  console.log('Setting up an organiser and three friends...');
  const sfx = Math.random().toString(36).slice(2, 8);
  const [organiser, a, b, c] = await Promise.all([
    makeUser(`org_${sfx}`),
    makeUser(`fa_${sfx}`),
    makeUser(`fb_${sfx}`),
    makeUser(`fc_${sfx}`),
  ]);
  console.log(`  organiser @${organiser.tag}, friends @${a.tag} @${b.tag} @${c.tag}\n`);

  // --- 1. Plain request ----------------------------------------------------
  console.log('1. Request money');
  const request = await must(`${GW}/payments/request`, {
    method: 'POST',
    headers: { ...organiser.H, 'idempotency-key': idem('req') },
    body: JSON.stringify({
      from: [`@${a.tag}`, `@${b.tag}`],
      asset: 'USD',
      amount: '20.00',
      note: 'Concert tickets',
    }),
  });
  check('request is created with one item per person', request.items?.length === 2,
    `${request.items?.length} items`);
  check('total is the amount times the number of people', request.total === '40.00', request.total);
  check('starts pending with nothing paid', request.status === 'pending' && request.paidTotal === '0.00',
    `${request.status} / ${request.paidTotal}`);

  const selfRequest = await req(`${GW}/payments/request`, {
    method: 'POST',
    headers: { ...organiser.H, 'idempotency-key': idem('self') },
    body: JSON.stringify({ from: [`@${organiser.tag}`], asset: 'USD', amount: '1.00' }),
  });
  check('requesting from yourself is refused', selfRequest.status === 400, `${selfRequest.status}`);

  // --- 2. Incoming / outgoing ---------------------------------------------
  console.log('\n2. Who sees what');
  const outgoing = await must(`${GW}/payments/requests?direction=outgoing`, { headers: organiser.H });
  check('organiser sees it as outgoing', outgoing.data.some((r) => r.id === request.id), '');
  const incoming = await must(`${GW}/payments/requests?direction=incoming`, { headers: a.H });
  check('the person asked sees it as incoming', incoming.data.some((r) => r.id === request.id), '');
  const peek = await req(`${GW}/payments/requests/${request.id}`, { headers: c.H });
  check('an uninvolved user gets 404', peek.status === 404, `${peek.status}`);

  // --- 3. Split bill -------------------------------------------------------
  console.log('\n3. Split a bill three ways');
  const split = await must(`${GW}/payments/split`, {
    method: 'POST',
    headers: { ...organiser.H, 'idempotency-key': idem('split') },
    body: JSON.stringify({
      total: '100.00',
      asset: 'USD',
      method: 'even',
      participants: [{ from: `@${a.tag}` }, { from: `@${b.tag}` }, { from: `@${c.tag}` }],
      note: 'Dinner',
    }),
  });
  const shares = split.items.map((i) => i.amount);
  const shareSum = shares.reduce((s, x) => s + Math.round(Number(x) * 100), 0);
  check('shares add back up to the bill exactly', shareSum === 10000, `${shares.join(' + ')}`);
  check('the odd cent is placed, not dropped', shares.includes('33.34'), shares.join(','));
  check('the split method is recorded', split.splitMethod === 'even', split.splitMethod);

  // --- 4. Settlement -------------------------------------------------------
  console.log('\n4. Everyone pays');
  const organiserBefore = await balanceOf(organiser, organiser.userId);

  const payers = [a, b, c];
  let lastView = null;
  for (const [i, payer] of payers.entries()) {
    const stepped = await stepUp(payer);
    const res = await must(`${GW}/payments/requests/${split.id}/pay`, {
      method: 'POST',
      headers: stepped,
    });
    lastView = res.request;
    if (i < payers.length - 1) {
      check(`after payer ${i + 1}, the request is partial`, res.request.status === 'partial',
        `${res.request.status} (${res.request.paidTotal} of ${res.request.total})`);
    }
  }
  check('once everyone has paid, the request is completed', lastView.status === 'completed',
    lastView.status);
  check('paid total equals the bill', lastView.paidTotal === '100.00', lastView.paidTotal);

  const organiserAfter = await balanceOf(organiser, organiser.userId);
  check('organiser received exactly the bill — not a cent more or less',
    organiserAfter - organiserBefore === 10000n,
    `${organiserBefore} -> ${organiserAfter}`);

  // --- 5. Double-pay -------------------------------------------------------
  console.log('\n5. Paying twice');
  const aStepped = await stepUp(a);
  const again = await req(`${GW}/payments/requests/${split.id}/pay`, {
    method: 'POST',
    headers: aStepped,
  });
  const afterDouble = await balanceOf(organiser, organiser.userId);
  check('a second tap on Pay moves no additional money', afterDouble === organiserAfter,
    `${afterDouble}`);
  check('and returns the original payment', again.status === 200 && again.body?.payment?.id,
    `${again.status}`);

  // --- 6. Decline and cancel ----------------------------------------------
  console.log('\n6. Declining and cancelling');
  const declinable = await must(`${GW}/payments/request`, {
    method: 'POST',
    headers: { ...organiser.H, 'idempotency-key': idem('decl') },
    body: JSON.stringify({ from: [`@${a.tag}`], asset: 'USD', amount: '5.00' }),
  });
  const declined = await must(`${GW}/payments/requests/${declinable.id}/decline`, {
    method: 'POST',
    headers: a.H,
  });
  check('declining marks the share declined', declined.items[0].status === 'declined',
    declined.items[0].status);

  const cancellable = await must(`${GW}/payments/request`, {
    method: 'POST',
    headers: { ...organiser.H, 'idempotency-key': idem('canc') },
    body: JSON.stringify({ from: [`@${b.tag}`], asset: 'USD', amount: '5.00' }),
  });
  const cancelled = await must(`${GW}/payments/requests/${cancellable.id}/cancel`, {
    method: 'POST',
    headers: organiser.H,
  });
  check('the requester can cancel', cancelled.status === 'cancelled', cancelled.status);
  const cancelByOther = await req(`${GW}/payments/requests/${declinable.id}/cancel`, {
    method: 'POST',
    headers: a.H,
  });
  check('a participant cannot cancel someone else’s request', cancelByOther.status === 403,
    `${cancelByOther.status}`);

  // --- 7. Reminders --------------------------------------------------------
  console.log('\n7. Reminders');
  const remindable = await must(`${GW}/payments/request`, {
    method: 'POST',
    headers: { ...organiser.H, 'idempotency-key': idem('rem') },
    body: JSON.stringify({ from: [`@${c.tag}`], asset: 'USD', amount: '5.00' }),
  });
  const first = await must(`${GW}/payments/requests/${remindable.id}/remind`, {
    method: 'POST',
    headers: organiser.H,
  });
  check('the first reminder goes out', first.reminded === 1, JSON.stringify(first));
  const second = await must(`${GW}/payments/requests/${remindable.id}/remind`, {
    method: 'POST',
    headers: organiser.H,
  });
  check('an immediate second reminder is suppressed', second.reminded === 0, JSON.stringify(second));

  // --- 8. Recents and favorites -------------------------------------------
  console.log('\n8. Recents and favorites');
  const recents = await must(`${GW}/payments/recents`, { headers: a.H });
  check('the organiser appears in the payer’s recents',
    recents.data.some((r) => r.userId === organiser.userId),
    `${recents.data.length} entries`);
  check('recents carry a direction and a count',
    recents.data.every((r) => r.direction && typeof r.count === 'number'), '');

  // Saved *without* a star, then starred afterwards — which is how anyone who
  // decides a contact matters only after paying them would actually do it.
  const contact = await must(`${GW}/contacts`, {
    method: 'POST',
    headers: a.H,
    body: JSON.stringify({ name: 'The organiser', tag: organiser.tag }),
  });
  const beforeStar = await must(`${GW}/payments/favorites`, { headers: a.H });
  check('an unstarred contact is not a favourite',
    !beforeStar.data.some((f) => f.userId === organiser.userId), `${beforeStar.data.length}`);

  await must(`${GW}/contacts/${contact.id}`, {
    method: 'PATCH',
    headers: a.H,
    body: JSON.stringify({ favorite: true }),
  });
  const favorites = await must(`${GW}/payments/favorites`, { headers: a.H });
  const fav = favorites.data.find((f) => f.userId === organiser.userId);
  check('starring an existing contact makes it a favourite', Boolean(fav),
    `${favorites.data.length}`);
  check('the user’s own label for them is kept', fav?.displayName === 'The organiser',
    fav?.displayName);
  check('their payment history is attached', (fav?.count ?? 0) > 0, `count=${fav?.count}`);

  await must(`${GW}/contacts/${contact.id}`, {
    method: 'PATCH',
    headers: a.H,
    body: JSON.stringify({ favorite: false }),
  });
  const unstarred = await must(`${GW}/payments/favorites`, { headers: a.H });
  check('unstarring removes it again',
    !unstarred.data.some((f) => f.userId === organiser.userId), `${unstarred.data.length}`);

  const otherUsersContact = await req(`${GW}/contacts/${contact.id}`, {
    method: 'PATCH',
    headers: b.H,
    body: JSON.stringify({ favorite: true }),
  });
  check('you cannot edit someone else’s contact', otherUsersContact.status === 404,
    `${otherUsersContact.status}`);

  // --- 8b. Pagination ------------------------------------------------------
  console.log('\n8b. List pagination (api-standards §4)');
  for (let i = 0; i < 3; i++) {
    await must(`${GW}/payments/request`, {
      method: 'POST',
      headers: { ...organiser.H, 'idempotency-key': idem(`page${i}`) },
      body: JSON.stringify({ from: [`@${c.tag}`], asset: 'USD', amount: `${i + 1}.00` }),
    });
  }
  const page1 = await must(`${GW}/payments/requests?direction=outgoing&limit=2`, {
    headers: organiser.H,
  });
  check('a page respects the limit', page1.data.length === 2, `${page1.data.length}`);
  check('hasMore is true when there is more', page1.meta?.hasMore === true,
    JSON.stringify(page1.meta));
  check('a cursor is returned', Boolean(page1.meta?.nextCursor), `${page1.meta?.nextCursor}`);

  const page2 = await must(
    `${GW}/payments/requests?direction=outgoing&limit=2&cursor=${encodeURIComponent(page1.meta.nextCursor)}`,
    { headers: organiser.H },
  );
  const overlap = page2.data.filter((r) => page1.data.some((p) => p.id === r.id));
  check('the next page repeats nothing from the first', overlap.length === 0,
    `${overlap.length} repeated`);

  const badCursor = await req(`${GW}/payments/requests?direction=outgoing&cursor=%%%bad%%%`, {
    headers: organiser.H,
  });
  check('a malformed cursor is a 400, not a silent restart', badCursor.status === 400,
    `${badCursor.status}`);

  // --- 9. Ledger integrity -------------------------------------------------
  console.log('\n9. Ledger integrity');
  const invariant = await must(`${MONEY}/api/v1/internal/ledger/invariant/run`, {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
  });
  check('the invariant holds after every request settlement', invariant.ok === true,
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
