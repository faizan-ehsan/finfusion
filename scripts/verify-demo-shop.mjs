#!/usr/bin/env node
/**
 * The demo shop, end to end, on the real stack (P6.9; P06 Tests: "E2E (SDK
 * checkout in demo shop → pay → webhook → settle → refund → dispute)").
 *
 *   node scripts/verify-demo-shop.mjs
 *
 * Needs the stack and the web app up (restart-all.ps1, restart-web.ps1) and a
 * built SDK (`pnpm build`). It makes its own sandbox business with
 * `demo-shop-setup.mjs` into a temporary config and runs its own copy of the
 * shop on port 4410, so it never touches a developer's `config.local.json` or a
 * shop they have running on 4400.
 *
 * Two halves:
 *
 * 1. **Over HTTP**, as the shop's server and FinFusion see it: orders priced by
 *    the server, paid, told by a signed webhook, settled, refunded, disputed —
 *    and the webhooks the shop must refuse, refused.
 * 2. **In a browser** (Playwright's Chromium, from `apps/web`): the checkout
 *    widget in a popup, cancelled, closed, and paid; the donate button rendered
 *    by the SDK in its shadow root; the redirect fallback when popups are
 *    blocked; Urdu right to left; a phone-width page; dark mode.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerClient } from '../packages/sdk-js/dist/server.js';
import { PASSWORD } from './lib/fresh-user.mjs';
import { gatewayApi, webUrl } from './ports.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const GW = gatewayApi();
const WEB = webUrl();
const PORT = Number(process.env.DEMO_SHOP_WALK_PORT ?? 4410);
/** What a browser types. */
const SHOP = `http://localhost:${PORT}`;
/** What this script calls: the address the shop binds, so no name lookup can pick ::1. */
const SHOP_API = `http://127.0.0.1:${PORT}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

async function http(base, method, path, body, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text, headers: res.headers };
}

const shop = (method, path, body, headers) => http(SHOP_API, method, path, body, headers);
const gw = (method, path, body, headers) => http(GW, method, path, body, headers);

async function waitFor(fn, ms = 30_000, every = 500) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(every);
  }
}

const orderOf = async (id) => (await shop('GET', `/api/orders/${id}`)).body;
const eventTypes = async () => ((await shop('GET', '/api/events')).body?.data ?? []).map((e) => e.type);

// --- Setup ---------------------------------------------------------------------------------------

function setup(configPath) {
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'demo-shop-setup.mjs'), '--force'], {
    cwd: root,
    env: { ...process.env, DEMO_SHOP_CONFIG: configPath, DEMO_SHOP_PORT: String(PORT) },
    encoding: 'utf8',
    timeout: 180_000,
  });
  if (r.status !== 0) throw new Error(`demo-shop-setup failed (exit ${r.status}): ${(r.stderr || r.stdout).trim().slice(-600)}`);
  return JSON.parse(readFileSync(configPath, 'utf8'));
}

async function startShop(configPath) {
  const child = spawn(process.execPath, [join(root, 'apps', 'demo-shop', 'src', 'server.mjs')], {
    cwd: join(root, 'apps', 'demo-shop'),
    env: { ...process.env, DEMO_SHOP_CONFIG: configPath, DEMO_SHOP_PORT: String(PORT), DEMO_SHOP_URL: SHOP },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => (log += c));
  child.stderr.on('data', (c) => (log += c));
  const up = await waitFor(async () => {
    try {
      return (await shop('GET', '/healthz')).body;
    } catch {
      return null;
    }
  }, 20_000, 250);
  if (!up) {
    child.kill();
    throw new Error(`the shop did not start on ${SHOP_API}: ${log.trim().slice(-400)}`);
  }
  return { child, up, log: () => log };
}

// --- 1. The SDK and the shop --------------------------------------------------------------------

async function served(cfg, up) {
  console.log('\nThe SDK, served by FinFusion; the shop, on its own origin');
  const sdk = await fetch(`${WEB}/sdk/finfusion.js`);
  const js = await sdk.text();
  check(sdk.status === 200 && /javascript/.test(sdk.headers.get('content-type') ?? ''), 'the web app serves the SDK at /sdk/finfusion.js — the path the portal’s embed snippet names', `${sdk.status}, ${js.length} bytes`);
  check(js.includes('finfusion-checkout') && js.includes('FinFusion') && js.length < 40_000, 'it is the built bundle: the checkout protocol inside, under 40 KB', `${(js.length / 1024).toFixed(1)} KB`);
  check((await fetch(`${WEB}/sdk/finfusion.js.map`)).status === 200, 'with its source map');

  check(up.configured === true, 'the shop starts set up from the generated config');
  const page = await fetch(`${SHOP_API}/`);
  const csp = page.headers.get('content-security-policy') ?? '';
  const webOrigin = new URL(WEB).origin;
  check(page.status === 200 && csp.includes(`script-src 'self' ${webOrigin}`) && csp.includes("frame-ancestors 'none'"), 'its page may run scripts from itself and FinFusion only', csp.split(';')[1]?.trim());
  const pub = (await shop('GET', '/config.json')).body;
  check(
    pub?.buttonId === cfg.buttonId && pub?.catalog?.length === 3 && !JSON.stringify(pub).includes(cfg.secret) && !JSON.stringify(pub).includes(cfg.webhookSecret),
    'what it tells the browser has no secret in it — the key and the webhook secret stay on its server',
  );
  check(/^ffk_test_/.test(cfg.keyId) && /^whsec_/.test(cfg.webhookSecret), 'and they are test-mode credentials', cfg.keyId);
}

// --- 2. Orders, paid and told by webhook ----------------------------------------------------------

async function ordersAndWebhooks(cfg, ff) {
  console.log('\nOrders: priced by the shop’s server, paid, told by a signed webhook');

  const o1 = (await shop('POST', '/api/orders', { items: [{ sku: 'chai', qty: 2 }, { sku: 'mug', qty: 1 }] })).body;
  check(o1?.total === '27.00' && o1?.status === 'pending' && UUID.test(o1?.sessionId ?? ''), 'an order for two chai and a mug is 27.00, with a checkout session', `${o1?.id} ${o1?.total}`);

  const cheap = (await shop('POST', '/api/orders', { items: [{ sku: 'chai', qty: 1, unitPrice: '0.01', price: '0.01' }] })).body;
  check(cheap?.total === '6.50', 'a price sent by the browser is ignored — the shop prices from its own catalogue', cheap?.total);
  const bad = await Promise.all([
    shop('POST', '/api/orders', { items: [{ sku: 'teapot', qty: 1 }] }),
    shop('POST', '/api/orders', { items: [{ sku: 'chai', qty: 11 }] }),
    shop('POST', '/api/orders', { items: [] }),
  ]);
  check(bad.every((r) => r.status === 400), 'an unknown product, eleven of something and an empty cart are each refused', bad.map((r) => r.status).join(','));

  const view = (await gw('GET', `/checkout/sessions/${o1.sessionId}`)).body;
  check(
    view?.amount === '27.00' && view?.mode === 'test' && view?.lineItems?.length === 2 && view?.merchant?.name === 'Chai & Clay',
    'the hosted checkout shows the shop’s lines and total, in test mode',
    `${view?.merchant?.name}: ${view?.lineItems?.map((l) => `${l.quantity}× ${l.name}`).join(', ')}`,
  );
  const early = (await shop('POST', `/api/orders/${o1.id}/confirm`)).body;
  check(early?.status === 'pending', 'asking FinFusion before anyone has paid leaves the order pending');

  const paid = await gw('POST', `/checkout/sessions/${o1.sessionId}/test-pay`, { method: 'wallet', outcome: 'succeed' });
  check(paid.body?.payment?.status === 'succeeded', 'the customer pays the test checkout', paid.body?.payment?.id);

  const byHook = await waitFor(async () => {
    const o = await orderOf(o1.id);
    return o?.status === 'paid' ? o : null;
  }, 30_000);
  check(byHook?.paidVia === 'webhook' && byHook?.paymentId === paid.body?.payment?.id, 'the shop marks it paid from the payment.succeeded webhook alone — nobody asked', byHook ? `paid via ${byHook.paidVia}` : 'not paid in 30 s');
  const types = await eventTypes();
  check(types.includes('payment.succeeded') && types.includes('checkout.session.completed'), 'its webhook log has payment.succeeded and checkout.session.completed', types.slice(0, 4).join(', '));
  const confirmed = (await shop('POST', `/api/orders/${o1.id}/confirm`)).body;
  check(confirmed?.status === 'paid' && confirmed?.paymentId === byHook?.paymentId, 'confirming afterwards changes nothing');

  console.log('\nWebhooks the shop must refuse');
  const fake = JSON.stringify({ id: randomUUID(), object: 'event', type: 'payment.succeeded', mode: 'test', data: { id: randomUUID(), orderReference: cheap.id, amount: cheap.total } });
  const ts = String(Math.floor(Date.now() / 1000));
  const sign = (secret, t, body) => `v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
  const forged = await shop('POST', '/webhooks/finfusion', fake, { 'content-type': 'application/json', 'x-ff-timestamp': ts, 'x-ff-signature': sign('whsec_guessed', ts, fake) });
  const unsigned = await shop('POST', '/webhooks/finfusion', fake, { 'content-type': 'application/json' });
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  const stale = await shop('POST', '/webhooks/finfusion', fake, { 'content-type': 'application/json', 'x-ff-timestamp': old, 'x-ff-signature': sign(cfg.webhookSecret, old, fake) });
  check(forged.status === 400 && unsigned.status === 400 && stale.status === 400, 'a forged, an unsigned and an hour-old webhook are each refused', `${forged.status}/${unsigned.status}/${stale.status}`);
  check((await orderOf(cheap.id))?.status === 'pending', 'and the order the forgery named is still unpaid');

  // A genuine event, delivered a second time: acknowledged, not applied twice.
  const genuine = await ff.events.list({ type: 'payment.succeeded', objectId: byHook.paymentId });
  const event = genuine?.data?.[0];
  const before = (await shop('GET', '/api/events')).body?.data?.length;
  const raw = JSON.stringify(event);
  const now = String(Math.floor(Date.now() / 1000));
  const again = await shop('POST', '/webhooks/finfusion', raw, {
    'content-type': 'application/json',
    'x-ff-timestamp': now,
    'x-ff-signature': sign(cfg.webhookSecret, now, raw),
    'x-ff-event-id': event?.id ?? '',
  });
  const after = (await shop('GET', '/api/events')).body?.data?.length;
  check(again.status === 200 && before === after, 'the same event delivered again is acknowledged and not applied twice', `${before} → ${after} events`);

  return { o1, cheap };
}

// --- 3. Settled, refunded, disputed -----------------------------------------------------------------

async function settleRefundDispute(cfg, ff, { o1 }) {
  console.log('\nA card payment with 3-D Secure, then settlement (T+2, on demand in test mode)');
  const o2 = (await shop('POST', '/api/orders', { items: [{ sku: 'kettle', qty: 1 }] })).body;
  const challenged = await gw('POST', `/checkout/sessions/${o2.sessionId}/test-pay`, { method: 'card', outcome: 'three_ds' });
  const code = challenged.body?.nextAction?.demoCode;
  const done = await gw('POST', `/checkout/sessions/${o2.sessionId}/test-confirm`, { code });
  check(done.body?.payment?.status === 'succeeded' && done.body?.payment?.card?.last4, 'a 42.00 kettle is paid by test card, through 3-D Secure', `•••• ${done.body?.payment?.card?.last4}`);
  const o2paid = await waitFor(async () => ((await orderOf(o2.id))?.status === 'paid' ? orderOf(o2.id) : null), 30_000);
  check(Boolean(o2paid?.paymentId), 'and the shop hears of it');

  const owner = await gw('POST', '/auth/login', { email: cfg.ownerEmail, password: PASSWORD });
  const H = { authorization: `Bearer ${owner.body?.accessToken}` };
  check(owner.status < 300, 'the shop’s owner signs in to the portal API');

  const run = await gw('POST', `/merchants/${cfg.merchantId}/settlements/test-run?mode=test`, { includeReserve: true }, H);
  check(run.status === 200 && run.body?.data?.length >= 1, 'a test-mode settlement run settles the shop’s payments now', `${run.body?.data?.length} run(s)`);
  const heard = await waitFor(async () => ((await eventTypes()).includes('settlement.completed') ? true : null), 30_000);
  check(Boolean(heard), 'the shop is told by a settlement.completed webhook');
  const runs = await ff.request('GET', 'merchant-api/settlements');
  const usd = runs?.data?.find((s) => s.asset === 'USD');
  check(usd?.mode === 'test' && usd?.paymentCount >= 2, 'and its own key reads the run back: both payments in it', `${usd?.paymentCount} payments, net ${usd?.net} ${usd?.asset}`);

  console.log('\nRefunds from the shop’s order book');
  const part = (await shop('POST', `/api/orders/${o1.id}/refund`, { amount: '5.00' })).body;
  check(part?.refund?.status === 'succeeded' && part?.refund?.amount === '5.00', 'the shop refunds 5.00 of the 27.00 order through the API');
  const partly = await waitFor(async () => {
    const o = await orderOf(o1.id);
    return o?.status === 'partially_refunded' ? o : null;
  }, 30_000);
  check(partly?.refunded === '5.00', 'the refund.succeeded webhook marks it partly refunded', partly?.refunded);
  const tooMuch = await shop('POST', `/api/orders/${o1.id}/refund`, { amount: '50.00' });
  check(tooMuch.status === 400 && /22\.00|refund/i.test(tooMuch.body?.error ?? ''), 'refunding more than is left is refused, with FinFusion’s reason', tooMuch.body?.error);
  const rest = (await shop('POST', `/api/orders/${o1.id}/refund`, {})).body;
  check(rest?.refund?.amount === '22.00', 'the rest is refunded in full', rest?.refund?.amount);
  const whole = await waitFor(async () => {
    const o = await orderOf(o1.id);
    return o?.status === 'refunded' ? o : null;
  }, 30_000);
  check(whole?.refunded === '27.00', 'and the order is refunded, to the cent', whole?.refunded);
  const pendingRefund = await shop('POST', `/api/orders/${(await shop('POST', '/api/orders', { items: [{ sku: 'mug', qty: 1 }] })).body.id}/refund`, {});
  check(pendingRefund.status === 409, 'an order nobody paid cannot be refunded');

  console.log('\nA dispute on the kettle, seen from the shop');
  const opened = await gw('POST', `/merchants/${cfg.merchantId}/disputes/test?mode=test`, { paymentId: o2paid.paymentId, reasonCode: 'not_received', reason: 'The kettle never arrived at my door.' }, H);
  check(opened.status < 300 && opened.body?.state === 'open', 'the customer disputes the kettle (simulated in test mode)', opened.body?.id);
  const open = await waitFor(async () => ((await orderOf(o2.id))?.dispute?.state === 'open' ? orderOf(o2.id) : null), 30_000);
  check(open?.dispute?.id === opened.body?.id && open?.dispute?.amount === '42.00', 'the dispute.opened webhook puts it on the order, for 42.00', open?.dispute?.state);
  const decided = await gw('POST', `/merchants/${cfg.merchantId}/disputes/${opened.body?.id}/test-decide?mode=test`, { outcome: 'lost', note: 'No proof of delivery was sent.' }, H);
  check(decided.body?.state === 'lost', 'the reviewer decides for the customer');
  const lost = await waitFor(async () => ((await orderOf(o2.id))?.dispute?.state === 'lost' ? true : null), 30_000);
  check(Boolean(lost), 'and dispute.resolved tells the shop it lost');
  const viaKey = await ff.request('GET', 'merchant-api/disputes');
  check(viaKey?.data?.some((d) => d.id === opened.body?.id && d.state === 'lost'), 'the shop’s key reads the decided dispute');
  const types = await eventTypes();
  check(['dispute.opened', 'dispute.resolved', 'refund.succeeded', 'settlement.completed'].every((t) => types.includes(t)), 'the shop’s webhook log has the whole story', `${types.length} events`);
}

// --- 4. The pay button's public API, through FinFusion's origin ---------------------------------------

async function buttonApi(cfg) {
  console.log('\nThe pay button’s public API, from the shop’s origin, through the web app');
  const api = `${WEB}/api/v1`;
  const ok = await http(api, 'GET', `/checkout/buttons/${cfg.buttonId}`, undefined, { origin: SHOP });
  check(
    ok.status === 200 && ok.body?.label === 'donate' && ok.body?.minAmount === '1.00' && ok.body?.maxAmount === '100.00' && ok.body?.mode === 'test',
    'from the shop, the button answers with what to render',
    `${ok.body?.label}, ${ok.body?.minAmount}–${ok.body?.maxAmount} ${ok.body?.asset}`,
  );
  check(ok.headers.get('access-control-allow-origin') === '*', 'with the CORS header a page on another origin needs to read it');
  const elsewhere = await http(api, 'GET', `/checkout/buttons/${cfg.buttonId}`, undefined, { origin: 'https://evil.example' });
  const noOrigin = await http(api, 'GET', `/checkout/buttons/${cfg.buttonId}`);
  check(elsewhere.status === 404 && noOrigin.status === 404, 'copied onto another site, or called with no origin, it does not exist', `${elsewhere.status}/${noOrigin.status}`);

  const pre = await fetch(`${api}/checkout/buttons/${cfg.buttonId}/sessions`, {
    method: 'OPTIONS',
    headers: { origin: SHOP, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });
  check(
    pre.status < 300 && pre.headers.get('access-control-allow-origin') === '*' && /content-type/i.test(pre.headers.get('access-control-allow-headers') ?? ''),
    'the browser’s preflight for the click passes through the web app’s rewrite',
    `${pre.status}, allow-headers: ${pre.headers.get('access-control-allow-headers')}`,
  );
  const low = await http(api, 'POST', `/checkout/buttons/${cfg.buttonId}/sessions`, { amount: '0.50' }, { origin: SHOP });
  const high = await http(api, 'POST', `/checkout/buttons/${cfg.buttonId}/sessions`, { amount: '150.00' }, { origin: SHOP });
  check(low.status === 400 && high.status === 400, 'amounts outside 1.00–100.00 are refused by the server, whatever the page says', `${low.body?.error?.message} / ${high.body?.error?.message}`);
  const s = await http(api, 'POST', `/checkout/buttons/${cfg.buttonId}/sessions`, { amount: '5.00' }, { origin: SHOP });
  check(s.status === 201 && s.body?.amount === '5.00' && s.body?.mode === 'test' && UUID.test(s.body?.id ?? ''), 'a click opens a 5.00 test session', s.body?.id);
}

// --- 5. In a browser --------------------------------------------------------------------------------

/**
 * Clicks something that should make the popup close, listening for the close
 * *before* the click: a cancel closes the window in the same task, and a
 * listener added after the click resolves can miss it.
 */
async function clickAndClose(popup, target, timeout = 30_000) {
  const closed = popup.isClosed() ? Promise.resolve() : popup.waitForEvent('close', { timeout });
  await target.click();
  await closed;
}

function loadPlaywright() {
  try {
    return createRequire(join(root, 'apps', 'web', 'package.json'))('@playwright/test');
  } catch (e) {
    throw new Error(`@playwright/test is not installed in apps/web (${e instanceof Error ? e.message : e}); run pnpm install`);
  }
}

async function inBrowser(cfg, ff) {
  console.log('\nIn a browser: the widget, the button, the fallback, Urdu, a phone, dark mode');
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ locale: 'en-GB' });
    const page = await context.newPage();
    const problems = [];
    page.on('console', (m) => {
      if (m.type() === 'error') problems.push(m.text());
    });
    page.on('pageerror', (e) => problems.push(e.message));

    await page.goto(SHOP);
    await page.locator('#products li').nth(2).waitFor();
    check((await page.locator('#products li').count()) === 3, 'the shop renders its three products');

    // --- Pay for a cart in the popup ---------------------------------------------------------------
    await page.locator('[data-add="chai"]').click();
    await page.locator('[data-add="chai"]').click();
    await page.locator('[data-add="kettle"]').click();
    check((await page.locator('#cart-total').textContent()) === '55.00 USD', 'two chai and a kettle make 55.00 USD in the cart');

    let [popup] = await Promise.all([page.waitForEvent('popup'), page.locator('#pay').click()]);
    await popup.waitForURL(/\/checkout\/[0-9a-f-]{36}\?ff_sdk=1&ff_origin=/, { timeout: 20_000 });
    check(new URL(popup.url()).searchParams.get('ff_origin') === SHOP, 'Pay opens FinFusion’s checkout in a popup, told which origin to report to', new URL(popup.url()).pathname);
    const payBtn = popup.getByRole('button', { name: 'Pay 55.00 USD' });
    await payBtn.waitFor({ timeout: 20_000 });
    await clickAndClose(popup, payBtn);
    check(true, 'paying closes the popup by itself');
    await page.locator('#pay-status').filter({ hasText: /Paid — thank you! Order ord_[0-9a-f]{8}/ }).waitFor({ timeout: 20_000 });
    const paidText = await page.locator('#pay-status').textContent();
    check(/Paid — thank you!/.test(paidText ?? ''), 'and the shop says paid — after its server asked FinFusion', paidText);
    const orderId = paidText?.match(/ord_[0-9a-f]{8}/)?.[0];
    const order = await orderOf(orderId);
    check(order?.status === 'paid' && order?.total === '55.00', 'the server’s order book agrees', `${order?.id} ${order?.status} via ${order?.paidVia}`);
    check((await page.locator('#cart-total').textContent()) === '0.00 USD', 'and the cart is emptied');

    // --- Cancelled in the popup --------------------------------------------------------------------
    await page.locator('[data-add="mug"]').click();
    [popup] = await Promise.all([page.waitForEvent('popup'), page.locator('#pay').click()]);
    await popup.waitForURL(/ff_sdk=1/, { timeout: 20_000 });
    const cancel = popup.getByRole('button', { name: 'Cancel and return to Chai & Clay' });
    await cancel.waitFor({ timeout: 20_000 });
    await clickAndClose(popup, cancel, 15_000);
    await page.locator('#pay-status').filter({ hasText: 'Payment canceled.' }).waitFor({ timeout: 15_000 });
    check(true, 'cancelling in the popup closes it, and the shop says so');

    // --- Closed without a word ----------------------------------------------------------------------
    [popup] = await Promise.all([page.waitForEvent('popup'), page.locator('#pay').click()]);
    await popup.waitForURL(/ff_sdk=1/, { timeout: 20_000 });
    await popup.getByRole('button', { name: 'Pay 14.00 USD' }).waitFor({ timeout: 20_000 });
    await popup.close();
    await page.locator('#pay-status').filter({ hasText: 'The checkout closed without paying.' }).waitFor({ timeout: 15_000 });
    check(true, 'closing the popup without paying is noticed, and checked with FinFusion, not assumed');

    // --- The donate button, rendered by the SDK -----------------------------------------------------
    const donate = page.locator('#donate');
    const donateBtn = donate.getByRole('button', { name: 'Donate with FinFusion' });
    await donateBtn.waitFor({ timeout: 15_000 });
    const hint = await donate.getByText('Between 1.00 USD and 100.00 USD').count();
    const badge = await donate.getByText('Test mode — no real money moves').count();
    check(hint === 1 && badge === 1, 'the SDK renders the donate button from its configuration: the range, and a test badge');
    await donate.getByLabel('Amount (USD)').fill('150');
    await donateBtn.click();
    const tooBig = await donate.getByRole('alert').textContent();
    check(tooBig === 'The largest amount is 100.00 USD', 'an amount above the range is caught before anything opens', tooBig);
    await donate.getByLabel('Amount (USD)').fill('7.50');
    [popup] = await Promise.all([page.waitForEvent('popup'), donateBtn.click()]);
    await popup.waitForURL(/ff_sdk=1/, { timeout: 20_000 });
    const give = popup.getByRole('button', { name: 'Pay 7.50 USD' });
    await give.waitFor({ timeout: 20_000 });
    await clickAndClose(popup, give);
    await page.locator('#donate-status').filter({ hasText: 'Thank you for supporting the potters!' }).waitFor({ timeout: 15_000 });
    check(true, 'a 7.50 donation is paid in the popup, and the page is told');
    const donations = await ff.payments.list({ limit: '10' });
    check(donations?.data?.some((p) => p.amount === '7.50' && p.source === 'button' && p.status === 'succeeded'), 'the shop’s key sees it: a 7.50 payment from the button');

    // --- Urdu, right to left ------------------------------------------------------------------------
    await page.getByRole('button', { name: 'اردو' }).click();
    await page.locator('#donate').getByRole('button', { name: 'FinFusion سے عطیہ دیں' }).waitFor({ timeout: 15_000 });
    const rtl = await page.evaluate(() => ({
      dir: document.documentElement.dir,
      lang: document.documentElement.lang,
      heading: document.querySelector('#products-h')?.textContent,
      button: document.querySelector('#donate .finfusion-button')?.shadowRoot?.querySelector('.ff')?.getAttribute('dir'),
    }));
    check(rtl.dir === 'rtl' && rtl.lang === 'ur' && rtl.heading === 'مصنوعات', 'in Urdu the shop turns right to left', JSON.stringify(rtl));
    check(rtl.button === 'rtl', 'and the SDK’s button follows it, in Urdu and right to left');
    await page.getByRole('button', { name: 'English' }).click();

    check(problems.length === 0, 'no console errors on the shop’s page — no CSP refusals, no failed requests', problems.slice(0, 3).join(' | '));
    await context.close();

    // --- Popups blocked: the redirect fallback ---------------------------------------------------------
    const blocked = await browser.newContext({ locale: 'en-GB' });
    await blocked.addInitScript(() => {
      window.open = () => null;
    });
    const p2 = await blocked.newPage();
    await p2.goto(SHOP);
    await p2.locator('[data-add="chai"]').waitFor();
    await p2.locator('[data-add="chai"]').click();
    await Promise.all([p2.waitForURL(/\/checkout\/[0-9a-f-]{36}$/, { timeout: 20_000 }), p2.locator('#pay').click()]);
    check(p2.url().startsWith(WEB), 'with popups blocked, the tab itself goes to the checkout', new URL(p2.url()).pathname);
    await p2.getByRole('button', { name: 'Pay 6.50 USD' }).click();
    const back = p2.getByRole('button', { name: 'Return to Chai & Clay' });
    await back.waitFor({ timeout: 20_000 });
    await Promise.all([p2.waitForURL((u) => u.origin === SHOP, { timeout: 20_000 }), back.click()]);
    await p2.locator('#pay-status').filter({ hasText: /Paid — thank you!/ }).waitFor({ timeout: 20_000 });
    check(new URL(p2.url()).search === '', 'and comes back to the shop, which confirms the order and tidies the address bar', p2.url());
    await blocked.close();

    // --- A phone, and dark mode ----------------------------------------------------------------------
    const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, colorScheme: 'dark' });
    const p3 = await phone.newPage();
    await p3.goto(SHOP);
    await p3.locator('#donate .finfusion-button').waitFor();
    await p3.locator('#donate').getByRole('button', { name: 'Donate with FinFusion' }).waitFor();
    // Against the device's 375, not window.innerWidth: on a mobile viewport Chromium
    // widens the layout to fit whatever overflows, so innerWidth grows with the bug.
    const fit = await p3.evaluate(() => {
      // Inside a scroll box is fine — unless it is positioned out of the box's reach.
      const contained = (el) => el.closest('.table-wrap') && !['absolute', 'fixed'].includes(getComputedStyle(el).position);
      const over = [...document.querySelectorAll('body *')]
        .filter((el) => el.getBoundingClientRect().right > 375.5 && !contained(el))
        .map((el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${el.className && typeof el.className === 'string' ? `.${el.className.split(' ')[0]}` : ''}`);
      return { scroll: document.documentElement.scrollWidth, over: over.slice(0, 5), bg: getComputedStyle(document.body).backgroundColor };
    });
    // The page width decides; the list of wide elements is only there to say where to look.
    check(fit.scroll <= 375, 'on a 375 px phone nothing scrolls sideways — wide tables scroll inside their own box', `page ${fit.scroll} px${fit.scroll > 375 ? `; look at: ${fit.over.join(', ')}` : ''}`);
    const ordersBox = await p3.evaluate(() => {
      const wrap = document.querySelector('#orders-table')?.closest('.table-wrap');
      return wrap ? { region: wrap.getAttribute('role'), focusable: wrap.tabIndex === 0, label: wrap.getAttribute('aria-labelledby') } : null;
    });
    check(ordersBox?.region === 'region' && ordersBox.focusable && ordersBox.label === 'orders-h', 'the orders table’s scroll box is a labelled region the keyboard can scroll');
    await p3.getByRole('button', { name: 'اردو' }).click();
    await p3.locator('#donate').getByRole('button', { name: 'FinFusion سے عطیہ دیں' }).waitFor({ timeout: 15_000 });
    const rtlWidth = await p3.evaluate(() => document.documentElement.scrollWidth);
    check(rtlWidth <= 375, 'and in Urdu, right to left, neither', `page ${rtlWidth} px`);
    const light = await browser.newContext({ colorScheme: 'light' });
    const p4 = await light.newPage();
    await p4.goto(SHOP);
    const lightBg = await p4.evaluate(() => getComputedStyle(document.body).backgroundColor);
    check(fit.bg !== lightBg, 'dark mode follows the system setting', `${lightBg} → ${fit.bg}`);
    await phone.close();
    await light.close();
  } finally {
    await browser.close();
  }
}

// --- Run ------------------------------------------------------------------------------------------

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'ff-demo-shop-'));
  const configPath = join(dir, 'config.json');
  let running = null;
  try {
    console.log(`Demo shop walk — FinFusion at ${WEB} (API ${GW}); the shop at ${SHOP}`);
    const cfg = setup(configPath);
    running = await startShop(configPath);
    const ff = createServerClient({ keyId: cfg.keyId, secret: cfg.secret, apiUrl: GW });

    await served(cfg, running.up);
    const orders = await ordersAndWebhooks(cfg, ff);
    await settleRefundDispute(cfg, ff, orders);
    await buttonApi(cfg);
    await inBrowser(cfg, ff);
  } catch (e) {
    failed++;
    failures.push(`crashed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    console.log(`  FAIL crashed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    if (running) console.log(`  shop log: ${running.log().trim().slice(-600)}`);
  } finally {
    running?.child.kill();
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

await main();
