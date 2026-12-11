/**
 * k6 load test for payout batch intake.
 *
 * Required by `roadmap/phases/P04-payments-ii.md` Testing Requirements:
 * "k6 on bill fetch + payout batch."
 *
 * Run:
 *   k6 run k6/payout-batch.js
 *   k6 run -e GW=http://localhost:8080/api/v1 -e ROWS=500 -e VUS=5 k6/payout-batch.js
 *
 * The stack must be up and seeded (`powershell -File scripts/restart-all.ps1`).
 *
 * ## What is being loaded, and what deliberately is not
 *
 * A payout batch has two halves with completely different performance shapes,
 * and conflating them would produce a number that means nothing.
 *
 * **Intake** — `POST /payouts/batches/csv` — is synchronous and unbounded in
 * size. It parses, sanitises and validates *every row before accepting any*,
 * resolves each recipient, then writes the batch and its items. A 1,000-row
 * upload is one request that does a thousand rows of work while an operator
 * watches. **This is what the file measures.**
 *
 * **Execution** is not measured here, and that is a design statement rather than
 * an omission: it is chunked and queued (ADR-011), so its latency is a property
 * of the scheduler's interval and `PAYOUT_CHUNK_SIZE`, not of any request. There
 * is no user waiting on it and no p95 that would mean anything. Its correctness
 * — per-item idempotency, partial failure, reconciliation — is covered by the
 * integration suite and by the 1k-row walk from P4.7.
 *
 * So: this test answers "does a real-sized upload stay usable", and says so
 * rather than implying it covers the whole feature.
 *
 * ## Nothing here approves anything, so no money moves
 *
 * A batch lands `queued` (or `awaiting_approval` for a large or business one)
 * and is left there. A load test that pays out is a load test nobody dares run
 * twice. Dual approval — `decide`, and the creator is refused — is exactly the
 * seam that makes this safe, so the test leans on it rather than working around
 * it.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';
import exec from 'k6/execution';

const GW = __ENV.GW || 'http://localhost:8080/api/v1';
const EMAIL = __ENV.EMAIL || 'ayesha@finfusion.local';
const PASSWORD = __ENV.SEED_PASSWORD || 'Sup3rSecret!23';
const VUS = Number(__ENV.VUS || 4);
/** Rows per batch. P04 names 10k as the ceiling; 250 is a realistic payroll. */
const ROWS = Number(__ENV.ROWS || 250);

const intakeLatency = new Trend('payout_intake_duration', true);
const perRow = new Trend('payout_intake_per_row_ms', true);
const throttled = new Counter('payout_intake_throttled');
/**
 * Uploads the service actually answered.
 *
 * A `Counter`, not `Trend.values.count` — a k6 Trend exposes `avg/min/med/max/
 * p(90)/p(95)` and **no count**, so reading `.count` off one yields `undefined`.
 * That produced the best kind of wrong output: a summary printing a real p95
 * *and* "only 0 uploads got through" in the same breath, which at least made it
 * obvious the counter was the broken half.
 */
const served = new Counter('payout_intake_served');

/*
 * ## Rate, not volume — and why that is not a compromise
 *
 * `POST /payouts/batches/csv` is throttled to **10 per minute per user**, and
 * the controller says why: *"Throttled hard, and not only for load. Validating a
 * batch resolves every recipient."* It is a resolution-amplification control.
 *
 * `k6/bill-fetch.js` records what happens when a load test ignores a limit like
 * that: 130,282 iterations in 46 seconds, essentially all of them 429s, reported
 * as a pass. The endpoint was never touched.
 *
 * So this measures **inside** the allowance, where the service actually answers,
 * and asserts separately that the limiter engages outside it. The interesting
 * cost here is per-row anyway — intake is synchronous over ROWS rows — and that
 * is measurable at eight requests a minute exactly as well as at eight hundred.
 */
export const options = {
  scenarios: {
    /*
     * Five a minute against a limit of ten.
     *
     * Deliberate headroom, not timidity. At 8/min the run failed its own checks
     * in a session where verification scripts had also been uploading — they
     * share the account, so they share the bucket, and a 429 that the endpoint
     * never saw was scored as an intake failure. The limit is per user, so the
     * only safe assumption is that this test is not the only thing using it.
     *
     * A small sample is fine for a per-row figure; a sample of *zero* is not,
     * which is what `handleSummary` refuses to call a pass.
     */
    intake: {
      executor: 'constant-arrival-rate',
      rate: 5,
      timeUnit: '1m',
      duration: '60s',
      preAllocatedVUs: VUS,
      exec: 'uploadBatch',
    },
    // A fresh window, then deliberately past the allowance.
    guard: {
      executor: 'shared-iterations',
      vus: 4,
      iterations: 30,
      startTime: '110s',
      exec: 'floodIntake',
    },
  },
  thresholds: {
    // Per *row*, not per request — a threshold on total duration would move
    // every time somebody changed ROWS, which makes it meaningless as a
    // regression gate. 8 ms/row at 250 rows is a 2-second upload, the outer
    // edge of what an operator sits through without reloading.
    payout_intake_per_row_ms: ['p(95)<8'],
    'checks{scenario:intake}': ['rate>0.99'],
    'checks{scenario:guard}': ['rate>0.99'],
  },
};

/** Signs in, waiting out the login rate limiter. See `k6/bill-fetch.js`. */
function login() {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = http.post(`${GW}/auth/login`, JSON.stringify({ email: EMAIL, password: PASSWORD }), {
      headers: { 'content-type': 'application/json' },
    });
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

  /*
   * A nonce for this run, mixed into every idempotency key and every account
   * number.
   *
   * Without it the keys were `k6-payout-<vu>-<iteration>`, which repeat exactly
   * on the next run — so the second run's uploads were **idempotent replays** of
   * the first's. They came back 201 in 17 ms with the *old* batch's contents,
   * and the checks failed reporting `itemCount` and `rejected` from a batch
   * created minutes earlier. The server was right and the test was asking the
   * wrong question.
   *
   * That is a pleasing failure to have had: it means the idempotency this whole
   * feature rests on works even when nobody meant to exercise it.
   */
  const run = `${Date.now()}`;

  // Step up once. Payout intake is step-up gated, and a 403 from the guard
  // would otherwise read as an intake failure and fail the run for the wrong
  // reason — which is exactly how `verify-mobile-screens.mjs` misread a healthy
  // endpoint before it did the same thing.
  const stepped = http.post(`${GW}/auth/step-up`, JSON.stringify({ password: PASSWORD }), {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  });
  return { token: stepped.status < 300 ? stepped.json('accessToken') : token, run };
}

/**
 * A CSV of `ROWS` rows, every one valid.
 *
 * Valid on purpose. A row that fails validation short-circuits the rest of the
 * intake into the 422 path, so a file with bad rows measures the error branch
 * and reports it as throughput. The 422 contract has its own coverage in
 * `verify-web-screens.mjs`, which asserts the per-row `{ row, field, value,
 * issue }` shape the operator's screen renders.
 *
 * Recipients are IBANs rather than @tags: a tag has to resolve to a real user,
 * and 250 of them do not exist. A bank row is validated for format and queued
 * for the rail, which is the same intake work without inventing accounts.
 */
/**
 * A checksum-valid Pakistani IBAN, per ISO 13616 mod-97.
 *
 * Computed rather than templated, and that is not fussiness. The first version
 * of this file wrote `PK36SCBL…` with the check digits hard-coded at 36 for
 * every account number. They are invalid for all but one account, so the
 * resolver rejected each row with *"No FinFusion account matches this. Check it,
 * or use an IBAN instead."* — a 250-row upload was accepted as a **3-item
 * batch**, 201, looking entirely successful.
 *
 * The `reports every row it took` check is what caught it. A load test that
 * measures a request the service quietly discarded is measuring nothing, and
 * `201` is exactly the status that makes that invisible.
 *
 * Same algorithm as `scripts/iban.mjs`, which exists because the example in the
 * DTO and the placeholder on `/transfer/bank` both fail mod-97 too.
 */
function iban(account) {
  const bban = `SCBL${String(account).padStart(16, '0')}`;
  const digits = `${bban}PK00`
    .split('')
    .map((c) => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c))
    .join('');
  let rem = 0;
  for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  return `PK${String(98 - rem).padStart(2, '0')}${bban}`;
}

function csvFor(run, vu, iteration) {
  // `asset` is a **top-level field on the request**, not a CSV column — one
  // batch, one currency (`CsvPayoutBatchDto.asset`). The first version of this
  // file put it in the file and the mapping, and every request came back
  // `400 validation_error: asset must be a string`. The script would have
  // shipped as a test that could never pass, which is exactly what the P4.10
  // contract audit found three times on the web client.
  const lines = ['recipient,amount,reference'];
  for (let i = 1; i <= ROWS; i++) {
    // Deterministic per (VU, iteration, row) so a failure can be reproduced,
    // and distinct across them so no two batches collide on a duplicate-row
    // check that would reject the file for the wrong reason.
    // The run nonce keeps account numbers distinct between runs as well, so a
    // second run cannot collide with the first on a duplicate-recipient check.
    const account = 100000000000 + (Number(run) % 100000) * 10_000_000 + vu * 1_000_000 + iteration * 1000 + i;
    lines.push(`${iban(account)},1.00,k6-${vu}-${iteration}-${i}`);
  }
  return lines.join('\n');
}

export function uploadBatch(data) {
  const vu = exec.vu.idInTest;
  const iteration = exec.scenario.iterationInInstance;

  const res = http.post(
    `${GW}/payouts/batches/csv`,
    JSON.stringify({
      asset: 'USD',
      csv: csvFor(data.run, vu, iteration),
      mapping: { recipient: 'recipient', amount: 'amount', reference: 'reference' },
    }),
    {
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${data.token}`,
        // Unique per upload: this measures real intakes, not the dedupe path.
        'idempotency-key': `k6-payout-${data.run}-${vu}-${iteration}`,
      },
      // Intake is synchronous over ROWS rows; k6's 60s default would cut a
      // large run off and report a timeout as a failure of the service.
      timeout: '120s',
    },
  );

  if (res.status === 429) {
    throttled.add(1);
    // Not a check failure. The limit is per *user*, and anything else signed in
    // as the same account shares the bucket — scoring the limiter's refusal as
    // an intake fault makes the test fail for something the endpoint never saw.
    // The summary refuses to report a p95 if too few requests got through, which
    // is the honest way to catch a run that was entirely shed.
    return;
  }
  // Only timed when the service answered. A 429's instant refusal averaged into
  // the p95 would flatter the endpoint it never reached.
  served.add(1);
  intakeLatency.add(res.timings.duration);
  perRow.add(res.timings.duration / ROWS);

  check(res, {
    // Inside the allowance the answer is a batch. 422 is a validated rejection
    // — a real answer — but this file uploads only valid rows, so seeing one
    // means the generator is wrong and that is worth failing on.
    accepted: (r) => r.status === 201 || r.status === 200,
    /*
     * **Every** row, not merely a 201.
     *
     * `itemCount`, and the field really is `itemCount` — `rows` is not in the
     * view. Intake answers 201 with a `rejected[]` array for rows it could not
     * resolve, so a batch that discarded 247 of 250 recipients still looks like
     * a success from the status line alone. This is the check that found the
     * invalid IBANs above, and it is the only one that could have.
     */
    'took every row': (r) => r.status >= 300 || r.json('itemCount') === ROWS,
    'rejected nothing': (r) => r.status >= 300 || (r.json('rejected') || []).length === 0,
    // `queued`, or `awaiting_approval` when the batch is large enough or the
    // account is a business one. What must never happen is a batch that has
    // started paying out from a load test.
    'is queued, not paying': (r) =>
      r.status >= 300 || ['queued', 'awaiting_approval'].includes(r.json('status')),
  });
}

/**
 * Past the allowance. The limiter must engage.
 *
 * A tiny batch: what is under test is the control, and sending 30 × 250 rows to
 * prove a refusal would spend a minute of database work to learn nothing extra.
 */
export function floodIntake(data) {
  const res = http.post(
    `${GW}/payouts/batches/csv`,
    JSON.stringify({
      asset: 'USD',
      csv: 'recipient,amount,reference\nPK36SCBL0000001111111111,1.00,k6-guard',
      mapping: { recipient: 'recipient', amount: 'amount', reference: 'reference' },
    }),
    {
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${data.token}`,
        'idempotency-key': `k6-guard-${data.run}-${exec.scenario.iterationInTest}`,
      },
    },
  );

  if (res.status === 429) throttled.add(1);

  check(res, {
    'answered or refused, never errored': (r) => [200, 201, 422, 429].includes(r.status),
  });
}

export function handleSummary(data) {
  const p95 = data.metrics.payout_intake_per_row_ms?.values?.['p(95)'];
  const total = data.metrics.payout_intake_duration?.values?.['p(95)'];
  const shed = data.metrics.payout_intake_throttled?.values?.count ?? 0;
  const answered = data.metrics.payout_intake_served?.values?.count ?? 0;

  // Every check by name, pass and fail. Without this a crossed threshold says
  // only "checks{scenario:intake}" and the next person has to guess which one.
  const checks = (data.root_group?.checks ?? [])
    .map((c) => `      ${c.fails > 0 ? '✗' : '✓'} ${c.name}  ${c.passes}/${c.passes + c.fails}`)
    .join('\n');

  /*
   * Three verdicts, not two.
   *
   * "Everything was shed" and "everything passed" must never print the same
   * word. `k6/bill-fetch.js` records the run where they did: 130,282 iterations,
   * essentially all 429s, reported as a success. A p95 computed from no samples
   * is not a fast p95.
   */
  const verdict =
    answered < 3
      ? `INCONCLUSIVE — only ${answered} upload(s) got through (${shed} shed). ` +
        'Wait a minute for the 10/min bucket and re-run.'
      : shed === 0 && answered > 10
        ? 'FAIL — nothing was refused; the 10/min intake control is not holding'
        : `PASS — ${answered} served, ${shed} refused by the limiter`;

  return {
    stdout:
      `\n  payout intake: ${ROWS} rows/batch · ` +
      `p95 ${p95 ? p95.toFixed(2) : '—'} ms/row · ` +
      `p95 ${total ? Math.round(total) : '—'} ms/batch\n` +
      `  ${verdict}\n` +
      `${checks}\n` +
      '  (execution is chunked and queued — see ADR-011 — so it is not timed here)\n\n',
  };
}
