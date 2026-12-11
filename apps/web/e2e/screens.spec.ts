import { test, expect, gotoApp } from './fixtures';
import type { ConsoleMessage, Page, Request } from '@playwright/test';

/**
 * Every M04 web screen, rendered in a real browser against the real stack.
 *
 * ## What this catches that nothing else does
 *
 * The repo already proves a lot about these screens without rendering them:
 * `verify-web-screens.mjs` proves the 44 endpoints they call answer;
 * `verify-api-standards.js` proves the envelopes conform; 53 node tests cover
 * CSV parsing, minor units, i18n and client contracts. All of that can be green
 * while a screen is blank, throws on mount, renders an error state, or fires a
 * 404 nobody notices — because none of it has ever rendered a pixel.
 *
 * So each screen here is checked four ways:
 *
 *   1. its heading is on screen (it rendered, and rendered the right screen);
 *   2. no `role="alert"` — `ErrorState` uses that, so this is "the screen is not
 *      showing the user an error";
 *   3. no uncaught page error and no console error;
 *   4. no failed or 4xx/5xx request fired while it loaded.
 *
 * (3) and (4) are the ones worth the setup. A screen can look completely fine
 * and still be quietly 404ing a call whose result it never displays — which is
 * exactly the class of bug `Payment.recipient` was (`j['handle'] as String`
 * threw on every mobile P2P send for three phases, in code that compiled and
 * passed review).
 */

interface Screen {
  path: string;
  heading: string;
  /** Screens that legitimately have nothing to show for a fresh sandbox. */
  mayBeEmpty?: boolean;
}

const SCREENS: Screen[] = [
  { path: '/bills', heading: 'Pay a bill' },
  { path: '/bills/autopay', heading: 'Auto-pay', mayBeEmpty: true },
  { path: '/bills/history', heading: 'Bill history', mayBeEmpty: true },
  { path: '/topup', heading: 'Mobile top-up' },
  { path: '/topup/bundles', heading: 'Bundles' },
  { path: '/donations', heading: 'Donations' },
  { path: '/vouchers', heading: 'Vouchers', mayBeEmpty: true },
  { path: '/remit', heading: 'Send abroad' },
  { path: '/remit/recipients', heading: 'Recipients', mayBeEmpty: true },
  { path: '/payouts', heading: 'Mass payouts', mayBeEmpty: true },
  { path: '/savings', heading: 'Savings', mayBeEmpty: true },
  { path: '/savings/new', heading: 'Start saving' },
  { path: '/insights', heading: 'Insights' },

  // M05 — cards (screens 48–53). `/cards/[id]` and its children need a card to
  // exist, so they are covered by `cards.spec.ts`, which creates one first.
  { path: '/cards', heading: 'My cards', mayBeEmpty: true },
  { path: '/cards/new', heading: 'Create a card' },
  { path: '/cards/3ds', heading: 'Confirm your payment' },
];

/**
 * Noise that is not the app's fault, and must not be, or the filter becomes a
 * way to make failures disappear.
 *
 * Kept deliberately narrow and specific. A catch-all pattern matching anything
 * with "warn" in it would have hidden the very errors this spec exists to
 * surface — the same mistake as a scanning gate that passes by not looking.
 */
const IGNORED_CONSOLE = [
  /Download the React DevTools/i,
  /\[Fast Refresh\]/i,
  // React logs hydration/act warnings that are noisy in headless Chromium and
  // are not user-visible faults; anything that is an actual Error still counts.
  /was created with an unknown prop/i,
];

function watch(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const badRequests: string[] = [];

  page.on('console', (m: ConsoleMessage) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (IGNORED_CONSOLE.some((r) => r.test(text))) return;
    consoleErrors.push(text);
  });

  page.on('pageerror', (e: Error) => pageErrors.push(e.message));

  page.on('requestfailed', (r: Request) => {
    // Aborted navigations and cancelled prefetches are normal during routing.
    const failure = r.failure()?.errorText ?? '';
    if (/ERR_ABORTED|net::ERR_ABORTED/i.test(failure)) return;
    badRequests.push(`${r.method()} ${r.url()} :: ${failure}`);
  });

  page.on('response', (res) => {
    const url = res.url();
    if (!url.includes('/api/')) return;
    // 401 on /auth/refresh is part of normal hydration when a token has just
    // rotated; the app handles it. Everything else in the 4xx/5xx range is a
    // screen asking the backend for something it cannot have.
    if (res.status() === 401 && url.includes('/auth/refresh')) return;
    if (res.status() >= 400) badRequests.push(`${res.status()} ${res.request().method()} ${url}`);
  });

  return { consoleErrors, pageErrors, badRequests };
}

test.describe('M04 web screens render against the live stack', () => {
  for (const screen of SCREENS) {
    test(`${screen.path} — ${screen.heading}`, async ({ signedIn: page }) => {
      const seen = watch(page);

      await gotoApp(page, screen.path);

      // 1. The right screen rendered.
      await expect(
        page.getByRole('heading', { name: screen.heading, exact: true }).first(),
      ).toBeVisible({ timeout: 30_000 });

      // 2. It is not showing the user an error.
      //
      // Deliberately NOT `getByRole('alert')`. That matched on every screen,
      // because Next.js mounts an empty `role="alert"` route announcer inside a
      // shadow root and Playwright pierces shadow roots — so the check was
      // measuring the framework, not the app. `_probe` in `error-state.spec.ts`
      // proves this locator does fire when a screen really fails.
      await expect(page.getByTestId('error-state')).toHaveCount(0);

      // 3 & 4. Nothing broke quietly. Asserted after the screen settled so that
      // requests fired during mount have landed.
      // Bounded deliberately. `networkidle` has no timeout of its own, so it
      // inherits the *test* timeout — and this app holds a socket open, so it
      // never idles. The first run spent the full 60s here and every screen
      // failed as a timeout before reaching a single assertion. Five seconds is
      // enough for mount requests to land; the catch makes "never idle" a
      // non-event rather than a failure.
      await page
        .waitForLoadState('networkidle', { timeout: 5_000 })
        .catch(() => {
          /* expected on screens with a live socket */
        });

      expect(seen.pageErrors, `uncaught error on ${screen.path}`).toEqual([]);
      expect(seen.consoleErrors, `console error on ${screen.path}`).toEqual([]);
      expect(seen.badRequests, `failed request on ${screen.path}`).toEqual([]);
    });
  }
});

test.describe('the screens are reachable, not just addressable', () => {
  /**
   * A route you can only reach by typing the URL is not a feature a user has.
   *
   * This is the web counterpart of the P4.11 finding: all nine new mobile
   * screens were registered and none was linked from anywhere, so the mobile
   * gate passed while the features were invisible. `verify-web-screens.mjs`
   * has the same blind spot — it knows the endpoints answer, not that anyone
   * can get to the screen that calls them.
   */
  test('every M04 feature has an entry point on /home', async ({ signedIn: page }) => {
    await gotoApp(page, '/home');

    // All eight, not a sample. The first version of this checked three and
    // would have passed the moment someone linked those three, leaving the
    // other five as URL-only features — which is the exact shape of the bug it
    // was written to catch.
    const hubs = [
      '/cards',
      '/bills',
      '/topup',
      '/remit',
      '/savings',
      '/insights',
      '/payouts',
      '/donations',
      '/vouchers',
    ];

    for (const href of hubs) {
      await expect(
        page.locator(`a[href^="${href}"]`).first(),
        `nothing on /home links to ${href}`,
      ).toBeVisible({ timeout: 20_000 });
    }
  });

  test('no screen still advertises itself as coming soon', async ({ signedIn: page }) => {
    // A "COMING WITH BILLS & REMITTANCE" banner shipped over three live features
    // and survived four audits, because a stale claim in shipped UI is the only
    // kind of stale claim a user can read. This is the gate for that.
    for (const path of ['/home', '/bills', '/remit', '/payouts', '/savings', '/insights']) {
      await gotoApp(page, path);
      await expect(
        page.getByText(/coming soon|coming with/i),
        `${path} still says "coming soon"`,
      ).toHaveCount(0);
    }
  });
});
