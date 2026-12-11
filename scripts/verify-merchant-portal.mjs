#!/usr/bin/env node
/**
 * Live walk of the merchant portal (P6.10, screens #1–#34) through the gateway.
 *
 *   node scripts/verify-merchant-portal.mjs
 *
 * ## Why this exists
 *
 * The portal's client (`apps/web/src/lib/merchant-api.ts`) hand-declares every
 * path, query and body, and `verify-client-contracts.mjs` checks the bodies
 * against the DTOs statically. What static analysis cannot see is whether the
 * route exists behind the gateway, whether the permission the screen assumes is
 * the one the controller asks for, and whether the answer has the fields the
 * screen reads. This drives the same calls, in the same order a person would on
 * each screen, in test mode, and asserts on those fields.
 *
 * Every account is made here (`freshUser`), so nothing depends on what an
 * earlier walk left behind. Test mode needs no business verification, which is
 * exactly the point of the sandbox: a new business can try everything at once.
 *
 * A tiny HTTP server stands in for the merchant's webhook receiver, so the
 * walk sees a real signed delivery arrive and checks its signature with the
 * secret the portal showed.
 */
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { freshUser, stepUp, uniqueTag } from './lib/fresh-user.mjs';
import { gatewayApi } from './ports.mjs';

const GW = gatewayApi();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UUID = '00000000-0000-4000-8000-000000000000';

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
  const type = res.headers.get('content-type') ?? '';
  let payload = null;
  if (type.includes('json')) {
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
  } else {
    payload = { raw: Buffer.from(await res.arrayBuffer()) };
  }
  return { status: res.status, body: payload, type };
}

const envelope = (b) => Array.isArray(b?.data) && typeof b?.meta?.hasMore === 'boolean';
const why = (r) => r.body?.error?.message ?? `HTTP ${r.status}`;

async function waitFor(fn, ms = 30_000, every = 1_000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(every);
  }
}

/** A webhook receiver on this machine, answering 200 and keeping what it got. */
function receiver() {
  const got = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      got.push({ headers: req.headers, raw: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"received":true}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, got, url: `http://localhost:${server.address().port}/hooks` })));
}

function signedBy(delivery, secret) {
  const ts = delivery.headers['x-ff-timestamp'];
  const expected = createHmac('sha256', secret).update(`${ts}.${delivery.raw}`).digest('hex');
  return String(delivery.headers['x-ff-signature'] ?? '')
    .split(',')
    .map((p) => p.trim().replace(/^v1=/, ''))
    .includes(expected);
}

async function main() {
  console.log(`\nFinFusion — merchant portal walk (P6.10), gateway ${GW}\n`);
  const owner = await freshUser({ prefix: 'portal', tag: uniqueTag('portal') });
  const created = await api(owner, 'POST', '/merchants', { displayName: `Portal walk ${Date.now().toString(36).slice(-5)}`, country: 'PK', defaultAsset: 'PKR' });
  if (!check(created.status === 201, 'a business is made for the walk', why(created))) return;
  const M = created.body.id;
  const m = (p, mode = 'test') => `/merchants/${M}${p}${p.includes('?') ? '&' : '?'}mode=${mode}`;

  // --- #1–#4, #32–#34: home, onboarding, team, alerts, settings ------------------------------
  console.log('\n#1–#4, #32–#34 — onboarding, dashboard, team, notifications, settings');
  const kyb = await api(owner, 'GET', `/merchants/${M}/kyb`);
  check(kyb.status === 200 && typeof kyb.body?.checklist === 'object', '#1 the verification checklist loads', kyb.body?.status);
  const overview = await api(owner, 'GET', m('/overview?days=30'));
  check(overview.status === 200 && overview.body?.days === 30 && Array.isArray(overview.body?.currencies), '#2 the dashboard overview answers for 30 days', why(overview));
  const members = await api(owner, 'GET', `/merchants/${M}/members`);
  check(envelope(members.body) && members.body.data.some((x) => x.role === 'owner'), '#3 the team lists its owner');
  const invites = await api(owner, 'GET', `/merchants/${M}/invites`);
  check(envelope(invites.body), '#3 pending invitations list');
  const audit = await api(owner, 'GET', `/merchants/${M}/audit?limit=10`);
  check(envelope(audit.body) && audit.body.data.length > 0, '#3 the audit log has the business’s creation in it');
  const notifs = await api(owner, 'GET', '/notifications');
  check(notifs.status === 200 && Array.isArray(notifs.body?.data), '#4 the alerts inbox loads');
  const prefs = await api(owner, 'GET', `/merchants/${M}/notification-prefs`);
  check(envelope(prefs.body) && prefs.body.data.length > 0, '#34 alert preferences list', `${prefs.body?.data?.length ?? 0} kinds`);
  if (prefs.body?.data?.[0]) {
    const k = prefs.body.data[0].key;
    const put = await api(owner, 'PUT', `/merchants/${M}/notification-prefs`, { prefs: [{ key: k, enabled: false }] });
    check(put.status === 200 && put.body.data.find((p) => p.key === k)?.enabled === false, '#34 an alert can be switched off');
  }
  const patched = await api(owner, 'PATCH', `/merchants/${M}`, { supportEmail: 'help@portal.example', brandColor: '#0B57D0', vatNumber: 'NTN 1234567-8' });
  check(patched.status === 200 && patched.body?.vatNumber === 'NTN 1234567-8', '#32 business settings save', why(patched));
  const sessions = await api(owner, 'GET', '/auth/sessions');
  check(sessions.status === 200 && Array.isArray(sessions.body?.data), '#33 the security screen lists sign-in sessions');

  // --- #10: checkout settings, and a payment to work with ----------------------------------------
  console.log('\n#10 — checkout settings and a test payment');
  const settings = await api(owner, 'GET', `/merchants/${M}/checkout-settings`);
  check(settings.status === 200 && Array.isArray(settings.body?.defaultMethods) && settings.body?.settlementDaySeconds > 0, '#10 checkout settings load, with the sandbox day');
  const putSettings = await api(owner, 'PUT', `/merchants/${M}/checkout-settings`, { accentColor: '#0B57D0', customMessage: 'Thank you for shopping', sessionTtlMinutes: 30, defaultMethods: ['wallet', 'card'] });
  check(putSettings.status === 200 && putSettings.body?.sessionTtlMinutes === 30, '#10 checkout settings save', why(putSettings));

  async function paidSession(amount, extra = {}) {
    const s = await api(owner, 'POST', m('/checkout/sessions'), { amount, asset: 'PKR', orderReference: `walk-${Math.random().toString(36).slice(2, 8)}`, ...extra });
    if (s.status !== 201) return { session: null, error: why(s) };
    const p = await api(null, 'POST', `/checkout/sessions/${s.body.id}/test-pay`, { method: 'card', outcome: 'succeed', email: 'buyer@walk.example' });
    return { session: s.body, pay: p };
  }
  const first = await paidSession('2500.00', { description: 'Chai for the office' });
  check(first.session && first.pay?.status < 300 && first.pay?.body?.payment?.status === 'succeeded', '#10 a checkout made in the portal is paid (test card)', first.error ?? first.pay?.body?.payment?.status);
  const paymentId = first.pay?.body?.payment?.id;
  const recent = await api(owner, 'GET', m('/checkout/sessions?limit=5'));
  check(envelope(recent.body) && recent.body.data[0]?.status === 'completed', '#10 recent checkouts show it completed');

  // --- #5–#9: payments, a payment, orders, refunds, customers ----------------------------------
  console.log('\n#5–#9 — payments, orders, refunds, customers');
  const list = await api(owner, 'GET', m('/payments?limit=25&source=checkout&status=succeeded'));
  check(envelope(list.body) && list.body.data.some((p) => p.id === paymentId), '#5 the payments table finds it by source and status');
  const today = new Date().toISOString().slice(0, 10);
  const byDay = await api(owner, 'GET', m(`/payments?from=${today}&to=${today}`));
  check(envelope(byDay.body) && byDay.body.data.some((p) => p.id === paymentId), '#5 and by today’s date');
  const detail = await api(owner, 'GET', m(`/payments/${paymentId}`));
  check(detail.status === 200 && detail.body?.fee && detail.body?.reserve && detail.body?.net && detail.body?.settlementDaySeconds > 0, '#6 the payment shows its money: fee, reserve, net', `${detail.body?.amount} = fee ${detail.body?.fee} + reserve ${detail.body?.reserve} + net ${detail.body?.net}`);
  // Doc 12 §2: a money-moving POST needs an Idempotency-Key — the portal's
  // refund dialog sends one per refund, and the same key is the same refund.
  const noKey = await api(owner, 'POST', m(`/payments/${paymentId}/refunds`), { amount: '500.00', reason: 'One cup was cold' });
  check(noKey.status === 400 && noKey.body?.error?.details?.[0]?.field === 'idempotency-key', '#6 a refund without an Idempotency-Key is refused, before anything moves', why(noKey));
  const refundKey = { 'idempotency-key': `portal-walk-refund-${Date.now()}` };
  const refund = await api(owner, 'POST', m(`/payments/${paymentId}/refunds`), { amount: '500.00', reason: 'One cup was cold' }, refundKey);
  check(refund.status === 201 && refund.body?.asset === 'PKR' && refund.body?.amount === '500.00', '#6 a partial refund is made, in its currency', why(refund));
  const replay = await api(owner, 'POST', m(`/payments/${paymentId}/refunds`), { amount: '500.00', reason: 'One cup was cold' }, refundKey);
  const afterReplay = await api(owner, 'GET', m(`/payments/${paymentId}`));
  check(
    replay.body?.id === refund.body?.id && afterReplay.body?.refunds?.filter((r) => r.amount === '500.00').length === 1,
    '#6 the same refund sent again — a double click, a lost answer — is the first refund, not a second',
    `${afterReplay.body?.refunds?.length} refund(s) on the payment`,
  );
  const refunds = await api(owner, 'GET', m('/refunds?limit=10'));
  check(envelope(refunds.body) && refunds.body.data[0]?.asset === 'PKR', '#8 the refunds list carries each refund’s currency');
  const orders = await api(owner, 'GET', m('/orders?limit=10'));
  const orderId = orders.body?.data?.[0]?.id;
  check(envelope(orders.body) && orderId, '#7 the paid checkout became an order');
  if (orderId) {
    const fulfil = await api(owner, 'POST', m(`/orders/${orderId}/fulfillment`), { status: 'fulfilled' });
    check(fulfil.status < 300 && fulfil.body?.fulfillmentStatus === 'fulfilled', '#7 the order is marked fulfilled');
    const note = await api(owner, 'POST', m(`/orders/${orderId}/notes`), { text: 'Delivered to reception' });
    check(note.status < 300 && note.body?.notes?.length === 1, '#7 a note is kept on it');
  }
  const cust = await api(owner, 'POST', m('/customers'), { name: 'Ayesha Khan', email: `ayesha.${Date.now()}@walk.example` });
  check(cust.status === 201, '#9 a customer is added', why(cust));
  const custList = await api(owner, 'GET', m('/customers?search=Ayesha'));
  check(envelope(custList.body) && custList.body.data.some((c) => c.id === cust.body?.id), '#9 and found by name');
  const custGet = await api(owner, 'GET', m(`/customers/${cust.body?.id}`));
  check(custGet.status === 200 && Array.isArray(custGet.body?.mandates), '#9 a customer opens with their saved methods');
  const custEdit = await api(owner, 'PATCH', m(`/customers/${cust.body?.id}`), { phone: '+923001234567' });
  check(custEdit.status === 200 && custEdit.body?.phone === '+923001234567', '#9 and is edited');

  // --- #11–#14: buttons, links, point of sale ------------------------------------------------------
  console.log('\n#11–#14 — buttons, links, point of sale');
  const button = await api(owner, 'POST', m('/buttons'), { name: 'Donate', label: 'donate', minAmount: '100.00', maxAmount: '5000.00', allowedOrigins: ['http://localhost:4400'], style: { color: 'brand', shape: 'pill', size: 'large' } });
  check(button.status === 201 && typeof button.body?.embed === 'string' && button.body.embed.includes(button.body.id), '#11 a pay button is made, with its embed line', why(button));
  const buttons = await api(owner, 'GET', m('/buttons?limit=20'));
  check(envelope(buttons.body) && buttons.body.data.length === 1, '#11 the buttons list shows it');
  const offBtn = await api(owner, 'PATCH', m(`/buttons/${button.body?.id}`), { active: false });
  check(offBtn.status === 200 && offBtn.body?.active === false, '#11 and switches it off');

  const link = await api(owner, 'POST', m('/links'), { kind: 'link', title: 'Annual membership', amount: '12000.00', asset: 'PKR', maxUses: 50 });
  check(link.status === 201 && /\/checkout\/l\//.test(link.body?.url ?? ''), '#12 a payment link is made with a shareable URL', why(link));
  const qr = await api(owner, 'POST', m('/links'), { kind: 'static_qr', title: 'Shop counter', minAmount: '50.00', asset: 'PKR' });
  check(qr.status === 201 && qr.body?.kind === 'static_qr', '#12 a counter QR (open amount) is made', why(qr));
  const qrFixed = await api(owner, 'POST', m('/links'), { kind: 'static_qr', title: 'Bad', amount: '10.00', asset: 'PKR' });
  check(qrFixed.status === 400, '#12 a counter QR with a fixed price is refused, as the form says');
  const linkGet = await api(owner, 'GET', m(`/links/${link.body?.id}`));
  check(linkGet.status === 200 && linkGet.body?.uses === 0, '#12 a link opens in its dialog');
  const linkOff = await api(owner, 'PATCH', m(`/links/${link.body?.id}`), { active: false });
  check(linkOff.status === 200 && linkOff.body?.active === false, '#12 and is switched off');

  const pos = await api(owner, 'POST', m('/pos/sessions'), { amount: '750.00', asset: 'PKR', reference: 'TILL-42' });
  check(pos.status === 201 && pos.body?.source === 'pos' && pos.body?.orderReference === 'TILL-42', '#13 the till opens a QR checkout', why(pos));
  const tap = await api(null, 'POST', `/checkout/sessions/${pos.body?.id}/test-pay`, { method: 'card', outcome: 'succeed' });
  check(tap.status < 300, '#13 the simulated tap pays it', why(tap));
  const polled = await api(owner, 'GET', m(`/pos/sessions/${pos.body?.id}`));
  check(polled.body?.status === 'completed' && polled.body?.paymentId, '#13 the till’s poll sees it completed');
  const pos2 = await api(owner, 'POST', m('/pos/sessions'), { amount: '300.00', asset: 'PKR' });
  const cancel = await api(owner, 'POST', m(`/pos/sessions/${pos2.body?.id}/cancel`));
  check(cancel.status === 200 && cancel.body?.status === 'expired', '#13 calling a sale off closes its QR', why(cancel));
  const notPos = await api(owner, 'POST', m(`/pos/sessions/${first.session?.id}/cancel`));
  check(notPos.status === 404, '#13 the till cannot close a checkout the website made', `HTTP ${notPos.status}`);
  const posHist = await api(owner, 'GET', m(`/payments?source=pos&limit=100&from=${today}&to=${today}`));
  check(envelope(posHist.body) && posHist.body.data.every((p) => p.source === 'pos') && posHist.body.data.some((p) => p.orderReference === 'TILL-42'), '#14 in-store sales list only the till’s, with its receipt number');

  // --- #15–#18: invoicing -------------------------------------------------------------------------
  console.log('\n#15–#18 — invoicing');
  const tpl = await api(owner, 'POST', `/merchants/${M}/invoice-templates`, {
    name: 'Monthly retainer',
    asset: 'PKR',
    items: [{ description: 'Design retainer', quantity: '1', unitAmount: '45000.00', taxRate: '16' }],
    taxLabel: 'GST',
    dueInDays: 7,
    allowPartial: true,
    autoReminders: true,
  });
  check(tpl.status === 201, '#18 a template is saved', why(tpl));
  const tpls = await api(owner, 'GET', `/merchants/${M}/invoice-templates`);
  check(envelope(tpls.body) && tpls.body.data.some((x) => x.id === tpl.body?.id), '#18 the templates list shows it');
  const draft = await api(owner, 'POST', m('/invoices'), {
    customer: { email: `client.${Date.now()}@walk.example`, name: 'Client Co' },
    templateId: tpl.body?.id,
    asset: 'PKR',
    items: [
      { description: 'Logo design — 3 concepts', quantity: '3', unitAmount: '33.33', taxRate: '17' },
      { description: 'Hosting', unitAmount: '10.00' },
    ],
    dueInDays: 14,
  });
  // The editor's own arithmetic (lib/invoice-math.ts) gives 99.99 + 17.00 tax, plus 10.00: 126.99.
  check(draft.status === 201 && draft.body?.status === 'draft' && draft.body?.total === '126.99' && draft.body?.tax === '17.00', '#16 a draft is priced exactly as the editor previews it', `${draft.body?.subtotal} + ${draft.body?.tax} = ${draft.body?.total}`);
  const inv = draft.body?.id;
  const edited = await api(owner, 'PATCH', m(`/invoices/${inv}`), { notes: 'Thank you for your business', footer: null });
  check(edited.status === 200 && edited.body?.notes === 'Thank you for your business', '#17 a draft is edited');
  const sent = await api(owner, 'POST', m(`/invoices/${inv}/send`));
  check(sent.status < 300 && sent.body?.status === 'open' && sent.body?.number && sent.body?.url, '#17 sending gives it a number and a link', sent.body?.number);
  const manual = await api(owner, 'POST', m(`/invoices/${inv}/payments`), { amount: '26.99', method: 'bank_transfer', reference: 'HBL 88213' });
  check(manual.status < 300 && manual.body?.status === 'partially_paid' && manual.body?.amountDue === '100.00', '#17 a bank transfer recorded by hand leaves 100.00 owed', why(manual));
  const remind = await api(owner, 'POST', m(`/invoices/${inv}/remind`));
  // A reminder sent by hand is dated (`lastReminderAt`) and on the timeline; `remindersSent` counts the schedule's.
  check(remind.status < 300 && remind.body?.lastReminderAt && remind.body?.timeline?.some((e) => e.type === 'reminder_sent'), '#17 a reminder is sent, dated, and on the timeline', why(remind));
  const pdf = await api(owner, 'GET', m(`/invoices/${inv}/pdf`));
  check(pdf.status === 200 && pdf.type.includes('pdf') && pdf.body?.raw?.subarray(0, 5).toString() === '%PDF-', '#17 the PDF downloads', pdf.type);
  const full = await api(owner, 'GET', m(`/invoices/${inv}`));
  check(full.body?.timeline?.some((e) => e.type === 'sent') && full.body?.payments?.[0]?.kind === 'manual', '#17 the timeline and payments read as the screen expects');
  const toVoid = await api(owner, 'POST', m('/invoices'), { customer: { email: `void.${Date.now()}@walk.example` }, items: [{ description: 'Mistake', unitAmount: '5.00' }], send: true });
  const voided = await api(owner, 'POST', m(`/invoices/${toVoid.body?.id}/void`), { reason: 'Issued twice' });
  check(voided.status < 300 && voided.body?.status === 'void' && voided.body?.voidReason === 'Issued twice', '#17 an invoice is voided with its reason');
  const toDelete = await api(owner, 'POST', m('/invoices'), { customer: { email: `del.${Date.now()}@walk.example` }, items: [{ description: 'Scratch', unitAmount: '5.00' }] });
  const deleted = await api(owner, 'DELETE', m(`/invoices/${toDelete.body?.id}`));
  check(deleted.status === 204 || deleted.status === 200, '#17 a draft is deleted', `HTTP ${deleted.status}`);
  const invList = await api(owner, 'GET', m('/invoices?status=outstanding&limit=25'));
  check(envelope(invList.body) && invList.body.data.some((x) => x.id === inv), '#15 the “outstanding” view lists the part-paid invoice');
  const invSummary = await api(owner, 'GET', m('/invoices-summary'));
  check(invSummary.body?.data?.[0]?.outstanding?.amount === '100.00', '#15 the summary says 100.00 is outstanding', JSON.stringify(invSummary.body?.data?.[0]?.outstanding));

  // --- #19–#22: subscriptions ---------------------------------------------------------------------
  console.log('\n#19–#22 — plans, subscriptions, dunning');
  const plan = await api(owner, 'POST', m('/plans'), { name: 'Chai club', asset: 'PKR', amount: '999.00', interval: 'month', intervalCount: 1, trialDays: 0, proration: 'prorate' });
  check(plan.status === 201 && plan.body?.subscribers === 0, '#19 a plan is made', why(plan));
  const planEdit = await api(owner, 'PATCH', m(`/plans/${plan.body?.id}`), { description: 'A box of tea every month', trialDays: 7 });
  check(planEdit.status === 200 && planEdit.body?.trialDays === 7, '#19 a plan nobody has joined can still change');
  const plans = await api(owner, 'GET', m('/plans?limit=50&active=true'));
  check(envelope(plans.body) && plans.body.data.some((p) => p.id === plan.body?.id), '#19 the plans list shows it');
  const sub = await api(owner, 'POST', m('/subscriptions'), { planId: plan.body?.id, customer: { email: `sub.${Date.now()}@walk.example`, name: 'Subscriber' }, quantity: 2 });
  check(sub.status === 201 && sub.body?.status === 'incomplete' && sub.body?.url, '#20 a new subscription waits for the customer, with a link to accept', why(sub));
  const subs = await api(owner, 'GET', m('/subscriptions?status=incomplete&limit=25'));
  check(envelope(subs.body) && subs.body.data.some((s) => s.id === sub.body?.id), '#20 the “not yet accepted” view lists it');
  const subSummary = await api(owner, 'GET', m('/subscriptions-summary'));
  check(subSummary.status === 200 && typeof subSummary.body?.counts === 'object', '#20 the summary loads');
  const subGet = await api(owner, 'GET', m(`/subscriptions/${sub.body?.id}`));
  check(subGet.status === 200 && Array.isArray(subGet.body?.cycles) && Array.isArray(subGet.body?.timeline), '#21 one subscription opens with its cycles and timeline');
  const subCancel = await api(owner, 'POST', m(`/subscriptions/${sub.body?.id}/cancel`), { atPeriodEnd: false, reason: 'Walk is done' });
  check(subCancel.status < 300 && ['canceled', 'incomplete_expired'].includes(subCancel.body?.status), '#21 it is canceled', subCancel.body?.status ?? why(subCancel));
  const dunning = await api(owner, 'GET', m('/subscriptions-dunning?limit=100'));
  check(dunning.status === 200 && Array.isArray(dunning.body?.schedule?.retryDays) && Array.isArray(dunning.body?.last30Days), '#22 the failed-payments screen loads its schedule');
  const sched = await api(owner, 'PUT', `/merchants/${M}/subscription-settings`, { retryDays: [1, 3, 7] });
  check(sched.status === 200 && sched.body?.retryDays?.join(',') === '1,3,7', '#22 the retry schedule saves');
  const badSched = await api(owner, 'PUT', `/merchants/${M}/subscription-settings`, { retryDays: [3, 1] });
  check(badSched.status === 400, '#22 a schedule that goes backwards is refused, as the editor says');

  // --- #23–#25: settlement, statements, balance ---------------------------------------------------
  console.log('\n#23–#25 — settlements, statements, balance');
  const run = await api(owner, 'POST', `/merchants/${M}/settlements/test-run?mode=test`, { includeReserve: true });
  check(run.status < 300 && Array.isArray(run.body?.data), '#23 a test settlement runs', `${run.body?.data?.length ?? 0} run(s)`);
  const runs = await api(owner, 'GET', m('/settlements?limit=25'));
  check(envelope(runs.body), '#23 settlement runs list');
  const runId = runs.body?.data?.[0]?.id;
  if (runId) {
    const one = await api(owner, 'GET', m(`/settlements/${runId}`));
    check(one.status === 200 && Array.isArray(one.body?.payments?.data), '#23 a run opens with its payments');
    const csv = await api(owner, 'GET', m(`/settlements/${runId}/export`));
    check(csv.status === 200 && csv.type.includes('csv'), '#23 and downloads as CSV', csv.type);
  }
  const stmt = await api(owner, 'GET', m(`/statements?from=${today.slice(0, 8)}01&to=${today}`));
  check(stmt.status === 200 && Array.isArray(stmt.body?.currencies) && stmt.body?.period?.from, '#24 the fee statement loads for this month', `${stmt.body?.currencies?.length ?? 0} currency`);
  const stmtCsv = await api(owner, 'GET', m(`/statements/export?format=csv&from=${today.slice(0, 8)}01&to=${today}`));
  check(stmtCsv.status === 200 && stmtCsv.type.includes('csv'), '#24 and exports as CSV');
  const stmtPdf = await api(owner, 'GET', m(`/statements/export?format=pdf&from=${today.slice(0, 8)}01&to=${today}`));
  check(stmtPdf.status === 200 && stmtPdf.type.includes('pdf'), '#24 and as PDF');
  const bal = await api(owner, 'GET', m('/balance'));
  check(bal.status === 200 && Array.isArray(bal.body?.balances) && bal.body.balances.every((b) => 'withdrawable' in b && Array.isArray(b.settling)), '#25 the balance loads every figure the screen shows');
  const wd = await api(owner, 'GET', `/merchants/${M}/withdrawals?limit=20`);
  check(envelope(wd.body), '#25 withdrawals history lists');
  const wdTest = await api(owner, 'POST', `/merchants/${M}/withdrawals`, { asset: 'PKR', amount: '1.00' }, { 'idempotency-key': `walk-${Date.now()}` });
  check(wdTest.status >= 400, '#25 withdrawing is refused before the business is live (live money only)', why(wdTest));

  // --- #26–#27: disputes --------------------------------------------------------------------------
  console.log('\n#26–#27 — disputes');
  const second = await paidSession('1200.00');
  const disp = await api(owner, 'POST', `/merchants/${M}/disputes/test?mode=test`, { paymentId: second.pay?.body?.payment?.id, reasonCode: 'not_received', reason: 'The order never arrived at my door.' });
  check(disp.status === 201 && disp.body?.amount === '1200.00', '#26 a test dispute is opened for the whole payment', why(disp));
  const D = disp.body?.id;
  // The freeze posts to the ledger after the dispute is recorded, so it is waited for, not assumed.
  const frozen = await waitFor(async () => {
    const r = await api(owner, 'GET', m(`/disputes/${D}`));
    return r.body?.money?.state === 'frozen' ? r.body : null;
  }, 30_000);
  // The fee on the disputed amount is not frozen from the business (FinFusion holds it), so
  // what is frozen plus that fee plus any shortfall is the whole 1200.00 — the identity the
  // dispute panel shows line by line.
  const cents = (v) => Math.round(Number(v ?? 'NaN') * 100);
  check(
    frozen && cents(frozen.money.frozen) + cents(frozen.money.feeBack) + cents(frozen.money.unfrozen) === 120000 && cents(frozen.money.frozen) > 0,
    '#26 and the amount is frozen — the fee share aside',
    `frozen ${frozen?.money?.frozen} + fee ${frozen?.money?.feeBack} + unfrozen ${frozen?.money?.unfrozen}`,
  );
  const disps = await api(owner, 'GET', m('/disputes?active=true&limit=25'));
  check(envelope(disps.body) && disps.body.data.some((d) => d.id === D), '#26 the open disputes list shows it');
  const dsum = await api(owner, 'GET', m('/disputes/summary'));
  check(dsum.status === 200 && dsum.body?.evidenceDays > 0 && dsum.body?.data?.[0]?.active >= 1, '#26 the summary counts it');
  const msg = await api(owner, 'POST', m(`/disputes/${D}/messages`), { message: 'Delivered on the 5th — signed for at reception.' });
  check(msg.status < 300 && msg.body?.thread?.some((t) => t.party === 'merchant'), '#27 the business answers in the thread');
  const submit = await api(owner, 'POST', m(`/disputes/${D}/submit`));
  check(submit.status < 300 && submit.body?.state === 'review', '#27 and submits it for review', submit.body?.state ?? why(submit));
  const decided = await api(owner, 'POST', `/merchants/${M}/disputes/${D}/test-decide?mode=test`, { outcome: 'won', note: 'Proof of delivery is clear.' });
  check(decided.status < 300 && decided.body?.state === 'won', '#27 the test review decides it won', decided.body?.state ?? why(decided));

  // --- #28–#31: developers ------------------------------------------------------------------------
  console.log('\n#28–#31 — API keys, webhooks, docs, sandbox');
  const rules = await api(owner, 'GET', `/merchants/${M}/api-keys/permissions`);
  check(rules.status === 200 && rules.body?.presets?.checkout?.length > 0 && rules.body?.signing?.toleranceSeconds > 0, '#28 the key rules and presets load');
  const key = await api(owner, 'POST', `/merchants/${M}/api-keys`, { name: 'Shop server', mode: 'test', permissions: rules.body?.presets?.checkout ?? ['checkout:write'], ipAllowlist: ['127.0.0.1'] });
  check(key.status === 201 && typeof key.body?.secret === 'string' && key.body.secret.length > 20, '#28 a test key is made; its secret is shown once', why(key));
  const keys = await api(owner, 'GET', `/merchants/${M}/api-keys`);
  check(envelope(keys.body) && keys.body.data.every((k) => !('secret' in k)), '#28 the key list never shows a secret again');
  const keyEdit = await api(owner, 'PATCH', `/merchants/${M}/api-keys/${key.body?.id}`, { ipAllowlist: ['127.0.0.1', '10.0.0.0/8'] });
  check(keyEdit.status === 200 && keyEdit.body?.ipAllowlist?.length === 2, '#28 its addresses are edited');
  const rotated = await api(owner, 'POST', `/merchants/${M}/api-keys/${key.body?.id}/rotate`, { graceHours: 1 });
  check(rotated.status < 300 && rotated.body?.secret && rotated.body?.id !== key.body?.id, '#28 rotating makes a new key with a new secret', why(rotated));
  const revoked = await api(owner, 'DELETE', `/merchants/${M}/api-keys/${rotated.body?.id}`);
  check(revoked.status === 204 || revoked.status === 200, '#28 a key is revoked', `HTTP ${revoked.status}`);
  const liveKey = await api(owner, 'POST', `/merchants/${M}/api-keys`, { name: 'Live', mode: 'live', permissions: ['payments:read'] });
  check(liveKey.status >= 400, '#28 a live key is refused before verification', why(liveKey));

  const hook = await receiver();
  try {
    const types = await api(owner, 'GET', `/merchants/${M}/webhook-event-types`);
    check(envelope(types.body) && types.body.policy?.maxAttempts > 0, '#29 the event catalogue and delivery policy load', `${types.body?.data?.length ?? 0} types`);
    const ep = await api(owner, 'POST', `/merchants/${M}/webhooks`, { url: hook.url, events: ['payment.succeeded', 'refund.succeeded'], mode: 'test', description: 'Walk receiver' });
    check(ep.status === 201 && typeof ep.body?.secret === 'string', '#29 a test endpoint is added; its secret is shown', why(ep));
    const E = ep.body?.id;
    const secret = ep.body?.secret;
    const eps = await api(owner, 'GET', m('/webhooks'));
    check(envelope(eps.body) && eps.body.data.some((x) => x.id === E && x.health), '#29 the endpoints list shows its health');
    const test = await api(owner, 'POST', `/merchants/${M}/webhooks/${E}/test`);
    check(test.status < 300 && test.body?.status === 'succeeded' && test.body?.attemptLog?.[0]?.statusCode === 200, '#29 a test event reaches the receiver and is logged with its 200', test.body?.status ?? why(test));
    const arrived = await waitFor(() => hook.got[0], 10_000, 300);
    check(arrived && signedBy(arrived, secret), '#29 the receiver can verify its signature with the secret the portal showed');
    const reveal = await api(owner, 'POST', `/merchants/${M}/webhooks/${E}/secret`);
    check(reveal.status < 300 && reveal.body?.secret === secret, '#29 the secret can be shown again (test mode)');
    const rot = await api(owner, 'POST', `/merchants/${M}/webhooks/${E}/rotate-secret`, { graceHours: 1 });
    check(rot.status < 300 && rot.body?.secret && rot.body.secret !== secret && rot.body?.previousSecretExpiresAt, '#29 rotating keeps the old secret for the grace period');
    const dels = await api(owner, 'GET', `/merchants/${M}/webhooks/${E}/deliveries?limit=25`);
    check(envelope(dels.body) && dels.body.data.length >= 1, '#29 the delivery log lists the test');
    const one = await api(owner, 'GET', `/merchants/${M}/webhook-deliveries/${dels.body?.data?.[0]?.id}`);
    check(one.status === 200 && typeof one.body?.request?.body === 'string', '#29 a delivery opens with what was sent');
    const resend = await api(owner, 'POST', `/merchants/${M}/webhook-deliveries/${dels.body?.data?.[0]?.id}/resend`);
    check(resend.status < 300, '#29 and can be resent', why(resend));
    const off = await api(owner, 'PATCH', `/merchants/${M}/webhooks/${E}`, { enabled: false });
    check(off.status === 200 && off.body?.status === 'disabled', '#29 an endpoint is switched off');
    const on = await api(owner, 'PATCH', `/merchants/${M}/webhooks/${E}`, { enabled: true, events: ['*'] });
    check(on.status === 200 && on.body?.allEvents === true, '#29 and back on, for every event');
    const redrive = await api(owner, 'POST', `/merchants/${M}/webhooks/${E}/redrive`, {});
    check(redrive.status < 300 && typeof redrive.body?.queued === 'number', '#29 failed deliveries can be redriven', `${redrive.body?.queued} queued`);
    const gone = await api(owner, 'DELETE', `/merchants/${M}/webhooks/${E}`);
    check(gone.status === 204 || gone.status === 200, '#29 the endpoint is deleted');
  } finally {
    hook.server.close();
  }

  const docsIndex = await fetch(`${GW.replace(/\/api\/v1$/, '')}/api/docs`).then((r) => r.json()).catch(() => null);
  check(docsIndex?.services?.some((s) => s.prefix.includes('merchant')), '#30 the gateway lists the merchant API’s OpenAPI document for the docs page');

  const box = await api(owner, 'POST', m('/checkout/sessions'), { amount: '1500.00', asset: 'PKR', description: 'Sandbox' });
  const challenge = await api(null, 'POST', `/checkout/sessions/${box.body?.id}/test-pay`, { method: 'card', outcome: 'three_ds' });
  check(challenge.status < 300 && challenge.body?.nextAction?.type === 'three_ds', '#31 the sandbox’s 3-D Secure outcome asks for the code', why(challenge));
  const answered = await api(null, 'POST', `/checkout/sessions/${box.body?.id}/test-confirm`, { code: '424242' });
  check(answered.status < 300 && answered.body?.payment?.status === 'succeeded', '#31 and the test code approves it', answered.body?.payment?.status ?? why(answered));
  const declined = await paidSessionDeclined();
  check(declined >= 400 && declined < 500, '#31 a declined test payment answers with a refusal the log can show', `HTTP ${declined}`);
  const events = await api(owner, 'GET', m('/events?limit=30'));
  check(envelope(events.body) && events.body.data.some((e) => e.type === 'payment.succeeded'), '#31 the events tab lists what webhooks are sent');

  async function paidSessionDeclined() {
    const s = await api(owner, 'POST', m('/checkout/sessions'), { amount: '10.00', asset: 'PKR' });
    const r = await api(null, 'POST', `/checkout/sessions/${s.body?.id}/test-pay`, { method: 'card', outcome: 'decline' });
    return r.status;
  }

  // --- Roles: what a cashier may and may not do ----------------------------------------------------
  console.log('\nRoles — the cashier sees the till and in-store sales, nothing else');
  const cashier = await freshUser({ prefix: 'cashier', tag: uniqueTag('cashier') });
  const inv2 = await api(owner, 'POST', `/merchants/${M}/invites`, { handle: cashier.handle, role: 'cashier' });
  if (check(inv2.status === 201, 'the owner invites a cashier', why(inv2))) {
    const mine = await api(cashier, 'GET', '/merchant-invites');
    const invite = mine.body?.data?.find((x) => x.merchantId === M);
    const accepted = await api(cashier, 'POST', `/merchant-invites/${invite?.id}/accept`);
    check(accepted.status < 300, 'the cashier accepts', why(accepted));
    const cPos = await api(cashier, 'POST', m('/pos/sessions'), { amount: '120.00', asset: 'PKR' });
    check(cPos.status === 201, 'the cashier can take an in-store payment', why(cPos));
    const cCancel = await api(cashier, 'POST', m(`/pos/sessions/${cPos.body?.id}/cancel`));
    check(cCancel.status === 200 && cCancel.body?.status === 'expired', 'and call it off — without checkout:manage', why(cCancel));
    const cHist = await api(cashier, 'GET', m('/payments?source=pos&limit=10'));
    check(cHist.status === 200, 'and read in-store sales');
    const cKeys = await api(cashier, 'GET', `/merchants/${M}/api-keys`);
    check(cKeys.status === 403, 'but not the API keys', `HTTP ${cKeys.status}`);
    const cRefund = await api(cashier, 'POST', m(`/payments/${paymentId}/refunds`), { amount: '1.00' }, { 'idempotency-key': `portal-walk-cashier-${Date.now()}` });
    check(cRefund.status === 403, 'nor refund', `HTTP ${cRefund.status}`);
  }

  void stepUp; // live-mode steps need a verified business; this walk stays in test mode on purpose.
  void UUID;
}

try {
  await main();
} catch (e) {
  failed++;
  failures.push(`walk crashed: ${e.stack ?? e}`);
  console.error(e);
}
console.log(`\n${'='.repeat(64)}\n  ${passed} passed, ${failed} failed`);
if (failed) for (const f of failures) console.log(`  - ${f}`);
console.log('='.repeat(64));
process.exit(failed ? 1 : 0);
