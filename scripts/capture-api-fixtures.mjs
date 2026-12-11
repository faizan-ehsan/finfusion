/**
 * Records real API responses as fixtures for the mobile model tests.
 *
 *   node scripts/capture-api-fixtures.mjs
 *
 * The generated Dart models are derived from the payments service's TypeScript
 * interfaces, which is one step better than hand-writing them — but an interface
 * can itself be wrong about what the socket delivers. `/links` declared `id` and
 * sent `linkId` for the whole of P3.9.
 *
 * So the models are tested against captured responses rather than against
 * hand-written JSON. Re-run this whenever the API changes; the diff on the
 * fixtures *is* the change, which is a much clearer review than a diff on a type.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const OUT = fileURLToPath(new URL('../apps/mobile/test/fixtures/', import.meta.url));

const ENDPOINTS = [
  ['activity', '/activity?limit=10'],
  ['favorites', '/payments/favorites'],
  ['recents', '/payments/recents'],
  ['transfers', '/transfers?limit=10'],
  ['links', '/links?limit=10'],
  ['requests', '/payments/requests?limit=10'],
  ['scheduled', '/scheduled?limit=10'],

  // --- M04, added in P4.11 ---------------------------------------------------
  //
  // One per model the nine mobile screens decode. The generated Dart is derived
  // from the service's TypeScript, which removes *invented* fields — but an
  // interface can still be wrong about what the socket delivers, and that is
  // precisely what happened on the web in P4.10: `RejectedRow` was declared one
  // way in the client and returned two other ways by the server, and only a live
  // response settled it. These fixtures are that live response, frozen.
  ['billers', '/billers'],
  ['bills-saved', '/bills/saved'],
  ['bills-history', '/bills/history?limit=10'],
  ['operators', '/topups/operators'],
  ['bundles', '/topups/bundles'],
  ['topups-history', '/topups/history?limit=10'],
  ['corridors', '/remit/corridors'],
  ['remit-history', '/remit/history?limit=10'],
  ['pockets', '/savings/pockets'],
  ['insights-categories', '/insights/categories'],
  ['insights-spend', '/insights/spend'],
  ['insights-cashflow', '/insights/cashflow?months=6'],
  ['insights-budgets', '/insights/budgets'],
  ['insights-transactions', '/insights/transactions?limit=10'],
];

const login = await fetch(`${GW}/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'ayesha@finfusion.local', password: PASSWORD }),
});
if (!login.ok) {
  console.error(`\nCannot sign in — is the stack up and seeded? (${login.status})\n`);
  process.exit(1);
}
const { accessToken } = await login.json();

mkdirSync(OUT, { recursive: true });
console.log('\nCapturing API fixtures\n');

let empty = 0;
for (const [name, path] of ENDPOINTS) {
  const res = await fetch(`${GW}${path}`, { headers: { authorization: `Bearer ${accessToken}` } });
  const body = await res.json();
  /*
   * Not every endpoint answers the doc 12 §4 list envelope.
   *
   * `/insights/spend` returns `{ from, to, currency, total, categories, ... }`
   * and `/insights/cashflow` returns `{ currency, months }` — single analytic
   * objects with nothing to paginate. Counting only `body.data` reported both
   * as empty and told the operator to go and seed, when both were full. A
   * warning that cries wolf is one people learn to scroll past, so the counter
   * understands the shapes the API actually has.
   */
  const rows = Array.isArray(body?.data)
    ? body.data.length
    : Array.isArray(body?.months)
      ? body.months.length
      : Array.isArray(body?.categories)
        ? body.categories.length
        : Array.isArray(body?.options)
          ? body.options.length
          : body && typeof body === 'object'
            ? Object.keys(body).length
            : 0;
  writeFileSync(`${OUT}${name}.json`, `${JSON.stringify(body, null, 2)}\n`);
  if (rows === 0) empty++;
  console.log(`  ${name.padEnd(11)} ${String(res.status).padEnd(4)} ${rows} row(s)`);
}

/*
 * `payment.json` is deliberately NOT captured here, and the reason is a finding.
 *
 * The obvious source is `GET /payments/:id`. It is not one: that route returns a
 * hand-rolled projection of the raw row — `{ kind, amountMinor, feeMinor,
 * counterpartyId, … }` — not the `PaymentView` that `POST /payments/p2p`
 * returns. Same resource, two shapes, and the read side answers in **minor
 * units** while every other endpoint on this bus answers in major-unit decimal
 * strings. Recorded in `docs/known-gaps.md`.
 *
 * So the fixture comes from the create path instead, written by
 * `scripts/seed-m04.mjs` — the script that is already allowed to move money.
 * Capturing is a read-only job and stays one.
 */
console.log(`\n  → apps/mobile/test/fixtures/`);
if (empty > 0) {
  // An empty fixture makes its test vacuous — it would pass by having nothing
  // to check, which is the worst kind of green.
  console.log(
    `\n  ${empty} endpoint(s) returned nothing. Seed first:\n` +
      `    node scripts/seed.js\n` +
      `    node scripts/seed-for.mjs @ayesha\n`,
  );
}
console.log('');
