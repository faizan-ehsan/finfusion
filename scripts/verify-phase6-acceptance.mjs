#!/usr/bin/env node
/**
 * Phase 6 acceptance walk — the first line of P06's Definition of Done.
 *
 *   node scripts/verify-phase6-acceptance.mjs
 *
 * The stack must be up and built (`pnpm build`, `scripts\restart-all.ps1`); the
 * SDK is imported from `packages/sdk-js/dist`. It writes its transcript to
 * `docs/demos/phase-6-acceptance.md`.
 *
 * ## The criterion, walked in the order it is written
 *
 * P06 §Acceptance Criteria:
 *
 * > *Merchant onboards + KYB → integrates SDK checkout → gets paid → webhook
 * > signed+retried → settles T+n with reserve → survives a chargeback;
 * > subscription charges with dunning; invoice PDF renders.*
 *
 * `verify-merchant.mjs` (275 checks) walks every feature of M06 and
 * `verify-demo-shop.mjs` drives the SDK in a real browser on another origin.
 * Neither is this. An acceptance walk follows **one business** through the
 * sentence above, from a person who has never used FinFusion to a business that
 * has been paid, settled, charged back and has come out whole — and checks the
 * money at every step to the cent, against the published prices (ADR-014:
 * wallet 1.5%, card 2.9% + 0.30, 10% reserve for 90 days, T+2), and the global
 * ledger invariant at the end. A response that says "succeeded" and moved
 * nothing fails here.
 *
 * ## What is live and what is test mode, and why
 *
 * Money is **live**: onboarding, the payment, settlement, the subscription and
 * the chargeback all post to the real ledger. The **webhook** leg is test mode
 * because a live endpoint must be `https` and this walk's receiver is a local
 * `http` server — the sandbox allows that for test endpoints only, which is the
 * rule a merchant meets too. The invoice is test mode because its PDF is the
 * claim, not its money (paying invoices is in `verify-merchant.mjs`).
 *
 * Every account is new (`freshUser`): a walk that leans on a seeded wallet
 * passes or fails depending on what ran before it.
 *
 * ## Timing
 *
 * A sandbox day is 60 seconds, so a payment's T+2 day comes within two minutes
 * and a daily plan renews every minute. The slow legs are started early and checked late, so the whole
 * walk takes about four minutes.
 */
import { createServer } from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createServerClient, verifyWebhook } from '../packages/sdk-js/dist/server.js';
import { freshUser, stepUp, uniqueTag } from './lib/fresh-user.mjs';
import { gatewayApi, merchantRoot, moneyApi } from './ports.mjs';

const GW = gatewayApi();
const MONEY = moneyApi();
const MERCHANT = merchantRoot();
const REPORT = fileURLToPath(new URL('../docs/demos/phase-6-acceptance.md', import.meta.url));
mkdirSync(fileURLToPath(new URL('../docs/demos/', import.meta.url)), { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
const lines = [];
const say = (s) => {
  console.log(s);
  lines.push(s);
};
const check = (label, ok, detail = '') => {
  if (ok) pass++;
  else fail++;
  say(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  return ok;
};
const heading = (s) => say(`\n${s}`);

async function api(user, method, path, body, extra = {}) {
  const res = await fetch(`${GW}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user?.H ?? {}), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, body: json };
}

async function waitFor(fn, ms = 30_000, every = 1_000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(every);
  }
}

/** "12.34" → 1234, exactly. Two-decimal currencies; the walk is in USD. */
const cents = (v) => {
  const s = String(v ?? '0');
  const neg = s.startsWith('-');
  const [w, f = ''] = s.replace('-', '').split('.');
  const n = BigInt(w || '0') * 100n + BigInt((f + '00').slice(0, 2));
  return neg ? -n : n;
};
const money = (c) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, '0')}`;
/** ADR-014 §1, rounded half up — the same arithmetic as `pricing.ts`, written out. */
const halfUp = (n, d) => (n * 2n + d) / (d * 2n);
const priceOf = (method, grossCents) => {
  const fee = method === 'wallet' ? halfUp(grossCents * 150n, 10_000n) : halfUp(grossCents * 290n, 10_000n) + 30n;
  const reserve = halfUp(grossCents * 1_000n, 10_000n);
  return { fee, reserve, net: grossCents - fee - reserve };
};

async function usd(user) {
  const { body } = await api(user, 'GET', '/wallets');
  const w = (body?.data ?? []).find((x) => x.asset === 'USD');
  return cents(w?.available ?? '0');
}

async function inbox(user, pattern, ms = 45_000) {
  return waitFor(async () => {
    const { body } = await api(user, 'GET', '/notifications');
    return (body?.data ?? []).find((n) => pattern.test(`${n.title ?? ''} ${n.body ?? ''}`)) ?? null;
  }, ms);
}

async function payByCard(customer, sessionId, cardId) {
  let paid = await api(customer, 'POST', `/checkout/sessions/${sessionId}/pay`, { method: 'card', cardId });
  if (paid.body?.payment?.status === 'requires_action') {
    await api(customer, 'POST', '/3ds/verify', { challengeId: paid.body.nextAction?.challengeId, code: paid.body.nextAction?.demoCode });
    paid = await api(customer, 'POST', `/checkout/sessions/${sessionId}/confirm`, {});
  }
  return paid;
}

/** A signed GET returning bytes — the SDK's `request` parses JSON, and a PDF is not. */
async function signedBytes(key, path) {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString('hex');
  const full = `${new URL(GW).pathname.replace(/\/$/, '')}/${path}`;
  const hash = createHash('sha256').update('').digest('hex');
  const mac = createHmac('sha256', key.secret).update(`${ts}.${nonce}.GET.${full}.${hash}`).digest('hex');
  const res = await fetch(`${GW}/${path}`, { headers: { 'x-ff-key': key.keyId, 'x-ff-timestamp': ts, 'x-ff-nonce': nonce, 'x-ff-signature': `v1=${mac}` } });
  return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
}

const sdk = (key) => createServerClient({ keyId: key.keyId, secret: key.secret, apiUrl: GW });
const idem = (what) => `accept6-${what}-${randomBytes(6).toString('hex')}`;

async function startReceiver() {
  const r = { hits: [], answer: () => 200 };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const hit = { path: req.url, headers: req.headers, raw: Buffer.concat(chunks) };
      r.hits.push(hit);
      const status = r.answer(hit);
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(status < 300 ? 'ok' : 'try later');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  r.url = `http://127.0.0.1:${server.address().port}/finfusion`;
  r.close = () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)));
  return r;
}

async function ledgerInvariant() {
  const res = await fetch(`${MONEY}/health/ledger`).catch(() => null);
  if (!res?.ok) return { ok: false, why: `health/ledger ${res?.status ?? 'unreachable'}` };
  const body = await res.json();
  const inv = body?.invariant;
  return { ok: inv?.ok === true && (inv?.drift?.length ?? 0) === 0, why: `debits = credits per asset; ${body?.counts?.entries ?? '?'} entries, drift ${inv?.drift?.length ?? '?'}` };
}

async function metric(name) {
  const res = await fetch(`${MERCHANT}/metrics`).catch(() => null);
  if (!res?.ok) return null;
  const text = await res.text();
  return text
    .split('\n')
    .filter((l) => l.startsWith(name) && !l.startsWith('#'))
    .map((l) => ({ line: l, value: Number(l.trim().split(/\s+/).pop()) }));
}

// ---------------------------------------------------------------------------------------------

say('FinFusion — Phase 6 acceptance walk');
say(`  ${new Date().toISOString()}  ·  gateway ${GW}`);

const rx = await startReceiver();
try {
  // --- 1. Onboards + KYB ----------------------------------------------------------------------
  heading('1. A merchant onboards and passes business verification (KYB)');
  const [owner, reviewer] = await Promise.all([
    freshUser({ prefix: 'acc6owner', tag: uniqueTag('acc6own') }),
    freshUser({ prefix: 'acc6review', tag: uniqueTag('acc6rev') }),
  ]);
  const legalName = `Acceptance Traders ${Date.now().toString(36).slice(-5)} (Private) Limited`;
  const created = await api(owner, 'POST', '/merchants', { displayName: 'Acceptance Traders', country: 'PK', defaultAsset: 'USD' });
  const id = created.body?.id;
  check('a new FinFusion user registers a business, in test mode', created.status === 201 && created.body?.liveEnabled === false, id);

  const ownerStepped = { H: await stepUp(owner) };
  const earlyLive = await api(ownerStepped, 'POST', `/merchants/${id}/api-keys`, { name: 'too early', mode: 'live', permissions: ['checkout:write'] });
  check('a live key is refused until the business is verified', earlyLive.status === 403 && /kyb|verif/i.test(JSON.stringify(earlyLive.body?.error ?? {})), earlyLive.body?.error?.code);

  await api(owner, 'PATCH', `/merchants/${id}`, {
    legalName,
    businessType: 'company',
    mcc: '5999',
    website: 'https://acceptance.example',
    supportEmail: 'help@acceptance.example',
    statementDescriptor: 'ACCEPTANCE TRADERS',
  });
  await api(owner, 'PUT', `/merchants/${id}/owners`, { ubos: [{ fullName: 'Acceptance Owner', ownershipPct: 100, nationality: 'PK', isDirector: true }] });
  let kyb = null;
  for (const docType of ['incorporation', 'ubo_declaration', 'director_id']) {
    for (let attempt = 0; attempt < 12; attempt++) {
      kyb = (await api(owner, 'POST', `/merchants/${id}/kyb/documents`, { docType, storageKey: `kyb/acc6-${docType}-${attempt}-${randomBytes(4).toString('hex')}.pdf` })).body;
      if (kyb?.documents?.some((d) => d.docType === docType && d.qualityOk)) break;
    }
  }
  check('details, owners and three readable documents complete the checklist', kyb?.checklist?.complete === true);
  const submitted = await api(owner, 'POST', `/merchants/${id}/kyb/submit`);
  check('the business is submitted for review', submitted.body?.status === 'in_review');
  const decided = await api(reviewer, 'POST', `/admin/kyc/cases/${submitted.body?.caseId}/decision`, { decision: 'approve', reason: 'Acceptance: documents match' });
  check('a reviewer — not the owner — approves it', decided.status < 300, `HTTP ${decided.status}`);
  const live = await waitFor(async () => ((await api(owner, 'GET', `/merchants/${id}`)).body?.liveEnabled ? true : null), 30_000);
  check('live mode turns on', Boolean(live));
  const verifiedNote = await inbox(owner, /is verified/i);
  check('and the owner is told', Boolean(verifiedNote), verifiedNote?.title);

  // --- 2. Integrates (keys, SDK server client) --------------------------------------------------
  heading('2. It integrates: API keys and the SDK');
  const liveKey = (await api({ H: await stepUp(owner) }, 'POST', `/merchants/${id}/api-keys`, {
    name: 'Acceptance backend (live)',
    mode: 'live',
    permissions: ['checkout:write', 'payments:read', 'settlements:read', 'disputes:read'],
  })).body;
  const testKey = (await api(owner, 'POST', `/merchants/${id}/api-keys`, {
    name: 'Acceptance backend (test)',
    mode: 'test',
    permissions: ['checkout:write', 'payments:read', 'invoices:write', 'invoices:read'],
  })).body;
  check('a live key is issued under a step-up, its secret shown once', /^ffk_live_/.test(liveKey?.keyId ?? '') && /^ffs_live_/.test(liveKey?.secret ?? ''));
  check('and a test key for the sandbox', /^ffk_test_/.test(testKey?.keyId ?? ''));
  const ffLive = sdk(liveKey);
  const ffTest = sdk(testKey);
  const account = await ffLive.request('GET', 'merchant-api/account');
  check('the SDK’s server client signs requests the API accepts (HMAC, nonce, timestamp)', account?.merchantId === id && account?.mode === 'live' && account?.liveEnabled === true, `${account?.businessName}, ${account?.mode}`);

  // --- 3. Gets paid (live wallet) ----------------------------------------------------------------
  heading('3. A customer pays it — live, by wallet, through a session the SDK created');
  const customer = await freshUser({ prefix: 'acc6cust', tag: uniqueTag('acc6cus'), minUsd: 100 });
  const gross = cents('40.00');
  const session = await ffLive.checkoutSessions.create(
    { asset: 'USD', lineItems: [{ name: 'Brass lamp', quantity: 1, unitAmount: '32.00' }, { name: 'Bulb', quantity: 2, unitAmount: '4.00' }], orderReference: 'ACC-1', successUrl: 'https://acceptance.example/thanks' },
    { idempotencyKey: idem('session') },
  );
  check('the shop’s server creates a 40.00 checkout from its line items', session?.amount === '40.00' && /\/checkout\/[0-9a-f-]{36}$/.test(session?.url ?? ''), session?.url);
  const before = await usd(customer);
  const paidRes = await api(customer, 'POST', `/checkout/sessions/${session?.id}/pay`, { method: 'wallet' });
  const payment = paidRes.body?.payment;
  check('the customer pays it with their wallet', payment?.status === 'succeeded', `HTTP ${paidRes.status} ${paidRes.body?.error?.message ?? ''}`);
  const after = await usd(customer);
  check('exactly 40.00 left the customer’s wallet', before - after === gross, `${money(before)} → ${money(after)}`);
  const p = priceOf('wallet', gross);
  const seen = await ffLive.payments.retrieve(payment?.id);
  check(
    'the business sees it, priced as published: 1.5% fee, 10% reserve',
    cents(seen?.fee) === p.fee && cents(seen?.reserve) === p.reserve && cents(seen?.net) === p.net && seen?.orderReference === 'ACC-1',
    `fee ${seen?.fee}, reserve ${seen?.reserve}, net ${seen?.net}`,
  );
  const balance1 = await waitFor(async () => {
    const b = await ffLive.request('GET', 'merchant-api/balance');
    const u = b?.balances?.find((x) => x.asset === 'USD');
    return u && cents(u.pending) === p.net && cents(u.reserve) === p.reserve ? u : null;
  }, 20_000);
  check('the ledger holds the net as pending settlement and the reserve apart', Boolean(balance1), balance1 ? `pending ${balance1.pending}, reserve ${balance1.reserve}, available ${balance1.available}` : '');
  const paidAt = Date.now();

  // --- 4. Webhook signed + retried (test mode) ----------------------------------------------------
  heading('4. Its webhook is signed, and retried when the shop’s server fails');
  let first = true;
  rx.answer = () => (first ? ((first = false), 500) : 200);
  const endpoint = (await api(owner, 'POST', `/merchants/${id}/webhooks`, { url: rx.url, events: ['payment.succeeded'], mode: 'test', description: 'Acceptance receiver' })).body;
  check('the shop registers an endpoint and keeps its signing secret', /^whsec_/.test(endpoint?.secret ?? ''));
  const ts = await ffTest.checkoutSessions.create({ amount: '12.00', asset: 'USD', orderReference: 'ACC-T1' }, { idempotencyKey: idem('test-session') });
  const testPaid = await api(null, 'POST', `/checkout/sessions/${ts?.id}/test-pay`, { method: 'wallet', outcome: 'succeed' });
  check('a sandbox payment succeeds', testPaid.status < 300 && testPaid.body?.payment?.status === 'succeeded');
  const two = await waitFor(async () => (rx.hits.length >= 2 ? rx.hits : null), 60_000, 500);
  check('the first delivery gets a 500, and FinFusion tries again', Boolean(two), `${rx.hits.length} deliveries`);
  const [h1, h2] = rx.hits;
  check(
    'both attempts carry the same event, numbered',
    h1?.headers['x-ff-event-id'] && h1.headers['x-ff-event-id'] === h2?.headers['x-ff-event-id'] && h1.headers['x-ff-delivery-attempt'] === '1' && h2?.headers['x-ff-delivery-attempt'] === '2',
  );
  let verified = null;
  try {
    verified = verifyWebhook(h2.raw, h2.headers, endpoint.secret);
  } catch (e) {
    verified = { error: e.message };
  }
  check('the SDK verifies the signature on the raw body', verified?.type === 'payment.succeeded' && verified?.data?.id === testPaid.body?.payment?.id, verified?.error ?? verified?.type);
  let tampered = false;
  try {
    verifyWebhook(Buffer.from(h2.raw.toString('utf8').replace('12.00', '1200.00')), h2.headers, endpoint.secret);
  } catch {
    tampered = true;
  }
  check('and refuses the same body with the amount changed', tampered);
  const log = await waitFor(async () => {
    const r = await api(owner, 'GET', `/merchants/${id}/webhooks/${endpoint.id}/deliveries`);
    const d = r.body?.data?.[0];
    return d?.status === 'succeeded' ? d : null;
  }, 15_000);
  const detail = log ? (await api(owner, 'GET', `/merchants/${id}/webhook-deliveries/${log.id}`)).body : null;
  check('the delivery log keeps both attempts', detail?.attemptLog?.map((a) => a.statusCode).join(',') === '500,200', detail?.attemptLog?.map((a) => a.statusCode).join(','));

  // --- 5. Invoice PDF ------------------------------------------------------------------------------
  heading('5. An invoice is raised from the server API and its PDF renders');
  const inv = await ffTest.request(
    'POST',
    'merchant-api/invoices',
    {
      customer: { email: `acc6-${randomBytes(3).toString('hex')}@example.com`, name: 'Sana Malik' },
      items: [
        { description: 'Brass lamp, made to order', unitAmount: '120.00', taxRate: '17' },
        { description: 'Fitting, hours', quantity: '1.5', unitAmount: '20.00', taxRate: '17' },
      ],
      taxLabel: 'GST',
      send: true,
    },
    { idempotencyKey: idem('invoice') },
  );
  check('it is numbered, taxed per line and sent', /^INV-\d{4}$/.test(inv?.number ?? '') && inv?.subtotal === '150.00' && inv?.tax === '25.50' && inv?.total === '175.50' && inv?.status === 'open', `${inv?.number}: ${inv?.subtotal} + ${inv?.tax} = ${inv?.total}`);
  const pdf = await signedBytes(testKey, `merchant-api/invoices/${inv?.id}/pdf`);
  const pages = (pdf.body.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
  check('the PDF renders', pdf.status === 200 && pdf.type === 'application/pdf' && pdf.body.subarray(0, 5).toString('latin1') === '%PDF-' && pages >= 1, `${pdf.body.length} bytes, ${pages} page(s)`);
  check('with the invoice number on it', pdf.body.toString('latin1').includes(`(${inv?.number})`));

  // --- 6. Survives a chargeback (live card) ---------------------------------------------------------
  heading('6. It survives a chargeback (live card payment)');
  const holder = await freshUser({ prefix: 'acc6cb', tag: uniqueTag('acc6cb'), minUsd: 100 });
  const holderCard = (await api(holder, 'POST', '/cards', { type: 'virtual', asset: 'USD', label: 'Acceptance' })).body;
  const cbGross = cents('25.00');
  const cs = await ffLive.checkoutSessions.create({ amount: '25.00', asset: 'USD', description: 'Lampshade', orderReference: 'ACC-2' }, { idempotencyKey: idem('card-session') });
  const cardPaid = await payByCard(holder, cs?.id, holderCard?.id);
  const cardPayment = cardPaid.body?.payment;
  check('a cardholder pays 25.00 by card', cardPayment?.status === 'succeeded', `HTTP ${cardPaid.status}`);
  const cp = priceOf('card', cbGross);
  // The customer's answer does not carry the business's fee; the business reads it from its own API.
  const cardSeen = await ffLive.payments.retrieve(cardPayment?.id);
  check('priced as published: 2.9% + 0.30, 10% reserve', cents(cardSeen?.fee) === cp.fee && cents(cardSeen?.reserve) === cp.reserve && cents(cardSeen?.net) === cp.net, `fee ${cardSeen?.fee}, reserve ${cardSeen?.reserve}, net ${cardSeen?.net}`);
  const holderBefore = await usd(holder);
  const balBeforeCb = (await ffLive.request('GET', 'merchant-api/balance'))?.balances?.find((x) => x.asset === 'USD');
  const tx = (await api(holder, 'GET', `/cards/${holderCard?.id}`)).body?.transactions?.find((t) => t.amount === '25.00' && t.status === 'captured');
  const captureId = (await api(holder, 'GET', `/cards/${holderCard?.id}/transactions/${tx?.id}`)).body?.captures?.[0]?.id;
  const cb = await api(holder, 'POST', '/card-network/chargeback', { captureId, reasonCode: '13.1', reason: 'Merchandise not received' }, { 'idempotency-key': idem('chargeback') });
  check('the cardholder disputes it at their bank', cb.status === 200 && Boolean(cb.body?.chargebackId), `HTTP ${cb.status}`);
  const dispute = await waitFor(async () => {
    const list = (await api(owner, 'GET', `/merchants/${id}/disputes?mode=live&active=true`)).body;
    return list?.data?.find((d) => d.chargebackId === cb.body?.chargebackId) ?? null;
  }, 45_000, 2_000);
  check('a dispute opens at the business and the money is frozen', dispute?.source === 'chargeback' && dispute?.money?.state === 'frozen', `${dispute?.money?.frozen} frozen`);
  check('the cardholder has the 25.00 back from their bank meanwhile', (await usd(holder)) - holderBefore === cbGross);
  const alert = await inbox(owner, /charged back/);
  check('the owner is told, with a deadline', Boolean(alert), alert?.title);
  await api(owner, 'POST', `/merchants/${id}/disputes/${dispute?.id}/messages?mode=live`, { message: 'Delivered and signed for on the 2nd; courier receipt attached to our records.' });
  const sent = await api(owner, 'POST', `/merchants/${id}/disputes/${dispute?.id}/submit?mode=live`, {});
  check('the business answers and submits its evidence', sent.body?.state === 'review', sent.body?.state);
  const won = await api(reviewer, 'POST', `/admin/disputes/${dispute?.id}/decide`, { outcome: 'won', note: 'Signed proof of delivery.' });
  check('the reviewer decides for the business', won.body?.state === 'won');
  const done = await waitFor(async () => {
    const d = (await api(owner, 'GET', `/merchants/${id}/disputes/${dispute?.id}?mode=live`)).body;
    return d?.money?.state === 'done' ? d : null;
  }, 60_000, 2_000);
  check('the frozen money returns to where it was taken from (S27)', Boolean(done?.money?.entries?.release), done?.money?.releasedTo ? JSON.stringify(done.money.releasedTo) : '');
  const reversed = await waitFor(async () => ((await usd(holder)) === holderBefore ? true : null), 30_000);
  check('and the chargeback is reversed through the network (S30)', Boolean(reversed));
  const balAfterCb = (await ffLive.request('GET', 'merchant-api/balance'))?.balances?.find((x) => x.asset === 'USD');
  const whole = (b) => cents(b?.pending) + cents(b?.available) + cents(b?.reserve) + cents(b?.disputed);
  check(
    'the business comes out whole: nothing lost, no fee, no debt',
    whole(balAfterCb) === whole(balBeforeCb) && cents(balAfterCb?.disputed) === 0n && cents(balAfterCb?.owed?.total) === 0n,
    `${money(whole(balBeforeCb))} before, ${money(whole(balAfterCb))} after`,
  );

  // --- 7. Subscription with dunning (live) ---------------------------------------------------------
  heading('7. A subscription charges, fails, and recovers through dunning (live)');
  const plan = (await api(owner, 'POST', `/merchants/${id}/plans?mode=live`, { name: 'Daily lamp oil', amount: '2.00', interval: 'day' })).body;
  // Three retries a sandbox day apart: room for the walk to unfreeze the card in time.
  await api(owner, 'PUT', `/merchants/${id}/subscription-settings`, { retryDays: [1, 2, 3] });
  const subscriber = await freshUser({ prefix: 'acc6sub', tag: uniqueTag('acc6sub'), minUsd: 40 });
  const card = (await api(subscriber, 'POST', '/cards', { type: 'virtual', asset: 'USD', label: 'Lamp oil' })).body;
  const sub = (await api(owner, 'POST', `/merchants/${id}/subscriptions?mode=live`, { planId: plan?.id, customer: { tag: subscriber.handle } })).body;
  const token = sub?.url?.split('/subscribe/')[1];
  const subSession = (await api(null, 'POST', `/checkout/subscriptions/${token}/checkout`, {})).body;
  const subStepped = { H: await stepUp(subscriber) };
  const firstCharge = await payByCard(subStepped, subSession?.id, card?.id);
  check('the customer subscribes with a FinFusion card — paying the first day under a step-up', firstCharge.body?.payment?.status === 'succeeded', `HTTP ${firstCharge.status} ${firstCharge.body?.error?.message ?? ''}`);
  const active = await waitFor(async () => {
    const s = (await api(owner, 'GET', `/merchants/${id}/subscriptions/${sub?.id}?mode=live`)).body;
    return s?.status === 'active' ? s : null;
  }, 20_000);
  check('the subscription is active, the card on file', active?.status === 'active' && active?.paymentMethod?.method === 'card', active?.paymentMethod?.card?.last4);
  const frozen = await api(subscriber, 'POST', `/cards/${card?.id}/freeze`, {});
  check('the customer freezes the card before the next renewal', frozen.status < 300);

  const pastDue = await waitFor(async () => {
    const s = (await api(owner, 'GET', `/merchants/${id}/subscriptions/${sub?.id}?mode=live`)).body;
    return s?.status === 'past_due' ? s : null;
  }, 150_000, 2_000);
  check('the renewal is declined: past due, with a retry scheduled', pastDue?.dunning?.lastFailure?.code === 'card_frozen' && Boolean(pastDue?.dunning?.nextRetryAt), `${pastDue?.dunning?.lastFailure?.code}, retry ${pastDue?.dunning?.nextRetryAt}`);
  // Unfrozen at once, before the retry a sandbox day later comes round.
  await api(subscriber, 'POST', `/cards/${card?.id}/unfreeze`, {});
  const failNote = await inbox(subscriber, /failed/);
  check('the customer is told why, and when it will be tried again', Boolean(failNote), failNote?.body);
  const recovered = await waitFor(async () => {
    const s = (await api(owner, 'GET', `/merchants/${id}/subscriptions/${sub?.id}?mode=live`)).body;
    return s?.status === 'active' && s?.timeline?.some((e) => e.type === 'recovered') ? s : null;
  }, 150_000, 2_000);
  check('unfrozen, the retry charges it and the subscription recovers', Boolean(recovered), recovered ? `${recovered.cyclesPaid} periods paid` : '');
  await api(subscriber, 'POST', `/checkout/my-subscriptions/${sub?.id}/cancel`, { reason: 'Acceptance walk complete' });

  // --- 8. Settles T+n with the reserve ---------------------------------------------------------------
  heading('8. The payment settles T+2, the reserve held back');
  const settledPayment = await waitFor(async () => {
    const pay = await ffLive.payments.retrieve(payment?.id);
    return pay?.settlementId ? pay : null;
  }, Math.max(30_000, 240_000 - (Date.now() - paidAt)), 3_000);
  const runs = await ffLive.request('GET', 'merchant-api/settlements');
  const run = runs?.data?.find((s) => s.id === settledPayment?.settlementId);
  // Settlement runs once a (sandbox) day and takes everything due that day, as a
  // bank's T+2 does: due two days after it was paid, settled in that day's run.
  const dayMs = (run?.daySeconds ?? 60) * 1000;
  const dueIn = settledPayment ? Date.parse(settledPayment.settleAfter) - Date.parse(settledPayment.createdAt) : NaN;
  const sameDay = settledPayment && Math.floor(Date.parse(settledPayment.settledAt) / dayMs) === Math.floor(Date.parse(settledPayment.settleAfter) / dayMs);
  check(
    'the settlement job settles it on its T+2 day — due two sandbox days after it was paid, in that day’s run',
    Boolean(settledPayment) && Math.abs(dueIn - 2 * dayMs) < 1_000 && sameDay,
    settledPayment ? `due ${Math.round(dueIn / 1000)} s after payment (a day is ${dayMs / 1000} s); settled ${settledPayment.settledAt}` : '',
  );
  check(
    'the run’s figures add up: gross − fees − reserve = settled',
    run && cents(run.gross) - cents(run.fees) - cents(run.reserveHeld) - cents(run.adjustments) === cents(run.settled),
    run ? `${run.gross} − ${run.fees} − ${run.reserveHeld} − ${run.adjustments} = ${run.settled}` : 'no run',
  );
  const balance2 = (await ffLive.request('GET', 'merchant-api/balance'))?.balances?.find((x) => x.asset === 'USD');
  check('the 10% reserve stays held for 90 sandbox days', cents(balance2?.reserve) >= p.reserve && balance2?.reconciliation?.status === 'ok', `reserve ${balance2?.reserve}, available ${balance2?.available}, reconciliation ${balance2?.reconciliation?.status}`);
  const settledNote = await inbox(owner, /is now available/);
  check('the owner is told the money is available', Boolean(settledNote), settledNote?.title);

  // --- 9. Observability -------------------------------------------------------------------------
  heading('9. What operations sees (M06 §9)');
  const tpv = await metric('finfusion_merchant_tpv_total');
  check('merchant TPV is counted', (tpv ?? []).some((m) => m.value > 0), (tpv ?? []).map((m) => m.line).slice(0, 2).join('; '));
  const deliveries = await metric('finfusion_merchant_webhook_deliveries_total');
  check('webhook deliveries are counted by outcome — the retried one included', (deliveries ?? []).some((m) => /outcome="success"/.test(m.line) && m.value > 0) && (deliveries ?? []).some((m) => /outcome="failure"/.test(m.line) && m.value > 0));
  const backlog = await metric('finfusion_merchant_settlement_backlog');
  const aging = await metric('finfusion_merchant_dispute_oldest_seconds');
  check('settlement backlog and dispute aging are exported', Boolean(backlog?.length) && Boolean(aging?.length));

  // --- 10. The ledger ---------------------------------------------------------------------------
  heading('10. The ledger');
  const inv2 = await ledgerInvariant();
  check('debits equal credits in every asset after the whole walk', inv2.ok, inv2.why);
} catch (e) {
  fail++;
  say(`  FAIL the walk stopped: ${e.message}`);
  console.error(e);
} finally {
  await rx.close();
}

const verdict = fail ? 'FAIL' : 'PASS';
say(`\n${verdict} — ${pass}/${pass + fail} checks`);

writeFileSync(
  REPORT,
  `# Phase 6 — acceptance walk\n\n` +
    `Generated by \`scripts/verify-phase6-acceptance.mjs\` against a running stack. This is the\n` +
    `evidence for P06's Definition of Done line 1, *"Acceptance pass"*: every clause of P06\n` +
    `§Acceptance Criteria — onboards + KYB → integrates SDK checkout → gets paid → webhook\n` +
    `signed + retried → settles T+n with reserve → survives a chargeback; subscription charges\n` +
    `with dunning; invoice PDF renders — for one new business. Settlement is checked after the\n` +
    `chargeback and the subscription only because its T+2 day takes two sandbox days to come.\n\n` +
    `Run: \`node scripts/verify-phase6-acceptance.mjs\`\n\n` +
    `\`\`\`\n${lines.join('\n')}\n\`\`\`\n`,
  'utf8',
);
console.log('  → docs/demos/phase-6-acceptance.md\n');
process.exit(fail ? 1 : 0);
