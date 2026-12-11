#!/usr/bin/env node
/**
 * Live walk of the merchant suite (M06) through the gateway, on the real stack.
 *
 *   node scripts/verify-merchant.mjs
 *
 * Every account is created here (`freshUser`), so the walk never depends on
 * what an earlier walk left in a shared seed account — the lesson of P5.10.
 *
 * Sections are added as the phase builds them; each asserts on what a person
 * would see (the portal's view of the business, the notification text), not
 * only on status codes.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { freshUser, stepUp, uniqueTag } from './lib/fresh-user.mjs';
import { gatewayApi } from './ports.mjs';

const GW = gatewayApi();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const failures = [];

function check(condition, what, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ok   ${what}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    failures.push(`${what}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${what}${detail ? ` — ${detail}` : ''}`);
  }
  return condition;
}

async function api(user, method, path, body, extra = {}) {
  const res = await fetch(`${GW}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user?.H ?? {}), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let payload = null;
  try {
    const text = await res.text();
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  return { status: res.status, body: payload };
}

/** Polls until `fn` returns a truthy value, or gives up after `ms`. */
async function waitFor(fn, ms = 30_000, every = 1_000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(every);
  }
}

async function inbox(user, pattern) {
  return waitFor(async () => {
    const { body } = await api(user, 'GET', '/notifications');
    return (body?.data ?? []).find((n) => pattern.test(`${n.title ?? ''} ${n.body ?? ''}`)) ?? null;
  }, 45_000);
}

// --- P6.1 — onboarding, KYB and the team --------------------------------------------

async function onboardingAndTeam() {
  console.log('\nP6.1 — onboarding, business verification, team and roles');

  const [owner, bilal, stranger] = await Promise.all([
    freshUser({ prefix: 'mowner', tag: uniqueTag('mowner') }),
    freshUser({ prefix: 'mstaff', tag: uniqueTag('mstaff') }),
    freshUser({ prefix: 'mstranger', tag: uniqueTag('mstrgr') }),
  ]);

  const name = `Chai & Co ${Date.now().toString(36).slice(-4)}`;
  const created = await api(owner, 'POST', '/merchants', { displayName: name, country: 'PK', defaultAsset: 'USD' });
  check(created.status === 201, 'a business is registered through the gateway', `HTTP ${created.status}`);
  const id = created.body?.id;
  check(created.body?.role === 'owner' && created.body?.liveEnabled === false, 'its creator is the owner, in test mode');

  const refused = await api(owner, 'POST', '/merchants', { displayName: 'Coin shop', country: 'PK', defaultAsset: 'BTC' });
  check(refused.status === 400, 'a crypto default currency is refused', refused.body?.error?.message ?? '');

  const list = await api(owner, 'GET', '/merchants');
  check(
    list.body?.data?.some((m) => m.id === id) && list.body?.meta?.hasMore === false,
    'the merchant switcher lists it, in the doc-12 envelope',
  );

  const roles = await api(owner, 'GET', '/merchants/roles');
  check(roles.body?.data?.length === 7, 'the role matrix names all seven roles');

  // IDOR: a stranger's id guess looks exactly like a merchant that does not exist.
  const peek = await api(stranger, 'GET', `/merchants/${id}`);
  check(peek.status === 404, 'a stranger gets 404 for someone else’s business', `HTTP ${peek.status}`);

  // Details and owners.
  const details = await api(owner, 'PATCH', `/merchants/${id}`, {
    legalName: 'Chai and Co (Private) Limited',
    businessType: 'company',
    mcc: '5812',
    website: 'https://chai.example',
    supportEmail: 'help@chai.example',
    statementDescriptor: 'CHAI AND CO',
  });
  check(details.status === 200 && details.body?.mcc === '5812', 'business details are saved');
  const badDescriptor = await api(owner, 'PATCH', `/merchants/${id}`, { statementDescriptor: 'lowercase!' });
  check(badDescriptor.status === 400, 'a statement descriptor a card network would refuse is refused here');

  const owners = await api(owner, 'PUT', `/merchants/${id}/owners`, {
    ubos: [
      { fullName: 'Ayesha Khan', ownershipPct: 70, nationality: 'PK', isDirector: true },
      { fullName: 'Bilal Shah', ownershipPct: 30, nationality: 'AE', isDirector: false },
    ],
  });
  check(owners.status === 200 && owners.body?.data?.length === 2, 'beneficial owners are declared');

  // Documents: the OCR simulator fails a share of uploads on purpose, so re-upload until readable.
  let kyb = null;
  for (const docType of ['incorporation', 'ubo_declaration', 'director_id']) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const r = await api(owner, 'POST', `/merchants/${id}/kyb/documents`, {
        docType,
        storageKey: `kyb/${docType}-${attempt}-${Math.random().toString(36).slice(2)}.pdf`,
      });
      kyb = r.body;
      if (r.body?.documents?.some((d) => d.docType === docType && d.qualityOk)) break;
    }
  }
  check(kyb?.status === 'draft' && kyb?.checklist?.complete === true, 'the checklist completes once details, owners and documents are in', JSON.stringify(kyb?.checklist ?? {}));

  const submitted = await api(owner, 'POST', `/merchants/${id}/kyb/submit`);
  check(submitted.body?.status === 'in_review', 'verification is submitted for review', submitted.body?.status ?? `HTTP ${submitted.status}`);

  const locked = await api(owner, 'PATCH', `/merchants/${id}`, { legalName: 'Different Ltd' });
  check(locked.status === 409, 'the legal name is locked while the reviewer decides');

  // The reviewer (admin console; RBAC arrives with M13) sees the business by name.
  const queue = await api(stranger, 'GET', '/admin/kyc/queue');
  const queued = (queue.body?.data ?? []).find((c) => c.id === submitted.body?.caseId);
  check(queued?.subjectName === 'Chai and Co (Private) Limited', 'the admin KYB queue names the business, not a user id', queued?.subjectName ?? 'not in queue');

  const decided = await api(stranger, 'POST', `/admin/kyc/cases/${submitted.body?.caseId}/decision`, {
    decision: 'approve',
    reason: 'Documents match the registry',
  });
  check(decided.status < 300, 'the reviewer approves the case', `HTTP ${decided.status}`);

  const live = await waitFor(async () => {
    const r = await api(owner, 'GET', `/merchants/${id}`);
    return r.body?.liveEnabled ? r.body : null;
  }, 30_000);
  check(Boolean(live) && live.kyb.status === 'approved', 'the business goes live on approval, without anyone refreshing the case');

  const notified = await inbox(owner, /is verified/i);
  check(Boolean(notified), 'the owner is told their business is verified', notified ? `"${notified.title}"` : 'nothing in 45s');
  check(notified?.category === 'business', 'and it lands in the business category, not personal');

  // The owner's *personal* tier is untouched: the business was verified, not them.
  const me = await api(owner, 'GET', '/kyc/cases');
  const personalTier = (me.body?.data ?? []).filter((c) => c.type === 'personal').every((c) => c.targetTier !== 'business');
  check(personalTier, 'approving the business does not change the owner’s personal verification');

  // Team.
  const invite = await api(owner, 'POST', `/merchants/${id}/invites`, { handle: bilal.handle, role: 'finance' });
  check(invite.status === 201 && invite.body?.role === 'finance', 'a teammate is invited by @tag', `HTTP ${invite.status}`);
  const pushed = await inbox(bilal, new RegExp(`Join ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'));
  check(Boolean(pushed), 'the invitee is notified, before they are in the portal', pushed ? `"${pushed.title}" — ${pushed.body}` : 'nothing in 45s');

  const mine = await api(bilal, 'GET', '/merchant-invites');
  check(mine.body?.data?.some((i) => i.id === invite.body?.id), 'the invitation waits in their own inbox');
  const accepted = await api(bilal, 'POST', `/merchant-invites/${invite.body?.id}/accept`);
  check(accepted.body?.merchantId === id, 'they accept and join the team');

  const asFinance = await api(bilal, 'PATCH', `/merchants/${id}`, { brandColor: '#000000' });
  check(asFinance.status === 403 && /finance/.test(asFinance.body?.error?.message ?? ''), 'their role is enforced, and the refusal names it', asFinance.body?.error?.message ?? '');
  const theirView = await api(bilal, 'GET', `/merchants/${id}`);
  check(theirView.body?.role === 'finance' && !theirView.body?.permissions?.includes('balance:withdraw'), 'finance sees the business but may not withdraw');

  const promote = await api(owner, 'PATCH', `/merchants/${id}/members/${bilal.userId}`, { role: 'admin' });
  check(promote.status === 200, 'the owner makes them an admin');
  const members = await api(owner, 'GET', `/merchants/${id}/members`);
  check(members.body?.data?.length === 2 && members.body.data.some((m) => m.role === 'admin'), 'the team table shows both, with roles');

  const prefs = await api(bilal, 'PUT', `/merchants/${id}/notification-prefs`, { prefs: [{ key: 'kyb.updated', enabled: false }] });
  check(prefs.body?.data?.find((p) => p.key === 'kyb.updated')?.enabled === false, 'alert preferences are per person');

  const audit = await api(owner, 'GET', `/merchants/${id}/audit?limit=50`);
  const actions = (audit.body?.data ?? []).map((a) => a.action);
  check(
    ['merchant.created', 'kyb.submitted', 'kyb.approved', 'team.invited', 'team.joined', 'team.role_changed'].every((a) => actions.includes(a)),
    'the audit trail records every step',
    actions.join(', '),
  );

  const ownerLeaves = await api(owner, 'DELETE', `/merchants/${id}/members/${owner.userId}`);
  check(ownerLeaves.status === 403, 'the owner cannot leave their own business');

  return { owner, id, stranger, admin: bilal };
}

// --- P6.2 — API keys and the signed server API --------------------------------------------

/**
 * A signed call to the server API, exactly as the integration guide tells a
 * merchant to make one — written out here rather than imported from the SDK, so
 * the walk proves the documented scheme and not merely that two copies of the
 * same code agree.
 */
async function signedCall(key, method, path, body, { secret = key.secret, timestamp } = {}) {
  const ts = String(timestamp ?? Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString('hex');
  const raw = body === undefined ? '' : JSON.stringify(body);
  const full = `/api/v1${path}`;
  const bodyHash = createHash('sha256').update(raw).digest('hex');
  const mac = createHmac('sha256', secret).update(`${ts}.${nonce}.${method}.${full}.${bodyHash}`).digest('hex');
  const headers = { 'x-ff-key': key.keyId, 'x-ff-timestamp': ts, 'x-ff-nonce': nonce, 'x-ff-signature': `v1=${mac}` };
  if (raw) headers['content-type'] = 'application/json';
  const send = () => fetch(`${GW}${path}`, { method, headers, ...(raw ? { body: raw } : {}) });
  const res = await send();
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json, mode: res.headers.get('x-ff-mode'), replay: send };
}

async function apiKeys({ owner, id, stranger }) {
  console.log('\nP6.2 — API keys, HMAC signing, IP allowlists, live keys');

  const created = await api(owner, 'POST', `/merchants/${id}/api-keys`, {
    name: 'Shop backend',
    mode: 'test',
    permissions: ['checkout:write', 'payments:read', 'refunds:write'],
  });
  const key = created.body;
  check(created.status === 201 && /^ffs_test_/.test(key?.secret ?? ''), 'a test key is issued with its secret, once');
  const listed = await api(owner, 'GET', `/merchants/${id}/api-keys`);
  check(
    listed.body?.data?.length >= 1 && !JSON.stringify(listed.body).includes(key.secret),
    'listing keys never returns a secret',
    listed.body?.data?.[0]?.secretHint,
  );

  const ok = await signedCall(key, 'GET', '/merchant-api/account');
  check(ok.status === 200 && ok.body?.merchantId === id, 'a signed request through the gateway reaches the business', `HTTP ${ok.status}`);
  check(ok.mode === 'test' && ok.body?.mode === 'test', 'and the response says it ran in test mode');

  const replayed = await ok.replay();
  check(replayed.status === 401, 'the same signed request sent twice is refused the second time', `HTTP ${replayed.status}`);

  // The case that exposed signature-keyed replay protection: identical reads in
  // one second, each with its own nonce, are all legitimate.
  const burst = await Promise.all([1, 2, 3].map(() => signedCall(key, 'GET', '/merchant-api/account')));
  check(burst.every((r) => r.status === 200), 'three identical requests in the same second all succeed, each with its own nonce', burst.map((r) => r.status).join(','));

  const wrong = await signedCall(key, 'GET', '/merchant-api/account', undefined, { secret: 'ffs_test_not_the_secret' });
  check(wrong.status === 401 && wrong.body?.error?.details?.[0]?.issue === 'bad_signature', 'a wrong secret is refused, and says why');
  const stale = await signedCall(key, 'GET', '/merchant-api/account', undefined, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
  check(stale.body?.error?.details?.[0]?.issue === 'stale', 'an hour-old timestamp is refused as stale');

  const unsigned = await fetch(`${GW}/merchant-api/account`);
  check(unsigned.status === 401, 'an unsigned request is refused');
  const jwtOnly = await api(owner, 'GET', '/merchant-api/account');
  check(jwtOnly.status === 401, 'a user token is not an API key — the server API refuses it');

  // IP allowlist, judged on the address the gateway appends.
  const elsewhere = await api(owner, 'PATCH', `/merchants/${id}/api-keys/${key.id}`, { ipAllowlist: ['203.0.113.0/24'] });
  check(elsewhere.status === 200, 'the key is locked to another network');
  const blocked = await signedCall(key, 'GET', '/merchant-api/account');
  check(blocked.status === 403 && blocked.body?.error?.details?.[0]?.issue === 'ip_not_allowed', 'a request from outside the allowlist is refused', `HTTP ${blocked.status}`);
  await api(owner, 'PATCH', `/merchants/${id}/api-keys/${key.id}`, { ipAllowlist: ['127.0.0.1', '::1'] });
  const home = await signedCall(key, 'GET', '/merchant-api/account');
  check(home.status === 200, 'and allowed again from this machine');

  const badEntry = await api(owner, 'PATCH', `/merchants/${id}/api-keys/${key.id}`, { ipAllowlist: ['10.0.0.300'] });
  check(badEntry.status === 400, 'a malformed allowlist entry is refused at save time');

  // Live keys: verified business (section 1 approved it) and a step-up.
  const noStepUp = await api(owner, 'POST', `/merchants/${id}/api-keys`, { name: 'Live', mode: 'live', permissions: ['payments:read'] });
  check(noStepUp.status === 403 && noStepUp.body?.error?.code === 'step_up_required', 'a live key needs a step-up first');
  const stepped = { H: await stepUp(owner) };
  const live = await api(stepped, 'POST', `/merchants/${id}/api-keys`, { name: 'Live', mode: 'live', permissions: ['payments:read'] });
  check(live.status === 201 && /^ffk_live_/.test(live.body?.keyId ?? ''), 'with it, a live key is issued');
  const liveCall = await signedCall(live.body, 'GET', '/merchant-api/account');
  check(liveCall.mode === 'live', 'and its requests run in live mode');

  const unverifiedShop = await api(stranger, 'POST', '/merchants', { displayName: 'Not verified', country: 'PK' });
  const strangerStepped = { H: await stepUp(stranger) };
  const noKyb = await api(strangerStepped, 'POST', `/merchants/${unverifiedShop.body?.id}/api-keys`, { name: 'L', mode: 'live', permissions: ['payments:read'] });
  check(noKyb.status === 403 && noKyb.body?.error?.code === 'kyb_required', 'an unverified business cannot have a live key', noKyb.body?.error?.code);

  // Rotation with a grace period, then revocation.
  const rotated = await api(owner, 'POST', `/merchants/${id}/api-keys/${key.id}/rotate`, { graceHours: 24 });
  check(rotated.status === 200 && rotated.body?.secret && rotated.body.secret !== key.secret, 'rotation issues a new secret');
  const oldStill = await signedCall(key, 'GET', '/merchant-api/account');
  const newWorks = await signedCall(rotated.body, 'GET', '/merchant-api/account');
  check(oldStill.status === 200 && newWorks.status === 200, 'both secrets work during the grace period');
  await api(owner, 'DELETE', `/merchants/${id}/api-keys/${rotated.body.id}`);
  const revoked = await signedCall(rotated.body, 'GET', '/merchant-api/account');
  check(revoked.status === 401 && revoked.body?.error?.details?.[0]?.issue === 'revoked', 'a revoked key stops at once');

  const audit = await api(owner, 'GET', `/merchants/${id}/audit?limit=100`);
  const actions = (audit.body?.data ?? []).map((a) => a.action);
  check(['api_key.created', 'api_key.updated', 'api_key.rotated', 'api_key.revoked'].every((a) => actions.includes(a)), 'every key change is in the audit trail');
  check(!JSON.stringify(audit.body).includes(key.secret), 'and no secret is');
}

// --- P6.3 — checkout, payments, refunds, saved methods, links ---------------------------------

const FULL = ['checkout:write', 'payments:read', 'payments:write', 'refunds:write', 'customers:read', 'customers:write'];
const idemKey = (what) => `${what}-${randomBytes(8).toString('hex')}`;

/** A signed call that carries an Idempotency-Key, retried as a merchant's backend would. */
async function signedIdem(key, method, path, body, idem) {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString('hex');
  const raw = JSON.stringify(body);
  const bodyHash = createHash('sha256').update(raw).digest('hex');
  const mac = createHmac('sha256', key.secret).update(`${ts}.${nonce}.${method}./api/v1${path}.${bodyHash}`).digest('hex');
  const res = await fetch(`${GW}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-ff-key': key.keyId,
      'x-ff-timestamp': ts,
      'x-ff-nonce': nonce,
      'x-ff-signature': `v1=${mac}`,
      'idempotency-key': idem,
    },
    body: raw,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function activityOf(user, kind, id) {
  return waitFor(async () => {
    const { body } = await api(user, 'GET', '/activity?limit=50');
    return (body?.data ?? []).find((a) => a.kind === kind && (!id || a.id === id)) ?? null;
  }, 30_000);
}

async function acquiring({ owner, id, stranger }) {
  console.log('\nP6.3 — hosted checkout, wallet and card payments, refunds, saved methods, links');

  const testKey = (await api(owner, 'POST', `/merchants/${id}/api-keys`, { name: 'Checkout (test)', mode: 'test', permissions: FULL })).body;
  const stepped = { H: await stepUp(owner) };
  const liveKey = (await api(stepped, 'POST', `/merchants/${id}/api-keys`, { name: 'Checkout (live)', mode: 'live', permissions: FULL })).body;
  check(Boolean(testKey?.secret && liveKey?.secret), 'test and live keys with the acquiring permissions are issued');

  // --- Test mode: the whole loop, no money --------------------------------------------------
  const ts = await signedCall(testKey, 'POST', '/merchant-api/checkout/sessions', {
    lineItems: [
      { name: 'Masala chai', quantity: 2, unitAmount: '3.50' },
      { name: 'Samosa', quantity: 3, unitAmount: '1.25' },
    ],
    orderReference: 'TEST-1',
    successUrl: 'https://shop.example/thanks',
  });
  check(ts.status === 201 && ts.body?.amount === '10.75' && ts.body?.mode === 'test', 'a test session is created from line items, totalled by the server', `HTTP ${ts.status} ${ts.body?.amount}`);
  check(/\/checkout\/[0-9a-f-]{36}$/.test(ts.body?.url ?? ''), 'and answers with the hosted-checkout url', ts.body?.url);
  const page = await api(null, 'GET', `/checkout/sessions/${ts.body?.id}`);
  check(page.status === 200 && page.body?.merchant?.name && page.body?.amount === '10.75', 'the hosted page shows the business and the amount without sign-in');
  check(!JSON.stringify(page.body).includes('TEST-1') || page.body?.orderReference === 'TEST-1', 'only what the page is meant to show');

  const challenged = await api(null, 'POST', `/checkout/sessions/${ts.body?.id}/test-pay`, { method: 'card', outcome: 'three_ds' });
  check(challenged.body?.nextAction?.demoCode === '424242', 'a test card can be made to ask for 3-D Secure, with the printed sandbox code');
  const wrongCode = await api(null, 'POST', `/checkout/sessions/${ts.body?.id}/test-confirm`, { code: '000000' });
  check(wrongCode.status === 400, 'a wrong test code is refused');
  const confirmed = await api(null, 'POST', `/checkout/sessions/${ts.body?.id}/test-confirm`, { code: '424242' });
  check(confirmed.body?.payment?.status === 'succeeded' && confirmed.body?.session?.successUrl?.includes('session_id='), 'the right code pays it, and the page is told where to send the customer');
  const testPayments = await signedCall(testKey, 'GET', '/merchant-api/payments?status=succeeded');
  const tp = testPayments.body?.data?.[0];
  check(tp?.fee === '0.61' && tp?.reserve === '1.08' && tp?.net === '9.06', 'the test payment is priced like a live card payment (2.9% + 0.30, 10% reserve)', `${tp?.fee}/${tp?.reserve}/${tp?.net}`);
  const events = await signedCall(testKey, 'GET', `/merchant-api/events?objectId=${ts.body?.id}`);
  check(events.body?.data?.some((e) => e.type === 'checkout.session.completed'), 'the event log has checkout.session.completed for it');

  // --- Live: a FinFusion customer pays with their wallet (S21) -------------------------------
  const customer = await freshUser({ prefix: 'mcust', tag: uniqueTag('mcust'), minUsd: 200 });
  const live1 = await signedCall(liveKey, 'POST', '/merchant-api/checkout/sessions', { amount: '40.00', asset: 'USD', orderReference: 'ORD-LIVE-1', description: 'Tea for the office' });
  check(live1.status === 201 && live1.body?.mode === 'live', 'a live session is created');
  const anonPay = await api(null, 'POST', `/checkout/sessions/${live1.body?.id}/pay`, { method: 'wallet' });
  check(anonPay.status === 401, 'paying a live checkout needs the customer’s sign-in');
  const paid = await api(customer, 'POST', `/checkout/sessions/${live1.body?.id}/pay`, { method: 'wallet' });
  check(
    paid.status === 200 && paid.body?.payment?.status === 'succeeded',
    'the customer pays by wallet — the first purchase at a verified shop needs no new-recipient step-up',
    `HTTP ${paid.status} ${paid.body?.error?.code ?? ''}`,
  );
  const portalPay = await api(owner, 'GET', `/merchants/${id}/payments?mode=live`);
  const lp = portalPay.body?.data?.find((p) => p.sessionId === live1.body?.id);
  check(lp?.fee === '0.60' && lp?.reserve === '4.00' && lp?.net === '35.40', 'the portal shows the wallet price: 1.5% fee, 10% reserve, the rest pending', `${lp?.fee}/${lp?.reserve}/${lp?.net}`);
  const feed = await activityOf(customer, 'merchant_payment', lp?.id);
  check(feed?.counterparty && feed?.direction === 'out' && feed?.amount === '40.00', 'the customer’s activity lists the purchase, named after the shop', feed?.counterparty);
  const ownerNote = await inbox(owner, /40\.00 USD received/);
  check(Boolean(ownerNote), 'the owner is told a payment was received', ownerNote?.title);

  // --- Refund, idempotently (S25) ------------------------------------------------------------
  const rk = idemKey('refund');
  const refund = await signedIdem(liveKey, 'POST', '/merchant-api/refunds', { paymentId: lp?.id, amount: '15.00', reason: 'Two cups short' }, rk);
  check(refund.status === 201 && refund.body?.status === 'succeeded' && refund.body?.feeReturned === '0.23', 'a partial refund returns the fee in proportion', `HTTP ${refund.status} ${refund.body?.feeReturned ?? refund.body?.error?.message}`);
  const again = await signedIdem(liveKey, 'POST', '/merchant-api/refunds', { paymentId: lp?.id, amount: '15.00', reason: 'Two cups short' }, rk);
  check(again.body?.id === refund.body?.id, 'retrying with the same Idempotency-Key answers the same refund — no second refund');
  const clash = await signedIdem(liveKey, 'POST', '/merchant-api/refunds', { paymentId: lp?.id, amount: '1.00' }, rk);
  check(clash.status === 409, 'the same key with a different body is refused');
  const over = await signedIdem(liveKey, 'POST', '/merchant-api/refunds', { paymentId: lp?.id, amount: '30.00' }, idemKey('refund'));
  check(over.status === 400 && over.body?.error?.details?.[0]?.issue === 'exceeds_refundable', 'refunding more than is left is refused, with what is left');
  const back = await activityOf(customer, 'merchant_refund', refund.body?.id);
  check(back?.direction === 'in' && back?.amount === '15.00', 'the refund arrives in the customer’s activity');
  const custNote = await inbox(customer, /refunded you 15\.00 USD/);
  check(Boolean(custNote), 'and the customer is told', custNote?.title);
  const order = await signedCall(liveKey, 'GET', `/merchant-api/orders?reference=ORD-LIVE-1`);
  const orderId = order.body?.data?.[0]?.id;
  const orderView = await signedCall(liveKey, 'GET', `/merchant-api/orders/${orderId}`);
  check(orderView.body?.refunds?.length === 1 && orderView.body?.payment?.refunded === '15.00', 'the order shows the payment and its refund');

  // --- Card with 3-D Secure (S17 + S22), and the card purchase in the activity feed -----------
  const card = await api(customer, 'POST', '/cards', { type: 'virtual', asset: 'USD', label: 'Checkout' });
  check(card.status === 201, 'the customer has a FinFusion card');
  const live2 = await signedCall(liveKey, 'POST', '/merchant-api/checkout/sessions', { amount: '60.00', asset: 'USD' });
  const cardPay = await api(customer, 'POST', `/checkout/sessions/${live2.body?.id}/pay`, { method: 'card', cardId: card.body?.id });
  check(cardPay.body?.payment?.status === 'requires_action' && cardPay.body?.nextAction?.challengeId, 'a 60.00 card payment asks for 3-D Secure');
  const verified = await api(customer, 'POST', '/3ds/verify', { challengeId: cardPay.body?.nextAction?.challengeId, code: cardPay.body?.nextAction?.demoCode });
  check(verified.status === 200, 'the cardholder answers the challenge on the card’s own route');
  const finished = await api(customer, 'POST', `/checkout/sessions/${live2.body?.id}/confirm`, {});
  check(finished.body?.payment?.status === 'succeeded' && finished.body?.payment?.card?.last4 === card.body?.last4, 'and the checkout finishes: captured and posted', finished.body?.payment?.status);
  const cardLine = await activityOf(customer, 'card');
  check(cardLine?.category === 'capture' && /•••• \d{4}/.test(cardLine?.note ?? ''), 'the card purchase is in the activity feed — the P5.11 gap, closed', cardLine?.note);

  // --- Saved card, charged later without the customer (MIT) -----------------------------------
  const live3 = await signedCall(liveKey, 'POST', '/merchant-api/checkout/sessions', { amount: '5.00', asset: 'USD', savePaymentMethod: true });
  const saving = await api(customer, 'POST', `/checkout/sessions/${live3.body?.id}/pay`, { method: 'card', cardId: card.body?.id });
  check(saving.body?.payment?.status === 'succeeded', 'a checkout that saves the card for later succeeds');
  const mine = await api(customer, 'GET', '/checkout/mandates');
  const mandate = mine.body?.data?.find((m) => m.merchant?.id === id);
  check(mandate?.status === 'active' && mandate?.card?.last4 === card.body?.last4, 'the customer can see which business may charge them, and with what');
  const mit = await signedIdem(liveKey, 'POST', '/merchant-api/payments/charge', { mandateId: mandate?.id, amount: '55.00', description: 'Monthly tea box' }, idemKey('charge'));
  check(mit.body?.status === 'succeeded' && mit.body?.initiatedBy === 'merchant', 'the merchant charges it later, with no 3-D Secure even above the floor', `${mit.status} ${mit.body?.status ?? mit.body?.error?.message}`);
  const chargedNote = await inbox(customer, /charged you 55\.00 USD/);
  check(Boolean(chargedNote), 'and the customer is told — they were not there to see it', chargedNote?.title);
  const revoked = await api(customer, 'POST', `/checkout/mandates/${mandate?.id}/revoke`, {});
  check(revoked.body?.status === 'revoked', 'the customer stops it in one step');
  const after = await signedIdem(liveKey, 'POST', '/merchant-api/payments/charge', { mandateId: mandate?.id, amount: '1.00' }, idemKey('charge'));
  check(after.status === 409 && after.body?.error?.details?.[0]?.issue === 'mandate_revoked', 'after which the merchant cannot charge it');

  // --- Links, static QR, and who may see what --------------------------------------------------
  const qr = await api(owner, 'POST', `/merchants/${id}/links?mode=test`, { kind: 'static_qr', title: 'Counter 1', minAmount: '1.00', maxAmount: '200.00' });
  check(qr.status === 201 && /\/checkout\/l\/[A-Za-z0-9]{10}$/.test(qr.body?.url ?? ''), 'a static QR code gets a public link', qr.body?.url);
  const qrPage = await api(null, 'GET', `/checkout/links/${qr.body?.slug}`);
  check(qrPage.body?.available === true && qrPage.body?.minAmount === '1.00', 'the code’s page shows the business and the allowed range');
  const opened = await api(null, 'POST', `/checkout/links/${qr.body?.slug}/sessions`, { amount: '12.50' });
  check(opened.status === 201 && opened.body?.source === 'pos' && opened.body?.amount === '12.50', 'scanning it opens an in-store checkout for the typed amount');
  const tooMuch = await api(null, 'POST', `/checkout/links/${qr.body?.slug}/sessions`, { amount: '500.00' });
  check(tooMuch.status === 400, 'an amount outside the range is refused');

  const peek = await api(stranger, 'GET', `/merchants/${id}/payments?mode=live`);
  check(peek.status === 404, 'a stranger cannot see the business’s payments');
  const custPeek = await api(customer, 'GET', `/merchants/${id}/orders?mode=live`);
  check(custPeek.status === 404, 'nor can a customer of it');
}

// --- P6.4 — webhooks ----------------------------------------------------------------------------

/**
 * A merchant's server, as far as webhooks are concerned: it records every
 * delivery and answers each path the way the walk tells it to. It runs on this
 * machine, which the sandbox allows (`MERCHANT_WEBHOOKS_ALLOW_LOCAL`).
 */
async function startReceiver() {
  const { createServer } = await import('node:http');
  const r = { hits: [], answer: () => 200 };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const hit = { path: req.url, headers: req.headers, body: raw };
      r.hits.push(hit);
      const status = r.answer(hit);
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(status < 300 ? 'received' : 'try later');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  r.base = `http://127.0.0.1:${server.address().port}`;
  r.close = () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)));
  r.on = (path) => r.hits.filter((h) => h.path === path);
  return r;
}

/** What the signing spec tells a merchant to run, written out rather than imported. */
function verifySignature(secret, hit, toleranceSeconds = 300) {
  const ts = hit.headers['x-ff-timestamp'];
  const header = hit.headers['x-ff-signature'] ?? '';
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSeconds) return false;
  const expected = createHmac('sha256', secret).update(`${ts}.${hit.body}`).digest('hex');
  return header.split(',').some((p) => p.trim() === `v1=${expected}`);
}

async function testPayment(key, amount) {
  const s = await signedCall(key, 'POST', '/merchant-api/checkout/sessions', { amount });
  const paid = await api(null, 'POST', `/checkout/sessions/${s.body?.id}/test-pay`, { method: 'wallet', outcome: 'succeed' });
  return { sessionId: s.body?.id, paymentId: paid.body?.payment?.id, ok: paid.status < 300 };
}

async function webhooks({ owner, id, stranger }) {
  console.log('\nP6.4 — webhooks: signed, retried, dead-lettered, redriven');
  const rx = await startReceiver();
  try {
    const key = (await api(owner, 'POST', `/merchants/${id}/api-keys`, { name: 'Webhooks walk', mode: 'test', permissions: FULL })).body;
    const types = await api(owner, 'GET', `/merchants/${id}/webhook-event-types`);
    check(
      types.status === 200 && types.body?.data?.some((t) => t.type === 'payment.succeeded') && types.body?.policy?.maxAttempts === 8,
      'the portal lists the event types and the retry policy',
      `${types.body?.data?.length} types, ${types.body?.policy?.maxAttempts} attempts`,
    );

    // Started first: the dead-letter path takes the whole retry schedule (about two
    // minutes on the sandbox clock), so it runs while everything else is checked.
    rx.answer = (h) => (h.path === '/down' ? 503 : h.path === '/flaky' && rx.on('/flaky').length <= 2 ? 500 : 200);
    // It listens for refunds only, so the one refund below is all it ever gets.
    const down = (await api(owner, 'POST', `/merchants/${id}/webhooks`, { url: `${rx.base}/down`, events: ['refund.succeeded'], mode: 'test' })).body;
    const toRefund = await testPayment(key, '3.00');
    const doomed = await signedIdem(key, 'POST', '/merchant-api/refunds', { paymentId: toRefund.paymentId, reason: 'webhook walk' }, idemKey('refund'));

    const created = await api(owner, 'POST', `/merchants/${id}/webhooks`, {
      url: `${rx.base}/ok`,
      events: ['payment.succeeded', 'checkout.session.completed'],
      mode: 'test',
      description: 'Order fulfilment',
    });
    const ok = created.body;
    check(created.status === 201 && /^whsec_[A-Za-z0-9]{32}$/.test(ok?.secret ?? ''), 'an endpoint is added, and its signing secret answered', ok?.secretHint);
    const listed = await api(owner, 'GET', `/merchants/${id}/webhooks?mode=test`);
    check(!JSON.stringify(listed.body).includes(ok?.secret), 'the list shows a hint of the secret, never the secret');
    const insecure = await api(owner, 'POST', `/merchants/${id}/webhooks`, { url: `${rx.base}/live`, events: ['*'], mode: 'live' });
    check(insecure.status === 400 || insecure.status === 403, 'a live endpoint must be https (and needs a step-up)', `HTTP ${insecure.status}`);
    const peek = await api(stranger, 'GET', `/merchants/${id}/webhooks`);
    check(peek.status === 404, 'a stranger cannot see the business’s webhooks');

    const ping = await api(owner, 'POST', `/merchants/${id}/webhooks/${ok?.id}/test`, {});
    const pingHit = rx.on('/ok').find((h) => JSON.parse(h.body).type === 'webhook.test');
    check(ping.body?.status === 'succeeded' && ping.body?.attemptLog?.[0]?.statusCode === 200, 'a test ping is sent at once and its answer shown', `${ping.body?.lastLatencyMs} ms`);
    check(Boolean(pingHit) && verifySignature(ok.secret, pingHit), 'and its signature verifies with the documented scheme');

    // --- A real payment, delivered ---------------------------------------------------------------
    const paid = await testPayment(key, '12.50');
    check(paid.ok, 'a test-mode payment goes through');
    const hit = await waitFor(() => rx.on('/ok').find((h) => JSON.parse(h.body).type === 'payment.succeeded'), 20_000, 250);
    check(Boolean(hit), 'its payment.succeeded webhook arrives', hit ? `${hit.headers['x-ff-event-type']} in under 20 s` : 'nothing in 20 s');
    const body = hit ? JSON.parse(hit.body) : null;
    check(body?.data?.id === paid.paymentId && body?.data?.amount === '12.50' && body?.mode === 'test', 'carrying the payment, in test mode');
    check(Boolean(hit) && verifySignature(ok.secret, hit), 'signed with the endpoint’s secret over the timestamp and the raw body');
    check(
      hit?.headers['x-ff-signature']?.startsWith(`t=${hit?.headers['x-ff-timestamp']}, v1=`) &&
        body?.created === Math.floor(Date.parse(body?.createdAt) / 1000),
      'in doc 12 §7’s form: `X-FF-Signature: t=<ts>, v1=<hmac>`, and the body says when as `created` (unix seconds)',
      hit?.headers['x-ff-signature']?.slice(0, 16),
    );
    check(Boolean(hit) && !verifySignature(ok.secret, { ...hit, body: hit.body.replace('12.50', '125.0') }), 'and a tampered body fails the same check');
    check(hit?.headers['x-ff-event-id'] === body?.id && hit?.headers['user-agent']?.startsWith('FinFusion-Webhooks/'), 'the event id is in a header, to de-duplicate on');
    const sessionHit = await waitFor(() => rx.on('/ok').find((h) => JSON.parse(h.body).type === 'checkout.session.completed'), 10_000, 250);
    check(JSON.parse(sessionHit?.body ?? '{}')?.objectId === paid.sessionId, 'checkout.session.completed arrives too — both subscribed types, nothing else');

    const polled = await signedCall(key, 'GET', `/merchant-api/events?type=payment.succeeded&objectId=${paid.paymentId}`);
    check(JSON.stringify(polled.body?.data?.[0]) === hit?.body, 'the same event polled from GET /events is byte-for-byte the webhook body');
    const log = await api(owner, 'GET', `/merchants/${id}/events?mode=test&type=payment.succeeded&objectId=${paid.paymentId}`);
    check(log.body?.data?.[0]?.deliveries?.succeeded >= 1, 'the event log shows it delivered', JSON.stringify(log.body?.data?.[0]?.deliveries));

    // --- Retried until it works -----------------------------------------------------------------
    const flaky = (await api(owner, 'POST', `/merchants/${id}/webhooks`, { url: `${rx.base}/flaky`, events: ['payment.succeeded'], mode: 'test' })).body;
    await testPayment(key, '4.00');
    const third = await waitFor(() => rx.on('/flaky').filter((h) => JSON.parse(h.body).type === 'payment.succeeded').length >= 3, 30_000, 250);
    const flakyHits = rx.on('/flaky').filter((h) => JSON.parse(h.body).type === 'payment.succeeded');
    check(Boolean(third), 'an endpoint answering 500 is retried', `${flakyHits.length} attempts`);
    check(
      flakyHits.map((h) => h.headers['x-ff-delivery-attempt']).join(',') === '1,2,3' && new Set(flakyHits.map((h) => h.headers['x-ff-event-id'])).size === 1,
      'each retry is the same event, numbered',
    );
    const flakyLog = await waitFor(async () => {
      const r = await api(owner, 'GET', `/merchants/${id}/webhooks/${flaky?.id}/deliveries?eventType=payment.succeeded`);
      return r.body?.data?.[0]?.status === 'succeeded' ? r.body.data[0] : null;
    }, 10_000, 250);
    const detail = flakyLog ? await api(owner, 'GET', `/merchants/${id}/webhook-deliveries/${flakyLog.id}`) : null;
    check(
      detail?.body?.attemptLog?.map((a) => a.statusCode).join(',') === '500,500,200',
      'the delivery log keeps every attempt',
      detail?.body?.attemptLog?.map((a) => a.statusCode).join(','),
    );

    // --- Rotation, then switching off -------------------------------------------------------------
    const rotated = await api(owner, 'POST', `/merchants/${id}/webhooks/${ok?.id}/rotate-secret`, { graceHours: 24 });
    check(rotated.status === 200 && rotated.body?.secret && rotated.body.secret !== ok?.secret, 'the signing secret rotates');
    await api(owner, 'POST', `/merchants/${id}/webhooks/${ok?.id}/test`, {});
    const afterRotate = rx.on('/ok').at(-1);
    check(
      afterRotate && verifySignature(rotated.body.secret, afterRotate) && verifySignature(ok.secret, afterRotate),
      'during the grace period a delivery verifies with either secret',
    );
    const off = await api(owner, 'PATCH', `/merchants/${id}/webhooks/${ok?.id}`, { enabled: false });
    check(off.body?.status === 'disabled', 'an endpoint can be switched off');
    const offPing = await api(owner, 'POST', `/merchants/${id}/webhooks/${ok?.id}/test`, {});
    check(offPing.status === 409, 'and is not sent to while it is');

    // --- Dead-lettered, the team told, redriven once fixed --------------------------------------------
    const dead = await waitFor(async () => {
      const r = await api(owner, 'GET', `/merchants/${id}/webhooks/${down?.id}/deliveries`);
      return r.body?.data?.find((d) => d.status === 'dead') ?? null;
    }, 180_000, 2_000);
    check(dead?.attempts === 8 && dead?.lastStatusCode === 503, 'an endpoint that never answers is dead-lettered after eight attempts', dead ? `${dead.attempts} attempts, ${dead.lastError}` : 'not dead in 3 min');
    check(doomed.body?.status === 'succeeded', 'and the refund it was about stands — a webhook never decides whether money moved', doomed.body?.status);
    const told = await inbox(owner, /webhook could not be delivered/);
    check(Boolean(told) && told.body.includes('/down'), 'the owner is told which endpoint gave up, and what to do', told?.title);
    const health = await api(owner, 'GET', `/merchants/${id}/webhooks/${down?.id}`);
    check(health.body?.health === 'failing', 'the endpoint shows as failing');

    rx.answer = () => 200;
    const redrive = await api(owner, 'POST', `/merchants/${id}/webhooks/${down?.id}/redrive`, {});
    check(redrive.body?.queued === 1, 'once fixed, a redrive queues the dead event again', `${redrive.body?.queued} queued`);
    const recovered = await waitFor(async () => {
      const r = await api(owner, 'GET', `/merchants/${id}/webhooks/${down?.id}/deliveries`);
      return r.body?.data?.find((d) => d.kind === 'replay' && d.status === 'succeeded') ?? null;
    }, 20_000, 500);
    check(recovered?.replayOf === dead?.id, 'and it is delivered, as a replay of the dead one');
    check((await api(owner, 'GET', `/merchants/${id}/webhooks/${down?.id}`)).body?.health === 'healthy', 'the endpoint is healthy again');

    const audit = await api(owner, 'GET', `/merchants/${id}/audit?limit=100`);
    const actions = (audit.body?.data ?? []).map((a) => a.action);
    check(
      ['webhook.endpoint_created', 'webhook.secret_rotated', 'webhook.endpoint_updated', 'webhook.redrive'].every((a) => actions.includes(a)),
      'every webhook change is in the audit trail',
    );
    check(!JSON.stringify(audit.body).includes(ok?.secret ?? 'x') && !JSON.stringify(audit.body).includes(rotated.body?.secret ?? 'x'), 'and no signing secret is');
  } finally {
    await rx.close();
  }
}

// --- P6.5 — invoicing -------------------------------------------------------------------------

/** MailHog's API: what was emailed to an address. Port 8025 is where the infra profile puts it. */
async function mailTo(address) {
  return waitFor(async () => {
    const res = await fetch(`http://localhost:8025/api/v2/search?kind=to&query=${encodeURIComponent(address)}`).catch(() => null);
    if (!res?.ok) return null;
    const body = await res.json();
    return body?.items?.[0] ?? null;
  }, 45_000, 1_000);
}

async function rawGet(path, user) {
  const res = await fetch(`${GW}${path}`, { headers: user?.H ?? {} });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, type: res.headers.get('content-type'), body: buf };
}

async function invoicing({ owner, id, stranger }) {
  console.log('\nP6.5 — invoicing: tax, sending, partial payments, reminders, PDF, templates');
  const key = (await api(owner, 'POST', `/merchants/${id}/api-keys`, {
    name: 'Invoicing walk',
    mode: 'test',
    permissions: ['invoices:read', 'invoices:write', 'payments:read'],
  })).body;

  // --- From the merchant's own system, in test mode -------------------------------------------
  const created = await signedIdem(key, 'POST', '/merchant-api/invoices', {
    customer: { email: `inv-${randomBytes(4).toString('hex')}@example.com`, name: 'Ayesha Khan' },
    items: [
      { description: 'Brand identity — logo, palette, type', unitAmount: '400.00', taxRate: '16' },
      { description: 'Design hours', quantity: '2.5', unitAmount: '40.00', taxRate: '16' },
    ],
    taxLabel: 'GST',
    allowPartial: true,
    notes: 'Thank you for your business.',
    send: true,
  }, idemKey('invoice'));
  const inv = created.body;
  check(
    created.status === 201 && inv?.status === 'open' && /^INV-\d{4}$/.test(inv?.number ?? '') && inv?.total === '580.00' && inv?.tax === '80.00',
    'an invoice is raised and sent from the server API: per-line GST, numbered',
    `${inv?.number} ${inv?.subtotal} + ${inv?.tax} = ${inv?.total}`,
  );
  check(inv?.items?.[1]?.quantity === '2.5' && inv?.items?.[1]?.subtotal === '100.00', 'a fractional quantity is priced exactly');
  const token = inv?.url?.split('/invoice/')[1];

  const page = await api(null, 'GET', `/checkout/invoices/${token}`);
  check(page.status === 200 && page.body?.payable === true && page.body?.amountDue === '580.00' && page.body?.merchant?.name, 'the customer opens the link without signing in and sees what is owed');
  check(!JSON.stringify(page.body).includes(id), 'and nothing internal — not the business id');
  const pdf = await rawGet(`/checkout/invoices/${token}/pdf`);
  check(pdf.status === 200 && pdf.type === 'application/pdf' && pdf.body.subarray(0, 8).toString('latin1') === '%PDF-1.4', 'the invoice PDF renders', `${pdf.body.length} bytes`);
  check(pdf.body.toString('latin1').includes(`(${inv?.number})`), 'with the invoice number on it');

  const tooMuch = await api(null, 'POST', `/checkout/invoices/${token}/pay`, { amount: '600.00' });
  check(tooMuch.status === 400 && tooMuch.body?.error?.details?.[0]?.issue === 'more_than_due', 'paying more than is owed is refused');
  const part = await api(null, 'POST', `/checkout/invoices/${token}/pay`, { amount: '200.00' });
  const partPaid = await api(null, 'POST', `/checkout/sessions/${part.body?.id}/test-pay`, { method: 'wallet', outcome: 'succeed' });
  check(part.status === 201 && partPaid.status < 300, 'part of it is paid through an ordinary checkout');
  const mid = await signedCall(key, 'GET', `/merchant-api/invoices/${inv?.id}`);
  check(mid.body?.status === 'partially_paid' && mid.body?.amountDue === '380.00', 'the invoice shows the part payment and what is still owed', `${mid.body?.status} ${mid.body?.amountDue}`);
  const rest = await api(null, 'POST', `/checkout/invoices/${token}/pay`, {});
  await api(null, 'POST', `/checkout/sessions/${rest.body?.id}/test-pay`, { method: 'wallet', outcome: 'succeed' });
  const done = await api(owner, 'GET', `/merchants/${id}/invoices/${inv?.id}?mode=test`);
  check(done.body?.status === 'paid' && done.body?.payments?.length === 2 && done.body?.amountDue === '0.00', 'the rest is paid and the invoice closes, with both payments listed');
  check(
    ['created', 'sent', 'viewed', 'partially_paid', 'paid'].every((t) => done.body?.timeline?.some((e) => e.type === t)),
    'its timeline tells the story — created, sent, viewed, part-paid, paid',
  );
  const events = await api(owner, 'GET', `/merchants/${id}/events?mode=test&objectId=${inv?.id}`);
  const types = (events.body?.data ?? []).map((e) => e.type);
  check(['invoice.sent', 'invoice.payment_succeeded', 'invoice.paid'].every((t) => types.includes(t)), 'webhook events record each step', types.join(', '));
  const again = await api(null, 'POST', `/checkout/invoices/${token}/pay`, {});
  check(again.status === 409 && again.body?.error?.details?.[0]?.issue === 'already_paid', 'a paid invoice cannot be paid again');

  // --- Templates, a manual payment, a void, a reminder (portal, test mode) ---------------------
  const tpl = await api(owner, 'POST', `/merchants/${id}/invoice-templates`, {
    name: `Retainer ${randomBytes(3).toString('hex')}`,
    items: [{ description: 'Monthly retainer', unitAmount: '300.00', taxRate: '16' }],
    dueInDays: 7,
    notes: 'Paid monthly in advance.',
  });
  check(tpl.status === 201 && tpl.body?.items?.length === 1, 'an invoice template is saved');
  const fromTpl = await api(owner, 'POST', `/merchants/${id}/invoices?mode=test`, { templateId: tpl.body?.id, customer: { email: 'retainer@example.com' } });
  check(fromTpl.body?.total === '348.00' && fromTpl.body?.notes === 'Paid monthly in advance.' && fromTpl.body?.status === 'draft', 'a draft made from it carries its lines and notes');
  const sent = await api(owner, 'POST', `/merchants/${id}/invoices/${fromTpl.body?.id}/send?mode=test`, {});
  const cash = await api(owner, 'POST', `/merchants/${id}/invoices/${fromTpl.body?.id}/payments?mode=test`, { amount: '48.00', method: 'cash', reference: 'Till 3' });
  check(sent.body?.status === 'open' && cash.status === 201 && cash.body?.status === 'partially_paid', 'cash received at the counter is recorded against it');
  const noVoid = await api(owner, 'POST', `/merchants/${id}/invoices/${fromTpl.body?.id}/void?mode=test`, { reason: 'test' });
  check(noVoid.status === 409 && noVoid.body?.error?.details?.[0]?.issue === 'has_payments', 'an invoice with money paid against it cannot be voided');
  const remind = await api(owner, 'POST', `/merchants/${id}/invoices/${fromTpl.body?.id}/remind?mode=test`, {});
  const remindAgain = await api(owner, 'POST', `/merchants/${id}/invoices/${fromTpl.body?.id}/remind?mode=test`, {});
  check(remind.status === 200 && remindAgain.status === 429, 'a reminder goes out, and a second within ten minutes is held back');

  const doomed = await api(owner, 'POST', `/merchants/${id}/invoices?mode=test`, { customer: { email: 'void@example.com' }, items: [{ description: 'Mistake', unitAmount: '10.00' }], send: true });
  const voided = await api(owner, 'POST', `/merchants/${id}/invoices/${doomed.body?.id}/void?mode=test`, { reason: 'Issued twice' });
  const voidPage = await api(null, 'GET', `/checkout/invoices/${doomed.body?.url?.split('/invoice/')[1]}`);
  check(voided.body?.status === 'void' && voidPage.body?.payable === false, 'a voided invoice can no longer be paid from its link');
  const summary = await api(owner, 'GET', `/merchants/${id}/invoices-summary?mode=test`);
  check(Number(summary.body?.data?.[0]?.outstanding?.count) >= 1, 'the list header totals what is outstanding', JSON.stringify(summary.body?.data?.[0]?.outstanding));
  const peek = await api(stranger, 'GET', `/merchants/${id}/invoices?mode=test`);
  check(peek.status === 404, 'a stranger cannot see the business’s invoices');

  // --- Live: an email to a customer with no account, in-app to one with an account ---------------
  const address = `bill-${randomBytes(5).toString('hex')}@example.com`;
  const emailInv = await api(owner, 'POST', `/merchants/${id}/invoices?mode=live`, { customer: { email: address, name: 'Bilal' }, items: [{ description: 'Catering deposit', unitAmount: '75.00' }], send: true });
  check(emailInv.body?.status === 'open', 'a live invoice is sent to a customer known only by email');
  const mailhog = await fetch('http://localhost:8025/api/v2/messages?limit=1').then((r) => r.ok).catch(() => false);
  check(mailhog, 'MailHog is catching email on :8025', mailhog ? '' : 'not running — start it: docker compose up -d mailhog (scripts/start-all.ps1 does)');
  const mail = mailhog ? await mailTo(address) : null;
  const subject = mail?.Content?.Headers?.Subject?.[0] ?? '';
  const body = mail?.Content?.Body ?? '';
  check(Boolean(mail) && subject.includes(emailInv.body?.number ?? '?'), 'it arrives by email', subject);
  check(body.replace(/=\r?\n/g, '').includes(emailInv.body?.url ?? '?'), 'with the link to view and pay it');

  const payer = await freshUser({ prefix: 'minvc', tag: uniqueTag('minvc'), minUsd: 200 });
  const appInv = await api(owner, 'POST', `/merchants/${id}/invoices?mode=live`, { customer: { tag: payer.handle }, items: [{ description: 'Event photography', unitAmount: '120.00', taxRate: '5' }], send: true });
  check(appInv.body?.customer?.finfusionAccount === true && appInv.body?.total === '126.00', 'a live invoice to a FinFusion customer by @tag');
  const told = await inbox(payer, /sent you invoice/);
  check(Boolean(told) && told.body.includes('126.00'), 'they are told in the app', told?.title);
  const open = await api(payer, 'POST', `/checkout/invoices/${appInv.body?.url?.split('/invoice/')[1]}/pay`, {});
  const paid = await api(payer, 'POST', `/checkout/sessions/${open.body?.id}/pay`, { method: 'wallet' });
  check(paid.body?.payment?.status === 'succeeded', 'they pay it from their wallet', `HTTP ${paid.status} ${paid.body?.error?.code ?? ''}`);
  const closed = await api(owner, 'GET', `/merchants/${id}/invoices/${appInv.body?.id}?mode=live`);
  check(closed.body?.status === 'paid', 'the live invoice closes');
  const ownerNote = await inbox(owner, new RegExp(`invoice ${appInv.body?.number} is paid`));
  check(Boolean(ownerNote), 'the owner is told it is paid', ownerNote?.title);
  const feed = await activityOf(payer, 'merchant_payment');
  check(feed?.amount === '126.00', 'and it is in the customer’s activity like any purchase');
}

// --- P6.6 — subscriptions ---------------------------------------------------------------------

/** A subscription as the business sees it, polled until `ok` holds (the billing job runs every few seconds). */
async function subUntil(owner, id, mode, subId, ok, ms = 150_000) {
  let last = null;
  const got = await waitFor(async () => {
    const r = await api(owner, 'GET', `/merchants/${id}/subscriptions/${subId}?mode=${mode}`);
    last = r.body;
    return ok(r.body) ? r.body : null;
  }, ms, 2_000);
  return got ?? last;
}

async function subscriptions({ owner, id, stranger }) {
  console.log('\nP6.6 — subscriptions: plans, trials, renewals, proration, dunning, the customer’s side');
  const key = (await api(owner, 'POST', `/merchants/${id}/api-keys`, {
    name: 'Subscriptions walk',
    mode: 'test',
    permissions: ['subscriptions:read', 'subscriptions:write', 'payments:read'],
  })).body;

  // --- Test mode, from the merchant's own system -------------------------------------------------
  const plan = await signedIdem(key, 'POST', '/merchant-api/plans', { name: 'Pro', amount: '9.99', interval: 'month', description: 'Everything in Pro' }, idemKey('plan'));
  check(plan.status === 201 && plan.body?.amount === '9.99' && plan.body?.interval === 'month' && plan.body?.proration === 'prorate', 'a plan is created from the server API', `HTTP ${plan.status}`);
  const created = await signedIdem(key, 'POST', '/merchant-api/subscriptions', {
    planId: plan.body?.id,
    quantity: 2,
    customer: { email: `sub-${randomBytes(4).toString('hex')}@example.com`, name: 'Sana' },
  }, idemKey('subscription'));
  const sub = created.body;
  check(created.status === 201 && sub?.status === 'incomplete' && sub?.amount === '19.98' && /\/subscribe\/[A-Za-z0-9]{24}$/.test(sub?.url ?? ''), 'a subscription waits for its customer, with a link, priced at plan × quantity', `${sub?.status} ${sub?.amount}`);
  const token = sub?.url?.split('/subscribe/')[1];
  const page = await api(null, 'GET', `/checkout/subscriptions/${token}`);
  check(page.status === 200 && page.body?.action === 'subscribe' && page.body?.plan?.name === 'Pro' && !JSON.stringify(page.body).includes(id), 'the customer opens the offer without signing in — and sees nothing internal');
  const opened = await api(null, 'POST', `/checkout/subscriptions/${token}/checkout`, {});
  const session = await api(null, 'GET', `/checkout/sessions/${opened.body?.id}`);
  check(opened.status === 201 && session.body?.amount === '19.98' && session.body?.savePaymentMethod === true, 'subscribing opens an ordinary checkout that keeps the method for renewals');
  await api(null, 'POST', `/checkout/sessions/${opened.body?.id}/test-pay`, { method: 'card', outcome: 'succeed' });
  const active = await signedCall(key, 'GET', `/merchant-api/subscriptions/${sub?.id}`);
  check(active.body?.status === 'active' && active.body?.cyclesPaid === 1 && active.body?.paymentMethod?.card?.last4 === '4242', 'paying it starts the subscription on the saved card', `${active.body?.status} ${active.body?.paymentMethod?.card?.last4}`);
  check(active.body?.upcoming?.amount === '19.98' && active.body?.upcoming?.at === active.body?.currentPeriodEnd, 'and says when the next charge is, and how much');

  const declined = await api(owner, 'POST', `/merchants/${id}/subscriptions/${sub?.id}/test-advance?mode=test`, { outcome: 'decline' });
  check(declined.body?.status === 'past_due' && declined.body?.dunning?.attempts === 1 && declined.body?.dunning?.nextRetryAt, 'a declined renewal goes past due, with the next retry scheduled', declined.body?.dunning?.nextRetryAt);
  const dunning = await api(owner, 'GET', `/merchants/${id}/subscriptions-dunning?mode=test`);
  check(dunning.body?.data?.some((s) => s.id === sub?.id) && Array.isArray(dunning.body?.schedule?.retryDays), 'the dunning screen lists it, with the schedule');
  const recovered = await api(owner, 'POST', `/merchants/${id}/subscriptions/${sub?.id}/test-advance?mode=test`, { outcome: 'succeed' });
  check(recovered.body?.status === 'active' && recovered.body?.timeline?.some((e) => e.type === 'recovered'), 'the retry succeeds and the subscription recovers');

  const business = await api(owner, 'POST', `/merchants/${id}/plans?mode=test`, { name: 'Business', amount: '29.99', interval: 'month' });
  const upgraded = await api(owner, 'POST', `/merchants/${id}/subscriptions/${sub?.id}/change?mode=test`, { planId: business.body?.id });
  const proration = upgraded.body?.cycles?.find((c) => c.kind === 'proration');
  check(upgraded.body?.plan?.id === business.body?.id && proration?.status === 'paid' && Number(proration?.amountDue) > 0, 'an upgrade mid-period is prorated: the difference is charged now, and the plan switches', `charged ${proration?.amountDue}`);
  const noPrice = await api(owner, 'PATCH', `/merchants/${id}/plans/${business.body?.id}?mode=test`, { amount: '39.99' });
  check(noPrice.status === 409 && noPrice.body?.error?.details?.[0]?.issue === 'plan_in_use', 'a plan with subscribers keeps its price');

  const atEnd = await signedCall(key, 'POST', `/merchant-api/subscriptions/${sub?.id}/cancel`, { atPeriodEnd: true });
  check(atEnd.body?.cancelAtPeriodEnd === true && atEnd.body?.upcoming === null, 'cancelled at the end of the period: nothing more will be charged');
  const resumed = await signedCall(key, 'POST', `/merchant-api/subscriptions/${sub?.id}/resume`, {});
  check(resumed.body?.cancelAtPeriodEnd === false, 'and resumed before it ends');
  const ended = await signedCall(key, 'POST', `/merchant-api/subscriptions/${sub?.id}/cancel`, {});
  check(ended.body?.status === 'canceled' && ended.body?.endedReason === 'merchant', 'cancelled now, it ends');
  const types = ((await api(owner, 'GET', `/merchants/${id}/events?mode=test&objectId=${sub?.id}`)).body?.data ?? []).map((e) => e.type);
  check(
    ['subscription.created', 'subscription.activated', 'subscription.charged', 'subscription.payment_failed', 'subscription.canceled'].every((t) => types.includes(t)),
    'every step is in the event log, for webhooks',
    [...new Set(types)].join(', '),
  );
  const settings = await api(owner, 'PUT', `/merchants/${id}/subscription-settings`, { retryDays: [1, 2] });
  check(settings.body?.retryDays?.join(',') === '1,2' && settings.body?.finalAction === 'cancel', 'the business sets its own retry schedule');
  const badSettings = await api(owner, 'PUT', `/merchants/${id}/subscription-settings`, { retryDays: [3, 1] });
  check(badSettings.status === 400, 'a schedule that goes backwards is refused');
  const peek = await api(stranger, 'GET', `/merchants/${id}/subscriptions?mode=test`);
  check(peek.status === 404, 'a stranger cannot see the business’s subscriptions');

  // --- Live: a one-day trial on the wallet, and one on a card that fails and recovers --------------
  // A sandbox day is a minute (MERCHANT_SANDBOX_DAY_SECONDS), so a daily plan with a one-day
  // trial is charged about a minute after it starts, and a retry comes a minute after a failure.
  const daily = await api(owner, 'POST', `/merchants/${id}/plans?mode=live`, { name: 'Daily brew', amount: '2.00', interval: 'day', trialDays: 1 });
  check(daily.status === 201 && daily.body?.trialDays === 1, 'a live daily plan with a one-day trial');
  const customer = await freshUser({ prefix: 'msub', tag: uniqueTag('msub'), minUsd: 50 });
  const walletSub = (await api(owner, 'POST', `/merchants/${id}/subscriptions?mode=live`, { planId: daily.body?.id, customer: { tag: customer.handle } })).body;
  const cardSub = (await api(owner, 'POST', `/merchants/${id}/subscriptions?mode=live`, { planId: daily.body?.id, customer: { tag: customer.handle } })).body;
  const wToken = walletSub?.url?.split('/subscribe/')[1];
  const cToken = cardSub?.url?.split('/subscribe/')[1];
  check((await api(null, 'GET', `/checkout/subscriptions/${wToken}`)).body?.action === 'start_trial', 'the customer is offered the free trial');
  const anon = await api(null, 'POST', `/checkout/subscriptions/${wToken}/start-trial`, { method: 'wallet' });
  check(anon.status === 401, 'starting a live trial needs the customer’s sign-in');
  const noStep = await api(customer, 'POST', `/checkout/subscriptions/${wToken}/start-trial`, { method: 'wallet' });
  check(noStep.status === 403 && noStep.body?.error?.code === 'step_up_required', 'and a step-up: it lets the business charge them later');
  const stepped = { H: await stepUp(customer) };
  const trial = await api(stepped, 'POST', `/checkout/subscriptions/${wToken}/start-trial`, { method: 'wallet' });
  check(trial.body?.status === 'trialing' && trial.body?.upcoming?.amount === '2.00', 'the trial starts: nothing charged today, 2.00 when it ends', `HTTP ${trial.status} ${trial.body?.error?.message ?? ''}`);

  const card = await api(customer, 'POST', '/cards', { type: 'virtual', asset: 'USD', label: 'Subscriptions' });
  const cardTrial = await api(stepped, 'POST', `/checkout/subscriptions/${cToken}/start-trial`, { method: 'card', cardId: card.body?.id });
  check(cardTrial.body?.status === 'trialing', 'a second trial keeps a FinFusion card on file — checked on the network, not charged', `HTTP ${cardTrial.status} ${cardTrial.body?.error?.message ?? ''}`);
  const frozen = await api(customer, 'POST', `/cards/${card.body?.id}/freeze`, {});
  check(frozen.status < 300, 'the customer freezes that card before the trial ends');

  const notice = await inbox(customer, /trial with .* ends on/);
  check(Boolean(notice) && notice.body?.includes('2.00'), 'they are told the trial is ending, and what will be charged', notice?.title);

  const charged = await subUntil(owner, id, 'live', walletSub?.id, (s) => s?.status === 'active' && s?.cyclesPaid >= 1);
  check(charged?.status === 'active' && charged?.cyclesPaid >= 1, 'when the trial ends the wallet is charged and the subscription is active', charged?.status);
  const chargedNote = await inbox(customer, /charged you 2\.00 USD/);
  check(Boolean(chargedNote) && /Daily brew/.test(chargedNote?.body ?? ''), 'the customer is told, naming the plan', chargedNote?.body);
  const feed = await activityOf(customer, 'merchant_payment');
  check(feed?.amount === '2.00', 'and it is in their activity like any purchase');

  const pastDue = await subUntil(owner, id, 'live', cardSub?.id, (s) => s?.status === 'past_due');
  check(pastDue?.status === 'past_due' && pastDue?.dunning?.lastFailure?.code === 'card_frozen', 'the frozen card is declined at renewal: past due, retried on schedule', pastDue?.dunning?.lastFailure?.code);
  // Unfrozen straight away, before the retry a minute later comes round.
  await api(customer, 'POST', `/cards/${card.body?.id}/unfreeze`, {});
  const failNote = await inbox(customer, /payment to .* failed/);
  check(Boolean(failNote), 'the customer is told the payment failed and when it will be tried again', failNote?.title);
  const ownerNote = await inbox(owner, /payment failed/);
  check(Boolean(ownerNote), 'and so is the business', ownerNote?.title);
  const back = await subUntil(owner, id, 'live', cardSub?.id, (s) => s?.status === 'active');
  check(back?.status === 'active' && back?.timeline?.some((e) => e.type === 'recovered'), 'unfrozen, the next retry goes through and the subscription recovers', back?.status);

  // --- The customer's own view -----------------------------------------------------------------
  const mine = await api(customer, 'GET', '/checkout/my-subscriptions');
  check(mine.body?.data?.filter((s) => s.merchant?.id === id).length === 2, 'the customer sees both subscriptions, named after the business');
  const theirs = await api(stranger, 'GET', `/checkout/my-subscriptions/${walletSub?.id}`);
  check(theirs.status === 404, 'nobody else can');
  const cancelled = await api(customer, 'POST', `/checkout/my-subscriptions/${walletSub?.id}/cancel`, { reason: 'Walk is over' });
  check(cancelled.body?.cancelAtPeriodEnd === true && cancelled.body?.cancelRequestedBy === 'customer', 'they cancel it themselves — it runs to the end of what they paid for');
  await api(customer, 'POST', `/checkout/my-subscriptions/${cardSub?.id}/cancel`, {});
  const summary = await api(owner, 'GET', `/merchants/${id}/subscriptions-summary?mode=live`);
  check(summary.body?.data?.some((d) => d.asset === 'USD' && Number(d.mrr) > 0), 'the business sees its monthly recurring revenue', JSON.stringify(summary.body?.data?.[0] ?? {}));
}

// --- P6.7 — settlement, the balance, withdrawals, statements --------------------------------------

/** "12.34" → 1234 minor units, exactly (two-decimal currencies). */
const cents = (v) => {
  const [w, f = ''] = String(v ?? '0').split('.');
  return BigInt(w) * 100n + BigInt((f + '00').slice(0, 2)) * (w.startsWith('-') ? -1n : 1n);
};

async function settlement({ owner, id, stranger, admin }) {
  console.log('\nP6.7 — settlement (T+2 on the sandbox clock), reserve, balance, withdrawal, statements');

  // --- The schedule: the walk's live payments settle on their own ---------------------------------
  // Every live payment above was made minutes ago; a sandbox day is a minute, so T+2 has come for
  // the earliest of them and the settlement job — not this walk — settles them.
  let runs = null;
  const settled = await waitFor(async () => {
    runs = (await api(owner, 'GET', `/merchants/${id}/settlements?mode=live`)).body;
    return runs?.data?.find((s) => s.status === 'completed' && s.paymentCount > 0) ?? null;
  }, 240_000, 3_000);
  check(Boolean(settled), 'the job settles the walk’s live payments two sandbox days after they were made', settled ? `${settled.paymentCount} payments, net ${settled.net} ${settled.asset}` : JSON.stringify(runs?.data?.[0] ?? {}));
  if (!settled) return;
  check(settled.trigger === 'schedule' && settled.daySeconds > 0 && settled.accelerated === true, 'a scheduled run, stamped with the sandbox day it ran under', `${settled.daySeconds}s days`);
  const sum1 = cents(settled.gross) - cents(settled.fees) - cents(settled.reserveHeld) - cents(settled.adjustments);
  const sum2 = cents(settled.settled) - cents(settled.recovered.total) + cents(settled.reserveReleased);
  check(sum1 === cents(settled.settled) && sum2 === cents(settled.net), 'its figures add up: gross − fees − reserve − adjustments = settled; settled − recovered + released = net');

  const detail = (await api(owner, 'GET', `/merchants/${id}/settlements/${settled.id}?mode=live`)).body;
  const lineSum = (detail?.payments?.data ?? []).reduce((s, l) => s + cents(l.settled), 0n);
  check(detail?.payments?.total === settled.paymentCount && lineSum === cents(settled.settled), 'the run lists each payment it settled, and they sum to it', `${detail?.payments?.data?.length} lines`);
  const pay1 = (await api(owner, 'GET', `/merchants/${id}/payments/${detail?.payments?.data?.[0]?.paymentId}?mode=live`)).body;
  check(pay1?.settlementId === settled.id && pay1?.settledAt, 'and each payment points back at the run that settled it');
  const csvRes = await fetch(`${GW}/merchants/${id}/settlements/${settled.id}/export?mode=live`, { headers: owner.H });
  const csv = await csvRes.text();
  check(csvRes.headers.get('content-type')?.startsWith('text/csv') && csv.includes('line,id,date') && csv.includes(`\r\ntotal,${settled.id}`), 'the run exports as CSV, every line and the total');

  const ownerNote = await inbox(owner, /is now available/);
  check(Boolean(ownerNote), 'the owner is told money is now available', ownerNote?.title);

  // --- The balance, reconciled against the ledger -----------------------------------------------------
  const bal = await waitFor(async () => {
    const b = (await api(owner, 'GET', `/merchants/${id}/balance?mode=live`)).body;
    const usd = b?.balances?.find((x) => x.asset === 'USD');
    return usd?.reconciliation?.status === 'ok' ? { b, usd } : null;
  }, 60_000, 2_000);
  const usd = bal?.usd;
  check(usd?.source === 'ledger' && cents(usd?.available) > 0n, 'the live balance comes from the ledger, with money available', `${usd?.available} available, ${usd?.pending} pending, ${usd?.reserve} reserved`);
  check(usd?.reconciliation?.status === 'ok', 'pending and reserve in the ledger equal what the payments say is left (ADR-014 §5)', JSON.stringify(usd?.reconciliation ?? {}));
  check(usd?.withdrawable === usd?.available && cents(usd?.reserve) > 0n, 'all of it is withdrawable; the 10% reserve is held apart');
  check(Array.isArray(usd?.settling) && bal?.b?.accelerated === true && bal?.b?.nextRunAt, 'the balance says what settles next, and when the next run starts');

  // Live keys are issued under step-up, like every other live credential.
  const stepped = { H: await stepUp(owner) };
  const key = (await api(stepped, 'POST', `/merchants/${id}/api-keys`, { name: 'Books', mode: 'live', permissions: ['settlements:read'] })).body;
  const viaApi = key?.secret ? await signedCall(key, 'GET', '/merchant-api/settlements') : { status: 0 };
  check(viaApi.status === 200 && viaApi.body?.data?.some((s) => s.id === settled.id), 'the business’s own books read the same runs from the server API (settlements:read)');
  const apiBal = key?.secret ? await signedCall(key, 'GET', '/merchant-api/balance') : { status: 0 };
  check(apiBal.body?.balances?.[0]?.available === usd?.available, 'and the same balance');
  const noPerm = (await api(stepped, 'POST', `/merchants/${id}/api-keys`, { name: 'No books', mode: 'live', permissions: ['payments:read'] })).body;
  const refused = noPerm?.secret ? await signedCall(noPerm, 'GET', '/merchant-api/settlements') : { status: 0 };
  check(refused.status === 403, 'a key without the permission is refused');

  // --- Withdraw to the owner's wallet (S29) ------------------------------------------------------------------
  const noStep = await api(owner, 'POST', `/merchants/${id}/withdrawals`, { asset: 'USD', amount: '1.00' });
  check(noStep.status === 403 && noStep.body?.error?.code === 'step_up_required', 'withdrawing needs a step-up');
  const asAdmin = await api({ H: await stepUp(admin) }, 'POST', `/merchants/${id}/withdrawals`, { asset: 'USD', amount: '1.00' });
  check(asAdmin.status === 403 && /withdraw/.test(asAdmin.body?.error?.message ?? ''), 'an admin cannot withdraw — only the owner, to their own wallet', asAdmin.body?.error?.message);
  const noKey = await api(stepped, 'POST', `/merchants/${id}/withdrawals`, { asset: 'USD', amount: '1.00' });
  check(
    noKey.status === 400 && noKey.body?.error?.details?.some((d) => d.field === 'idempotency-key'),
    'a withdrawal without an Idempotency-Key is refused (doc 12 §2 — it moves money)',
    `HTTP ${noKey.status} ${noKey.body?.error?.message ?? ''}`,
  );
  const tooMuch = await api(stepped, 'POST', `/merchants/${id}/withdrawals`, { asset: 'USD', amount: '999999.00' }, { 'idempotency-key': idemKey('withdraw-too-much') });
  check(tooMuch.status === 422 && tooMuch.body?.error?.details?.[0]?.issue === 'exceeds_withdrawable', 'more than is withdrawable is refused, saying how much is', tooMuch.body?.error?.message);
  const wk = idemKey('withdraw');
  const withdrawRes = await fetch(`${GW}/merchants/${id}/withdrawals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': wk, ...stepped.H },
    body: JSON.stringify({ asset: 'USD', amount: '1.00' }),
  });
  const w = await withdrawRes.json().catch(() => null);
  check(withdrawRes.status === 201 && w?.status === 'succeeded' && w?.destination === 'owner_wallet', 'the owner withdraws 1.00 to their wallet', `HTTP ${withdrawRes.status} ${w?.status ?? w?.error?.message}`);
  const replay = await fetch(`${GW}/merchants/${id}/withdrawals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': wk, ...stepped.H },
    body: JSON.stringify({ asset: 'USD', amount: '1.00' }),
  }).then((r) => r.json());
  check(replay?.id === w?.id, 'a retry with the same Idempotency-Key is the same withdrawal, not a second one');
  const after = (await api(owner, 'GET', `/merchants/${id}/balance?mode=live`)).body?.balances?.find((x) => x.asset === 'USD');
  check(cents(after?.available) === cents(usd?.available) - 100n, 'the available balance went down by exactly 1.00', `${usd?.available} → ${after?.available}`);
  const line = await activityOf(owner, 'merchant_withdrawal', w?.id);
  check(line?.direction === 'in' && line?.amount === '1.00' && line?.counterparty, 'it arrives in the owner’s own activity, from the business', line?.counterparty);
  const wNote = await inbox(owner, /1\.00 USD is in your wallet/);
  check(Boolean(wNote), 'and the owner is told', wNote?.title);
  const list = (await api(owner, 'GET', `/merchants/${id}/withdrawals`)).body;
  check(list?.data?.[0]?.id === w?.id, 'the withdrawal is listed');
  const audit = ((await api(owner, 'GET', `/merchants/${id}/audit?limit=100`)).body?.data ?? []).map((a) => a.action);
  check(audit.includes('withdrawal.requested') && audit.includes('withdrawal.succeeded'), 'and recorded in the audit trail');

  // --- Test mode: settle on demand, no money ----------------------------------------------------------------
  const testRun = await api(owner, 'POST', `/merchants/${id}/settlements/test-run?mode=test`, { includeReserve: true });
  check(testRun.status === 200 && testRun.body?.data?.length >= 1 && testRun.body.data.every((s) => s.mode === 'test' && s.trigger === 'test' && s.entryId === null), 'a test-mode run settles the sandbox’s payments at once and posts nothing', `${testRun.body?.data?.length} runs`);
  const liveRun = await api(owner, 'POST', `/merchants/${id}/settlements/test-run?mode=live`, {});
  check(liveRun.status === 400 && liveRun.body?.error?.details?.[0]?.issue === 'test_mode_only', 'live money is never settled on demand');
  const sandbox = (await api(owner, 'GET', `/merchants/${id}/balance?mode=test`)).body?.balances?.find((x) => x.asset === 'USD');
  check(sandbox?.source === 'sandbox' && cents(sandbox?.available) > 0n && sandbox?.withdrawable === '0.00', 'the sandbox balance follows its own books, and nothing in it can be withdrawn', sandbox?.available);

  // --- Statements --------------------------------------------------------------------------------------------
  const st = (await api(owner, 'GET', `/merchants/${id}/statements?mode=live`)).body;
  const c = st?.currencies?.find((x) => x.asset === 'USD');
  check(c && cents(c.sales.gross) > 0n && cents(c.fees.net) === cents(c.fees.charged) - cents(c.fees.returned), 'the fee statement adds up sales, fees charged and fees returned', `${c?.sales?.gross} sold, ${c?.fees?.net} in fees`);
  check(c?.sales?.byMethod?.map((b) => b.rate).join(' | ') === '1.5% | 2.9% + 0.30' && cents(c?.withdrawals?.amount) >= 100n, 'by method at the published rates, with settlements and the withdrawal');
  check(c?.vat?.invoiced?.invoices >= 1 && c?.vat?.platformFees?.taxItemised === '0.00' && st?.business?.name, 'with the VAT-ready figures: tax the business invoiced, and FinFusion’s fees', `${c?.vat?.invoiced?.tax} invoiced tax`);
  const pdfRes = await fetch(`${GW}/merchants/${id}/statements/export?mode=live&format=pdf`, { headers: owner.H });
  const pdf = Buffer.from(await pdfRes.arrayBuffer());
  check(pdfRes.headers.get('content-type') === 'application/pdf' && pdf.subarray(0, 5).toString() === '%PDF-', 'the statement downloads as a PDF', `${pdf.length} bytes`);
  const stCsv = await fetch(`${GW}/merchants/${id}/statements/export?mode=live`, { headers: owner.H }).then((r) => r.text());
  check(stCsv.includes('fees,net,USD'), 'and as CSV');

  const peek = await api(stranger, 'GET', `/merchants/${id}/balance?mode=live`);
  check(peek.status === 404, 'a stranger cannot see the business’s balance');
}

// --- P6.8 — disputes ---------------------------------------------------------------------------------

/** A minimal, valid PDF — the shape a delivery note arrives in. */
const EVIDENCE_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
);

async function upload(user, path, bytes, filename, type, description) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type }), filename);
  if (description) form.append('description', description);
  const res = await fetch(`${GW}${path}`, { method: 'POST', headers: { ...(user?.H ?? {}) }, body: form });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Pays a live checkout by card, answering 3-D Secure if the amount asks for it. */
async function payByCard(customer, sessionId, cardId) {
  let paid = await api(customer, 'POST', `/checkout/sessions/${sessionId}/pay`, { method: 'card', cardId });
  if (paid.body?.payment?.status === 'requires_action') {
    await api(customer, 'POST', '/3ds/verify', { challengeId: paid.body.nextAction?.challengeId, code: paid.body.nextAction?.demoCode });
    paid = await api(customer, 'POST', `/checkout/sessions/${sessionId}/confirm`, {});
  }
  return paid.body?.payment;
}

async function disputesWalk({ owner, id, stranger }) {
  console.log('\nP6.8 — disputes: a customer’s, evidence both ways, review, the loss; a card chargeback won and reversed');

  const stepped = { H: await stepUp(owner) };
  const key = (await api(stepped, 'POST', `/merchants/${id}/api-keys`, {
    name: 'Disputes walk',
    mode: 'live',
    permissions: ['checkout:write', 'payments:read', 'refunds:write', 'disputes:read'],
  })).body;
  check(Boolean(key?.secret), 'a live key that may read disputes is issued');

  // --- A wallet customer disputes a purchase --------------------------------------------------------
  const customer = await freshUser({ prefix: 'mdisp', tag: uniqueTag('mdisp'), minUsd: 200 });
  const s = await signedCall(key, 'POST', '/merchant-api/checkout/sessions', { amount: '50.00', asset: 'USD', description: 'Desk lamp' });
  const paid = await api(customer, 'POST', `/checkout/sessions/${s.body?.id}/pay`, { method: 'wallet' });
  check(paid.body?.payment?.status === 'succeeded', 'the customer pays 50.00 by wallet');
  const paymentId = paid.body?.payment?.id;
  const walletBefore = await usdBalance(customer);

  const mine = (await api(customer, 'GET', '/checkout/my-payments')).body;
  const row = mine?.data?.find((p) => p.id === paymentId);
  check(row?.disputable === '50.00' && row?.dispute === null && row?.merchant?.id === id, 'the customer sees the payment, and that all 50.00 of it can be disputed', `${row?.disputable}`);
  // P6.11: the transaction detail screen asks about one payment, not the whole list.
  const one = await api(customer, 'GET', `/checkout/my-payments/${paymentId}`);
  check(one.status === 200 && JSON.stringify(one.body) === JSON.stringify(row), 'one payment reads exactly as its row in the list (what the transaction detail asks)');
  const notTheirs = await api(stranger, 'GET', `/checkout/my-payments/${paymentId}`);
  check(notTheirs.status === 404, 'and nobody else can read it', `HTTP ${notTheirs.status}`);

  const bad = await api(customer, 'POST', `/checkout/my-payments/${paymentId}/disputes`, { reasonCode: 'because', reason: 'x' });
  check(bad.status === 400, 'a dispute needs one of the listed reasons and an explanation');
  const opened = await api(customer, 'POST', `/checkout/my-payments/${paymentId}/disputes`, {
    reasonCode: 'not_received',
    reason: 'The lamp never arrived; the tracking stopped a week ago.',
  });
  const disputeId = opened.body?.id;
  check(opened.status === 201 && opened.body?.state === 'open' && opened.body?.actions?.includes('withdraw'), 'the customer opens a dispute', `HTTP ${opened.status} ${opened.body?.error?.message ?? ''}`);
  check(opened.body && !('money' in opened.body), 'and is not shown the business’s money plumbing');
  const again = await api(customer, 'POST', `/checkout/my-payments/${paymentId}/disputes`, { reasonCode: 'other', reason: 'A second time.' });
  check(again.status === 409, 'a payment can be in one dispute at a time');
  const nowDisputed = (await api(customer, 'GET', `/checkout/my-payments/${paymentId}`)).body;
  check(nowDisputed?.dispute?.id === disputeId && nowDisputed?.disputable === '0.00', 'the payment now points at its dispute, with nothing more to dispute', `${nowDisputed?.dispute?.state} · ${nowDisputed?.disputable}`);

  // --- The business: frozen money, the alert, the thread ---------------------------------------------
  const detail = (await api(owner, 'GET', `/merchants/${id}/disputes/${disputeId}?mode=live`)).body;
  check(detail?.money?.frozen === '49.25' && detail?.money?.feeBack === '0.75' && detail?.money?.state === 'frozen', 'the business sees 49.25 frozen — the 50.00 less its 0.75 fee', `${detail?.money?.frozen} frozen, ${detail?.money?.state}`);
  check(detail?.actions?.join(',') === 'respond,upload,submit,accept' && detail?.evidenceDueAt, 'with what it can do, and the evidence deadline');
  const bal = (await api(owner, 'GET', `/merchants/${id}/balance?mode=live`)).body?.balances?.find((b) => b.asset === 'USD');
  check(cents(bal?.disputed) >= 4925n, 'the balance shows the money as disputed', `${bal?.disputed} disputed`);
  const alert = await inbox(owner, /customer disputed 50\.00 USD/);
  check(Boolean(alert), 'the owner is told, with the deadline', alert?.body);

  const refundTry = await signedIdem(key, 'POST', '/merchant-api/refunds', { paymentId }, idemKey('refund'));
  check(refundTry.status === 409 && refundTry.body?.error?.details?.[0]?.issue === 'payment_disputed', 'the payment cannot be refunded while it is disputed');

  const reply = await api(owner, 'POST', `/merchants/${id}/disputes/${disputeId}/messages?mode=live`, { message: 'Dispatched on the 2nd; the courier’s note is attached.' });
  check(reply.status === 201 && reply.body?.state === 'evidence', 'the business’s first reply moves the dispute to evidence');
  const up = await upload(owner, `/merchants/${id}/disputes/${disputeId}/files?mode=live`, EVIDENCE_PDF, 'courier-note.pdf', 'application/pdf', 'Courier dispatch note');
  const fileItem = up.body?.thread?.find((i) => i.kind === 'file');
  check(up.status === 201 && fileItem?.file?.name === 'courier-note.pdf', 'evidence uploads as a file in the thread', `HTTP ${up.status} ${up.body?.error?.message ?? ''}`);
  const fake = await upload(owner, `/merchants/${id}/disputes/${disputeId}/files?mode=live`, Buffer.from('<script>alert(1)</script>'), 'x.pdf', 'application/pdf');
  check(fake.status === 400 && fake.body?.error?.details?.[0]?.issue === 'unsupported_type', 'a file that is not what it claims is refused');

  const custNote = await inbox(customer, /replied to your dispute/);
  check(Boolean(custNote), 'the customer is told the business replied', custNote?.title);
  const custView = (await api(customer, 'GET', `/checkout/my-disputes/${disputeId}`)).body;
  check(custView?.thread?.some((i) => i.kind === 'file') && custView?.state === 'evidence', 'and sees the reply and the file');
  const dl = await fetch(`${GW}/checkout/my-disputes/${disputeId}/files/${fileItem?.id}`, { headers: customer.H });
  const dlBytes = Buffer.from(await dl.arrayBuffer());
  check(
    dl.status === 200 && dlBytes.equals(EVIDENCE_PDF) && /^attachment;/.test(dl.headers.get('content-disposition') ?? '') && dl.headers.get('x-content-type-options') === 'nosniff',
    'the customer downloads the file exactly as uploaded — as an attachment, never rendered',
  );
  await api(customer, 'POST', `/checkout/my-disputes/${disputeId}/messages`, { message: 'There is no delivery signature, only a dispatch note.' });

  check((await api(stranger, 'GET', `/merchants/${id}/disputes/${disputeId}?mode=live`)).status === 404, 'a stranger cannot see the business’s dispute');
  check((await api(stranger, 'GET', `/checkout/my-disputes/${disputeId}`)).status === 404, 'nor the customer’s');

  const submitted = await api(owner, 'POST', `/merchants/${id}/disputes/${disputeId}/submit?mode=live`, {});
  check(submitted.body?.state === 'review' && submitted.body?.actions?.join(',') === 'accept', 'the business submits; only accepting is left to it');
  const late = await api(owner, 'POST', `/merchants/${id}/disputes/${disputeId}/messages?mode=live`, { message: 'One more thing' });
  check(late.status === 409, 'and it cannot add more after submitting');
  const reviewing = await inbox(customer, /being reviewed/);
  check(Boolean(reviewing), 'the customer is told FinFusion is reviewing it', reviewing?.title);

  // --- The reviewer decides ----------------------------------------------------------------------------
  const selfReview = await api(owner, 'POST', `/admin/disputes/${disputeId}/decide`, { outcome: 'won' });
  check(selfReview.status === 403 && selfReview.body?.error?.details?.[0]?.issue === 'party_to_dispute', 'the business cannot decide its own dispute');
  const custReview = await api(customer, 'POST', `/admin/disputes/${disputeId}/decide`, { outcome: 'lost' });
  check(custReview.status === 403, 'nor can the customer');
  const reviewer = await freshUser({ prefix: 'mrev', tag: uniqueTag('mrev') });
  const queue = (await api(reviewer, 'GET', '/admin/disputes')).body;
  check(queue?.data?.some((d) => d.id === disputeId && d.merchant?.id === id), 'the reviewer finds it in the queue, with the business named');
  const both = (await api(reviewer, 'GET', `/admin/disputes/${disputeId}`)).body;
  check(both?.thread?.filter((i) => i.kind === 'message').length >= 3 && both?.money?.frozen === '49.25', 'and sees both sides of the thread, and the money');
  const decided = await api(reviewer, 'POST', `/admin/disputes/${disputeId}/decide`, { outcome: 'lost', note: 'A dispatch note is not proof of delivery.' });
  check(decided.body?.state === 'lost' && decided.body?.decisionNote, 'the reviewer decides for the customer, with a reason', decided.body?.state ?? decided.body?.error?.message);

  const done = await waitFor(async () => {
    const d = (await api(owner, 'GET', `/merchants/${id}/disputes/${disputeId}?mode=live`)).body;
    return d?.money?.state === 'done' ? d : null;
  }, 60_000, 2_000);
  check(done?.money?.repaid === '50.00' && done?.money?.disputeFee === '15.00' && done?.money?.entries?.loss, 'the customer is repaid 50.00 and the 15.00 dispute fee is charged', `repaid ${done?.money?.repaid}, fee ${done?.money?.disputeFee} (${done?.money?.disputeFeePaid} paid)`);
  const back = await waitFor(async () => ((await usdBalance(customer)) === walletBefore + 5000n ? true : null), 30_000);
  check(Boolean(back), 'the 50.00 is back in the customer’s wallet');
  const line = await activityOf(customer, 'merchant_refund', disputeId);
  check(line?.direction === 'in' && line?.amount === '50.00', 'and in their activity', line?.counterparty);
  const won = await inbox(customer, /decided for you/);
  check(Boolean(won), 'the customer is told it was decided for them', won?.title);
  const lost = await inbox(owner, /decided for the customer/);
  check(Boolean(lost), 'the business is told, with the fee', lost?.body);
  const payment = (await api(owner, 'GET', `/merchants/${id}/payments/${paymentId}?mode=live`)).body;
  check(payment?.disputed === '50.00' && payment?.refundable === '0.00', 'the payment shows what the dispute returned, and nothing left to refund');

  // --- The server API and the event log --------------------------------------------------------------
  const viaApi = await signedCall(key, 'GET', '/merchant-api/disputes?state=lost');
  check(viaApi.body?.data?.some((d) => d.id === disputeId), 'the business’s server reads the dispute (disputes:read)');
  const events = (await api(owner, 'GET', `/merchants/${id}/events?mode=live&objectId=${disputeId}`)).body;
  const types = (events?.data ?? []).map((e) => e.type);
  check(['dispute.opened', 'dispute.updated', 'dispute.resolved'].every((t) => types.includes(t)), 'the event log has dispute.opened, .updated and .resolved for its webhooks', types.join(', '));

  // --- A card chargeback from the cardholder's bank, which the business wins (S30) ---------------------
  const holder = await freshUser({ prefix: 'mcb', tag: uniqueTag('mcb'), minUsd: 200 });
  const card = (await api(holder, 'POST', '/cards', { type: 'virtual', asset: 'USD', label: 'Disputes walk' })).body;
  const cs = await signedCall(key, 'POST', '/merchant-api/checkout/sessions', { amount: '20.00', asset: 'USD', description: 'Phone case' });
  const cardPayment = await payByCard(holder, cs.body?.id, card?.id);
  check(cardPayment?.status === 'succeeded', 'a cardholder pays 20.00 by card');
  const holderBefore = await usdBalance(holder);
  const detailCard = (await api(holder, 'GET', `/cards/${card?.id}`)).body;
  const purchase = detailCard?.transactions?.find((t) => t.amount === '20.00' && t.status === 'captured');
  const tx = (await api(holder, 'GET', `/cards/${card?.id}/transactions/${purchase?.id}`)).body;
  const captureId = tx?.captures?.[0]?.id;
  // The card network's money routes take an Idempotency-Key (P5.10), so a retried chargeback is one chargeback.
  const cbRes = await fetch(`${GW}/card-network/chargeback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': idemKey('chargeback'), ...holder.H },
    body: JSON.stringify({ captureId, reasonCode: '13.1', reason: 'Merchandise not received' }),
  });
  const cb = { status: cbRes.status, body: await cbRes.json().catch(() => null) };
  check(cb.status === 200 && cb.body?.chargebackId, 'the cardholder disputes it at their bank: a chargeback', `HTTP ${cb.status} ${cb.body?.error?.message ?? ''}`);

  const cbDispute = await waitFor(async () => {
    const list = (await api(owner, 'GET', `/merchants/${id}/disputes?mode=live&active=true`)).body;
    return list?.data?.find((d) => d.chargebackId === cb.body?.chargebackId) ?? null;
  }, 45_000, 2_000);
  check(cbDispute?.source === 'chargeback' && cbDispute?.money?.state === 'frozen' && cbDispute?.paymentId === cardPayment?.id, 'the chargeback opens a dispute at the business, the money frozen', `${cbDispute?.money?.frozen} frozen`);
  const cbAlert = await inbox(owner, /20\.00 USD was charged back/);
  check(Boolean(cbAlert), 'the owner is told it was charged back', cbAlert?.title);
  check((await usdBalance(holder)) === holderBefore + 2000n, 'the cardholder already has the 20.00 back, from their bank');
  const cbAsHolder = (await api(holder, 'GET', `/checkout/my-disputes/${cbDispute?.id}`)).body;
  check(cbAsHolder?.source === 'chargeback' && !cbAsHolder?.actions?.includes('withdraw'), 'the cardholder can follow it, but withdraws it at their bank, not here');

  await api(owner, 'POST', `/merchants/${id}/disputes/${cbDispute?.id}/messages?mode=live`, { message: 'Delivered and signed for — signature attached.' });
  await upload(owner, `/merchants/${id}/disputes/${cbDispute?.id}/files?mode=live`, EVIDENCE_PDF, 'signed-pod.pdf', 'application/pdf', 'Signed proof of delivery');
  await api(owner, 'POST', `/merchants/${id}/disputes/${cbDispute?.id}/submit?mode=live`, {});
  const cbWon = await api(reviewer, 'POST', `/admin/disputes/${cbDispute?.id}/decide`, { outcome: 'won', note: 'Signed proof of delivery.' });
  check(cbWon.body?.state === 'won', 'the reviewer decides for the business');
  const cbDone = await waitFor(async () => {
    const d = (await api(owner, 'GET', `/merchants/${id}/disputes/${cbDispute?.id}?mode=live`)).body;
    return d?.money?.state === 'done' ? d : null;
  }, 60_000, 2_000);
  check(cbDone?.money?.releasedTo && cbDone?.money?.entries?.release, 'the frozen money is released back to the business (S27)');
  const reversed = await waitFor(async () => ((await usdBalance(holder)) === holderBefore ? true : null), 30_000);
  // Only meaningful once the chargeback really returned the money and the dispute is done.
  check(Boolean(reversed) && cbDone?.state === 'won', 'and the chargeback is reversed through the network: the 20.00 leaves the cardholder again (S30)');
  const holderNote = await inbox(holder, /decided in their favour/);
  check(Boolean(holderNote), 'the cardholder is told why, by the card side', holderNote?.title);
  const summary = (await api(owner, 'GET', `/merchants/${id}/disputes/summary?mode=live`)).body?.data?.find((x) => x.asset === 'USD');
  check(summary?.last90Days?.won >= 1 && summary?.last90Days?.lost >= 1 && summary?.last90Days?.disputeFees === '15.00', 'the disputes summary counts one won and one lost, and the fee', JSON.stringify(summary?.last90Days ?? {}));
}

async function usdBalance(user) {
  const { body } = await api(user, 'GET', '/wallets');
  const w = (body?.data ?? []).find((x) => x.asset === 'USD');
  return cents(w?.available ?? w?.balance ?? '0');
}

// --- Run ------------------------------------------------------------------------------------

try {
  const health = await fetch(`${GW.replace(/\/api\/v1$/, '')}/api/v1/merchants/roles`).catch(() => null);
  if (!health) {
    console.error(`\nThe gateway at ${GW} is not answering. Start the stack: powershell -File scripts/restart-all.ps1\n`);
    process.exit(2);
  }
  const business = await onboardingAndTeam();
  await apiKeys(business);
  await acquiring(business);
  await webhooks(business);
  await invoicing(business);
  await subscriptions(business);
  await settlement(business);
  await disputesWalk(business);
} catch (e) {
  failed++;
  failures.push(`walk crashed: ${e.message}`);
  console.error(e);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
