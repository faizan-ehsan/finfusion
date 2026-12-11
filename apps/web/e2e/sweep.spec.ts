import { test, expect, type Page, type ConsoleMessage, type Response } from '@playwright/test';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from './fixtures';

/**
 * Every static web route, in both languages, both themes and both widths.
 *
 * ## Why this exists
 *
 * The other specs walk flows: a card is created, a checkout is paid, a loan is
 * repaid. They prove the money moves. None of them opens *every* screen, and
 * none opens a screen in Urdu on a phone in the dark — which is exactly where a
 * layout breaks (a row that does not wrap, an icon that does not mirror, a chart
 * that keeps a light background). The Phase 0–7 audit asked for that pass before
 * FYP-1, and doc 09 makes both themes, RTL and mobile width a definition of done
 * for every screen.
 *
 * ## How
 *
 * Routes are read from `src/app/**\/page.tsx`, so a new screen is swept the day
 * it lands. Dynamic routes (`[id]`) need data and are covered by the flow specs
 * (`cards.spec.ts`, `customer-merchant.spec.ts`, `growth-flows.spec.ts`, …).
 *
 * Each route is opened twice — English, light, 1280 px; and Urdu, dark, 375 px —
 * so every route meets every language, theme and width once without the cost of
 * all eight combinations. Each visit checks:
 *
 *   1. it did not bounce to a sign-in page;
 *   2. `<html dir>` and the theme class match what was asked for;
 *   3. no uncaught page error and no console error;
 *   4. no API call answered 5xx (a 4xx can be a legitimate empty state, so it
 *      is reported, not failed);
 *   5. nothing is wider than the viewport — the page does not scroll sideways.
 *
 * Read-only: it signs in as the seeded accounts and only looks. A screenshot of
 * every visit goes to `e2e-report/sweep/` for a person to look at, with one
 * `summary-<combo>-<shell>.json` per test listing every problem and note.
 */

type Shell = 'public' | 'auth' | 'app' | 'admin' | 'merchant' | 'agent';

/** Who signs in for each shell: the seeded user, the shop owner, the super-agent, the reviewer. */
const ACCOUNT: Record<Shell, string | null> = {
  public: null,
  auth: null,
  app: 'ayesha@finfusion.local',
  admin: 'ayesha@finfusion.local',
  merchant: 'bilal@finfusion.local',
  agent: 'usman@finfusion.local',
};

const COMBOS = [
  { name: 'en-light-desktop', lang: 'en', theme: 'light', width: 1280, height: 800 },
  { name: 'ur-dark-phone', lang: 'ur', theme: 'dark', width: 375, height: 812 },
] as const;

const APP_DIR = fileURLToPath(new URL('../src/app', import.meta.url));
const OUT_DIR = fileURLToPath(new URL('../e2e-report/sweep', import.meta.url));

interface Route {
  path: string;
  shell: Shell;
}

function collectRoutes(): Route[] {
  const out: Route[] = [];
  const walk = (dir: string, segments: string[]) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), [...segments, e.name]);
      else if (e.name === 'page.tsx') {
        if (segments.some((s) => s.startsWith('['))) continue; // needs data — see above
        const group = segments.find((s) => /^\(.+\)$/.test(s))?.slice(1, -1);
        const path = '/' + segments.filter((s) => !/^\(.+\)$/.test(s)).join('/');
        const shell: Shell =
          group === 'app' || group === 'admin' || group === 'merchant' || group === 'agent' || group === 'auth'
            ? group
            : 'public';
        out.push({ path, shell });
      }
    }
  };
  walk(APP_DIR, []);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const ROUTES = collectRoutes();

/** Pages that deliberately send a signed-in visitor elsewhere. */
const EXPECTED_REDIRECT: Record<string, RegExp> = {
  '/login': /.*/,
  '/signup': /.*/,
  '/admin/login': /.*/,
  '/forgot-password': /.*/,
  '/reset-password': /.*/,
  '/verify-otp': /.*/,
};

/** Console noise that is not the app's fault. */
const IGNORED_CONSOLE = [
  /Download the React DevTools/i,
  /favicon\.ico/i,
  // A 4xx answered to fetch() is logged by Chromium as a console error. It is
  // already reported as a request below, with its URL, so it is not counted twice.
  /Failed to load resource: the server responded with a status of 4\d\d/i,
];

interface Visit {
  route: string;
  combo: string;
  finalPath: string;
  problems: string[];
  notes: string[];
}

async function signIn(page: Page, email: string) {
  const { refreshToken } = await login(email);
  await page.addInitScript(
    ([key, token]) => {
      if (!window.localStorage.getItem(key as string)) window.localStorage.setItem(key as string, token as string);
    },
    ['ff_refresh', refreshToken],
  );
}

async function visit(page: Page, route: Route, combo: (typeof COMBOS)[number]): Promise<Visit> {
  const problems: string[] = [];
  const notes: string[] = [];
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const bad: string[] = [];

  const onPageError = (e: Error) => pageErrors.push(e.message.split('\n')[0]);
  const onConsole = (m: ConsoleMessage) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (!IGNORED_CONSOLE.some((r) => r.test(text))) consoleErrors.push(text.slice(0, 200));
  };
  const onResponse = (r: Response) => {
    const url = r.url();
    if (!url.includes('/api/')) return;
    if (r.status() >= 400) bad.push(`${r.status()} ${r.request().method()} ${url.replace(/^https?:\/\/[^/]+/, '')}`);
  };
  page.on('pageerror', onPageError);
  page.on('console', onConsole);
  page.on('response', onResponse);

  try {
    await page.goto(route.path, { waitUntil: 'domcontentloaded' });
    // Past the signed-in shell's gate, when there is one; then let the screen's
    // first requests settle.
    await page
      .getByTestId('page-loading')
      .first()
      .waitFor({ state: 'hidden', timeout: 30_000 })
      .catch(() => problems.push('still loading after 30 s'));
    // Not `networkidle`: the signed-in shells hold a live balance stream (SSE)
    // and a notification socket open, so the network is never idle and every
    // visit would wait out the full timeout. A short settle after `load` lets
    // the first requests answer and the screen render its data or its state.
    await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => notes.push('load never fired'));
    await page.waitForTimeout(2_000);

    const finalPath = new URL(page.url()).pathname;
    const signedIn = ACCOUNT[route.shell] !== null;
    if (signedIn && /\/(admin\/)?login$/.test(finalPath) && !EXPECTED_REDIRECT[route.path]) {
      problems.push(`bounced to ${finalPath}`);
    } else if (finalPath !== route.path) {
      notes.push(`redirected to ${finalPath}`);
    }

    const state = await page.evaluate(() => {
      const html = document.documentElement;
      const vw = window.innerWidth;
      const wide: string[] = [];
      if (html.scrollWidth > vw + 1) {
        for (const el of Array.from(document.body.querySelectorAll<HTMLElement>('*'))) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const style = getComputedStyle(el);
          if (style.position === 'fixed') continue;
          if (r.right > vw + 1 || r.left < -1) {
            // Report the outermost offender only, not every descendant of it.
            if (!el.parentElement || (() => { const p = el.parentElement!.getBoundingClientRect(); return p.right <= vw + 1 && p.left >= -1; })()) {
              const id = el.id ? `#${el.id}` : '';
              const cls = typeof el.className === 'string' ? '.' + el.className.split(/\s+/).slice(0, 3).join('.') : '';
              wide.push(`${el.tagName.toLowerCase()}${id}${cls} (${Math.round(r.left)}→${Math.round(r.right)})`);
            }
          }
          if (wide.length >= 3) break;
        }
      }
      return {
        dir: html.getAttribute('dir') ?? 'ltr',
        dark: html.classList.contains('dark'),
        scrollWidth: html.scrollWidth,
        vw,
        wide,
        alerts: document.querySelectorAll('[role="alert"]').length,
        h1: document.querySelectorAll('h1').length,
      };
    });

    const wantDir = combo.lang === 'ur' ? 'rtl' : 'ltr';
    if (state.dir !== wantDir) problems.push(`dir is ${state.dir}, expected ${wantDir}`);
    if (state.dark !== (combo.theme === 'dark')) problems.push(`theme is ${state.dark ? 'dark' : 'light'}, expected ${combo.theme}`);
    if (state.scrollWidth > state.vw + 1) {
      problems.push(`scrolls sideways: ${state.scrollWidth}px in ${state.vw}px — ${state.wide.join('; ') || 'offender not found'}`);
    }
    if (state.alerts > 0) notes.push(`${state.alerts} role=alert`);
    if (state.h1 === 0) notes.push('no h1');

    for (const e of pageErrors) problems.push(`page error: ${e}`);
    for (const e of consoleErrors) problems.push(`console error: ${e}`);
    for (const b of bad) (b.startsWith('5') ? problems : notes).push(`request ${b}`);

    const file = `${combo.name}${route.path.replace(/\//g, '_') || '_root'}.png`;
    await page.screenshot({ path: join(OUT_DIR, file), fullPage: true });

    return { route: route.path, combo: combo.name, finalPath, problems, notes };
  } finally {
    page.off('pageerror', onPageError);
    page.off('console', onConsole);
    page.off('response', onResponse);
  }
}

for (const combo of COMBOS) {
  for (const shell of ['public', 'auth', 'app', 'admin', 'merchant', 'agent'] as Shell[]) {
    const routes = ROUTES.filter((r) => r.shell === shell);
    if (routes.length === 0) continue;

    test(`${shell} screens — ${combo.name} (${routes.length})`, async ({ browser }) => {
      test.setTimeout(routes.length * 60_000);
      mkdirSync(OUT_DIR, { recursive: true });
      const context = await browser.newContext({
        viewport: { width: combo.width, height: combo.height },
        colorScheme: combo.theme,
        locale: combo.lang === 'ur' ? 'ur-PK' : 'en-GB',
        hasTouch: combo.width < 500,
        isMobile: combo.width < 500,
      });
      const page = await context.newPage();
      await page.addInitScript(
        ([lang, theme]) => {
          window.localStorage.setItem('ff_locale', lang as string);
          window.localStorage.setItem('theme', theme as string);
        },
        [combo.lang, combo.theme],
      );
      const account = ACCOUNT[shell];
      if (account) await signIn(page, account);

      const failed: string[] = [];
      const visits: Visit[] = [];
      for (const route of routes) {
        const v = await visit(page, route, combo);
        visits.push(v);
        if (v.problems.length) failed.push(`${route.path}: ${v.problems.join(' | ')}`);
      }
      await context.close();
      // One file per test, written before the assertion: a failed test restarts
      // the worker, so anything held in memory across tests would be lost.
      writeFileSync(join(OUT_DIR, `summary-${combo.name}-${shell}.json`), JSON.stringify(visits, null, 2));
      expect(failed, `screens with problems (${combo.name})`).toEqual([]);
    });
  }
}
