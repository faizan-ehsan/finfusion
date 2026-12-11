/**
 * k6 test for the card authorization decision.
 *
 * Required by `roadmap/phases/P05-cards.md` Backend Requirements:
 * "Auth decision <50 ms evaluating controls + balance."
 *
 * Run:
 *   k6 run k6/card-authorize.js
 *   k6 run -e GW=http://localhost:8080/api/v1 k6/card-authorize.js
 *
 * The stack must be up and seeded (`powershell -File scripts/restart-all.ps1`).
 *
 * ## The budget is on the *decision*, so the decision is what gets measured
 *
 * `POST /card-network/authorize` does four things: resolve the card by token,
 * evaluate the controls, post a hold to the ledger over HTTP, and write two rows.
 * Only the second is what P05 budgets at 50 ms — `evaluateControls` is a pure
 * function over facts already loaded, and the service times exactly that with
 * `finfusion_card_decision_seconds`, whose buckets are centred on 50 ms for this
 * reason.
 *
 * Reporting the HTTP round trip as "the decision" would be the easy version and
 * a false one: it includes a cross-service ledger write that has its own budget,
 * and it would either fail a decision that is fine or pass one that is not,
 * depending on how the ledger felt that minute.
 *
 * So this file measures both and labels them:
 *
 *  - **`decision`** — read from the service's own histogram, before and after.
 *    This is the number P05 names, and the threshold is on this.
 *  - **`authorize`** — the end-to-end HTTP time a merchant experiences. Reported
 *    with a much looser bound, because it is a different claim.
 *
 * ## Every hold is released
 *
 * An authorization holds real money. A run of 200 iterations against one card
 * would exhaust the wallet and spend the rest of the test measuring
 * `insufficient_funds` — which is a decline, is fast, and would flatter the
 * numbers while testing nothing.
 *
 * So each iteration authorizes and then voids. The void is *not* timed: it is
 * housekeeping, and including it would measure two endpoints as one.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const GW = __ENV.GW || 'http://localhost:8080/api/v1';
/** The card service's own root, for its `/metrics`. Not behind the gateway. */
const CARD_ROOT = __ENV.CARD_URL || 'http://localhost:3008';
const EMAIL = __ENV.EMAIL || 'ayesha@finfusion.local';
const PASSWORD = __ENV.SEED_PASSWORD || 'Sup3rSecret!23';

/** P05 §Backend. Milliseconds. */
const BUDGET_MS = Number(__ENV.BUDGET_MS || 50);

/**
 * M05 §1 "Performance: auth decision p99 <80 ms" — the tail, which P05's p95
 * budget says nothing about. Added to the verdict in P5.11; the script printed
 * the p99 and never judged it, which is a number without a claim.
 */
const P99_BUDGET_MS = Number(__ENV.P99_BUDGET_MS || 80);

const authorizeLatency = new Trend('card_authorize_duration', true);
const approved = new Counter('card_authorize_approved');
const declined = new Counter('card_authorize_declined');
const challenged = new Counter('card_authorize_challenged');

export const options = {
  scenarios: {
    /*
     * A rate, not as many as a VU can push.
     *
     * The decision is CPU-bound and the hold is a network write, so a
     * `constant-vus` run would queue on the ledger and measure the queue. Ten
     * authorizations a second from a handful of VUs is a busy card programme and
     * well within what one Node process should answer inside its budget.
     */
    steady: {
      executor: 'constant-arrival-rate',
      rate: 10,
      timeUnit: '1s',
      duration: '20s',
      preAllocatedVUs: 5,
      maxVUs: 20,
      exec: 'authorize',
    },
  },
  thresholds: {
    // The end-to-end figure, loose on purpose: it contains a ledger round trip.
    card_authorize_duration: ['p(95)<1500'],
    checks: ['rate>0.99'],
  },
};

function login() {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = http.post(`${GW}/auth/login`, JSON.stringify({ email: EMAIL, password: PASSWORD }), {
      headers: { 'content-type': 'application/json' },
    });
    if (res.status >= 200 && res.status < 300) return res.json('accessToken');
    if (res.status !== 429) {
      throw new Error(`Cannot sign in (${res.status}). Is the stack up and seeded? ${res.body}`);
    }
    // The auth limiter, tripped by the verification scripts that have been
    // logging in all session. Waiting it out beats failing at a stage this test
    // is not even measuring — see the same note in `bill-fetch.js`.
    sleep(attempt * 10);
  }
  throw new Error('Still rate-limited after five attempts — wait a minute and re-run.');
}

/**
 * One reading of the decision histogram, as a cumulative count-and-sum pair per
 * bucket.
 *
 * Parsed out of the Prometheus text exposition rather than inferred, because the
 * quantile has to be computed over the *difference* between two readings: the
 * histogram is cumulative for the life of the process, and this run is not the
 * only thing that has ever authorized a card on this stack.
 */
function readDecisionHistogram() {
  const res = http.get(`${CARD_ROOT}/metrics`);
  if (res.status !== 200) return null;

  const buckets = [];
  let count = 0;
  let sum = 0;

  for (const line of String(res.body).split('\n')) {
    if (line.startsWith('finfusion_card_decision_seconds_bucket')) {
      const le = /le="([^"]+)"/.exec(line);
      const value = Number(line.trim().split(/\s+/).pop());
      /*
       * `le` is kept as the **string** Prometheus wrote.
       *
       * The last bucket's boundary is `+Inf`, and `Number('+Inf')` is `NaN`.
       * k6 serialises whatever `setup()` returns to JSON, and JSON has no NaN —
       * so the first version of this file died with
       * `error marshaling setup() data to JSON: json: unsupported value: NaN`
       * after a successful setup, having authorized nothing and reported
       * INCONCLUSIVE. Parsing is deferred to `boundary()` below, where the
       * infinite case is handled on purpose rather than by accident.
       */
      if (le && Number.isFinite(value)) buckets.push({ le: le[1], value });
    } else if (line.startsWith('finfusion_card_decision_seconds_count')) {
      count = Number(line.trim().split(/\s+/).pop());
    } else if (line.startsWith('finfusion_card_decision_seconds_sum')) {
      sum = Number(line.trim().split(/\s+/).pop());
    }
  }

  return buckets.length ? { buckets, count, sum } : null;
}

/** A Prometheus `le` label as a number. `+Inf` is infinite, not NaN. */
function boundary(le) {
  return le === '+Inf' ? Infinity : Number(le);
}

/**
 * The p95 of the decisions that happened *between* two readings.
 *
 * Linear interpolation inside the containing bucket, the same arithmetic
 * `histogram_quantile` does — so the number here and the number on the Grafana
 * panel are the same number, computed the same way. Returns null when the
 * window is empty rather than reporting a zero, because "no decisions were
 * made" and "every decision took no time" must not look alike.
 */
function quantileBetween(before, after, q) {
  if (!before || !after) return null;
  const total = after.count - before.count;
  if (total <= 0) return null;

  const deltas = after.buckets.map((b, i) => ({
    le: boundary(b.le),
    cumulative: b.value - (before.buckets[i]?.value ?? 0),
  }));

  const target = total * q;
  let previousLe = 0;
  let previousCumulative = 0;

  for (const bucket of deltas) {
    if (bucket.cumulative >= target) {
      // The `+Inf` bucket has no upper bound to interpolate towards, so the
      // most that can honestly be said is "at least the previous boundary".
      if (!Number.isFinite(bucket.le)) return previousLe;
      const inBucket = bucket.cumulative - previousCumulative;
      if (inBucket <= 0) return bucket.le;
      const fraction = (target - previousCumulative) / inBucket;
      return previousLe + (bucket.le - previousLe) * fraction;
    }
    previousLe = Number.isFinite(bucket.le) ? bucket.le : previousLe;
    previousCumulative = bucket.cumulative;
  }
  return previousLe;
}

export function setup() {
  const token = login();
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };

  /*
   * One card, created once.
   *
   * Issuing mints a PAN, seals two secrets and writes four rows. Doing it per
   * iteration would make this a test of `POST /cards`, which has no 50 ms
   * budget and is not what P05 asks about.
   */
  const created = http.post(
    `${GW}/cards`,
    JSON.stringify({ type: 'virtual', asset: 'USD', label: 'k6 authorize' }),
    { headers: { ...headers, 'idempotency-key': `k6-card-${Date.now()}` } },
  );
  if (created.status >= 300) {
    throw new Error(`Could not issue a card (${created.status}): ${created.body}`);
  }

  const merchants = http.get(`${GW}/cards/merchants`, { headers });
  /*
   * A merchant that neither declines nor challenges, chosen from the catalogue
   * rather than hard-coded.
   *
   * `mrc-offline-outage` always declines and `mrc-streamly` always challenges.
   * Either would turn this into a test of the error path — fast, green, and
   * measuring nothing. Reading the flags is also how the script stays correct if
   * the seed changes.
   */
  const plain = (merchants.json('data') || []).find(
    (m) => !m.alwaysDeclines && !m.alwaysChallenges && m.country === 'PK',
  );
  if (!plain) throw new Error('No plain domestic merchant seeded — run `node scripts/seed.js`.');

  return {
    token,
    networkToken: created.json('networkToken'),
    merchantId: plain.id,
    // A reading taken before any load, so the quantile below covers this run
    // only.
    before: readDecisionHistogram(),
  };
}

export function authorize(data) {
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${data.token}`,
  };

  /*
   * A small amount, and a POS channel.
   *
   * Under 50.00 and card-present, so `needsThreeDs` does not fire — a challenge
   * returns in a millisecond without holding anything, which would make the run
   * look fast for the wrong reason.
   */
  const res = http.post(
    `${GW}/card-network/authorize`,
    JSON.stringify({
      token: data.networkToken,
      merchantId: data.merchantId,
      amount: '1.00',
      asset: 'USD',
      channel: 'pos',
    }),
    // Required since P5.10. One per iteration: each iteration is a distinct
    // purchase, and reusing a key would measure the replay path (a single
    // indexed read) instead of the decision this script exists to time.
    { headers: { ...headers, 'idempotency-key': `k6-auth-${__VU}-${__ITER}-${Date.now()}` } },
  );

  authorizeLatency.add(res.timings.duration);

  const status = res.json('status');
  if (status === 'approved') approved.add(1);
  else if (status === 'pending_3ds') challenged.add(1);
  else declined.add(1);

  check(res, {
    // 200 approved, 402 declined, 403 control-blocked — all legitimate answers
    // from a card network's point of view. A 500 is not, and neither is a 404.
    'answered, not errored': (r) => [200, 201, 402, 403].includes(r.status),
  });

  // Housekeeping, deliberately untimed: give the money back so the next
  // iteration is not measuring an exhausted wallet.
  if (status === 'approved') {
    http.post(
      `${GW}/card-network/void`,
      JSON.stringify({ authorizationId: res.json('authorizationId') }),
      { headers: { ...headers, 'idempotency-key': `k6-void-${__VU}-${__ITER}-${Date.now()}` } },
    );
  }
}

export function handleSummary(data) {
  const after = readDecisionHistogram();
  const p95 = quantileBetween(data.setup_data?.before, after, 0.95);
  const p99 = quantileBetween(data.setup_data?.before, after, 0.99);

  const e2e = data.metrics.card_authorize_duration?.values?.['p(95)'];
  const ok = data.metrics.card_authorize_approved?.values?.count ?? 0;
  const no = data.metrics.card_authorize_declined?.values?.count ?? 0;

  const ms = (seconds) => (seconds === null ? null : Math.round(seconds * 1000));
  const decisionP95 = ms(p95);
  const decisionP99 = ms(p99);

  /*
   * The verdict is on the decision, and it refuses to guess.
   *
   * A null p95 means the histogram did not move — the service was restarted
   * mid-run, or `/metrics` was unreachable, or nothing was authorized. Printing
   * "0 ms, PASS" for any of those would be the worst outcome this file could
   * produce, because it is the one somebody would believe.
   */
  let verdict;
  if (decisionP95 === null) {
    verdict =
      `INCONCLUSIVE — no decisions observed on ${CARD_ROOT}/metrics.\n` +
      '  The card service may have restarted mid-run, or its metrics route is unreachable.';
  } else if (decisionP95 > BUDGET_MS) {
    verdict = `FAIL — decision p95 ${decisionP95} ms exceeds the ${BUDGET_MS} ms budget (P05 §Backend)`;
  } else if (decisionP99 !== null && decisionP99 > P99_BUDGET_MS) {
    verdict = `FAIL — decision p99 ${decisionP99} ms exceeds the ${P99_BUDGET_MS} ms budget (M05 §1)`;
  } else {
    verdict =
      `PASS — decision p95 ${decisionP95} ms (budget ${BUDGET_MS}, P05) and ` +
      `p99 ${decisionP99 ?? '—'} ms (budget ${P99_BUDGET_MS}, M05 §1)`;
  }

  return {
    stdout:
      `\n  card authorization\n` +
      `    decision p95   ${decisionP95 === null ? '—' : `${decisionP95} ms`}` +
      `   (p99 ${ms(p99) === null ? '—' : `${ms(p99)} ms`})   <- the budgeted number\n` +
      `    end-to-end p95 ${e2e ? Math.round(e2e) : '—'} ms   (includes the ledger hold)\n` +
      `    ${ok} approved, ${no} declined\n` +
      `  ${verdict}\n\n`,
  };
}
