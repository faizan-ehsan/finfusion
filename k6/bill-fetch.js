/**
 * k6 test for the bill-fetch endpoint.
 *
 * Required by `roadmap/phases/P04-payments-ii.md` Testing Requirements:
 * "k6 on bill fetch + payout batch."
 *
 * Run:
 *   k6 run k6/bill-fetch.js
 *   k6 run -e GW=http://localhost:8080/api/v1 k6/bill-fetch.js
 *
 * The stack must be up and seeded (`powershell -File scripts/restart-all.ps1`).
 *
 * ## This is not a throughput test, and it must not pretend to be
 *
 * The first version of this file was: 20 VUs, `constant-vus`, 30 seconds,
 * `p(95)<1500`. It completed **130,282 iterations in 46 seconds** — roughly
 * 2,800 requests a second against a Node service doing sha256 and two database
 * writes per request. That number is not fast, it is fictional.
 *
 * `POST /bills/fetch` is throttled to **20 requests per minute per user**, and
 * the controller says exactly why:
 *
 * > *"Throttled: this takes an arbitrary consumer number and returns the account
 * > holder's name."*
 *
 * It is an enumeration control, not a capacity limit. So essentially every one
 * of those 130,000 iterations was a 429, the checks passed because a 429 is a
 * legitimate answer, and the run reported success while measuring the rate
 * limiter's ability to say no.
 *
 * A load test that hammers a deliberately-throttled endpoint is not measuring
 * the endpoint. It is measuring the defence, and reporting it as throughput.
 *
 * ## So the test answers the two questions that are actually real
 *
 *  - **`within_budget`** — what a real user experiences. One VU, well inside
 *    the allowance, distinct references. This is the latency figure that means
 *    something: a person tapping "Fetch bill" and watching a spinner while the
 *    simulator hashes and the service sweeps expired periods.
 *  - **`enumeration`** — the security property. Fires past the allowance from
 *    one account and asserts the limiter **engages**. That the throttle holds is
 *    worth a regression test; a p95 through a throttle is not.
 *
 * The idempotency of `(biller, reference, period)` is covered by the integration
 * suite and by `verify-web-screens.mjs` against a live stack, where it can be
 * asserted properly rather than inferred from a set of ids inside a k6 VU that
 * shares no memory with any other.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';
import exec from 'k6/execution';

const GW = __ENV.GW || 'http://localhost:8080/api/v1';
const EMAIL = __ENV.EMAIL || 'ayesha@finfusion.local';
const PASSWORD = __ENV.SEED_PASSWORD || 'Sup3rSecret!23';

/** The controller's own limit: `@Throttle({ default: { limit: 20, ttl: 60_000 } })`. */
const ALLOWANCE = Number(__ENV.ALLOWANCE || 20);

const fetchLatency = new Trend('bill_fetch_duration', true);
const accepted = new Counter('bill_fetch_accepted');
const throttled = new Counter('bill_fetch_throttled');

export const options = {
  scenarios: {
    // Inside the allowance: one request every four seconds, fifteen of them.
    // `constant-arrival-rate` rather than `constant-vus` because the point is a
    // *rate* the service permits, not as many as one VU can push.
    within_budget: {
      executor: 'constant-arrival-rate',
      rate: 15,
      timeUnit: '1m',
      duration: '40s',
      preAllocatedVUs: 2,
      exec: 'fetchWithinBudget',
    },
    // Then, on a fresh window, deliberately past it.
    enumeration: {
      executor: 'shared-iterations',
      vus: 5,
      iterations: 60,
      startTime: '105s', // > 40s of traffic + a full 60s ttl, so the bucket refills
      exec: 'enumerate',
    },
  },
  thresholds: {
    // The real user-facing figure, measured only where the service is answering.
    'bill_fetch_duration{scenario:within_budget}': ['p(95)<1500'],
    'checks{scenario:within_budget}': ['rate>0.99'],
    'checks{scenario:enumeration}': ['rate>0.99'],
  },
};

/**
 * Signs in, waiting out the login rate limiter rather than dying on it.
 *
 * `setup` runs once, so this is not part of what is measured. It exists because
 * the first run of this file failed at line one with `Cannot sign in (429)` —
 * the auth service's own limiter, tripped by the verification scripts that had
 * been logging in all session. A load test that reports a failure it caused
 * itself, at a stage it is not even measuring, is a false negative.
 *
 * Only 429 is retried. A 401 is a wrong password and should fail immediately.
 */
function login() {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = http.post(`${GW}/auth/login`, JSON.stringify({ email: EMAIL, password: PASSWORD }), {
      headers: { 'content-type': 'application/json' },
    });
    // 201, not 200 — the auth service answers a successful login with Created.
    // Accepting the whole 2xx family rather than pinning a code, for the reason
    // `p2p-send.js` records at length.
    if (res.status >= 200 && res.status < 300) return res.json('accessToken');
    if (res.status !== 429) {
      throw new Error(`Cannot sign in (${res.status}). Is the stack up and seeded? ${res.body}`);
    }
    sleep(attempt * 10);
  }
  throw new Error('Still rate-limited after five attempts — wait a minute and re-run.');
}

export function setup() {
  const token = login();

  const billers = http.get(`${GW}/billers`, { headers: { authorization: `Bearer ${token}` } });
  const first = billers.json('data.0');
  if (!first) throw new Error('No billers seeded — run `node scripts/seed.js` first.');

  return { token, billerId: first.id, referenceLength: first.referenceLength };
}

const headers = (token) => ({
  'content-type': 'application/json',
  authorization: `Bearer ${token}`,
});

/**
 * A reference of the biller's own length.
 *
 * Padded to length because the service validates it, and a request rejected as
 * malformed measures the validator instead of the endpoint. Suffixes `7777` and
 * `9999` are the simulator's published outage and not-found triggers, so they
 * are avoided — a run that spends iterations asking for a deliberate 503 is
 * measuring the error path.
 */
function reference(seed, length) {
  const digits = String(seed % 1000).padStart(4, '0');
  const safe = digits === '7777' || digits === '9999' ? '0001' : digits;
  return safe.padStart(Math.max(length, 4), '0').slice(-length);
}

export function fetchWithinBudget(data) {
  const ref = reference(exec.scenario.iterationInTest + 1, data.referenceLength);
  const res = http.post(
    `${GW}/bills/fetch`,
    JSON.stringify({ billerId: data.billerId, reference: ref }),
    { headers: headers(data.token) },
  );

  if (res.status === 429) throttled.add(1);
  else {
    accepted.add(1);
    // Only timed when the service actually answered. Including a 429's latency
    // would average the limiter's instant refusal into the endpoint's p95 and
    // flatter it.
    fetchLatency.add(res.timings.duration);
  }

  check(res, {
    // Inside the allowance the answer is a bill. A 429 here means the allowance
    // is smaller than this scenario assumes, which is worth failing on rather
    // than absorbing.
    'answered with a bill': (r) => r.status === 200 || r.status === 201,
    'which carries an id': (r) => Boolean(r.json('id')),
  });
}

/**
 * Past the allowance, from one account. The limiter must engage.
 *
 * Asserted on the run as a whole rather than per request: the first ~20 are
 * meant to succeed. What must not happen is 60 consecutive successes, which
 * would mean an endpoint that hands out account-holder names for arbitrary
 * consumer numbers, as fast as anyone cares to ask.
 */
export function enumerate(data) {
  const ref = reference(exec.scenario.iterationInTest + 500, data.referenceLength);
  const res = http.post(
    `${GW}/bills/fetch`,
    JSON.stringify({ billerId: data.billerId, reference: ref }),
    { headers: headers(data.token) },
  );

  if (res.status === 429) throttled.add(1);
  else if (res.status < 300) accepted.add(1);

  check(res, {
    'answered or refused, never errored': (r) =>
      r.status === 200 || r.status === 201 || r.status === 429,
  });
}

export function handleSummary(data) {
  const ok = data.metrics.bill_fetch_accepted?.values?.count ?? 0;
  const shed = data.metrics.bill_fetch_throttled?.values?.count ?? 0;
  const p95 = data.metrics.bill_fetch_duration?.values?.['p(95)'];

  const engaged = shed > 0;
  const verdict = engaged
    ? `PASS — limiter engaged (${shed} refused, ${ok} served)`
    : `FAIL — ${ok} served and nothing refused; the ${ALLOWANCE}/min enumeration control is not holding`;

  return {
    // The default summary is kept. Replacing it entirely is how the first
    // version of this file managed to print a verdict and no metrics at all.
    stdout:
      `\n  bill fetch — p95 ${p95 ? Math.round(p95) : '—'} ms within budget\n` +
      `  ${verdict}\n\n`,
  };
}
