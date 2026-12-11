/**
 * Cross-cutting conformance: api-standards (doc 12) + event catalog (doc 13).
 *   node scripts/verify-api-standards.js
 */
const { execFileSync } = require('node:child_process');
const GW = 'http://localhost:8080/api/v1';

async function raw(path, opts = {}) {
  const res = await fetch(`${GW}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const t = await res.text();
  let body = null;
  try { body = t ? JSON.parse(t) : null; } catch { body = t; }
  return { status: res.status, ok: res.ok, headers: res.headers, body };
}
async function j(path, opts) {
  const r = await raw(path, opts);
  if (!r.ok) throw Object.assign(new Error(r.body?.error?.message || r.status), { status: r.status });
  return r.body;
}

function psql(sql) {
  return execFileSync(
    'docker',
    ['exec', '-i', 'finfusion-postgres-1', 'psql', '-U', 'finfusion', '-d', 'finfusion', '-tAc', sql],
    { encoding: 'utf8' },
  ).trim();
}

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

/*
 * A funded account, from `scripts/lib/fresh-user.mjs` (dynamic `import()`, since
 * this file is CommonJS).
 *
 * One of four inline copies of the signup/KYC flow found in the battery's
 * scripts during P5.10, after `verify-activity.js` failed on the case this copy
 * also did not handle: a sanctions-screening hit parks the case in `in_review`,
 * no approval event fires, and the account is never funded. This copy waited a
 * fixed three seconds and carried on, so it would have failed further down on
 * whatever first needed a balance — reported as a conformance failure in doc 12
 * or doc 13, which is about the least helpful place a KYC draw could surface.
 */
async function fundedUser() {
  const { freshUser } = await import('./lib/fresh-user.mjs');
  const user = await freshUser({ prefix: 'api' });
  return user.H;
}

(async () => {
  console.log('== doc 12 (API standards) + doc 13 (event catalog) conformance ==');
  const H = await fundedUser();

  // --- §5 rate-limit headers on every response, not just 429 ---------------
  const probe = await raw('/assets', { headers: H });
  const limit = probe.headers.get('x-ratelimit-limit');
  const remaining = probe.headers.get('x-ratelimit-remaining');
  const reset = probe.headers.get('x-ratelimit-reset');
  check('X-RateLimit-* headers present (§5)', Boolean(limit && remaining && reset),
    `limit=${limit} remaining=${remaining} reset=${reset}`);

  /*
   * --- §4 list envelope ---------------------------------------------------
   *
   * Every reachable list, not the four M02 ones this checked for months.
   *
   * That narrowness was the actual defect. Doc 12 §4 says "List responses
   * always { data: [], meta: {} }", `@finfusion/dto` has shipped `wholeList`
   * for it since M02, and twenty-nine endpoints across fourteen controllers
   * returned a bare `{ data }` anyway — because the only check that looked
   * tested four paths, and was not in `verify-all.ps1` so it had not run at
   * all. A gate that passes by not looking reports conformance it never
   * measured.
   *
   * Read-only GETs, so the walk is safe to re-run and order-independent.
   */
  const LIST_ROUTES = [
    // M02
    '/assets', '/wallets', '/fx/alerts', '/fx/auto-rules',
    // M01
    '/auth/sessions', '/devices', '/webauthn/passkeys', '/kyc/cases', '/kyc/tiers',
    '/profile', '/contacts', '/notifications', '/notifications/preferences',
    // M03
    '/directory/recents', '/directory/favorites',
    // M04
    '/billers', '/bills/saved', '/bills/history', '/autopay',
    '/topups/operators', '/topups/bundles', '/topups/history', '/topups/numbers',
    '/donations/causes', '/donations/history', '/vouchers/denominations', '/vouchers',
    '/remit/corridors', '/remit/recipients', '/remit/history',
    '/payouts/batches',
    '/savings/pockets', '/savings/rules',
    '/insights/categories', '/insights/transactions', '/insights/budgets',
    // M05 — added in the Phase 6 audit: the cards lists had never been checked.
    '/cards', '/cards/merchants',
    // M06, the customer's side.
    '/merchants', '/merchant-invites', '/checkout/mandates',
    '/checkout/my-payments', '/checkout/my-disputes', '/checkout/my-subscriptions',
    '/admin/disputes',
    // M07 — added in the Phase 7 audit, after seven engagement lists were
    // found answering a bare `{ data }`: the gate had never been told about
    // a single M07 route.
    '/rewards/grants', '/rewards/points', '/missions', '/promo/history', '/loans', '/statements',
    '/admin/agents', '/admin/campaigns',
  ];

  /*
   * M06, the business's side — added in the Phase 6 audit, when it turned out
   * this gate had never looked at a merchant route: thirty-odd lists shipped in
   * P6.1–P6.12 without the check doc 12 §4 exists for. A test-mode business of
   * this user's own (test mode needs no verification) gives every portal list.
   */
  const shop = await j('/merchants', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ displayName: 'API standards shop', country: 'PK', defaultAsset: 'USD' }),
  });
  const m = (path) => `/merchants/${shop.id}${path}`;
  LIST_ROUTES.push(
    m('/members'), m('/invites'), m('/audit'), m('/api-keys'), m('/webhooks'),
    m('/payments?mode=test'), m('/refunds?mode=test'), m('/orders?mode=test'), m('/customers?mode=test'),
    m('/checkout/sessions?mode=test'), m('/links?mode=test'), m('/buttons?mode=test'), m('/events?mode=test'),
    m('/invoices?mode=test'), m('/invoice-templates?mode=test'), m('/plans?mode=test'), m('/subscriptions?mode=test'),
    m('/settlements?mode=test'), m('/withdrawals'), m('/disputes?mode=test'),
  );

  /*
   * The agent's own lists need an agent: the seeded super-agent (`seed.js`,
   * Raza General Store). Without the seed they are skipped, and the count
   * below says so.
   */
  const AGENT_ROUTES = ['/agents/transactions', '/agents/commissions', '/agents/customers', '/agents/network'];
  let agentH = null;
  const agentLogin = await raw('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'usman@finfusion.local', password: process.env.SEED_PASSWORD ?? 'Sup3rSecret!23' }),
  });
  if (agentLogin.ok && agentLogin.body?.accessToken) agentH = { authorization: `Bearer ${agentLogin.body.accessToken}` };

  let checked = 0;
  const badEnvelope = [];
  const routes = [...LIST_ROUTES.map((p) => [p, H]), ...(agentH ? AGENT_ROUTES.map((p) => [p, agentH]) : [])];
  for (const [path, headers] of routes) {
    const r = await raw(path, { headers });
    // A route this user cannot reach is not evidence either way — an admin
    // queue or a 404 from a renamed path should not be reported as a
    // conformance failure. The count below is what stops that hiding a
    // wholesale outage.
    if (!r.ok) continue;
    checked++;
    const ok =
      Array.isArray(r.body?.data) &&
      r.body?.meta &&
      'nextCursor' in r.body.meta &&
      'hasMore' in r.body.meta;
    if (!ok) badEnvelope.push(`${path} -> ${JSON.stringify(Object.keys(r.body ?? {}))}`);
  }
  // Without this, a gateway that 404s everything would make the assertion below
  // pass by checking nothing — the same way the four-path version did.
  check('found a plausible number of list routes to check', checked >= 63, `${checked} reachable${agentH ? '' : ' (no seeded agent: run node scripts/seed.js)'}`);
  check(`every reachable list returns { data, meta } (§4)`, badEnvelope.length === 0,
    badEnvelope.join('; ') || `${checked} routes`);

  /*
   * And `hasMore` has to be *measured*, not asserted.
   *
   * `wholeList` reports `hasMore: false`, which is a fact about a complete
   * collection and a lie about anything a client truncated with `?limit=`. A
   * client that believes a truncated list is complete stops paging and shows
   * part of a payment history as all of it — worse than having no flag.
   */
  const truncatable = ['/topups/history', '/donations/history', '/remit/history',
    '/payouts/batches', '/insights/transactions', '/directory/recents'];
  for (const path of truncatable) {
    const full = await raw(path, { headers: H });
    if (!full.ok || !Array.isArray(full.body?.data) || full.body.data.length < 2) continue;
    const one = await raw(`${path}?limit=1`, { headers: H });
    if (!one.ok) continue;
    check(`${path}?limit=1 reports hasMore honestly (§4)`,
      one.body.data.length === 1 && one.body.meta?.hasMore === true,
      `len=${one.body.data.length} hasMore=${one.body.meta?.hasMore}`);
  }

  // --- §4 cursor pagination on the two long lists --------------------------
  // A freshly funded user has exactly ONE USD posting, so generate more history
  // first — otherwise this asserts nothing about paging.
  for (let i = 0; i < 3; i++) {
    const q = await j('/fx/quote', {
      method: 'POST', headers: H,
      body: JSON.stringify({ fromAsset: 'USD', toAsset: 'PKR', amount: '1' }),
    });
    await j('/fx/convert', {
      method: 'POST',
      headers: { ...H, 'idempotency-key': `api-std-${i}-${Math.random()}` },
      body: JSON.stringify({ quoteId: q.id }),
    });
  }

  const first = await j('/wallets/USD/history?limit=1', { headers: H });
  check('history honours ?limit and reports hasMore', first.data.length === 1 && first.meta.hasMore === true,
    `len=${first.data.length} hasMore=${first.meta.hasMore}`);

  if (first.meta.nextCursor) {
    const second = await j(`/wallets/USD/history?limit=1&cursor=${encodeURIComponent(first.meta.nextCursor)}`, { headers: H });
    const overlap = second.data.some((r) => first.data.some((f) => f.id === r.id));
    check('history cursor page does not repeat a row', !overlap);
  }

  const capped = await j('/ledger/entries?limit=5000', { headers: H });
  check('limit is clamped to the documented max of 100', capped.data.length <= 100, `got ${capped.data.length}`);

  const defaulted = await j('/ledger/entries', { headers: H });
  check('default limit is 20', defaulted.data.length <= 20, `got ${defaulted.data.length}`);

  const badLimit = await raw('/ledger/entries?limit=-3', { headers: H });
  check('nonsensical limit is a 400', badLimit.status === 400, `HTTP ${badLimit.status}`);

  const badCursor = await raw('/ledger/entries?cursor=%21%21%21', { headers: H });
  check('malformed cursor is a 400', badCursor.status === 400, `HTTP ${badCursor.status}`);

  // --- §3 uniform error envelope ------------------------------------------
  const err = await raw('/wallets/NOPE/close', { method: 'POST', headers: H });
  const e = err.body?.error;
  check('error envelope has code + message', Boolean(e?.code && e?.message), JSON.stringify(e ?? {}));

  // --- doc 13: catalogued topic names + envelope ---------------------------
  // Judged on what the services produce NOW. Historical rows written before the
  // rename are deliberately left in place: the relay must keep draining them,
  // and deleting them to make a check pass would be cheating.
  const WINDOW = "created_at > now() - interval '2 minutes'";
  const CATALOG = new Set([
    'ledger.entry.posted', 'ledger.invariant.breached', 'wallet.opened', 'wallet.closed',
    'fx.quote.issued', 'fx.converted', 'fx.alert.triggered',
    'wallet.demo_funded', // documented sandbox extension (see events/envelope.ts)
  ]);

  const recent = psql(`SELECT DISTINCT topic FROM money.outbox WHERE ${WINDOW} ORDER BY topic`)
    .split('\n').filter(Boolean);
  console.log(`  topics produced just now: ${recent.join(', ') || '(none)'}`);
  const offCatalog = recent.filter((t) => !CATALOG.has(t));
  check('every topic produced now is catalogued', offCatalog.length === 0, offCatalog.join(',') || 'none');

  const missing = psql(`
    SELECT count(*) FROM money.outbox
    WHERE ${WINDOW}
      AND NOT (payload ? 'id' AND payload ? 'type' AND payload ? 'version'
               AND payload ? 'occurredAt' AND payload ? 'aggregateId' AND payload ? 'actor'
               AND payload ? 'payload')
  `);
  check('every event produced now carries the full envelope (§1)', Number(missing) === 0,
    `${missing} without envelope`);

  const legacy = psql("SELECT count(*) FROM money.outbox WHERE topic IN ('fx.alert.fired','fx.auto_convert.executed')");
  console.log(`  legacy-named rows still in the outbox (drained, not deleted): ${legacy}`);

  console.log(`\n${failures === 0 ? 'RESULT: PASS' : `RESULT: ${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
