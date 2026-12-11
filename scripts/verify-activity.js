/**
 * Live end-to-end verification of activity history and PDF receipts
 * (M03 / P3.8).
 *
 *   node scripts/verify-activity.js
 *
 * The question this answers that the unit tests cannot: with the real stack
 * running — gateway, payments, money, MinIO — does a payment actually turn into
 * a downloadable PDF that opens, and does the feed show every kind of movement
 * from the right side?
 *
 * Requires MinIO:  docker compose --profile infra up -d minio
 */
const GW = 'http://localhost:8080/api/v1';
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
  const buf = Buffer.from(await res.arrayBuffer());
  const type = res.headers.get('content-type') ?? '';
  let body = null;
  if (type.includes('json')) {
    try {
      body = buf.length ? JSON.parse(buf.toString('utf8')) : null;
    } catch {
      body = { raw: buf.toString('utf8') };
    }
  }
  return { status: res.status, body, buffer: buf, headers: res.headers };
}

async function must(url, opts = {}) {
  const r = await req(url, opts);
  if (r.status >= 400) {
    throw new Error(`${opts.method ?? 'GET'} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  }
  return r.body;
}

const idem = (p) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- A valid IBAN, because the rail checks MOD-97 for real -------------------
function mod97(input) {
  let r = 0;
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    const v = code >= 65 && code <= 90 ? String(code - 55) : ch;
    r = Number(String(r) + v) % 97;
  }
  return r;
}
/** `suffix` picks the rail's behaviour: 0000 returns, 9999 rejects, else settles. */
function beneficiary(suffix = '1234') {
  const account = String(Math.floor(Math.random() * 1e12)).padStart(12, '0') + suffix;
  const body = `HABB${account}`;
  const check = String(98 - mod97(`${body}PK00`)).padStart(2, '0');
  return `PK${check}${body}`;
}

/*
 * Account creation lives in `scripts/lib/fresh-user.mjs`, reached through a
 * dynamic `import()` because this file is CommonJS.
 *
 * This walk is where that module came from — its signup/KYC/funding flow was
 * lifted out in P5.10 so five other walks could stop spending from seed wallets.
 * The original stayed here, and the module's own header predicted what would
 * happen next: "one copy gets the retry bound raised, another gets a better
 * error message, and nobody knows which is right". A week later the module had
 * learned to retry a sanctions-screening hit (a deliberate ~2% draw that parks
 * the case in `in_review` and never funds it), and this copy had not. The
 * battery failed here with
 *
 *     demo funding never arrived for bo…@finfusion.local after 45s.
 *     KYC case … is 'in_review'; wallets: none.
 *
 * — the module's own diagnostic, word for word, because it had been copied too.
 *
 * Two thin wrappers keep the call sites unchanged. `verify-notifications.js`
 * had a third copy and was converted in the same change.
 */
async function makeUser(prefix, tag) {
  const { freshUser } = await import('./lib/fresh-user.mjs');
  return freshUser({ prefix, tag });
}

async function stepUp(user) {
  const shared = await import('./lib/fresh-user.mjs');
  return shared.stepUp(user);
}

const runReceipts = () =>
  req(`${PAYMENTS}/api/v1/internal/receipts/run`, {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
    body: '{}',
  });

/** Polls for the receipt, driving the worker rather than waiting on its timer. */
async function waitForReceipt(user, activityId, tries = 25) {
  for (let i = 0; i < tries; i++) {
    await runReceipts();
    const r = await req(`${GW}/activity/${activityId}/receipt`, { headers: user.H });
    if (r.status === 200) return r;
    if (r.status === 409) return r;
    await sleep(400);
  }
  return req(`${GW}/activity/${activityId}/receipt`, { headers: user.H });
}

(async () => {
  console.log('\nFinFusion — activity history & PDF receipts live verification (M03 / P3.8)\n');

  const stamp = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  console.log('Setting up two users...');
  const alice = await makeUser('ac', `alice_${stamp}`);
  const bob = await makeUser('bo', `bob_${stamp}`);
  const stepped = await stepUp(alice);
  console.log(`  ${alice.handle} -> ${bob.handle}\n`);

  // --- 1. A payment shows up in both feeds, from each side --------------------
  console.log('1. The feed');
  const payment = await must(`${GW}/payments/p2p`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('send') },
    body: JSON.stringify({ to: bob.handle, asset: 'USD', amount: '42.00', note: 'Dinner' }),
  });
  check('a payment is made', Boolean(payment.id), payment.id);

  const aliceFeed = await must(`${GW}/activity`, { headers: alice.H });
  const bobFeed = await must(`${GW}/activity`, { headers: bob.H });
  const aliceItem = aliceFeed.data.find((i) => i.id === payment.id);
  const bobItem = bobFeed.data.find((i) => i.id === payment.id);

  check('the sender sees it as outgoing', aliceItem?.direction === 'out', aliceItem?.direction);
  check('the recipient sees the same one as incoming', bobItem?.direction === 'in', bobItem?.direction);
  check('each sees the other as the counterparty',
    Boolean(aliceItem?.counterparty) && aliceItem.counterparty !== bobItem?.counterparty,
    `${aliceItem?.counterparty} / ${bobItem?.counterparty}`);
  // Both parties by name, on both sides' copies. A record naming only "the
  // other one" cannot answer who paid whom.
  check('both parties are named, not just the counterparty',
    Boolean(aliceItem?.from?.name && aliceItem?.to?.name),
    `${aliceItem?.from?.name} -> ${aliceItem?.to?.name}`);
  check('the sender is marked as the from side',
    aliceItem?.from?.isSelf === true && aliceItem?.to?.isSelf === false);
  check('the recipient sees the same two, the same way round',
    bobItem?.from?.name === aliceItem?.from?.name && bobItem?.to?.name === aliceItem?.to?.name,
    `${bobItem?.from?.name} -> ${bobItem?.to?.name}`);
  check('and knows which side it is on',
    bobItem?.to?.isSelf === true && bobItem?.from?.isSelf === false);

  check('the note is carried through', aliceItem?.note === 'Dinner', aliceItem?.note);
  check('it is anchored to a ledger entry', Boolean(aliceItem?.entryId), aliceItem?.entryId);
  check('the list is paginated per api-standards §4',
    Array.isArray(aliceFeed.data) && 'hasMore' in (aliceFeed.meta ?? {}),
    JSON.stringify(aliceFeed.meta));

  // --- 2. One item, and who may see it ---------------------------------------
  console.log('\n2. One item');
  const one = await must(`${GW}/activity/${payment.id}`, { headers: alice.H });
  check('a party can fetch it by id', one.id === payment.id);

  const carol = await makeUser('ca', `carol_${stamp}`);
  const stranger = await req(`${GW}/activity/${payment.id}`, { headers: carol.H });
  check('a stranger gets 404, not 403', stranger.status === 404, `${stranger.status}`);

  // A malformed id is a 400, not a 404 — changed deliberately in P4.5.
  //
  // It used to be 404, from a hand-rolled `isUuid` guard in the service. The
  // reason 404 is right for a *stranger's* id (the line above) does not apply
  // here: "definitely-not-a-uuid" exists in no table, so answering 400 leaks
  // nothing, and conflating "you sent nonsense" with "that does not exist"
  // costs a client the one piece of information that would help it.
  //
  // The change came from putting `ParseUUIDPipe` on all 23 id parameters in the
  // payments service, after `POST /transfers/undefined/cancel` was found
  // returning a 500 with an unhandled Postgres error. Activity was the only
  // endpoint that had ever guarded this, so it was also the only one whose
  // behaviour moved — and this check is what noticed, because the service-level
  // tests call the service directly and never see the HTTP layer at all.
  const notUuid = await req(`${GW}/activity/definitely-not-a-uuid`, { headers: alice.H });
  check('a malformed id is a clean 400', notUuid.status === 400, `${notUuid.status}`);

  // --- 3. The receipt ---------------------------------------------------------
  console.log('\n3. The receipt PDF');
  const first = await req(`${GW}/activity/${payment.id}/receipt`, { headers: alice.H });
  check('an unmade receipt reports 202, not 404',
    first.status === 202 || first.status === 200, `${first.status}`);

  const receipt = await waitForReceipt(alice, payment.id);
  check('the receipt becomes available', receipt.status === 200, `${receipt.status}`);
  check('it is served as a PDF',
    (receipt.headers.get('content-type') ?? '').includes('application/pdf'),
    receipt.headers.get('content-type'));
  check('the bytes really are a PDF',
    receipt.buffer.subarray(0, 5).toString() === '%PDF-',
    receipt.buffer.subarray(0, 8).toString());
  check('and it ends properly',
    receipt.buffer.subarray(-8).toString().includes('%%EOF'),
    JSON.stringify(receipt.buffer.subarray(-8).toString()));
  check('it is big enough to be a real document', receipt.buffer.length > 800,
    `${receipt.buffer.length} bytes`);
  check('a digest travels with it', /^[0-9a-f]{64}$/.test(receipt.headers.get('x-receipt-sha256') ?? ''),
    receipt.headers.get('x-receipt-sha256'));
  check('it is named for download',
    (receipt.headers.get('content-disposition') ?? '').includes('.pdf'),
    receipt.headers.get('content-disposition'));

  const text = receipt.buffer.toString('latin1');
  check('the document states the amount', text.includes('42.00'));
  check('and says which way it went', text.includes('Payment sent'));
  check('and carries the ledger entry', text.includes(String(aliceItem.entryId)));
  // The bug this replaced: "To / From: <one name>", leaving the reader to guess
  // which side they were on.
  check('it labels both sides explicitly',
    text.includes('(From) Tj') && text.includes('(To) Tj'));
  check('and names both people',
    text.includes(aliceItem.from.name) && text.includes(aliceItem.to.name),
    `${aliceItem.from.name} / ${aliceItem.to.name}`);

  // --- 4. Each party gets their own document ---------------------------------
  console.log('\n4. Both sides');
  const bobReceipt = await waitForReceipt(bob, payment.id);
  check('the recipient gets one too', bobReceipt.status === 200, `${bobReceipt.status}`);
  const bobText = bobReceipt.buffer.toString('latin1');
  // One shared PDF would have to be wrong for one of its two readers.
  check('written from their side, not the senders', bobText.includes('Payment received'));
  check('and it is a different document',
    bobReceipt.headers.get('x-receipt-sha256') !== receipt.headers.get('x-receipt-sha256'));

  const strangerReceipt = await req(`${GW}/activity/${payment.id}/receipt`, { headers: carol.H });
  check('a stranger cannot download it', strangerReceipt.status === 404, `${strangerReceipt.status}`);

  // --- 5. A bank transfer joins the same feed --------------------------------
  console.log('\n5. Transfers in the same feed');
  const quote = await must(`${GW}/transfers/bank/quote?asset=USD&amount=20.00`, { headers: alice.H });
  const rail = quote.options?.find((o) => o.rail === 'instant') ?? quote.options?.[0];
  const transfer = await must(`${GW}/transfers/bank`, {
    method: 'POST',
    headers: { ...stepped, 'idempotency-key': idem('xfer') },
    body: JSON.stringify({
      iban: beneficiary('1234'), // settles
      asset: 'USD',
      amount: '20.00',
      rail: rail?.rail ?? 'instant',
    }),
  });
  check('a bank transfer is initiated', Boolean(transfer.id), transfer.id);

  let settled = null;
  for (let i = 0; i < 40 && !settled; i++) {
    await req(`${PAYMENTS}/api/v1/internal/rails/advance`, {
      method: 'POST',
      headers: { 'x-internal-key': INTERNAL_KEY },
      body: '{}',
    });
    const t = await must(`${GW}/transfers/${transfer.id}`, { headers: alice.H });
    if (t.status === 'settled') settled = t;
    else await sleep(400);
  }
  check('it settles', Boolean(settled), settled?.status);

  const feedWithTransfer = await must(`${GW}/activity?limit=50`, { headers: alice.H });
  const transferItem = feedWithTransfer.data.find((i) => i.id === transfer.id);
  check('the transfer appears in the same feed as payments',
    transferItem?.kind === 'transfer', transferItem?.kind);
  check('with the beneficiary as counterparty', Boolean(transferItem?.counterparty),
    transferItem?.counterparty);

  const transferReceipt = await waitForReceipt(alice, transfer.id);
  check('a settled transfer has a receipt', transferReceipt.status === 200, `${transferReceipt.status}`);
  check('that names it a bank transfer',
    transferReceipt.buffer.toString('latin1').includes('Bank transfer'));

  // --- 6. Ordering and paging over the union ---------------------------------
  console.log('\n6. Ordering');
  const all = await must(`${GW}/activity?limit=50`, { headers: alice.H });
  const times = all.data.map((i) => new Date(i.occurredAt).getTime());
  check('newest first, across every kind',
    times.every((t, i) => i === 0 || times[i - 1] >= t), 'descending');

  const firstPage = await must(`${GW}/activity?limit=1`, { headers: alice.H });
  check('a page reports more to come', firstPage.meta.hasMore === true);
  const secondPage = await must(`${GW}/activity?limit=1&cursor=${encodeURIComponent(firstPage.meta.nextCursor)}`, {
    headers: alice.H,
  });
  check('and the next page does not repeat it',
    secondPage.data[0]?.id !== firstPage.data[0]?.id,
    `${firstPage.data[0]?.id} vs ${secondPage.data[0]?.id}`);

  const badCursor = await req(`${GW}/activity?cursor=nonsense`, { headers: alice.H });
  check('a malformed cursor is a 400', badCursor.status === 400, `${badCursor.status}`);

  // --- 6b. CSV export ---------------------------------------------------------
  console.log('\n6b. Export');
  const exported = await req(`${GW}/activity/export`, { headers: alice.H });
  check('the export downloads', exported.status === 200, `${exported.status}`);
  check('as a CSV attachment',
    (exported.headers.get('content-type') ?? '').includes('text/csv') &&
      (exported.headers.get('content-disposition') ?? '').includes('attachment'),
    exported.headers.get('content-disposition'));
  const csv = exported.buffer.toString('utf8');
  check('with a header row', csv.split('\r\n')[0]?.includes('occurred_at'), csv.split('\r\n')[0]);
  check('and the payment in it', csv.includes(payment.id));
  check('it reports how many rows', Number(exported.headers.get('x-export-rows')) > 0,
    exported.headers.get('x-export-rows'));
  // `export` must not be swallowed by the `:id` route.
  check('the route is not read as an activity id', !csv.startsWith('{'), csv.slice(0, 24));

  // --- 7. Authorisation on the internal worker -------------------------------
  console.log('\n7. The worker endpoint');
  const noKey = await req(`${PAYMENTS}/api/v1/internal/receipts/run`, { method: 'POST', body: '{}' });
  check('rejects a missing internal key', noKey.status === 401, `${noKey.status}`);
  const viaGateway = await req(`${GW}/internal/receipts/run`, {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
    body: '{}',
  });
  check('is not reachable through the public gateway',
    viaGateway.status === 404, `${viaGateway.status}`);

  // --- Summary ---------------------------------------------------------------
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${'='.repeat(68)}`);
  console.log(`  ${passed}/${results.length} checks passed`);
  if (failures) {
    console.log('\n  Failures:');
    for (const r of results.filter((x) => !x.ok)) console.log(`    - ${r.name} ${r.detail}`);
  }
  console.log(`${'='.repeat(68)}\n`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  const refused = /fetch failed|ECONNREFUSED/i.test(e.message);
  console.error(
    refused
      ? '\nverify-activity: nothing is listening. Start the stack:\n' +
          '  powershell -File scripts\\restart-all.ps1\n' +
          '  docker compose --profile infra up -d minio\n'
      : `\nverify-activity crashed: ${e.message}\n`,
  );
  process.exit(1);
});
