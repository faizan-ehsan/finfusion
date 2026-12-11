import { defineConfig, devices } from '@playwright/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/**
 * Where the stack actually is.
 *
 * Not `localhost:3000` and not `localhost:8080` by assumption. On Windows,
 * Hyper-V/WinNAT reserves blocks of TCP ports, and on this machine it had taken
 * 2922-3321 — which covers the Next.js port *and* every backend service port.
 * `scripts/restart-all.ps1` relocates around the reservation and records where
 * everything landed in `.ports.json`, so the suite reads that rather than
 * guessing and reporting "the app is down".
 */
function stack(): { apiBase: string; gatewayUrl: string } {
  const fallback = { apiBase: 'http://localhost:8080/api/v1', gatewayUrl: 'http://localhost:8080' };
  try {
    const raw = readFileSync(new URL('../../.ports.json', import.meta.url), 'utf8');
    // The file is written by PowerShell's ConvertTo-Json, which emits a BOM.
    const parsed = JSON.parse(raw.replace(/^﻿/, '')) as Partial<typeof fallback>;
    return { ...fallback, ...parsed };
  } catch {
    return fallback;
  }
}

const STACK = stack();
// 13100 is clear of every range WinNAT reserves in practice and of the ephemeral
// range. Overridable, because the reservation moves.
const WEB_PORT = process.env.WEB_PORT ?? '13100';
const WEB_URL = process.env.WEB_URL ?? `http://localhost:${WEB_PORT}`;

/**
 * Refuse to run against a build that predates the source.
 *
 * `webServer.command` is `pnpm start`, which is `next start` — it serves the
 * compiled `.next` output and never looks at `src/`. So editing a component and
 * re-running the suite tests *the previous build*, silently, and the failure
 * looks exactly like the fix not working.
 *
 * That is not hypothetical. A switch was changed from `sr-only` to a full-size
 * transparent input, the suite was re-run, and Playwright reported the failure
 * again with `class="peer sr-only"` in the call log — the old class, from the
 * old build, in a log that otherwise reads as a real product failure. The clue
 * was one word in an error message.
 *
 * Comparing mtimes costs a few milliseconds and turns that into a sentence.
 * `.next` is checked against `src/` only: config and dependency changes also
 * need a rebuild, but they are not what anyone edits between two runs of the
 * same failing test.
 */
function assertBuildIsFresh() {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const buildId = join(root, '.next', 'BUILD_ID');

  let builtAt: number;
  try {
    builtAt = statSync(buildId).mtimeMs;
  } catch {
    throw new Error(
      'apps/web has no build to serve (.next/BUILD_ID is missing).\n' +
        'The e2e suite runs `next start`, not `next dev`. Run `pnpm --filter @finfusion/web build` first.',
    );
  }

  let newest = { at: 0, path: '' };
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const at = statSync(full).mtimeMs;
        if (at > newest.at) newest = { at, path: full };
      }
    }
  };
  walk(join(root, 'src'));

  if (newest.at > builtAt) {
    const behind = Math.round((newest.at - builtAt) / 1000);
    throw new Error(
      `apps/web's build is ${behind}s older than its source, so the suite would test stale code.\n` +
        `  newest source: ${newest.path.slice(root.length)}\n` +
        'Run `pnpm --filter @finfusion/web build` and try again.',
    );
  }
}

assertBuildIsFresh();

/**
 * Browser-level tests for the web app.
 *
 * `roadmap/phases/00-shared-context.md` line 13, "Dual-platform delivery
 * (Option B — MANDATORY)":
 *
 * > *"A module is not done until its web screens and its mobile screens both
 * > work, **are tested (Playwright for web, Flutter `integration_test` for
 * > mobile)**, and are demoable."*
 *
 * That is a definition of done, and until now nothing satisfied it. The 53
 * existing tests all run `environment: 'node'` — CSV parsing, client contracts,
 * i18n, minor units — and not one of them renders a component. The verification
 * scripts (`verify-web-screens.mjs` 44/44, `verify-mobile-screens.mjs` 60/60)
 * prove endpoints answer and routes are reachable; **neither has ever rendered a
 * pixel or clicked a button.**
 *
 * The gap survived four audits because a wall of green is itself a reason nobody
 * goes looking for a missing *category* of test.
 *
 * ## These run against the real stack
 *
 * Not mocked. The whole point is the seam the other tests cannot reach: a screen
 * that renders, calls a real endpoint, and shows the real answer. So the stack
 * must be up and seeded before running:
 *
 * ```
 * pnpm build
 * powershell -File scripts/restart-all.ps1
 * node scripts/seed.js
 * pnpm --filter @finfusion/web test:e2e
 * ```
 *
 * Playwright starts the Next.js server itself (see `webServer`), because a
 * suite that assumes somebody remembered to start it fails in a way that looks
 * like a broken app.
 */
export default defineConfig({
  testDir: './e2e',
  // Long enough for a first paint against a cold Next.js route, short enough
  // that a hung request fails rather than hanging the run.
  timeout: 60_000,
  expect: { timeout: 15_000 },

  // Serial. These tests move real sandbox money and share one seeded account,
  // so parallel workers would race each other's balances and produce failures
  // that look like product bugs. `verify-phase4-acceptance.mjs` learned the same
  // lesson about a shared wallet the hard way.
  workers: 1,
  fullyParallel: false,

  // No retries. A flaky UI test that passes on the second attempt teaches people
  // to re-run rather than to look, which is exactly the habit that let a
  // "COMING WITH BILLS & REMITTANCE" banner ship over three live features.
  retries: 0,

  reporter: [['list'], ['html', { outputFolder: 'e2e-report', open: 'never' }]],

  use: {
    baseURL: WEB_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    // The app is bilingual and RTL-capable; the default run is the English LTR
    // path. `e2e/rtl.spec.ts` switches deliberately rather than running the
    // whole suite twice for one property.
    locale: 'en-GB',
  },

  // One project, no `storageState`, and that is deliberate.
  //
  // The stock recipe — a `setup` project that signs in once and saves
  // `storageState` for everyone else — is actively broken against this backend.
  // The refresh token rotates with reuse detection (`auth.service.ts` revokes
  // the whole family on a replayed token), and Playwright reseeds every test
  // from the same saved file, so test 2 replays test 1's spent token and gets
  // the session revoked as suspected theft. See `e2e/fixtures.ts` for the full
  // trace; the `signedIn` fixture logs in per test instead, which costs one
  // round trip and buys real independence between tests.
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],

  webServer: {
    // `next start`, not `next dev`: the tests should see what a user sees, and
    // dev-mode hydration timing is not that.
    command: 'pnpm start',
    url: WEB_URL,
    reuseExistingServer: true,
    timeout: 180_000,
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      // Next reads PORT natively; passing it here keeps the port decision in one
      // place instead of duplicated into package.json.
      PORT: WEB_PORT,
      // The rewrite in next.config.mjs proxies /api/* to this. If the gateway
      // moved, the browser would otherwise call a dead port and every screen
      // would show an error state that looks like a product bug.
      GATEWAY_URL: STACK.gatewayUrl,
    },
  },
});
