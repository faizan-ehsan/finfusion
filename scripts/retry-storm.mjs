#!/usr/bin/env node
/**
 * Fires N concurrent P2P sends that all share one idempotency key.
 * Exactly one payment must result.
 *
 *   node scripts/retry-storm.mjs
 *   node scripts/retry-storm.mjs 50
 *
 * ## Why this exists alongside `k6/p2p-send.js`
 *
 * The phase prompt asks for two things in one sentence: "Idempotent send under
 * retry storm (one debit) … k6 on P2P endpoint." They are not the same
 * requirement. k6 answers *how fast, under sustained load*; this answers *is it
 * correct when requests overlap*, which is the half that decides whether
 * somebody gets charged twice.
 *
 * k6 is not installed on this machine and binaries are not something to be
 * fetched casually, so the load half is written and waiting. The correctness
 * half needs nothing but Node, so there is no reason for it to wait too — and
 * it is the half that matters more.
 *
 * ## Why concurrency is the whole point
 *
 * Sequential retries pass against almost any implementation, including a naive
 * "check if it exists, then insert". That check-then-insert loses when two
 * requests interleave between the check and the insert, which is exactly what a
 * phone on a bad connection produces. The real guarantee is the database
 * constraint `UNIQUE (from_user_id, idempotency_key)`, and only overlapping
 * requests exercise it.
 *
 * ## What counts as a pass
 *
 * Not "every response was 200". A duplicate answered with 409 is correct
 * behaviour. The only question that matters is how many payments exist
 * afterwards, so that is what is asserted — read back from the server, not
 * inferred from the responses.
 */
const GW = process.env.GW ?? 'http://localhost:8080/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const N = Number(process.argv[2] ?? 25);
const NOTE = `retry-storm-${Date.now()}`;

const die = (msg) => {
  console.error(`\n  ${msg}\n`);
  process.exit(1);
};

const login = await fetch(`${GW}/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'ayesha@finfusion.local', password: PASSWORD }),
}).catch(() => null);

if (!login?.ok) die(`Cannot sign in (${login?.status ?? 'no response'}). Is the stack up and seeded?`);
const { accessToken } = await login.json();

const key = `storm:${NOTE}`;
console.log(`\n  Retry storm — ${N} concurrent sends, one idempotency key\n`);

// Fired together, deliberately. Awaiting them in sequence would test retries,
// not a storm, and would pass against an implementation that races.
const results = await Promise.all(
  Array.from({ length: N }, () =>
    fetch(`${GW}/payments/p2p`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': key,
      },
      body: JSON.stringify({ to: '@bilal', asset: 'USD', amount: '2.00', note: NOTE }),
    })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }))
      .catch((e) => ({ status: 0, body: { error: String(e) } })),
  ),
);

const byStatus = results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
const ids = new Set(results.map((r) => r.body?.id).filter(Boolean));

for (const [status, n] of Object.entries(byStatus)) {
  console.log(`    ${status}  ×${n}`);
}
console.log(`    distinct payment ids returned: ${ids.size}`);

// The authoritative count: ask the ledger, not the callers.
const feed = await fetch(`${GW}/activity?limit=50`, {
  headers: { authorization: `Bearer ${accessToken}` },
}).then((r) => r.json());
const rows = feed.data ?? feed.rows ?? [];
const created = rows.filter((r) => r.note === NOTE).length;

console.log(`    payments actually created:      ${created}`);

// A 5xx would mean the constraint surfaced as a crash rather than as a clean
// duplicate answer — correct on the money, wrong on the contract.
const server5xx = results.filter((r) => r.status >= 500).length;

if (created === 1 && ids.size === 1 && server5xx === 0) {
  console.log(`\n  PASS — ${N} overlapping sends produced exactly one payment\n`);
} else {
  die(
    `FAIL — created=${created} distinctIds=${ids.size} 5xx=${server5xx}; ` +
      `expected exactly one payment, one id, and no server errors`,
  );
}
