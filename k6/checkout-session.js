/**
 * k6 test for creating a checkout session through the signed server API.
 *
 * Required by `roadmap/modules/M06-merchant-suite.md` §1 Performance:
 * "checkout create <200 ms".
 *
 * Run:
 *   k6 run k6/checkout-session.js
 *   k6 run -e GW=http://localhost:8080/api/v1 -e RATE=8 k6/checkout-session.js
 *
 * The stack must be up and seeded (`powershell -File scripts/restart-all.ps1`,
 * `node scripts/seed.js`).
 *
 * ## What is measured, and how it is labelled
 *
 * `POST /merchant-api/checkout/sessions` is what a shop's server calls when a
 * customer clicks "Pay", so its latency is the wait before the checkout opens.
 * Two numbers, kept apart:
 *
 *  - **`create`** — the HTTP round trip as the shop's server sees it: the
 *    gateway, the HMAC check (timestamp, nonce stored once, signature), the
 *    idempotency record and the session insert. This is the number M06 budgets,
 *    and the threshold is on it — a merchant waits for all of it.
 *  - **`service`** — the merchant service's own histogram,
 *    `finfusion_merchant_checkout_create_seconds` (the Grafana panel), read
 *    before and after the run, so the quantile covers this run only. It times
 *    `SessionsService.create` alone, which tells a slow gateway or signature
 *    check apart from a slow session.
 *
 * ## The run is honest about what it creates
 *
 * Test mode only. A business named "k6 checkout bench" is found or made for the
 * seeded owner (test mode needs no verification), and a **test** API key with
 * only `checkout:write` is issued for the run and revoked in `teardown`, so no
 * key outlives it. Sessions created in test mode move no money and expire on
 * their own. Every request carries a fresh nonce and its own Idempotency-Key:
 * reusing either would measure the replay path, not a creation.
 *
 * The rate stays under the 600-a-minute limit per key on purpose — a run that
 * trips the limiter measures 429s.
 */
import http from 'k6/http';
import crypto from 'k6/crypto';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const GW = __ENV.GW || 'http://localhost:8080/api/v1';
/** The merchant service's own root, for its `/metrics`. Not behind the gateway. */
const MERCHANT_ROOT = __ENV.MERCHANT_URL || 'http://localhost:3009';
const EMAIL = __ENV.EMAIL || 'usman@finfusion.local';
const PASSWORD = __ENV.SEED_PASSWORD || 'Sup3rSecret!23';
const RATE = Number(__ENV.RATE || 8);

/** M06 §1. Milliseconds, at p95. */
const BUDGET_MS = Number(__ENV.BUDGET_MS || 200);
const SHOP = 'k6 checkout bench';

/** The path the gateway is mounted under, which is part of what is signed. */
const PREFIX = GW.replace(/^https?:\/\/[^/]+/, '');

const createLatency = new Trend('checkout_create_duration', true);
const created = new Counter('checkout_created');
const refused = new Counter('checkout_refused');

export const options = {
  scenarios: {
    steady: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: '30s',
      preAllocatedVUs: 4,
      maxVUs: 16,
      exec: 'create',
    },
  },
  thresholds: {
    checkout_create_duration: [`p(95)<${BUDGET_MS}`],
    checks: ['rate>0.99'],
  },
};

function json(res) {
  try {
    return res.json();
  } catch {
    return null;
  }
}

function login() {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = http.post(`${GW}/auth/login`, JSON.stringify({ email: EMAIL, password: PASSWORD }), {
      headers: { 'content-type': 'application/json' },
    });
    if (res.status >= 200 && res.status < 300) return res.json('accessToken');
    if (res.status !== 429) throw new Error(`Cannot sign in (${res.status}). Is the stack up and seeded? ${res.body}`);
    sleep(attempt * 10);
  }
  throw new Error('Still rate-limited after five attempts — wait a minute and re-run.');
}

/** The signature the server API checks (`services/merchant/src/api-keys/signing.ts`). */
function signed(method, path, body, key) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = `k6${__VU}x${__ITER}x${Date.now()}x${Math.random().toString(36).slice(2, 10)}`.slice(0, 64);
  const bodyHash = crypto.sha256(body, 'hex');
  const signature = crypto.hmac('sha256', key.secret, `${timestamp}.${nonce}.${method}.${path}.${bodyHash}`, 'hex');
  return {
    'content-type': 'application/json',
    'x-ff-key': key.keyId,
    'x-ff-timestamp': timestamp,
    'x-ff-nonce': nonce,
    'x-ff-signature': `v1=${signature}`,
  };
}

/** One reading of the creation histogram, as cumulative buckets (see `card-authorize.js`). */
function readHistogram() {
  const res = http.get(`${MERCHANT_ROOT}/metrics`);
  if (res.status !== 200) return null;
  const buckets = [];
  let count = 0;
  for (const line of String(res.body).split('\n')) {
    if (line.startsWith('finfusion_merchant_checkout_create_seconds_bucket')) {
      const le = /le="([^"]+)"/.exec(line);
      const value = Number(line.trim().split(/\s+/).pop());
      // `le` stays the string Prometheus wrote: `+Inf` would be NaN, and setup data is JSON.
      if (le && Number.isFinite(value)) buckets.push({ le: le[1], value });
    } else if (line.startsWith('finfusion_merchant_checkout_create_seconds_count')) {
      count = Number(line.trim().split(/\s+/).pop());
    }
  }
  return buckets.length ? { buckets, count } : null;
}

const boundary = (le) => (le === '+Inf' ? Infinity : Number(le));

/** `histogram_quantile` over the difference of two readings; null when nothing happened in between. */
function quantileBetween(before, after, q) {
  if (!before || !after) return null;
  const total = after.count - before.count;
  if (total <= 0) return null;
  const target = total * q;
  let previousLe = 0;
  let previousCumulative = 0;
  for (let i = 0; i < after.buckets.length; i++) {
    const le = boundary(after.buckets[i].le);
    const cumulative = after.buckets[i].value - (before.buckets[i] ? before.buckets[i].value : 0);
    if (cumulative >= target) {
      if (!Number.isFinite(le)) return previousLe;
      const inBucket = cumulative - previousCumulative;
      if (inBucket <= 0) return le;
      return previousLe + (le - previousLe) * ((target - previousCumulative) / inBucket);
    }
    previousLe = Number.isFinite(le) ? le : previousLe;
    previousCumulative = cumulative;
  }
  return previousLe;
}

export function setup() {
  const token = login();
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };

  const mine = http.get(`${GW}/merchants`, { headers });
  let shop = ((json(mine) || {}).data || []).find((m) => m.displayName === SHOP);
  if (!shop) {
    const made = http.post(`${GW}/merchants`, JSON.stringify({ displayName: SHOP, country: 'PK', defaultAsset: 'USD' }), { headers });
    if (made.status >= 300) throw new Error(`Could not register the bench business (${made.status}): ${made.body}`);
    shop = json(made);
  }

  const issued = http.post(
    `${GW}/merchants/${shop.id}/api-keys`,
    JSON.stringify({ name: `k6 ${new Date().toISOString()}`, mode: 'test', permissions: ['checkout:write'] }),
    { headers },
  );
  if (issued.status >= 300) throw new Error(`Could not issue a test key (${issued.status}): ${issued.body}`);
  const key = json(issued);
  if (!/^ffk_test_/.test(key.keyId || '')) throw new Error('The key that came back is not a test key — stopping.');

  return {
    token,
    merchantId: shop.id,
    key: { id: key.id, keyId: key.keyId, secret: key.secret },
    before: readHistogram(),
  };
}

export function create(data) {
  const path = `${PREFIX}/merchant-api/checkout/sessions`;
  const body = JSON.stringify({
    asset: 'USD',
    lineItems: [
      { name: 'Chai', quantity: 2, unitAmount: '6.50' },
      { name: 'Clay cup', quantity: 1, unitAmount: '12.00' },
    ],
    orderReference: `k6-${__VU}-${__ITER}`,
    successUrl: 'http://localhost:4100/thanks',
  });
  const res = http.post(`${GW}/merchant-api/checkout/sessions`, body, {
    headers: { ...signed('POST', path, body, data.key), 'idempotency-key': `k6-session-${__VU}-${__ITER}-${Date.now()}` },
  });

  createLatency.add(res.timings.duration);
  if (res.status === 201 || res.status === 200) created.add(1);
  else refused.add(1);

  check(res, {
    'created': (r) => r.status === 201 || r.status === 200,
    'a session the customer can open': (r) => /\/checkout\/[0-9a-f-]{36}$/.test(String((json(r) || {}).url || '')),
  });
}

export function teardown(data) {
  // No key outlives the run that made it.
  http.del(`${GW}/merchants/${data.merchantId}/api-keys/${data.key.id}`, null, {
    headers: { authorization: `Bearer ${data.token}` },
  });
}

export function handleSummary(data) {
  const after = readHistogram();
  const ms = (s) => (s === null ? null : Math.round(s * 1000));
  const serviceP95 = ms(quantileBetween(data.setup_data ? data.setup_data.before : null, after, 0.95));
  const v = data.metrics.checkout_create_duration ? data.metrics.checkout_create_duration.values : {};
  const p95 = v['p(95)'] === undefined ? null : Math.round(v['p(95)']);
  const p50 = v.med === undefined ? null : Math.round(v.med);
  const ok = data.metrics.checkout_created ? data.metrics.checkout_created.values.count : 0;
  const no = data.metrics.checkout_refused ? data.metrics.checkout_refused.values.count : 0;

  let verdict;
  if (p95 === null || ok === 0) verdict = 'INCONCLUSIVE — no session was created. Is the stack up and seeded?';
  else if (no > 0) verdict = `FAIL — ${no} of ${ok + no} creations were refused`;
  else if (p95 > BUDGET_MS) verdict = `FAIL — create p95 ${p95} ms exceeds the ${BUDGET_MS} ms budget (M06 §1)`;
  else verdict = `PASS — create p95 ${p95} ms (budget ${BUDGET_MS} ms, M06 §1)`;

  return {
    stdout:
      `\n  checkout session creation (server API, HMAC-signed)\n` +
      `    create p95   ${p95 === null ? '—' : `${p95} ms`}   (median ${p50 === null ? '—' : `${p50} ms`})   <- the budgeted number\n` +
      `    service p95  ${serviceP95 === null ? '—' : `${serviceP95} ms`}   (SessionsService.create alone, from its histogram)\n` +
      `    ${ok} created, ${no} refused, at ${RATE}/s\n` +
      `  ${verdict}\n\n`,
  };
}
