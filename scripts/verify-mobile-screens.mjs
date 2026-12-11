#!/usr/bin/env node
/**
 * Walks every endpoint the M04 and M05 mobile screens actually call.
 *
 *   node scripts/verify-mobile-screens.mjs
 *
 * Extended rather than forked when M05 added six card screens. A second
 * near-identical script would be one more thing to remember to run, and the
 * lesson written all over `verify-all.ps1` is that a gate nobody runs stops
 * being true — `verify-cards.mjs` sat unregistered for a whole chunk on exactly
 * that pattern.
 *
 * ## Why the route list is parsed rather than typed out
 *
 * A hand-written list of URLs is a second source of truth, and the moment a
 * screen changes a path the list keeps passing against the old one. So this
 * reads `apps/mobile/lib/core/m04_repo.dart` and extracts every `_api.get(...)`,
 * `_api.post(...)` and friends, then checks that the gateway answers each. A
 * path the repo calls and the gateway does not serve is a dead screen, and it
 * shows up here whether or not anybody remembered to update a fixture.
 *
 * The parser is deliberately strict: an interpolated segment it cannot resolve
 * is **reported, not skipped**, because "we could not check this one" and "this
 * one is fine" must never look the same in the output.
 *
 * ## What it does not do
 *
 * It does not move money that the seeder has not already moved. Reads are
 * exercised for real; writes are checked for *reachability* — a 400 or 422 from
 * a real handler proves the route exists and validates, which is what a dead
 * route cannot do. A 404 or a 501 is a failure.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const EMAIL = process.env.SEED_EMAIL ?? 'ayesha@finfusion.local';

/**
 * The repositories whose calls get walked.
 *
 * Both, not one. When the card screens arrived the obvious move was to point
 * this at `cards_repo.dart` too — and the obvious mistake would have been to
 * write a second script that points at it *instead*, leaving two gates to keep
 * in step.
 */
const REPOS = [
  fileURLToPath(new URL('../apps/mobile/lib/core/m04_repo.dart', import.meta.url)),
  fileURLToPath(new URL('../apps/mobile/lib/core/cards_repo.dart', import.meta.url)),
];
const ROUTER = fileURLToPath(new URL('../apps/mobile/lib/router.dart', import.meta.url));
const MOBILE_LIB = fileURLToPath(new URL('../apps/mobile/lib/', import.meta.url));

/**
 * What a `$name` or `${… name …}` becomes, so the request the script makes is a
 * request the app would make.
 *
 * Declared up here rather than beside `resolve()` because the seeded-id block
 * fills `msisdn` in, and a `const` cannot be read before its declaration is
 * evaluated — which is a `ReferenceError` at the exact moment the script is
 * meant to be *diagnosing* things.
 */
const VALUES = {
  limit: '10',
  months: '6',
  includeClosed: 'false',
  msisdn: '', // filled from the seeded operator catalogue
};

/**
 * Interpolations that carry no identifier this script can key on.
 *
 * `'/insights/transactions?${q.join('&')}'` builds its query from a list two
 * lines earlier. Rather than teach the script to evaluate Dart, the expansion is
 * declared here — keyed on the exact source text, so a change to the call site
 * stops matching and the endpoint is reported as unresolvable instead of being
 * checked against a query it no longer sends.
 */
const INTERPOLATIONS = {
  "q.join('&')": 'limit=10',
  /*
   * `/cards/$id/${frozen ? 'freeze' : 'unfreeze'}` — one method, two routes.
   *
   * Not covered by the empty-branch rule below: both branches are real path
   * segments, so taking "no segment" would ask for `/cards/<id>/` and report a
   * 404 against an endpoint that is fine. `freeze` is the branch that is checked;
   * `unfreeze` is exercised by `verify-cards.mjs`, which drives the lifecycle
   * rather than the route table.
   */
  "frozen ? 'freeze' : 'unfreeze'": 'freeze',
};

let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
};

// --- 1. The routes the nine screens are reachable at --------------------------

const EXPECTED_ROUTES = [
  '/bills', // 29 directory
  '/bills/pay', // 30 fetch and pay
  '/topup', // 31
  '/remit', // 32
  '/remit/:id', // 33 tracking
  '/savings', // 41 pockets
  '/savings/new', // 43 create
  '/savings/:id', // 42 detail
  '/insights', // 15

  // M05, §D of the screens doc.
  '/cards', // 34 list + quick freeze
  '/cards/new', // 35 create
  '/cards/:id', // 36 detail
  '/cards/:id/controls', // 37 controls, limits, PIN
  '/cards/:id/order', // 38 physical order + tracking
  '/cards/3ds', // 39 challenge

  // P5.11.
  '/cards/:id/transactions/:txId', // transaction detail (P05 §Outputs; unnumbered)
  '/notifications', // 16 notifications inbox

  // P6.11 — activity, and the customer's side of the merchant suite (M06).
  '/activity', // 13 activity
  '/activity/:id', // 14 transaction detail (+ dispute)
  '/checkout/l/:slug', // a payment link or counter QR
  '/checkout/:id', // paying a business
  '/invoice/:token', // an invoice
  '/subscribe/:token', // a subscription offer
  '/subscriptions', // what businesses charge on a schedule
  '/subscriptions/:id', // one, managed
  '/disputes', // the resolution center
  '/disputes/:id', // one dispute
  '/saved-businesses', // methods kept by businesses

  // P7.7 (M07) — the Grow tab (§E: 40, 44–49).
  '/grow', // 40 hub
  '/rewards', // 44 rewards hub (+ promo codes)
  '/rewards/missions', // 45
  '/referrals', // 46
  '/loans', // 47 nano-loan
  '/loans/:id', // 48 loan detail
  '/statements', // 49
  // P7.7 — the agent app (16 screens).
  '/agent', // 2 dashboard
  '/agent/onboarding', // 1
  '/agent/cash-in', // 4
  '/agent/cash-out', // 5
  '/agent/float', // 3
  '/agent/transactions', // 6
  '/agent/commissions', // 7
  '/agent/customers', // 8
  '/agent/settlement', // 9
  '/agent/network', // 10
  '/agent/network/float', // 11
  '/agent/reports', // 12
  '/agent/profile', // 13
  '/agent/security', // 14
  '/agent/notifications', // 15
  '/agent/help', // 16
];

const routerSource = readFileSync(ROUTER, 'utf8');
const declared = [...routerSource.matchAll(/GoRoute\(\s*path:\s*'([^']+)'/g)].map((m) => m[1]);

console.log('\nFinFusion — mobile M04 screens against the live stack\n');
console.log('Routes');
for (const route of EXPECTED_ROUTES) {
  check(`${route} is registered`, declared.includes(route));
}

/*
 * ...and reachable. Registration is not reachability.
 *
 * This gate reported 54/54 while **every one of the nine screens was an orphan**
 * — no `context.go` to any of them from anywhere, and the Pay hub still showing
 * greyed "coming soon" chips for Bills, Top-up and Remittance. Each route was
 * declared, the count was 39, the endpoints all answered, and a user could not
 * reach a single screen by tapping.
 *
 * So the check is on the *link*, not the declaration: each M04 entry point must
 * be navigated to from a screen outside its own feature folder. Within-feature
 * links do not count — `/bills/pay` linking to `/bills` proves nothing about how
 * anyone arrived at `/bills`.
 */
const ENTRY_POINTS = ['/bills', '/topup', '/remit', '/savings', '/insights', '/cards', '/activity', '/subscriptions', '/disputes', '/grow', '/agent', '/rewards', '/referrals', '/loans', '/statements'];
const dartFiles = [];
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (e.name.endsWith('.dart')) dartFiles.push(full);
  }
})(join(MOBILE_LIB, 'features'));

/**
 * Dart source with its comments removed.
 *
 * Both checks below are substring searches, and the first version of each read
 * a comment as code: the Pay hub's doc comment *explains* the old "COMING WITH
 * BILLS & REMITTANCE" heading, so searching the raw file for that string found
 * the explanation and reported the fault as unfixed. A gate that cannot tell
 * code from a comment about the code will keep doing that.
 */
const code = (file) =>
  readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

for (const route of ENTRY_POINTS) {
  const feature = route.slice(1).split('/')[0];
  /*
   * Two navigation idioms, both real:
   *   context.go('/bills')            — a direct push
   *   _Action(route: '/bills', …)     — the Pay hub's tile, which calls
   *                                     `context.go(route)` inside the widget
   * Matching only the first reported three healthy tiles as unreachable.
   */
  const linkedFrom = dartFiles
    .filter((f) => !f.replace(/\\/g, '/').includes(`/features/${feature}/`))
    .filter((f) => new RegExp(`(context\\.go\\(|route:\\s*)'${route}'`).test(code(f)))
    .map((f) => f.replace(/\\/g, '/').split('/features/')[1]);

  check(
    `${route} is reachable — linked from outside its own feature`,
    linkedFrom.length > 0,
    linkedFrom.join(', ') || 'nothing navigates here',
  );
}

// The stale promise that made the orphaning invisible: the Pay hub said these
// three were still to come while all three were built.
check(
  'the Pay hub no longer advertises Bills/Top-up/Remittance as coming soon',
  !code(join(MOBILE_LIB, 'features', 'pay', 'pay_hub_screen.dart')).includes('COMING WITH'),
);
check(
  // + 7 in the Phase 0–7 audit: the M01 account screens the phone never had —
  // menu (#89), business profile (#91), security (#92), devices (#93),
  // notification preferences (#94), verification (#95), app settings (#96).
  'total GoRoute count is 88 (30 before P4.11 + 9 for M04 + 6 for M05 + 2 in P5.11 + 11 in P6.11 + 23 in P7.7 + 7 in the Phase 0–7 audit)',
  declared.length === 88,
  `${declared.length}`,
);
/*
 * A literal segment must be declared *before* the parameterised route it would
 * otherwise be swallowed by. go_router matches in declaration order, so "new" is
 * a plausible pocket id and "3ds" is a plausible card id — this is a real
 * ordering constraint, not a style rule.
 *
 * Checked rather than trusted because the failure is silent: the route still
 * exists, it just renders the wrong screen, and a detail screen fetching a card
 * called "new" shows a not-found state that reads as a backend problem.
 */
for (const [literal, parameterised] of [
  ['/savings/new', '/savings/:id'],
  ['/cards/new', '/cards/:id'],
  ['/cards/3ds', '/cards/:id'],
  // P6.11: "l" is a plausible checkout id.
  ['/checkout/l/:slug', '/checkout/:id'],
]) {
  check(
    `${literal} is declared before ${parameterised}`,
    declared.indexOf(literal) !== -1 &&
      declared.indexOf(literal) < declared.indexOf(parameterised),
  );
}

// --- 1b. The merchant suite's routes the phone calls exist (P6.11) -----------

/*
 * Every path `merchant_repo.dart` calls is a route the merchant service serves.
 *
 * Checked against the service's own controllers rather than walked live like
 * the section below, for two reasons. The live walk needs a real id for every
 * interpolated segment, and these are a business's checkout, link, invoice,
 * subscription and dispute — `verify-merchant.mjs` already makes all of them
 * and drives every one of these routes end to end with real money. And the
 * repo builds its list paths through a helper (`_page('/checkout/my-payments')`)
 * that the literal scanner below would not see, so it would have skipped them
 * without a word — the failure this script was written to refuse.
 *
 * So the controllers are read (each `@Controller('prefix')`, then every
 * `@Get('path')`/`@Post('path')` under it), both sides' parameters normalised to
 * `:p`, and each call the phone makes must be one the service declares.
 */
/*
 * P7.7: the same static check for the engagement service — the agent app and
 * the Grow tab. Its writes move float, cash and loans, so, as for the merchant
 * suite, the live money paths are driven end to end by `verify-agents.mjs`,
 * `verify-rewards.mjs` and `verify-loans-statements.mjs`; this proves every
 * path the phone calls is one the service declares.
 */
for (const [label, serviceDir, repoFile, atLeast] of [
  ['Merchant-suite', 'merchant', 'merchant_repo.dart', 20],
  ['Engagement (agent app, Grow tab)', 'engagement', 'growth_repo.dart', 30],
]) {
console.log(`\n${label} routes the phone calls (static)`);
{
  const MERCHANT_SRC = fileURLToPath(new URL(`../services/${serviceDir}/src/`, import.meta.url));
  const served = new Set();
  (function walk(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== '__tests__') walk(full);
        continue;
      }
      if (!e.name.endsWith('.controller.ts')) continue;
      let prefix = '';
      for (const line of readFileSync(full, 'utf8').split('\n')) {
        const c = /@Controller\('([^']*)'\)/.exec(line);
        if (c) prefix = c[1];
        const m = /@(Get|Post|Put|Patch|Delete)\((?:'([^']*)')?\)/.exec(line);
        if (m) {
          const path = `/${[prefix, m[2] ?? ''].filter(Boolean).join('/')}`.replace(/:\w+/g, ':p');
          served.add(`${m[1].toUpperCase()} ${path}`);
        }
      }
    }
  })(MERCHANT_SRC);

  const repo = readFileSync(fileURLToPath(new URL(`../apps/mobile/lib/core/${repoFile}`, import.meta.url)), 'utf8');
  const phoneCalls = [];
  for (const m of repo.matchAll(/_api\.(get|post|put|patch|del)\(\s*(?:_page\(\s*)?'/g)) {
    const literal = dartStringAt(repo, m.index + m[0].length);
    if (!literal) continue;
    const path = replaceInterpolations(literal.text, () => ':p')
      ?.replace(/\$\w+/g, ':p')
      .split('?')[0];
    phoneCalls.push({ method: (m[1] === 'del' ? 'delete' : m[1]).toUpperCase(), path });
  }
  check(`${repoFile} calls something`, phoneCalls.length >= atLeast, `${phoneCalls.length} calls`);
  for (const { method, path } of phoneCalls) {
    check(`${method.padEnd(6)} ${path}`, served.has(`${method} ${path}`), served.has(`${method} ${path}`) ? '' : `no such route in services/${serviceDir}`);
  }
}
}

// --- 2. Every endpoint the repo calls -----------------------------------------

const repoSource = REPOS.map((f) => readFileSync(f, 'utf8')).join('\n');

/**
 * Every `_api.get('/x')`, `_api.post('/x', …)`, `_api.del('/x')` … in the repo.
 *
 * ## Why this is a scanner and not a regex
 *
 * The obvious `'([^']*)'` stops at the first quote — and these paths are Dart
 * string interpolations that *contain* quotes:
 *
 *     _api.get('/topups/operators${country == null ? '' : '?country=$country'}')
 *
 * The regex captured `/topups/operators${country == null ? ` and then reported
 * it as unresolvable, which is a checker failing on its own input and blaming
 * the code. So this walks the literal properly, tracking `${…}` depth, and only
 * a real closing quote ends it.
 */
function dartStringAt(src, start) {
  let out = '';
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      out += c + src[++i];
      continue;
    }
    if (c === '$' && src[i + 1] === '{') depth++;
    else if (c === '}' && depth > 0) depth--;
    else if (c === "'" && depth === 0) return { text: out, end: i };
    out += c;
  }
  return null;
}

const calls = [];
for (const m of repoSource.matchAll(/_api\.(get|post|put|patch|del)\(\s*'/g)) {
  const literal = dartStringAt(repoSource, m.index + m[0].length);
  if (!literal) continue;
  calls.push({ method: m[1] === 'del' ? 'delete' : m[1], path: literal.text });
}

const seen = new Set();
const routes = calls.filter((c) => {
  const key = `${c.method} ${c.path}`;
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
});

/*
 * A refused connection is a *sentence*, not a stack trace.
 *
 * Without this the script died in undici's internals across forty lines of
 * `AggregateError [ECONNREFUSED]`, which says "the tool is broken" far more
 * loudly than it says "start the services". The routes section above had
 * already passed, so the useful reading — eleven route checks green, the live
 * half not run — was buried.
 */
let login;
try {
  login = await fetch(`${GW}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
} catch {
  console.error(`\n  Cannot reach the gateway at ${GW}.`);
  console.error('  Start it:  pnpm build && powershell -File scripts\\restart-all.ps1\n');
  process.exit(1);
}
if (!login.ok) {
  console.error(`\nCannot sign in as ${EMAIL} (${login.status}). Is the stack up and seeded?\n`);
  process.exit(1);
}
let { accessToken } = await login.json();

// Step up once. Several M04 writes are gated on it, and a 401 from the guard
// would otherwise read as a missing route.
const stepped = await fetch(`${GW}/auth/step-up`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
  body: JSON.stringify({ password: PASSWORD }),
});
if (stepped.ok) ({ accessToken } = await stepped.json());

const api = (path, init = {}) =>
  fetch(`${GW}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${accessToken}`,
      ...(init.headers ?? {}),
    },
  });

// Real ids, so an interpolated path resolves to something the server can find.
const ids = {};
{
  /*
   * A pocket that exists only to be poked.
   *
   * The endpoint list includes `/savings/pockets/$id/close`, and the first run
   * of this script closed the account's real savings pocket. The second run then
   * had nothing to resolve `$id` against and reported six healthy endpoints as
   * unverifiable — a check that destroys its own fixture, which passes once and
   * fails forever after.
   *
   * So it makes its own. It ends the run closed, which is exactly what a
   * throwaway should do, and the user's own pockets are never touched.
   */
  const created = await api('/savings/pockets', {
    method: 'POST',
    headers: { 'idempotency-key': `verify-pocket-${Date.now()}` },
    body: JSON.stringify({ name: 'verify-mobile-screens throwaway', asset: 'PKR' }),
  }).then((r) => r.json());
  ids.pocketId = created?.id ?? null;
  if (!ids.pocketId) {
    // Fall back to a real one rather than skipping — but say so, because the
    // destructive checks below will then act on the user's data.
    const pockets = await api('/savings/pockets?includeClosed=true').then((r) => r.json());
    ids.pocketId = pockets?.data?.[0]?.id ?? null;
    console.log('  note  could not create a throwaway pocket; using an existing one');
  }
  const remits = await api('/remit/history?limit=1').then((r) => r.json());
  ids.remitId = remits?.data?.[0]?.id ?? null;
  const bills = await api('/bills/history?limit=1').then((r) => r.json());
  ids.billId = bills?.data?.[0]?.id ?? null;
  const saved = await api('/bills/saved').then((r) => r.json());
  ids.savedId = saved?.data?.[0]?.id ?? null;
  const txs = await api('/insights/transactions?limit=1').then((r) => r.json());
  ids.txKind = txs?.data?.[0]?.kind ?? null;
  ids.txId = txs?.data?.[0]?.id ?? null;

  /*
   * A number the operator catalogue will actually recognise.
   *
   * Built as a *national* number — leading `0`, then the prefix — because that
   * is what a person types and what `OperatorGateway.normalise` is written to
   * accept ("a bare national number with a leading zero is assumed to be the
   * home country"). The first version of this script sent the prefix with no
   * leading zero, `normalise` left it alone, no dial code matched, and detection
   * correctly returned nothing — which the script then reported as a bug in
   * detection. The API was right and the test input was wrong.
   */
  const operators = await api('/topups/operators').then((r) => r.json());
  const prefix = operators?.data?.[0]?.prefixes?.[0];
  ids.msisdn = prefix ? `0${prefix}${'1'.repeat(Math.max(0, 10 - prefix.length))}` : null;
  ids.operatorName = operators?.data?.[0]?.name ?? null;
  VALUES.msisdn = ids.msisdn ?? '';

  /*
   * A saved biller that exists only to be deleted.
   *
   * The first run of this script deleted the *seeded* one, and the second run
   * then had nothing to resolve `$id` against and reported the endpoint as
   * unverifiable. A check that consumes the fixture it depends on passes once
   * and fails forever after, which is worse than not checking.
   */
  /*
   * A card that exists only to be poked, for the same reason as the pocket.
   *
   * Every card route below is addressed by id, and the alternatives are both
   * bad: using the user's real card means this script freezes it and rewrites
   * its controls on every run, and using nothing means six endpoints report as
   * unverifiable. A throwaway virtual card costs one row and is honest about
   * what it is.
   *
   * Frozen deliberately is *not* done here — the freeze route is exercised by
   * the endpoint walk further down, and pre-freezing would make that check pass
   * against a card that was already in the target state.
   */
  const card = await api('/cards', {
    method: 'POST',
    headers: { 'idempotency-key': `verify-card-${Date.now()}` },
    body: JSON.stringify({
      type: 'virtual',
      asset: 'USD',
      label: 'verify-mobile-screens throwaway',
    }),
  }).then((r) => r.json());
  ids.cardId = card?.id ?? null;
  if (!ids.cardId) {
    const existing = await api('/cards').then((r) => r.json());
    ids.cardId = existing?.data?.[0]?.id ?? null;
    if (ids.cardId) console.log('  note  could not create a throwaway card; using an existing one');
  }

  /*
   * A purchase to open, for the transaction route (P5.11).
   *
   * Not on the throwaway card — making one would hold the account's money — but
   * on whichever of the account's cards already has one; `seed.js` gives the
   * seeded cardholder a settled purchase for exactly this. The route checks the
   * *pair*, so the card id used is that purchase's card, not the throwaway.
   */
  const mine = await api('/cards').then((r) => r.json());
  for (const c of mine?.data ?? []) {
    const d = await api(`/cards/${c.id}`).then((r) => r.json());
    const tx = d?.transactions?.[0];
    if (tx) {
      ids.txCardId = c.id;
      ids.authorizationId = tx.id;
      break;
    }
  }

  if (!ids.savedId) {
    const billers = await api('/billers').then((r) => r.json());
    const biller = billers?.data?.[0];
    if (biller) {
      const created = await api('/bills/saved', {
        method: 'POST',
        body: JSON.stringify({
          billerId: biller.id,
          reference: '0'.repeat(Math.max(0, biller.referenceLength - 4)) + '9999',
          nickname: 'verify-mobile-screens throwaway',
        }),
      }).then((r) => r.json());
      ids.savedId = created?.id ?? null;
    }
  }
}

/**
 * Turns a Dart-interpolated path into a concrete one, or explains why not.
 *
 * Interpolated segments are **substituted with real values**, not stripped. The
 * first version of this deleted `$limit` and asked the server for
 * `/bills/history?limit=`, which is a 400 — and the script then reported a
 * perfectly healthy endpoint as broken. A checker that mangles its own request
 * and blames the server is worse than no checker.
 */
/**
 * Replaces every balanced `${…}` using `fn(inner)`.
 *
 * Returns null the moment `fn` does, so an interpolation nobody has taught this
 * script about becomes a reported failure rather than an empty string that
 * quietly changes the request.
 */
function replaceInterpolations(src, fn) {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== '$' || src[i + 1] !== '{') {
      out += src[i];
      continue;
    }
    let depth = 0;
    let j = i;
    for (; j < src.length; j++) {
      if (src[j] === '{') depth++;
      else if (src[j] === '}' && --depth === 0) break;
    }
    if (j >= src.length) return null; // unbalanced — the parser is wrong, say so
    const replacement = fn(src.slice(i + 2, j));
    if (replacement === null) return null;
    out += replacement;
    i = j;
  }
  return out;
}

function resolve(path) {
  let out = path;

  // Path parameters first — each needs a real id from the seeded account.
  const pathIds = [
    ['/savings/pockets/$id', () => ids.pocketId],
    ['/remit/$id', () => ids.remitId],
    ['/bills/saved/$id', () => ids.savedId],
    ['/bills/$billId', () => ids.billId],
    // Both spellings: `cards_repo.dart` calls the parameter `id` on the card
    // routes and `cardId` on the order routes, because on those the card is the
    // *owner* of the thing being addressed rather than the subject.
    ['/cards/$id', () => ids.cardId],
    ['/cards/$cardId', () => ids.cardId],
  ];
  // A purchase, addressed by its own card (see where `ids.authorizationId` is found).
  if (out.startsWith('/cards/$cardId/transactions/$authorizationId')) {
    if (!ids.authorizationId) return { unresolved: `${path} — no card with a purchase on this account` };
    return { path: `/cards/${ids.txCardId}/transactions/${ids.authorizationId}` };
  }
  // Removing a wallet token and paying with one both change state (a removal,
  // a hold); `verify-cards.mjs` drives both end to end instead.
  if (/\/wallet-tokens\/\$tokenId/.test(out)) {
    return { skip: 'removes a token or places a hold — walked in verify-cards.mjs §Wallets' };
  }
  for (const [prefix, value] of pathIds) {
    if (!out.startsWith(prefix)) continue;
    const id = value();
    if (!id) return { unresolved: `${path} — nothing seeded to stand in for the id` };
    out = out.replace(/\$billId|\$cardId|\$id/, id);
    break;
  }
  if (out.startsWith('/savings/rules/$id')) return { skip: 'no rule id — creating one to delete would change state' };
  if (out.startsWith('/insights/budgets/$id')) return { skip: 'deleting would remove the seeded budget' };
  if (out.startsWith('/insights/transactions/$kind/$id')) {
    if (!ids.txKind || !ids.txId) return { unresolved: `${path} — no categorised transaction seeded` };
    out = out.replace('$kind', ids.txKind).replace('$id', ids.txId);
  }

  /*
   * Then the `${…}` blocks the repo assembles at the call site.
   *
   * `String.replace(/\$\{[^}]*\}/g, …)` is wrong here and wrong in a way that
   * looks right: these blocks nest.
   *
   *     '/topups/bundles${q.isEmpty ? '' : '?${q.join('&')}'}'
   *
   * `[^}]*` stops at the *inner* brace, leaves the outer `'}` behind, and the
   * script cheerfully asked the gateway for `/topups/bundles'}` and reported the
   * 404 as a broken endpoint. So the blocks are matched by counting braces.
   */
  out = replaceInterpolations(out, (inner) => {
    /*
     * A conditional whose false branch is the whole query string — the shape
     * every optional filter in the repo uses. Taking the empty branch is a
     * legitimate request (no filter), so it resolves to nothing.
     */
    if (/\?\s*''\s*:/.test(inner)) return '';
    if (inner.trim() in INTERPOLATIONS) return INTERPOLATIONS[inner.trim()];
    // `${Uri.encodeComponent(msisdn)}` and friends: find the identifier inside.
    for (const [name, value] of Object.entries(VALUES)) {
      if (new RegExp(`\\b${name}\\b`).test(inner)) return value;
    }
    return null; // unknown — reported, never silently dropped
  });
  if (out === null) return { unresolved: `${path} — an interpolation this table does not know` };

  // Bare `$var` in a query string: give it a value the server accepts.
  out = out.replace(/\$(\w+)/g, (whole, name) => (name in VALUES ? VALUES[name] : whole));

  // Anything still interpolated is a genuine gap in this table, and says so.
  if (/[${]/.test(out)) return { unresolved: `${path} → ${out}` };
  return { path: out };
}

console.log('\nEndpoints the repo calls');
for (const { method, path } of routes) {
  const r = resolve(path);
  if (r.skip) {
    // Not counted as a pass. A skip that scores is a skip that hides.
    console.log(`  skip ${method.toUpperCase().padEnd(6)} ${path} — ${r.skip}`);
    continue;
  }
  if (r.unresolved) {
    check(`${method.toUpperCase()} ${path}`, false, `could not resolve: ${r.unresolved}`);
    continue;
  }

  const res = await api(r.path, {
    method: method.toUpperCase(),
    ...(method === 'get' || method === 'delete'
      ? {}
      : { body: '{}', headers: { 'idempotency-key': `verify-${Math.random()}` } }),
  });

  /*
   * A read must succeed. A write only has to *exist*: an empty body reaching a
   * real handler comes back 400 or 422 from validation, which proves the route
   * is mounted and guarded. 404 means the screen calls a path nobody serves —
   * which is precisely the failure this script is for.
   */
  const ok =
    method === 'get' ? res.status === 200 : [200, 201, 204, 400, 409, 422].includes(res.status);
  check(`${method.toUpperCase().padEnd(6)} ${r.path}`, ok, String(res.status));
}

// --- 3. The three things the screens read that nothing else checks -------------

console.log('\nScreen behaviour');
{
  // Screen 31 leads with operator detection. A number with a known prefix must
  // come back confident, or the picker opens for every user on every number.
  if (ids.msisdn) {
    const detect = await api(`/topups/detect?msisdn=${encodeURIComponent(ids.msisdn)}`).then((r) =>
      r.json(),
    );
    check(
      'detect resolves a national number',
      detect?.confident === true,
      `${ids.msisdn} → ${detect?.operator?.name}`,
    );
    check('and nests the operator the model parses', Boolean(detect?.operator?.id));
    check(
      'and it is the operator whose prefix it is',
      detect?.operator?.name === ids.operatorName,
      `${detect?.operator?.name} vs ${ids.operatorName}`,
    );

    // The screen types digits with spaces in them; `normalise` is documented to
    // accept that, and a top-up that fails on a space is a top-up nobody
    // completes. Worth proving rather than trusting the comment.
    const spaced = `${ids.msisdn.slice(0, 4)} ${ids.msisdn.slice(4)}`;
    const loose = await api(`/topups/detect?msisdn=${encodeURIComponent(spaced)}`).then((r) =>
      r.json(),
    );
    check('and tolerates the spacing the field shows', loose?.confident === true, spaced);
  } else {
    check('detect resolves a national number', false, 'no operator prefixes seeded');
  }

  // Screen 43 shows the server's projection rather than recomputing it.
  const projection = await api('/savings/projection', {
    method: 'POST',
    body: JSON.stringify({ principal: '10000', termDays: 90, asset: 'PKR' }),
  });
  const body = await projection.json();
  check('projection prices a term', projection.status < 400, `${body?.projectedProfit} @ ${body?.rateBps} bps`);
  check(
    'and returns major units, not minor',
    typeof body?.projectedProfit === 'string' && body.projectedProfit.includes('.'),
    String(body?.projectedProfit),
  );

  // Screen 33 joins `timeline[].stage` against `stages[]`. If the server ever
  // stops sending `stage`, every step renders as not-yet-reached.
  if (ids.remitId) {
    const remit = await api(`/remit/${ids.remitId}`).then((r) => r.json());
    const stages = remit?.stages ?? [];
    const reached = (remit?.timeline ?? []).filter((e) => e.stage);
    check('a remittance declares its corridor stages', stages.length > 0, stages.join(' → '));
    check(
      'and every timeline row names one of them',
      reached.length > 0 && reached.every((e) => stages.includes(e.stage)),
      `${reached.length} of ${stages.length}`,
    );
  }
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass}/${pass + fail} checks\n`);
process.exit(fail === 0 ? 0 : 1);
