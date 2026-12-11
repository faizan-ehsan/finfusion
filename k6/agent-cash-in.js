/**
 * k6 test for a cash-in at an agent's counter.
 *
 * Required by `roadmap/modules/M07-agents-and-engagement.md` §1 Performance:
 * "cash-in <300 ms".
 *
 * Run:
 *   node scripts/k6-agent-bench.mjs     # a fresh approved agent with float, and a customer
 *   k6 run k6/agent-cash-in.js
 *
 * ## What is measured
 *
 * A cash-in is two calls: the agent starts it (the customer's six-digit code
 * is sent) and, once the customer reads the code out, the agent confirms it —
 * the call that checks the code, posts S31 to the ledger and credits the
 * customer. The confirmation is what the person at the counter waits for, so
 * it is the number M07 budgets and the threshold is on it:
 *
 *  - **`confirm`** — `POST /agents/cash/:id/confirm` through the gateway.
 *  - **`start`** — `POST /agents/cashin`, reported, not gated: it includes
 *    sending the code, which in production is an SMS the customer waits for
 *    anyway.
 *
 * The service's own histogram, `finfusion_engagement_cash_confirm_seconds`, is
 * on the Grafana dashboard for the same step without the gateway.
 *
 * ## One counter, one customer, one at a time
 *
 * A single virtual user, serially: the code is read from the customer's inbox
 * (the newest `agent.cashin_code` notification), and two cash-ins in flight
 * for the same customer would make "the newest code" ambiguous. That is also
 * the honest shape of a counter — one customer at a time. Rs 100 a time keeps
 * a minute's run well inside the float and the customer's daily limit.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const GW = __ENV.GW || 'http://localhost:8080/api/v1';
const PASSWORD = __ENV.SEED_PASSWORD || 'Sup3rSecret!23';
const BUDGET_MS = Number(__ENV.BUDGET_MS || 300);
const bench = JSON.parse(open('./.agent-bench.json'));

const confirmLatency = new Trend('cashin_confirm_duration', true);
const startLatency = new Trend('cashin_start_duration', true);
const posted = new Counter('cashin_posted');

export const options = {
  scenarios: {
    counter: { executor: 'constant-vus', vus: 1, duration: __ENV.DURATION || '45s' },
  },
  thresholds: {
    cashin_confirm_duration: [`p(95)<${BUDGET_MS}`],
    checks: ['rate>0.99'],
  },
};

function login(email) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = http.post(`${GW}/auth/login`, JSON.stringify({ email, password: PASSWORD }), { headers: { 'content-type': 'application/json' } });
    if (res.status >= 200 && res.status < 300) return res.json('accessToken');
    if (res.status !== 429) throw new Error(`Cannot sign in as ${email} (${res.status}). Run node scripts/k6-agent-bench.mjs first.`);
    sleep(attempt * 10);
  }
  throw new Error('Still rate-limited after five attempts — wait a minute and re-run.');
}

export function setup() {
  const tokens = { agent: login(bench.agentEmail), customer: login(bench.customerEmail) };
  // Three cash-ins before the clock starts: the first requests after a
  // restart pay for the JIT and the connection pools, and a counter is served
  // all day, not once after a cold start. Not measured, and said so here.
  // The codes the warm-up used go to the VU, so it never mistakes one of them
  // for its own.
  for (let i = 0; i < 3; i++) serve(tokens, false, `warm${i}`);
  return { ...tokens, warmCodes: [...used] };
}

/** Codes already used by this VU — so an older notification is never mistaken for this operation's. */
const used = new Set();

const auth = (token, extra = {}) => ({ headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...extra } });

export default function (tokens) {
  if (used.size === 0) for (const c of tokens.warmCodes || []) used.add(c);
  serve(tokens, true, String(__ITER));
  sleep(0.5);
}

function serve(tokens, record, iter) {
  const key = `k6-${__VU}-${iter}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const started = http.post(`${GW}/agents/cashin`, JSON.stringify({ customer: bench.customerTag, amount: '100' }), auth(tokens.agent, { 'idempotency-key': `${key}-start` }));
  if (record) startLatency.add(started.timings.duration);
  if (!check(started, { 'started, waiting for the code': (r) => r.status < 300 && r.json('status') === 'awaiting_otp' })) {
    sleep(1);
    return;
  }
  const opId = started.json('id');

  // The code, from the customer's inbox: the newest code notification.
  let code = null;
  for (let i = 0; i < 20 && !code; i++) {
    const inbox = http.get(`${GW}/notifications?limit=5`, auth(tokens.customer));
    const rows = inbox.status === 200 ? inbox.json('data') || [] : [];
    for (const n of rows) {
      const m = /\b(\d{6})\b/.exec(`${n.title || ''} ${n.body || ''}`);
      if (m && !used.has(m[1]) && Date.parse(n.createdAt) >= Date.now() - 15000) {
        code = m[1];
        break;
      }
    }
    if (!code) sleep(0.2);
  }
  if (!check(code, { 'the code reached the customer': (c) => Boolean(c) })) return;
  used.add(code);

  const confirmed = http.post(`${GW}/agents/cash/${opId}/confirm`, JSON.stringify({ code }), auth(tokens.agent, { 'idempotency-key': `${key}-confirm` }));
  if (record) confirmLatency.add(confirmed.timings.duration);
  if (check(confirmed, { 'posted': (r) => r.status < 300 && r.json('status') === 'posted' }) && record) posted.add(1);
}
