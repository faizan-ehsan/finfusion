#!/usr/bin/env node
/**
 * Every screen the roadmap lists for a module that has been built, checked
 * against the code — the one count that was never automated.
 *
 *   node scripts/verify-screen-inventory.mjs            # the table, and a FAIL per missing screen
 *   node scripts/verify-screen-inventory.mjs --all      # also list screens of modules not started
 *
 * Written for the full Phase 0–7 audit. Every phase counted its screens by hand
 * into its demo document ("151 of 354"), and the README still said 113 after
 * two more phases had shipped. A count typed into prose is a second source of
 * truth; this reads the four screens documents and the two apps instead.
 *
 * ## What "built" means here
 *
 * - **Web pages** (user app, admin, merchant portal, agent portal, landing):
 *   the documented route has a `page.tsx` under `apps/web/src/app`, route
 *   groups `(x)` ignored and `[param]` matched by position.
 * - **Mobile screens**: the documents give names, not routes, so the mapping
 *   from screen number to the route (or widget) that implements it is written
 *   out below in `MOBILE`, and each entry is checked against
 *   `apps/mobile/lib/router.dart` (a route) or a `.dart` file (a sheet or tab
 *   that lives inside another screen).
 *
 * ## Which screens are in scope
 *
 * A section heading names its modules — "(M03–M06/M13)". A screen is in scope
 * when the module that owns it has been built (M00–M07 for FYP-1). In a mixed
 * section the owner of each screen is written in `OWNER` where the heading does
 * not decide it; everything else takes the lowest module the heading names.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCREENS = join(ROOT, '..', 'roadmap', 'screens');
if (!existsSync(SCREENS)) {
  console.log(`skipped: the screen lists are kept outside this repository (${SCREENS})`);
  process.exit(0);
}
const APP = join(ROOT, 'apps', 'web', 'src', 'app');
const MOBILE_LIB = join(ROOT, 'apps', 'mobile', 'lib');
const BUILT_UP_TO = Number(process.env.BUILT_UP_TO ?? 7);
const showAll = process.argv.includes('--all');

// ---------------------------------------------------------------------------
// Web: every page.tsx, as a route pattern.
// ---------------------------------------------------------------------------
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name === 'page.tsx') out.push(p);
  }
  return out;
}
const pages = walk(APP).map((p) => {
  const segs = relative(APP, p).split(sep).slice(0, -1).filter((s) => !/^\(.*\)$/.test(s));
  return '/' + segs.join('/');
});
const norm = (route) => route.replace(/\?.*$/, '').replace(/\/+$/, '') || '/';
const toRegex = (route) =>
  new RegExp('^' + norm(route).replace(/\[[^\]]+\]/g, '[^/]+').replace(/\//g, '\\/') + '$');
function webPageFor(route) {
  const want = norm(route).replace(/\[[^\]]+\]/g, '[x]');
  return pages.find((p) => p.replace(/\[[^\]]+\]/g, '[x]') === want) ?? pages.find((p) => toRegex(p).test(norm(route)));
}

// ---------------------------------------------------------------------------
// Mobile: which route or file implements each numbered screen.
// ---------------------------------------------------------------------------
const router = readFileSync(join(MOBILE_LIB, 'router.dart'), 'utf8');
const routes = new Set([...router.matchAll(/path: '([^']+)'/g)].map((m) => m[1]));
const dartFiles = [];
(function walkDart(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkDart(p);
    else if (name.endsWith('.dart')) dartFiles.push(relative(MOBILE_LIB, p).split(sep).join('/'));
  }
})(MOBILE_LIB);

/**
 * Screen number → `route:/path` or `file:path/in/lib.dart` (a sheet, a tab or a
 * screen reached without a route of its own). One line per screen, so a reader
 * can see the mapping the count rests on.
 */
const MOBILE = {
  1: 'route:/splash', 2: 'route:/welcome', 3: 'route:/signup', 4: 'route:/verify-otp',
  5: 'route:/set-password', 6: 'route:/biometric', 7: 'route:/2fa', 8: 'route:/login',
  9: 'route:/kyc/document', 10: 'route:/kyc/liveness', 11: 'route:/kyc/review',
  12: 'route:/home', 13: 'route:/activity', 14: 'route:/activity/:id', 15: 'route:/insights',
  16: 'route:/notifications', 17: 'route:/search',
  18: 'route:/pay', 19: 'route:/pay/send', 20: 'route:/pay/send', 21: 'route:/pay/scan',
  22: 'route:/pay/receive', 23: 'route:/pay/request', 24: 'route:/pay/request/:id',
  25: 'route:/pay/links', 26: 'route:/pay/bank', 27: 'route:/pay/transfers/:id',
  28: 'route:/pay/scheduled', 29: 'route:/bills', 30: 'route:/bills/pay', 31: 'route:/topup',
  32: 'route:/remit', 33: 'route:/remit/:id',
  34: 'route:/cards', 35: 'route:/cards/new', 36: 'route:/cards/:id', 37: 'route:/cards/:id/controls',
  38: 'route:/cards/:id/order', 39: 'route:/cards/3ds',
  40: 'route:/grow', 41: 'route:/savings', 42: 'route:/savings/new', 43: 'route:/savings/:id',
  44: 'route:/rewards', 45: 'route:/rewards/missions', 46: 'route:/referrals', 47: 'route:/loans',
  48: 'route:/loans/:id', 49: 'route:/statements',
  89: 'route:/menu', 90: 'route:/profile', 91: 'route:/settings/business', 92: 'route:/settings/security',
  93: 'route:/settings/devices', 94: 'route:/settings/notifications', 95: 'route:/settings/verification',
  96: 'route:/settings/app', 97: 'route:/help', 98: 'route:/legal',
};

/**
 * The agent portal (merchant-agent-landing.md, "Agent App / Portal (Flutter +
 * web)") lists its 16 screens by name only — no routes — and they ship on both
 * surfaces: the web portal under `/a/…` and the phone's agent app under
 * `/agent/…`. Each screen is checked on both.
 */
const AGENT = {
  1: ['/a/onboarding', '/agent/onboarding'], 2: ['/a', '/agent'], 3: ['/a/float', '/agent/float'],
  4: ['/a/cash-in', '/agent/cash-in'], 5: ['/a/cash-out', '/agent/cash-out'],
  6: ['/a/transactions', '/agent/transactions'], 7: ['/a/commissions', '/agent/commissions'],
  8: ['/a/customers', '/agent/customers'], 9: ['/a/settlement', '/agent/settlement'],
  10: ['/a/network', '/agent/network'], 11: ['/a/network/float', '/agent/network/float'],
  12: ['/a/reports', '/agent/reports'], 13: ['/a/profile', '/agent/profile'],
  14: ['/a/security', '/agent/security'], 15: ['/a/help', '/agent/help'],
  16: ['/a/notifications', '/agent/notifications'],
};
function mobileBuilt(n) {
  const m = MOBILE[n];
  if (!m) return null;
  const [kind, what] = m.split(/:(.*)/s);
  if (kind === 'route') return routes.has(what) ? what : null;
  return dartFiles.includes(what) ? what : null;
}

/**
 * The owner of a screen where its section names more than one module and the
 * lowest one is not it. Taken from the screens documents' own wording (the
 * "Notes" and "Data" of each entry) and the module documents.
 */
const OWNER = {
  // Web B: home and activity are M02–M04; search needs the M12 index.
  'web:18': 12,
  // Web H (M04/M07): savings 54–56 are M04, the rest M07 — both built.
  // Web N (M01+): settings start in M01; help and legal are M13's CMS.
  'web:111': 13, 'web:112': 13,
  // Admin A (M01/M13): login is M01; the dashboard, approvals and search are M13.
  'admin:2': 13, 'admin:3': 13, 'admin:4': 13,
  // Admin B (M01/M13): user 360 and devices are M13; tiers config is M13.
  'admin:5': 13, 'admin:6': 13, 'admin:7': 13, 'admin:8': 13, 'admin:13': 13,
  // Admin C (M02/M13): the ledger explorer is M02; the rest is M13 finance.
  'admin:15': 13, 'admin:16': 13, 'admin:17': 13, 'admin:18': 13, 'admin:19': 13,
  // Admin D (M03–M06/M13): payments monitor, cards ops, merchants and settlements are M13 views.
  'admin:20': 13, 'admin:23': 13, 'admin:24': 13, 'admin:25': 13, 'admin:26': 13,
  // Admin J (M00/M13): all of it is M13's console.
  'admin:61': 13, 'admin:62': 13, 'admin:63': 13, 'admin:64': 13, 'admin:65': 13, 'admin:66': 13,
  'admin:67': 13, 'admin:68': 13,
  // Mobile B: global search is M12; mobile K: help and legal are M13.
  'mobile:17': 12, 'mobile:97': 13, 'mobile:98': 13,
  // Landing: the heading says "M00 shell, filled through M15". Only the shell —
  // the home page — is M00; every marketing page is M15's content.
  ...Object.fromEntries(Array.from({ length: 19 }, (_, i) => [`landing:${i + 2}`, 15])),
};

// ---------------------------------------------------------------------------
// Parse the four documents.
// ---------------------------------------------------------------------------
const items = [];
function parse(file, app, { mobile = false } = {}) {
  const md = readFileSync(join(SCREENS, file), 'utf8').split(/\r?\n/);
  let mods = [];
  let part = app;
  for (const line of md) {
    const h = /^#{1,2}\s+(.*)$/.exec(line);
    if (h) {
      const title = h[1];
      if (/Merchant Portal/i.test(title)) part = 'merchant';
      else if (/Agent App/i.test(title)) part = 'agent';
      else if (/Landing/i.test(title)) part = 'landing';
      const found = [...title.matchAll(/M(\d{2})/g)].map((m) => Number(m[1]));
      if (found.length) mods = found;
      continue;
    }
    if (part === 'agent') {
      const a = /^(\d+)\.\s+\*\*([^*]+)\*\*/.exec(line);
      if (!a) continue;
      const [web, phone] = AGENT[Number(a[1])] ?? [];
      const owner = Math.min(...mods);
      items.push({ app: 'agent', n: Number(a[1]), route: web ?? '(unmapped)', name: a[2].trim(), owner });
      items.push({ app: 'agent-app', n: Number(a[1]), phoneRoute: phone ?? null, name: a[2].trim(), owner });
      continue;
    }
    const it = mobile
      ? /^(\d+)\.\s+\*\*([^*]+)\*\*/.exec(line)
      : /^(\d+)\.\s+\*\*`([^`]+)`\s*([^*]*)\*\*/.exec(line);
    if (!it) continue;
    const n = Number(it[1]);
    const key = `${part}:${n}`;
    const owner = OWNER[key] ?? Math.min(...mods);
    if (mobile) items.push({ app: 'mobile', n, name: it[2].trim(), owner });
    else items.push({ app: part, n, route: it[2].trim(), name: it[3].trim(), owner });
  }
}
parse('web-user-app.md', 'web');
parse('admin-app.md', 'admin');
parse('merchant-agent-landing.md', 'merchant');
parse('mobile-app.md', 'mobile', { mobile: true });

// The agent portal's 16 pages are listed by number and route under "/a/…" in
// the web app; the merchant portal under "/m/…". Their documents give the
// product routes; the web app mounts them under a prefix (ADR-016).
const PREFIX = { merchant: '/m', agent: '/a', admin: '', web: '', landing: '' };
function webRoute(it) {
  let r = it.route;
  if (it.app === 'merchant' && !r.startsWith('/m')) r = '/m' + (r === '/' ? '' : r);
  if (it.app === 'agent' && !r.startsWith('/a')) r = '/a' + (r === '/' ? '' : r);
  return r;
}

/**
 * The landing site's pages share paths with the signed-in app (`/cards`,
 * `/security`, `/help`), so matching them against every page would count the
 * card manager as the card *marketing* page. Only the home page is matched,
 * and only by `app/page.tsx`; the rest are M15's (and none is built yet).
 */
function landingPageFor(route) {
  if (norm(route) !== '/' || !existsSync(join(APP, 'page.tsx'))) return null;
  // A root that only redirects to /login is not a landing page — which is what
  // it was until the Phase 0–7 audit, and what a file-exists check counted.
  return /\bredirect\(/.test(readFileSync(join(APP, 'page.tsx'), 'utf8')) ? null : '/';
}

// ---------------------------------------------------------------------------
// Report.
// ---------------------------------------------------------------------------
let failures = 0;
const tally = {};
for (const it of items) {
  const inScope = it.owner <= BUILT_UP_TO;
  const built =
    it.app === 'mobile'
      ? mobileBuilt(it.n)
      : it.app === 'agent-app'
        ? (it.phoneRoute && routes.has(it.phoneRoute) ? it.phoneRoute : null)
        : it.app === 'landing'
          ? landingPageFor(it.route)
          : webPageFor(webRoute(it)) ?? null;
  const t = (tally[it.app] ??= { planned: 0, scope: 0, built: 0, builtLater: 0 });
  t.planned++;
  if (inScope) t.scope++;
  if (built && inScope) t.built++;
  if (built && !inScope) t.builtLater++;
  if (inScope && !built) {
    failures++;
    console.log(`  FAIL  ${it.app} #${it.n} ${it.route ?? ''} ${it.name} (M${String(it.owner).padStart(2, '0')}) — not found`);
  } else if (showAll && !inScope && !built) {
    console.log(`  later ${it.app} #${it.n} ${it.route ?? ''} ${it.name} (M${String(it.owner).padStart(2, '0')})`);
  }
}
console.log('\n  app       planned  in scope (M00–M%s)  built  built ahead', String(BUILT_UP_TO).padStart(2, '0'));
let sum = { planned: 0, scope: 0, built: 0, builtLater: 0 };
for (const [app, t] of Object.entries(tally)) {
  console.log(`  ${app.padEnd(9)} ${String(t.planned).padStart(7)}  ${String(t.scope).padStart(18)}  ${String(t.built).padStart(5)}  ${String(t.builtLater).padStart(11)}${app === 'agent-app' ? '   (the same 16 agent screens, on the phone — checked, not counted twice)' : ''}`);
  // The agent portal is one set of 16 screens on two surfaces; the documents'
  // 354 counts it once, so the phone's half is verified but not added.
  if (app === 'agent-app') continue;
  for (const k of Object.keys(sum)) sum[k] += t[k];
}
console.log(`  ${'total'.padEnd(9)} ${String(sum.planned).padStart(7)}  ${String(sum.scope).padStart(18)}  ${String(sum.built).padStart(5)}  ${String(sum.builtLater).padStart(11)}`);
console.log(failures ? `\nFAIL — ${failures} in-scope screen(s) not built` : `\nPASS — every in-scope screen is built (${sum.built + sum.builtLater} of ${sum.planned} planned)`);
process.exit(failures ? 1 : 0);
