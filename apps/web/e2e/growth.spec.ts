import { test, expect, gotoApp } from './fixtures';
import type { ConsoleMessage, Page } from '@playwright/test';

/**
 * The growth screens (P7.6, M07) in a real browser against the real stack:
 * rewards (57), missions (58), referrals (59), promo (60), the nano-loan (61),
 * statements (63), the agent application (agent #1), and the console's agent
 * network (50), campaigns (52), loans (53) and rewards (54) — each rendered,
 * not showing an error, and quiet: no uncaught error, no console error, no
 * failed call. Then the entry points on /home, and the same pages in Urdu,
 * dark, on a phone.
 *
 * What each page *does* with money is walked by `verify-agents.mjs`,
 * `verify-rewards.mjs` and `verify-loans-statements.mjs`; this suite is about
 * what a person sees.
 */

const SCREENS: Array<{ path: string; heading: string }> = [
  { path: '/rewards', heading: 'Rewards' },
  { path: '/rewards/missions', heading: 'Missions' },
  { path: '/referrals', heading: 'Invite friends' },
  { path: '/promo', heading: 'Promo code' },
  { path: '/loans', heading: 'Nano-loan' },
  { path: '/statements', heading: 'Statements' },
  { path: '/a/onboarding', heading: 'Become a FinFusion agent' },
  { path: '/admin/agents', heading: 'Agent network' },
  { path: '/admin/campaigns', heading: 'Campaign manager' },
  { path: '/admin/loans', heading: 'Loan oversight' },
  { path: '/admin/rewards', heading: 'Rewards and points' },
];

function watch(page: Page) {
  const problems: string[] = [];
  page.on('console', (m: ConsoleMessage) => {
    if (m.type() === 'error' && !/React DevTools|Fast Refresh|unknown prop/i.test(m.text()))
      problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e: Error) => problems.push(`pageerror: ${e.message}`));
  page.on('response', (res) => {
    const url = res.url();
    if (!url.includes('/api/')) return;
    if (res.status() === 401 && url.includes('/auth/refresh')) return;
    if (res.status() >= 400) problems.push(`${res.status()} ${res.request().method()} ${url}`);
  });
  return problems;
}

async function prefs(page: Page, opts: { locale?: 'en' | 'ur'; theme?: 'light' | 'dark' } = {}) {
  await page.addInitScript(
    ([locale, theme]) => {
      window.localStorage.setItem('ff_locale', locale as string);
      window.localStorage.setItem('theme', theme as string);
    },
    [opts.locale ?? 'en', opts.theme ?? 'light'],
  );
}

test.describe('M07 growth screens render against the live stack', () => {
  for (const screen of SCREENS) {
    test(`${screen.path} — ${screen.heading}`, async ({ signedIn: page }) => {
      const problems = watch(page);
      await gotoApp(page, screen.path);
      await expect(
        page.getByRole('heading', { name: screen.heading, exact: true }).first(),
      ).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('error-state')).toHaveCount(0);
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
      expect(problems, `problems on ${screen.path}`).toEqual([]);
    });
  }

  test('the loan page explains the score, factor by factor', async ({ signedIn: page }) => {
    await gotoApp(page, '/loans');
    await expect(page.getByRole('heading', { name: 'Your credit score' })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText('Identity verified', { exact: true })).toBeVisible();
    await expect(page.getByText('Time with FinFusion', { exact: true })).toBeVisible();
  });
});

test.describe('the growth features are reachable', () => {
  test('/home has a Grow row with every M07 feature', async ({ signedIn: page }) => {
    await gotoApp(page, '/home');
    for (const href of ['/rewards', '/referrals', '/loans', '/statements', '/a']) {
      await expect(page.locator(`a[href="${href}"]`).first()).toBeVisible({ timeout: 30_000 });
    }
  });

  test('the console lists the four new pages', async ({ signedIn: page }) => {
    await gotoApp(page, '/admin');
    for (const href of ['/admin/agents', '/admin/campaigns', '/admin/rewards', '/admin/loans']) {
      await expect(page.locator(`nav a[href="${href}"]`).first()).toBeAttached({ timeout: 30_000 });
    }
  });
});

test.describe('in Urdu, dark, on a phone', () => {
  test('rewards and loans read right to left, in Urdu', async ({ signedIn: page }) => {
    await prefs(page, { locale: 'ur', theme: 'dark' });
    await page.setViewportSize({ width: 375, height: 812 });
    const problems = watch(page);
    await gotoApp(page, '/rewards');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(page.getByRole('heading', { name: 'انعامات', exact: true }).first()).toBeVisible({
      timeout: 30_000,
    });
    await gotoApp(page, '/loans');
    await expect(page.getByRole('heading', { name: 'نینو قرض', exact: true }).first()).toBeVisible({
      timeout: 30_000,
    });
    // Nothing wider than the phone: the page scrolls down, not sideways.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
    expect(problems).toEqual([]);
  });
});
