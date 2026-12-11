import { test as base, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

/**
 * Signed-in page fixture for the browser suite.
 *
 * ## Why this is not `storageState`
 *
 * The obvious Playwright shape — one `auth.setup.ts` that signs in and saves
 * `storageState`, every spec reusing it — is wrong for *this* app, and wrong in
 * a way that would have been blamed on the product.
 *
 * `apps/web/src/lib/api.ts` keeps the refresh token in `localStorage` under
 * `ff_refresh`, and `services/auth/src/auth/auth.service.ts` rotates it on every
 * `/auth/refresh` **with reuse detection**: presenting a token that has already
 * been used is treated as theft and revokes the entire token family
 * (`revokeFamily(row.familyId, 'refresh_token_reuse_detected')`).
 *
 * Playwright seeds a *fresh context from the saved file* for every test. So:
 *
 *   test 1  → localStorage has RT0 → AppLayout hydrates → RT0 spent, RT1 issued
 *             (RT1 lives in that context, which is thrown away; the file on disk
 *             still says RT0)
 *   test 2  → fresh context, localStorage has RT0 again → reuse detected →
 *             family revoked → 401 → redirected to /login
 *
 * Every test after the first fails, and the failure reads as "the app logged me
 * out" rather than "the harness replayed a one-time credential". Worse, the
 * revocation is real: it kills the session, so re-running does not help until a
 * new login happens.
 *
 * So each test gets its **own** login and therefore its own token family. One
 * extra HTTP round trip per test buys independence, and independence is the
 * property that makes a failure mean something.
 *
 * The token is injected with `addInitScript` rather than by driving the login
 * form forty times: it lands before any app code runs, so `AppLayout`'s
 * `hydrate()` finds it and takes the real refresh path. The login *screen* is
 * still exercised for real — once, in `auth.spec.ts`, which is the right number
 * of times to test a login form.
 */

/**
 * The API base, read from `.ports.json` rather than assumed.
 *
 * `scripts/restart-all.ps1` relocates services when Windows has reserved their
 * default ports and records the result there. A hard-coded `localhost:8080`
 * would turn "the stack moved" into "every test failed", which is the least
 * useful possible failure message.
 */
function apiBase(): string {
  if (process.env.GATEWAY_URL) return `${process.env.GATEWAY_URL.replace(/\/+$/, '')}/api/v1`;
  try {
    const raw = readFileSync(new URL('../../../.ports.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw.replace(/^﻿/, '')) as { apiBase?: string };
    if (parsed.apiBase) return parsed.apiBase;
  } catch {
    /* fall through to the default */
  }
  return 'http://localhost:8080/api/v1';
}

const GW = apiBase();
export const API_BASE = GW;
/**
 * The seeded accounts' test password — from the environment, else the seed
 * script's own default. Exported for the one E2E step that types it: the
 * step-up dialog in front of adding a card to a wallet (P5.11).
 */
export const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const CANDIDATES = ['sana', 'usman', 'bilal', 'ayesha'];

export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

export async function login(email: string): Promise<Tokens> {
  const res = await fetch(`${GW}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`login failed for ${email}: ${res.status} ${await res.text()}`);
  return (await res.json()) as Tokens;
}

export async function usdAvailable(accessToken: string): Promise<number> {
  const r = await fetch(`${GW}/wallets`, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!r.ok) return 0;
  const body = (await r.json()) as { data?: Array<{ asset: string; available: string }> };
  return Number(body.data?.find((w) => w.asset === 'USD')?.available ?? 0);
}

/**
 * The seeded accounts share one sandbox and this suite spends real balance, so
 * it signs in as whichever holds the most USD rather than a hard-coded name.
 * `verify-phase4-acceptance.mjs` was pinned to a spent account once and spent an
 * afternoon reporting product failures that were an empty wallet.
 *
 * Resolved once per run and cached — not once per test — because the answer
 * does not change mid-run and four logins per test would be silly.
 */
let richest: string | null = null;
export async function richestAccount(): Promise<string> {
  if (richest) return richest;
  let best: { email: string; usd: number } | null = null;
  for (const tag of CANDIDATES) {
    const email = `${tag}@finfusion.local`;
    try {
      const { accessToken } = await login(email);
      const usd = await usdAvailable(accessToken);
      if (!best || usd > best.usd) best = { email, usd };
    } catch {
      /* a seeded account that cannot sign in is not a candidate */
    }
  }
  if (!best) {
    throw new Error(
      `No seeded account could sign in at ${GW}.\n` +
        'Start and seed the stack first:\n' +
        '  pnpm build\n' +
        '  powershell -File scripts/restart-all.ps1\n' +
        '  node scripts/seed.js',
    );
  }
  richest = best.email;
  return richest;
}

interface Fixtures {
  /** A page with a live session already installed. Navigate and assert. */
  signedIn: Page;
  /** The email the session belongs to, for tests that need to name it. */
  account: string;
}

export const test = base.extend<Fixtures>({
  account: async ({}, use) => {
    await use(await richestAccount());
  },

  signedIn: async ({ page, account }, use) => {
    const { refreshToken } = await login(account);
    await page.addInitScript(
      ([key, token]) => {
        // Seed only. `addInitScript` runs before *every* navigation and reload
        // for the life of the page, not once — so an unconditional write puts
        // the original token back on the second `goto`, after the first one has
        // already spent and rotated it. The app then presents a used token,
        // `auth.service.ts` reads that as theft, revokes the whole family, and
        // the visitor lands on /login.
        //
        // That is the same defect that ruled out `storageState`, wearing a
        // different hat: a one-time credential replayed by the harness. It cost
        // two failures here and made one auth test pass only by racing the
        // redirect. Writing solely when the slot is empty lets the app own the
        // token after the first hydration, which is what the app expects.
        if (!window.localStorage.getItem(key as string)) {
          window.localStorage.setItem(key as string, token as string);
        }
      },
      ['ff_refresh', refreshToken],
    );
    await use(page);
  },
});

export { expect };

/**
 * Waits for the signed-in shell to actually be past its gate.
 *
 * `AppLayout` renders `<PageLoading />` until `hydrated && authenticated`, so a
 * naive `page.goto` + assert races the refresh round trip. Asserting the
 * loading state is *gone* — rather than sleeping — makes a hydration that never
 * completes fail here, with a clear message, instead of somewhere downstream
 * looking like a missing element.
 */
export async function gotoApp(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByTestId('page-loading')).toBeHidden({ timeout: 30_000 });
  await expect(page).not.toHaveURL(/\/login/);
}
