/**
 * Checks that every P3.9 route actually renders (M03 §3).
 *
 *   node scripts/verify-web-routes.mjs
 *
 * A build succeeding proves the code compiles; it does not prove a page renders.
 * A component that throws on first paint still builds. This fetches each route
 * from the running app and looks for text only that page produces, so a blank
 * page or an error boundary is a failure rather than a 200.
 *
 * ## Where the app is
 *
 * Resolved, not assumed. This file used to default to `localhost:3000`, and on a
 * machine where Windows reserves 2922-3321 the app cannot bind there at all — so
 * every route reported `fetch failed` and the gate read as twelve broken
 * screens. It was one unbindable port, and the script had no way to say so.
 *
 * `webUrl()` reads what `restart-web.ps1` recorded. If nothing is recorded it
 * falls back to the documented 3000, which is correct on a machine with no
 * reservation.
 */
import { webUrl } from './ports.mjs';

const BASE = webUrl();

/** [route, a phrase only this page renders] */
const ROUTES = [
  ['/receive', 'Receive money'],
  ['/request', 'Request money'],
  ['/links', 'Payment links'],
  ['/transfer/bank', 'Bank transfer'],
  ['/scheduled', 'Scheduled payments'],
  ['/scheduled/new', 'New scheduled payment'],
  ['/activity', 'Activity'],
  // M06: the customer's saved payment methods at businesses.
  ['/settings/businesses', 'Saved with businesses'],
  // P6.11: the customer's disputes and subscriptions at businesses.
  ['/disputes', 'Disputes'],
  ['/settings/subscriptions', 'Subscriptions'],
  // P7.6 (M07): rewards (57), missions (58), referrals (59), promo (60), the
  // nano-loan (61) and statements (63).
  ['/rewards', 'Rewards'],
  ['/rewards/missions', 'Missions'],
  ['/referrals', 'Invite friends'],
  ['/promo', 'Promo code'],
  ['/loans', 'Nano-loan'],
  ['/statements', 'Statements'],
];

/**
 * Routes whose content is *correctly* absent from the server HTML.
 *
 * `/send` and `/scan` read `useSearchParams`, which opts the page into client
 * rendering, so the server ships the Suspense fallback and Next marks it
 * `BAILOUT_TO_CLIENT_SIDE_RENDERING`. `/home` is gated on client-side auth and
 * ships its spinner. Asserting on their headings would report a permanent
 * failure for behaviour that is right — and a check that cries wolf is one
 * people stop reading. What *is* worth asserting is that the shell arrives with
 * no error boundary in it.
 */
const CLIENT_RENDERED = ['/send', '/scan', '/home'];

/** Dynamic routes render a shell before data loads; the heading is enough. */
const DYNAMIC = [
  ['/activity/00000000-0000-4000-8000-000000000000', 'Transaction'],
  ['/transfer/00000000-0000-4000-8000-000000000000', 'Transfer'],
  ['/request/00000000-0000-4000-8000-000000000000', 'Request'],
  ['/links/00000000-0000-4000-8000-000000000000', 'Payment link'],
  ['/receipts/00000000-0000-4000-8000-000000000000', 'Receipt'],
  // P6.11: one dispute, as the customer sees it.
  ['/disputes/00000000-0000-4000-8000-000000000000', 'Dispute'],
  // P7.6: one loan (62).
  ['/loans/00000000-0000-4000-8000-000000000000', 'Loan'],
];

/**
 * Public routes, outside the `(app)` group and therefore outside the auth gate.
 * A stranger with a payment link has no session and must still see the page, so
 * this one is checked the old way — by its content, which really is server-
 * rendered.
 */
const PUBLIC = [
  ['/pay/not-a-real-token', 'FinFusion'],
  // M06: the hosted checkout and a merchant payment link — public, because a
  // customer arriving from a shop sees the order before being asked to sign in.
  ['/checkout/00000000-0000-4000-8000-000000000000', 'FinFusion'],
  ['/checkout/l/AAAAAAAAAA', 'FinFusion'],
  // P6.5: a hosted invoice — public for the same reason.
  ['/invoice/AAAAAAAAAAAAAAAAAAAAAAAA', 'FinFusion'],
  // P6.6: a hosted subscription offer — public, the token is the credential.
  ['/subscribe/AAAAAAAAAAAAAAAAAAAAAAAA', 'FinFusion'],
  // P7.6: anyone handed a proof-of-funds letter checks it here, signed out.
  ['/verify/PF-0000-0000', 'Check a proof-of-funds letter'],
];

/**
 * P6.10: the merchant portal's 34 screens (`/m`, ADR-016). Gated like `(app)`,
 * but by its own layout, which ships the loading spinner (`page-loading`) until
 * it knows who is signed in and which business they act for. So the honest
 * server-side check is the same as for the gated app routes: the route exists,
 * did not throw while rendering, and shipped the portal's gate. What each screen
 * shows signed in is walked by `verify-merchant-portal.mjs` and the browser suite.
 */
const Z = '00000000-0000-4000-8000-000000000000';
const PORTAL = [
  '/m',
  '/m/onboard',
  '/m/team',
  '/m/notifications',
  '/m/payments',
  `/m/payments/${Z}`,
  '/m/orders',
  '/m/refunds',
  '/m/customers',
  '/m/checkout',
  '/m/checkout/buttons',
  '/m/checkout/links',
  '/m/pos',
  '/m/pos/history',
  '/m/invoices',
  '/m/invoices/new',
  `/m/invoices/${Z}`,
  '/m/invoices/templates',
  '/m/plans',
  '/m/subscriptions',
  `/m/subscriptions/${Z}`,
  '/m/subscriptions/dunning',
  '/m/settlements',
  '/m/statements',
  '/m/balance',
  '/m/disputes',
  `/m/disputes/${Z}`,
  '/m/developers/keys',
  '/m/developers/webhooks',
  '/m/developers/docs',
  '/m/developers/sandbox',
  '/m/settings/business',
  '/m/settings/security',
  '/m/settings/notifications',
];

/**
 * The admin console's built screens (P6.12 added them here; the console had no
 * route check at all). Its layout gates on the session like the portal's and
 * ships `admin-loading` until it knows who is signed in.
 */
const ADMIN = [
  '/admin',
  '/admin/kyc',
  '/admin/kyb',
  '/admin/ledger',
  '/admin/bills',
  '/admin/payouts',
  '/admin/disputes',
  `/admin/disputes/${Z}`,
  // P7.6 (M07): agents (50, 51), campaigns (52), loans (53), rewards (54).
  '/admin/agents',
  `/admin/agents/${Z}`,
  '/admin/campaigns',
  '/admin/loans',
  '/admin/rewards',
];

/**
 * P7.6: the agent portal's 16 screens (`/a`, ADR-019 §5). Its layout gates on
 * the session and on the agent account, and ships the loading spinner until it
 * knows both — the same honest server-side check as the merchant portal's.
 */
const AGENT = [
  '/a',
  '/a/onboarding',
  '/a/cash-in',
  '/a/cash-out',
  '/a/float',
  '/a/transactions',
  '/a/commissions',
  '/a/customers',
  '/a/settlement',
  '/a/network',
  '/a/network/float',
  '/a/reports',
  '/a/profile',
  '/a/security',
  '/a/notifications',
  '/a/help',
];

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
};

console.log('\nFinFusion — web route render check (M03 / P3.9)\n');
console.log(`  app: ${BASE}\n`);

/**
 * Is anything there at all?
 *
 * Checked once, up front, because the alternative is what this gate used to do:
 * report `fetch failed` twenty-five times and leave the reader to work out that
 * the app is not running. Twenty-five identical connection errors is not a list
 * of findings, it is one finding printed twenty-five times — and it hides a real
 * mixed result if some routes fail for their own reasons.
 */
try {
  await fetch(BASE, { signal: AbortSignal.timeout(5000) });
} catch (e) {
  console.error(`  The web app is not answering on ${BASE} (${e.message}).`);
  console.error('  Start it:  powershell -ExecutionPolicy Bypass -File scripts\\restart-web.ps1');
  console.error('  (It records its port in .ports.json, which is where this script looked.)\n');
  process.exit(1);
}

for (const route of CLIENT_RENDERED) {
  try {
    const res = await fetch(BASE + route);
    const html = await res.text();
    const clean =
      res.status === 200 &&
      !/application error|server-side exception/i.test(html) &&
      // The shell must actually contain the app chrome, not an empty document.
      html.includes('bg-hero');
    check(`${route} (client-rendered shell)`, clean, res.status === 200 ? '' : `HTTP ${res.status}`);
  } catch (e) {
    check(route, false, e.message);
  }
}

/**
 * The signed-in routes now sit behind an auth gate in the `(app)` layout, so the
 * server-rendered HTML is deliberately the loading shell — there is no session
 * on the server, and painting app chrome before knowing whether one exists is
 * the bug that gate was added to fix.
 *
 * This check was asserting page-specific text and went from 16/16 to 4/16 the
 * moment the gate landed, with nothing actually broken. Rather than delete it or
 * weaken it into always passing, it now asserts what is genuinely true of a
 * correct build: the route exists, it did not throw during render, and it ships
 * the shell. What the page *contains* is client-rendered behind auth and has to
 * be checked signed in — by `verify-contracts.mjs` for the data, and by opening
 * it for the rest.
 */
for (const [route] of [...ROUTES, ...DYNAMIC]) {
  try {
    const res = await fetch(BASE + route, { redirect: 'manual' });
    const html = await res.text();
    const threw = /application error|digest.*server-side exception/i.test(html);
    const ok = res.status < 400 && !threw && html.includes('bg-hero');
    check(
      `${route} (gated shell)`,
      ok,
      res.status >= 400 ? `HTTP ${res.status}` : threw ? 'error boundary in the HTML' : ok ? '' : 'no app shell',
    );
  } catch (e) {
    check(route, false, e.message);
  }
}

for (const route of PORTAL) {
  try {
    const res = await fetch(BASE + route, { redirect: 'manual' });
    const html = await res.text();
    const threw = /application error|digest.*server-side exception/i.test(html);
    const ok = res.status < 400 && !threw && html.includes('data-testid="page-loading"');
    check(
      `${route} (portal gate)`,
      ok,
      res.status >= 400 ? `HTTP ${res.status}` : threw ? 'error boundary in the HTML' : ok ? '' : 'no portal gate',
    );
  } catch (e) {
    check(route, false, e.message);
  }
}

for (const route of AGENT) {
  try {
    const res = await fetch(BASE + route, { redirect: 'manual' });
    const html = await res.text();
    const threw = /application error|digest.*server-side exception/i.test(html);
    const ok = res.status < 400 && !threw && html.includes('data-testid="page-loading"');
    check(
      `${route} (agent gate)`,
      ok,
      res.status >= 400 ? `HTTP ${res.status}` : threw ? 'error boundary in the HTML' : ok ? '' : 'no agent gate',
    );
  } catch (e) {
    check(route, false, e.message);
  }
}

for (const route of ADMIN) {
  try {
    const res = await fetch(BASE + route, { redirect: 'manual' });
    const html = await res.text();
    const threw = /application error|digest.*server-side exception/i.test(html);
    const ok = res.status < 400 && !threw && html.includes('data-testid="admin-loading"');
    check(
      `${route} (admin gate)`,
      ok,
      res.status >= 400 ? `HTTP ${res.status}` : threw ? 'error boundary in the HTML' : ok ? '' : 'no admin gate',
    );
  } catch (e) {
    check(route, false, e.message);
  }
}

for (const [route, marker] of PUBLIC) {
  try {
    const res = await fetch(BASE + route, { redirect: 'manual' });
    const html = await res.text();
    const threw = /application error|digest.*server-side exception/i.test(html);
    const ok = res.status < 400 && !threw && html.includes(marker);
    check(
      `${route} (public)`,
      ok,
      res.status >= 400 ? `HTTP ${res.status}` : threw ? 'error boundary' : ok ? '' : `"${marker}" missing`,
    );
  } catch (e) {
    check(route, false, e.message);
  }
}

console.log(`\n${'='.repeat(60)}`);
// CLIENT_RENDERED are checked too and were being left out of the total, so this
// reported "all 13" under a list of 16. A checker that cannot count its own
// checks is not one anybody should trust the rest of.
const total = ROUTES.length + DYNAMIC.length + CLIENT_RENDERED.length + PUBLIC.length + PORTAL.length + ADMIN.length + AGENT.length;
console.log(`  ${failures ? `${failures} of ${total} FAILED` : `all ${total} routes render`}`);
console.log(`${'='.repeat(60)}\n`);
process.exit(failures ? 1 : 0);
