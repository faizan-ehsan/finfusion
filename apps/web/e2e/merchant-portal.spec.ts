import { test, expect, gotoApp, login, richestAccount, API_BASE } from './fixtures';
import type { ConsoleMessage, Page, Request } from '@playwright/test';

/**
 * The merchant portal (P6.10) in a real browser against the real stack: all 34
 * screens, then the same shell in Urdu (right to left), in dark mode, on a
 * phone, and by keyboard.
 *
 * Each screen is held to the bar `screens.spec.ts` set for M04: its heading is
 * on screen, it is not showing an error, and nothing broke quietly — no
 * uncaught error, no console error, no request that failed or came back 4xx/5xx.
 *
 * ## The business it looks at
 *
 * One business per account, named "E2E portal", found or made in `beforeAll`
 * and reused across runs — so the suite does not leave a new business behind
 * every time it runs. It works in test mode, where a business needs no
 * verification; what it needs to show (a payment, an invoice, a plan and a
 * subscription, a dispute) is made through the API only when missing.
 */

const NAME = 'E2E portal';

interface Seed {
  merchantId: string;
  paymentId: string;
  invoiceId: string;
  subscriptionId: string;
  disputeId: string;
}

let seed: Seed;

async function call<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

type List<T> = { data: T[] };

async function makeSeed(account: string): Promise<Seed> {
  const { accessToken: tk } = await login(account);
  const mine = await call<List<{ id: string; displayName: string }>>(tk, 'GET', '/merchants');
  const merchantId = mine.data.find((x) => x.displayName === NAME)?.id ?? (await call<{ id: string }>(tk, 'POST', '/merchants', { displayName: NAME, country: 'PK', defaultAsset: 'PKR' })).id;
  const q = (p: string) => `/merchants/${merchantId}${p}${p.includes('?') ? '&' : '?'}mode=test`;

  const paid = await call<List<{ id: string; disputed: string; amount: string }>>(tk, 'GET', q('/payments?status=succeeded&limit=10'));
  let paymentId = paid.data[0]?.id;
  async function pay(amount: string): Promise<string> {
    const s = await call<{ id: string }>(tk, 'POST', q('/checkout/sessions'), { amount, asset: 'PKR', description: 'E2E sale', orderReference: `e2e-${Date.now()}` });
    const r = await fetch(`${API_BASE}/checkout/sessions/${s.id}/test-pay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'card', outcome: 'succeed' }) });
    return ((await r.json()) as { payment: { id: string } }).payment.id;
  }
  if (!paymentId) paymentId = await pay('2500.00');

  const invoices = await call<List<{ id: string }>>(tk, 'GET', q('/invoices?limit=1'));
  const invoiceId =
    invoices.data[0]?.id ??
    (await call<{ id: string }>(tk, 'POST', q('/invoices'), { customer: { email: 'e2e.client@finfusion.local', name: 'E2E Client' }, items: [{ description: 'Consulting', quantity: '2', unitAmount: '1500.00', taxRate: '16' }], send: true })).id;

  const plans = await call<List<{ id: string }>>(tk, 'GET', q('/plans?limit=1'));
  const planId = plans.data[0]?.id ?? (await call<{ id: string }>(tk, 'POST', q('/plans'), { name: 'E2E club', asset: 'PKR', amount: '999.00', interval: 'month', intervalCount: 1 })).id;
  const subs = await call<List<{ id: string }>>(tk, 'GET', q('/subscriptions?limit=1'));
  const subscriptionId = subs.data[0]?.id ?? (await call<{ id: string }>(tk, 'POST', q('/subscriptions'), { planId, customer: { email: 'e2e.sub@finfusion.local' } })).id;

  const disputes = await call<List<{ id: string }>>(tk, 'GET', q('/disputes?limit=1'));
  const disputeId =
    disputes.data[0]?.id ??
    (await call<{ id: string }>(tk, 'POST', `/merchants/${merchantId}/disputes/test?mode=test`, { paymentId: await pay('1200.00'), reasonCode: 'not_received', reason: 'Never arrived at my address.' })).id;

  return { merchantId, paymentId, invoiceId, subscriptionId, disputeId };
}

/** Opens the portal on the E2E business, in test mode — and optionally in Urdu or dark. */
async function asMerchant(page: Page, opts: { locale?: 'en' | 'ur'; theme?: 'light' | 'dark' } = {}) {
  await page.addInitScript(
    ([merchant, locale, theme]) => {
      window.localStorage.setItem('ff_merchant', merchant as string);
      window.localStorage.setItem('ff_merchant_mode', 'test');
      window.localStorage.setItem('ff_locale', locale as string);
      window.localStorage.setItem('theme', theme as string);
    },
    [seed.merchantId, opts.locale ?? 'en', opts.theme ?? 'light'],
  );
}

const IGNORED_CONSOLE = [/Download the React DevTools/i, /\[Fast Refresh\]/i];

function watch(page: Page) {
  const problems: string[] = [];
  page.on('console', (m: ConsoleMessage) => {
    if (m.type() === 'error' && !IGNORED_CONSOLE.some((r) => r.test(m.text()))) problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e: Error) => problems.push(`uncaught: ${e.message}`));
  page.on('requestfailed', (r: Request) => {
    const failure = r.failure()?.errorText ?? '';
    if (!/ERR_ABORTED/i.test(failure)) problems.push(`failed: ${r.method()} ${r.url()} ${failure}`);
  });
  page.on('response', (res) => {
    const url = res.url();
    if (!url.includes('/api/')) return;
    if (res.status() === 401 && url.includes('/auth/refresh')) return;
    if (res.status() >= 400) problems.push(`${res.status()} ${res.request().method()} ${url}`);
  });
  return problems;
}

async function settle(page: Page) {
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {
    /* the portal holds a socket open; never idle is expected */
  });
}

test.beforeAll(async () => {
  seed = await makeSeed(await richestAccount());
});

const SCREENS: Array<{ path: () => string; heading: RegExp }> = [
  { path: () => '/m', heading: new RegExp(`${NAME} at a glance`) },
  { path: () => '/m/onboard', heading: /^Verification$/ },
  { path: () => '/m/team', heading: /^Team$/ },
  { path: () => '/m/notifications', heading: /^Alerts$/ },
  { path: () => '/m/payments', heading: /^Payments$/ },
  { path: () => `/m/payments/${seed.paymentId}`, heading: /^Payment of / },
  { path: () => '/m/orders', heading: /^Orders$/ },
  { path: () => '/m/refunds', heading: /^Refunds$/ },
  { path: () => '/m/customers', heading: /^Customers$/ },
  { path: () => '/m/checkout', heading: /^Checkout$/ },
  { path: () => '/m/checkout/buttons', heading: /^Payment buttons$/ },
  { path: () => '/m/checkout/links', heading: /^Payment links$/ },
  { path: () => '/m/pos', heading: /^Point of sale$/ },
  { path: () => '/m/pos/history', heading: /^In-store sales$/ },
  { path: () => '/m/invoices', heading: /^Invoices$/ },
  { path: () => '/m/invoices/new', heading: /^New invoice$/ },
  { path: () => `/m/invoices/${seed.invoiceId}`, heading: /^(Invoice |Draft invoice)/ },
  { path: () => '/m/invoices/templates', heading: /^Templates$/ },
  { path: () => '/m/plans', heading: /^Plans$/ },
  { path: () => '/m/subscriptions', heading: /^Subscriptions$/ },
  { path: () => `/m/subscriptions/${seed.subscriptionId}`, heading: /^Subscription to / },
  { path: () => '/m/subscriptions/dunning', heading: /^Failed payments$/ },
  { path: () => '/m/settlements', heading: /^Settlement runs$/ },
  { path: () => '/m/statements', heading: /^Fee statements$/ },
  { path: () => '/m/balance', heading: /^Balance$/ },
  { path: () => '/m/disputes', heading: /^Disputes$/ },
  { path: () => `/m/disputes/${seed.disputeId}`, heading: /^Dispute of / },
  { path: () => '/m/developers/keys', heading: /^API keys$/ },
  { path: () => '/m/developers/webhooks', heading: /^Webhooks$/ },
  { path: () => '/m/developers/docs', heading: /^API & SDK docs$/ },
  { path: () => '/m/developers/sandbox', heading: /^Sandbox playground$/ },
  { path: () => '/m/settings/business', heading: /^Business settings$/ },
  { path: () => '/m/settings/security', heading: /^Security$/ },
  { path: () => '/m/settings/notifications', heading: /^Alert settings$/ },
];

test.describe('the merchant portal’s 34 screens render against the live stack', () => {
  for (const [i, s] of SCREENS.entries()) {
    test(`#${i + 1} ${s.heading.source}`, async ({ signedIn: page }) => {
      await asMerchant(page);
      const problems = watch(page);
      const path = s.path();
      await gotoApp(page, path);
      await expect(page.getByRole('heading', { level: 1 }).filter({ hasText: s.heading }).first()).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('error-state')).toHaveCount(0);
      await expect(page.getByTestId('no-access')).toHaveCount(0);
      await settle(page);
      expect(problems, `quiet failures on ${path}`).toEqual([]);
    });
  }
});

test.describe('the portal in every way it is shown', () => {
  test('in Urdu it reads right to left, with the menu on the right', async ({ signedIn: page }) => {
    await asMerchant(page, { locale: 'ur' });
    await gotoApp(page, '/m/payments');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('heading', { level: 1, name: 'ادائیگیاں' })).toBeVisible({ timeout: 30_000 });
    const nav = await page.getByRole('complementary').first().boundingBox();
    const width = page.viewportSize()?.width ?? 1280;
    expect(nav && nav.x + nav.width / 2 > width / 2, 'the sidebar sits on the right in Urdu').toBe(true);
    // Western digits in Urdu, as Pakistani statements print them.
    await expect(page.locator('main')).not.toContainText(/[۰-۹٠-٩]/);
  });

  test('dark mode is a real theme, not an inverted page', async ({ signedIn: page }) => {
    await asMerchant(page, { theme: 'dark' });
    await gotoApp(page, '/m');
    await expect(page.locator('html')).toHaveClass(/dark/);
    // The shell paints the page (`bg-bg`); the body itself is transparent.
    const bg = await page.evaluate(() => getComputedStyle(document.querySelector('.bg-bg') ?? document.body).backgroundColor);
    const [r, g, b] = (bg.match(/\d+/g) ?? ['255', '255', '255']).map(Number);
    expect(r + g + b, `body background ${bg} is dark`).toBeLessThan(200);
  });

  test('on a phone nothing scrolls sideways and the menu opens', async ({ signedIn: page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await asMerchant(page);
    for (const path of ['/m', '/m/payments', '/m/pos', '/m/invoices/new', '/m/balance', '/m/developers/docs']) {
      await gotoApp(page, path);
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 30_000 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${path} is ${overflow}px wider than the phone`).toBeLessThanOrEqual(1);
    }
    await page.getByRole('button', { name: 'Open the menu' }).click();
    await expect(page.getByRole('complementary').getByRole('link', { name: 'Home', exact: true })).toBeVisible();
  });

  test('the keyboard reaches the content first, and the tabs move with arrows', async ({ signedIn: page }) => {
    await asMerchant(page);
    await gotoApp(page, '/m/pos');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
    const tabs = page.getByRole('tab');
    await tabs.first().focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  });

  test('a test sale on the till goes from QR to paid', async ({ signedIn: page }) => {
    await asMerchant(page);
    await gotoApp(page, '/m/pos');
    for (const k of ['1', '2', '5', '0']) await page.getByRole('button', { name: k, exact: true }).click();
    await page.getByRole('button', { name: /^Charge 1250 PKR$/ }).click();
    await expect(page.getByRole('img', { name: /QR code to pay 1250(\.00)? PKR/ })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Tap a card — approved' }).click();
    await expect(page.getByRole('heading', { name: 'Paid' })).toBeVisible({ timeout: 20_000 });
  });
});
