#!/usr/bin/env node
/**
 * Chai & Clay — a FinFusion demo shop (P6.9; P06 "demo shop for testing";
 * ADR-016 "a separate, deliberately tiny app").
 *
 * A merchant's whole integration, on its own origin, the way the docs tell a
 * merchant to build it:
 *
 * - **The page** loads the JS SDK from FinFusion with a script tag, opens the
 *   checkout widget for a cart, and shows a pay button for a donation.
 * - **This server** prices the cart itself and creates the checkout session
 *   with the signed server API — the page never decides an amount; confirms a
 *   payment from the server API before calling an order paid; refunds through
 *   the API; and receives webhooks, refusing any whose signature does not verify.
 *
 * No framework, no build, no database: node:http and an in-memory order book.
 * The credentials come from `config.local.json`, which `scripts/demo-shop-setup.mjs`
 * writes for a fresh sandbox business. Test mode only — it never holds a live key.
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { FinFusionApiError, FinFusionSignatureError, createServerClient, verifyWebhook } from '@finfusion/sdk-js/server';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, 'public');
const configPath = process.env.DEMO_SHOP_CONFIG ?? join(here, '..', 'config.local.json');

function loadConfig() {
  const file = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
  const cfg = {
    port: Number(process.env.DEMO_SHOP_PORT ?? file.port ?? 4400),
    shopUrl: process.env.DEMO_SHOP_URL ?? file.shopUrl ?? 'http://localhost:4400',
    webUrl: process.env.FF_WEB_URL ?? file.webUrl ?? 'http://localhost:3000',
    apiUrl: process.env.FF_API_URL ?? file.apiUrl ?? 'http://localhost:8080/api/v1',
    keyId: process.env.FF_KEY_ID ?? file.keyId,
    secret: process.env.FF_KEY_SECRET ?? file.secret,
    webhookSecret: process.env.FF_WEBHOOK_SECRET ?? file.webhookSecret,
    buttonId: process.env.FF_BUTTON_ID ?? file.buttonId ?? null,
  };
  if (cfg.keyId && !cfg.keyId.startsWith('ffk_test_')) {
    throw new Error('The demo shop runs in test mode only: give it an ffk_test_ key.');
  }
  return cfg;
}

const cfg = loadConfig();
const configured = Boolean(cfg.keyId && cfg.secret && cfg.webhookSecret);
const ff = configured ? createServerClient({ keyId: cfg.keyId, secret: cfg.secret, apiUrl: cfg.apiUrl }) : null;

/** The shop's own catalogue. Prices live here, on the server, and nowhere else. */
const CATALOG = [
  { sku: 'chai', price: '6.50', name: { en: 'Kashmiri chai, 250 g', ur: 'کشمیری چائے، 250 گرام' } },
  { sku: 'mug', price: '14.00', name: { en: 'Hand-thrown clay mug', ur: 'ہاتھ سے بنا مٹی کا مگ' } },
  { sku: 'kettle', price: '42.00', name: { en: 'Copper kettle', ur: 'تانبے کی کیتلی' } },
];

/** orderId -> order. A real shop has a database; a demo has a Map. */
const orders = new Map();
/** Webhook events received, newest first, de-duplicated by event id. */
const events = [];
const seenEvents = new Set();

// --- HTTP plumbing -----------------------------------------------------------------------------

const MAX_BODY = 64 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' || Buffer.isBuffer(body) ? headers['content-type'] ?? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    ...headers,
  });
  res.end(payload);
}

async function json(req) {
  const raw = await readBody(req);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Body must be JSON'), { status: 400 });
  }
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function serveStatic(res, path) {
  const file = normalize(join(publicDir, path === '/' ? 'index.html' : path));
  if (!file.startsWith(publicDir) || !existsSync(file)) return send(res, 404, { error: 'Not found' });
  const headers = { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' };
  if (file.endsWith('.html')) {
    // The page may run the SDK from FinFusion's origin and talk to it, and nothing else.
    headers['content-security-policy'] = [
      "default-src 'self'",
      `script-src 'self' ${new URL(cfg.webUrl).origin}`,
      `connect-src 'self' ${new URL(cfg.webUrl).origin} ${new URL(cfg.apiUrl).origin}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join('; ');
  }
  return send(res, 200, readFileSync(file), headers);
}

// --- Orders -------------------------------------------------------------------------------------

function cents(v) {
  const [w, f = ''] = String(v).split('.');
  return BigInt(w) * 100n + BigInt((f + '00').slice(0, 2));
}

function major(c) {
  const neg = c < 0n;
  const a = neg ? -c : c;
  return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
}

function orderView(o) {
  return {
    id: o.id,
    items: o.items,
    total: o.total,
    status: o.status,
    sessionId: o.sessionId,
    paymentId: o.paymentId,
    refunded: o.refunded,
    dispute: o.dispute,
    paidVia: o.paidVia,
    createdAt: o.createdAt,
  };
}

async function createOrder(body) {
  const lang = body.lang === 'ur' ? 'ur' : 'en';
  const lines = Array.isArray(body.items) ? body.items : [];
  const items = [];
  for (const l of lines) {
    const product = CATALOG.find((p) => p.sku === l?.sku);
    const qty = Number(l?.qty);
    if (!product || !Number.isInteger(qty) || qty < 1 || qty > 10) {
      throw Object.assign(new Error('Each item needs a product from the catalogue and a quantity from 1 to 10'), { status: 400 });
    }
    items.push({ sku: product.sku, name: product.name[lang], qty, unitPrice: product.price });
  }
  if (items.length === 0) throw Object.assign(new Error('The cart is empty'), { status: 400 });
  const total = major(items.reduce((s, i) => s + cents(i.unitPrice) * BigInt(i.qty), 0n));
  const id = `ord_${randomUUID().slice(0, 8)}`;
  const session = await ff.checkoutSessions.create(
    {
      asset: 'USD',
      lineItems: items.map((i) => ({ name: i.name, quantity: i.qty, unitAmount: i.unitPrice })),
      orderReference: id,
      description: `Chai & Clay order ${id}`,
      successUrl: `${cfg.shopUrl}/?order=${id}`,
      cancelUrl: `${cfg.shopUrl}/?order=${id}&canceled=1`,
      metadata: { orderId: id },
    },
    // One session per order, however often the browser retries the request.
    { idempotencyKey: `order-${id}` },
  );
  if (session.amount !== total) {
    // FinFusion totals the lines itself; if the two disagree, something is wrong on one side — refuse to sell.
    throw Object.assign(new Error(`Total mismatch: shop ${total}, checkout ${session.amount}`), { status: 500 });
  }
  const order = { id, items, total, status: 'pending', sessionId: session.id, paymentId: null, refunded: '0.00', dispute: null, paidVia: null, createdAt: new Date().toISOString() };
  orders.set(id, order);
  return order;
}

/**
 * Asks FinFusion — not the browser — whether an order is paid. The checkout
 * widget's "completed" is a hint to look; this is the look.
 */
async function confirmOrder(order) {
  if (order.status !== 'pending') return order;
  const session = await ff.checkoutSessions.retrieve(order.sessionId);
  if (session.status === 'completed' && session.paymentId) {
    const payment = await ff.payments.retrieve(session.paymentId);
    if (payment.status === 'succeeded' && payment.amount === order.total && payment.asset === 'USD') {
      order.status = 'paid';
      order.paymentId = payment.id;
      order.paidVia = order.paidVia ?? 'api';
    }
  } else if (session.status === 'expired' || session.status === 'canceled') {
    order.status = 'abandoned';
  }
  return order;
}

async function refundOrder(order, body) {
  if (!order.paymentId) throw Object.assign(new Error('Only a paid order can be refunded'), { status: 409 });
  const amount = typeof body.amount === 'string' && body.amount ? body.amount : undefined;
  const refund = await ff.refunds.create(
    { paymentId: order.paymentId, ...(amount ? { amount } : {}), reason: 'Refunded from the demo shop' },
    { idempotencyKey: `refund-${order.id}-${amount ?? 'full'}-${order.refunded}` },
  );
  return refund;
}

// --- Webhooks -----------------------------------------------------------------------------------

function findOrder(predicate) {
  for (const o of orders.values()) if (predicate(o)) return o;
  return null;
}

function applyEvent(event) {
  const d = event.data ?? {};
  if (event.type === 'payment.succeeded') {
    const order = d.orderReference ? orders.get(d.orderReference) : null;
    if (order && d.amount === order.total) {
      order.status = order.status === 'pending' ? 'paid' : order.status;
      order.paymentId = d.id;
      order.paidVia = order.paidVia ?? 'webhook';
    }
  } else if (event.type === 'refund.succeeded') {
    const order = findOrder((o) => o.paymentId === d.paymentId);
    if (order) {
      order.refunded = major(cents(order.refunded) + cents(d.amount));
      order.status = cents(order.refunded) >= cents(order.total) ? 'refunded' : 'partially_refunded';
    }
  } else if (event.type.startsWith('dispute.')) {
    const order = findOrder((o) => o.paymentId === d.paymentId);
    if (order) order.dispute = { id: d.id, state: d.state, amount: d.amount };
  }
}

async function receiveWebhook(req, res) {
  const raw = await readBody(req);
  let event;
  try {
    // The raw bytes, as they arrived: a re-serialised body would not verify.
    event = verifyWebhook(raw, req.headers, cfg.webhookSecret);
  } catch (e) {
    if (e instanceof FinFusionSignatureError) return send(res, 400, { error: e.message });
    throw e;
  }
  const eventId = String(req.headers['x-ff-event-id'] ?? event.id);
  if (!seenEvents.has(eventId)) {
    seenEvents.add(eventId);
    events.unshift({ id: eventId, type: event.type, objectId: event.objectId, mode: event.mode, attempt: Number(req.headers['x-ff-delivery-attempt'] ?? 1), receivedAt: new Date().toISOString() });
    events.length = Math.min(events.length, 100);
    applyEvent(event);
  }
  // Answer at once; a webhook is acknowledged, then handled (docs §4).
  return send(res, 200, { received: true });
}

// --- Routing ------------------------------------------------------------------------------------

async function route(req, res) {
  const url = new URL(req.url ?? '/', cfg.shopUrl);
  const path = url.pathname;

  if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true, configured });
  if (req.method === 'GET' && path === '/config.json') {
    return send(res, 200, {
      webUrl: cfg.webUrl,
      apiUrl: cfg.apiUrl,
      buttonId: cfg.buttonId,
      configured,
      catalog: CATALOG,
    });
  }
  if (path === '/webhooks/finfusion' && req.method === 'POST') {
    if (!configured) return send(res, 503, { error: 'Run the setup first' });
    return receiveWebhook(req, res);
  }

  if (path.startsWith('/api/')) {
    if (!configured) return send(res, 503, { error: 'The demo shop is not set up: run `node scripts/demo-shop-setup.mjs` with the stack up.' });
    if (req.method === 'POST' && path === '/api/orders') return send(res, 201, orderView(await createOrder(await json(req))));
    if (req.method === 'GET' && path === '/api/orders') return send(res, 200, { data: [...orders.values()].reverse().map(orderView) });
    if (req.method === 'GET' && path === '/api/events') return send(res, 200, { data: events });
    const m = path.match(/^\/api\/orders\/(ord_[0-9a-f]{8})(\/confirm|\/refund)?$/);
    if (m) {
      const order = orders.get(m[1]);
      if (!order) return send(res, 404, { error: 'Order not found' });
      if (req.method === 'GET' && !m[2]) return send(res, 200, orderView(order));
      if (req.method === 'POST' && m[2] === '/confirm') return send(res, 200, orderView(await confirmOrder(order)));
      if (req.method === 'POST' && m[2] === '/refund') {
        const refund = await refundOrder(order, await json(req));
        return send(res, 200, { order: orderView(order), refund: { id: refund.id, status: refund.status, amount: refund.amount } });
      }
    }
    return send(res, 404, { error: 'Not found' });
  }

  if (req.method === 'GET') return serveStatic(res, path);
  return send(res, 405, { error: 'Method not allowed' });
}

const server = createServer((req, res) => {
  route(req, res).catch((e) => {
    if (e instanceof FinFusionApiError) return send(res, e.status >= 500 ? 502 : e.status, { error: e.message, code: e.code });
    const status = typeof e?.status === 'number' ? e.status : 500;
    if (status >= 500) console.error(e);
    send(res, status, { error: e instanceof Error ? e.message : 'Something went wrong' });
  });
});

server.listen(cfg.port, '127.0.0.1', () => {
  console.log(`Chai & Clay (FinFusion demo shop) on ${cfg.shopUrl}${configured ? '' : ' — not set up yet: node scripts/demo-shop-setup.mjs'}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
