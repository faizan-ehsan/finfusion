import { test, expect, gotoApp, login, richestAccount, API_BASE, PASSWORD } from './fixtures';
import type { ConsoleMessage, Page, Request } from '@playwright/test';

/**
 * The customer's side of the merchant suite (P6.11), in a real browser against
 * the real stack: a purchase from a business disputed from its transaction
 * detail (web #15), answered with a message and a file, and withdrawn; the
 * disputes list; the subscriptions list leading to the hosted page that manages
 * one; and the same screens in Urdu, in dark mode and on a phone.
 *
 * ## The business it buys from
 *
 * Disputes and "my payments" are live-only — a test payment is the business's
 * sandbox, not anybody's money — so this suite needs a *verified* business. It
 * finds or makes one called "E2E live shop", owned by a second seeded account
 * and verified through the same KYB path a real business takes (the reviewer is
 * the customer account: the admin console has no roles until M13, and a party
 * other than the owner must decide). Made once and reused across runs.
 *
 * Each run spends 3.00 USD on one purchase. The subscription is made once —
 * paid under a step-up, because it keeps the wallet on file — cancelled at once
 * so it never renews, and found again on later runs.
 */

const SHOP = 'E2E live shop';
const PLAN = 'E2E monthly';
const CANDIDATES = ['sana', 'usman', 'bilal', 'ayesha'];

interface Seed {
  customer: string;
  owner: string;
  /** A third seeded account: neither the customer nor on the shop's team, so it may review the shop's disputes. */
  reviewer: string;
  shopId: string;
  paymentId: string;
  /** The running subscription's own page, `/subscribe/<token>` — the row the list test opens. */
  subscriptionPath: string;
}

let seed: Seed;

async function call<T>(token: string | null, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function until<T>(fn: () => Promise<T | null>, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 750));
  }
}

type List<T> = { data: T[] };

/**
 * An elevated token for the customer — the step-up a person completes in the
 * dialog before letting a business keep their wallet on file. Answered with the
 * factor the server names, as `scripts/lib/fresh-user.mjs` does.
 */
async function stepUp(token: string): Promise<string> {
  const { method } = await call<{ method: string }>(token, 'GET', '/auth/step-up');
  const r = await call<{ accessToken: string }>(token, 'POST', '/auth/step-up', method === 'password' ? { password: PASSWORD } : { totp: '000000' });
  return r.accessToken;
}

/** A verified business owned by `owner`, with the customer as the KYB reviewer. */
async function liveShop(owner: string, reviewer: string): Promise<string> {
  const { accessToken: tk } = await login(owner);
  const mine = await call<List<{ id: string; displayName: string }>>(tk, 'GET', '/merchants');
  const id = mine.data.find((m) => m.displayName === SHOP)?.id ?? (await call<{ id: string }>(tk, 'POST', '/merchants', { displayName: SHOP, country: 'PK', defaultAsset: 'USD' })).id;
  const now = await call<{ liveEnabled: boolean; kyb: { status: string } }>(tk, 'GET', `/merchants/${id}`);
  if (now.liveEnabled) return id;

  if (now.kyb.status !== 'in_review') {
    await call(tk, 'PATCH', `/merchants/${id}`, {
      legalName: 'E2E Live Shop (Private) Limited',
      businessType: 'company',
      mcc: '5999',
      website: 'https://e2e-shop.example',
      supportEmail: 'help@e2e-shop.example',
      statementDescriptor: 'E2E LIVE SHOP',
    });
    await call(tk, 'PUT', `/merchants/${id}/owners`, { ubos: [{ fullName: 'E2E Owner', ownershipPct: 100, nationality: 'PK', isDirector: true }] });
    // The OCR simulator turns away a share of uploads on purpose; upload again until it reads one.
    for (const docType of ['incorporation', 'ubo_declaration', 'director_id']) {
      for (let attempt = 0; attempt < 10; attempt++) {
        const kyb = await call<{ documents: Array<{ docType: string; qualityOk: boolean }> }>(tk, 'POST', `/merchants/${id}/kyb/documents`, {
          docType,
          storageKey: `kyb/e2e-${docType}-${attempt}-${Math.random().toString(36).slice(2)}.pdf`,
        });
        if (kyb.documents.some((d) => d.docType === docType && d.qualityOk)) break;
      }
    }
    await call(tk, 'POST', `/merchants/${id}/kyb/submit`);
  }

  const { accessToken: rv } = await login(reviewer);
  const queue = await call<List<{ id: string; subjectName: string | null }>>(rv, 'GET', '/admin/kyc/queue');
  const kase = queue.data.find((c) => c.subjectName === 'E2E Live Shop (Private) Limited');
  if (kase) await call(rv, 'POST', `/admin/kyc/cases/${kase.id}/decision`, { decision: 'approve', reason: 'E2E: documents match' });
  await until(async () => ((await call<{ liveEnabled: boolean }>(tk, 'GET', `/merchants/${id}`)).liveEnabled ? true : null), 30_000, 'the shop to go live');
  return id;
}

async function makeSeed(): Promise<Seed> {
  const customer = await richestAccount();
  const ownerTag = CANDIDATES.find((c) => `${c}@finfusion.local` !== customer)!;
  const owner = `${ownerTag}@finfusion.local`;
  const shopId = await liveShop(owner, customer);
  const { accessToken: ot } = await login(owner);
  const { accessToken: ct } = await login(customer);

  // One purchase per run: the thing a customer disputes.
  const s = await call<{ id: string }>(ot, 'POST', `/merchants/${shopId}/checkout/sessions?mode=live`, { amount: '3.00', asset: 'USD', description: 'E2E notebook' });
  const paid = await call<{ payment: { id: string; status: string } }>(ct, 'POST', `/checkout/sessions/${s.id}/pay`, { method: 'wallet' });
  if (paid.payment.status !== 'succeeded') throw new Error(`the E2E purchase did not succeed: ${paid.payment.status}`);

  // A subscription that is still running: made, paid, and cancelled at once so it
  // never renews. The sandbox's short days end it within the hour, so a later run
  // finds only ended ones and makes another; a run that stopped half-way leaves one
  // unpaid or uncancelled, and this finishes it.
  type Mine = { id: string; status: string; cancelAtPeriodEnd: boolean; url: string; merchant: { id: string } };
  const subs = await call<List<Mine>>(ct, 'GET', '/checkout/my-subscriptions');
  const ENDED = ['canceled', 'incomplete_expired'];
  let sub = subs.data.find((x) => x.merchant.id === shopId && !ENDED.includes(x.status));
  if (!sub) {
    const plans = await call<List<{ id: string; name: string }>>(ot, 'GET', `/merchants/${shopId}/plans?mode=live&limit=50`);
    const planId = plans.data.find((p) => p.name === PLAN)?.id ?? (await call<{ id: string }>(ot, 'POST', `/merchants/${shopId}/plans?mode=live`, { name: PLAN, amount: '1.00', interval: 'month' })).id;
    const made = await call<{ id: string; url: string }>(ot, 'POST', `/merchants/${shopId}/subscriptions?mode=live`, { planId, customer: { tag: customer.split('@')[0] } });
    sub = { id: made.id, status: 'incomplete', cancelAtPeriodEnd: false, url: made.url, merchant: { id: shopId } };
  }
  if (sub.status === 'incomplete') {
    const token = sub.url.split('/subscribe/')[1];
    const checkout = await call<{ id: string }>(null, 'POST', `/checkout/subscriptions/${token}/checkout`, {});
    // Paying a subscription saves the wallet with the business, which is consent and asks for a step-up.
    await call(await stepUp(ct), 'POST', `/checkout/sessions/${checkout.id}/pay`, { method: 'wallet' });
    const id = sub.id;
    await until(async () => ((await call<{ status: string }>(ct, 'GET', `/checkout/my-subscriptions/${id}`)).status === 'active' ? true : null), 30_000, 'the subscription to start');
    sub = { ...sub, status: 'active' };
  }
  if ((sub.status === 'active' || sub.status === 'trialing') && !sub.cancelAtPeriodEnd) {
    await call(ct, 'POST', `/checkout/my-subscriptions/${sub.id}/cancel`, { reason: 'E2E: not renewing' });
  }

  const reviewer = `${CANDIDATES.find((c) => `${c}@finfusion.local` !== customer && `${c}@finfusion.local` !== owner)!}@finfusion.local`;
  return { customer, owner, reviewer, shopId, paymentId: paid.payment.id, subscriptionPath: new URL(sub.url).pathname };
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

async function prefs(page: Page, opts: { locale?: 'en' | 'ur'; theme?: 'light' | 'dark' } = {}) {
  await page.addInitScript(
    ([locale, theme]) => {
      window.localStorage.setItem('ff_locale', locale as string);
      window.localStorage.setItem('theme', theme as string);
    },
    [opts.locale ?? 'en', opts.theme ?? 'light'],
  );
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  seed = await makeSeed();
});

test.describe('a customer and the businesses they pay', () => {
  test('a purchase is disputed from its transaction detail, answered, and withdrawn', async ({ signedIn: page }) => {
    test.setTimeout(120_000);
    await prefs(page);
    const problems = watch(page);

    await gotoApp(page, `/activity/${seed.paymentId}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Transaction' })).toBeVisible({ timeout: 30_000 });
    const panel = page.getByTestId('purchase-panel');
    await expect(panel).toContainText(`Your purchase from ${SHOP}`, { timeout: 30_000 });
    await panel.getByTestId('open-dispute').click();

    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Dispute a payment' })).toBeVisible();
    await dialog.getByRole('radio', { name: /Charged twice/ }).check();
    await dialog.getByTestId('dispute-reason').fill('I was charged twice for the same notebook on the same afternoon.');
    await dialog.getByTestId('dispute-submit').click();

    await expect(page).toHaveURL(/\/disputes\/[0-9a-f-]{36}$/, { timeout: 30_000 });
    await expect(page.getByRole('heading', { level: 1, name: `Dispute with ${SHOP}` })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('dispute-standing')).toContainText('Waiting for the business');
    await expect(page.getByTestId('dispute-thread')).toContainText('Dispute opened');

    await page.getByTestId('dispute-message').fill('The bank statement shows both charges a minute apart.');
    await page.getByTestId('dispute-send').click();
    await expect(page.getByTestId('dispute-thread')).toContainText('both charges a minute apart', { timeout: 20_000 });

    await page.locator('#dispute-file').setInputFiles({ name: 'statement-lines.txt', mimeType: 'text/plain', buffer: Buffer.from('09:41 E2E LIVE SHOP 3.00\n09:42 E2E LIVE SHOP 3.00\n') });
    await page.getByTestId('dispute-send').click();
    await expect(page.getByTestId('dispute-thread')).toContainText('statement-lines.txt', { timeout: 20_000 });

    await page.getByTestId('withdraw-dispute').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Withdraw dispute' }).click();
    await expect(page.getByTestId('dispute-standing')).toContainText('You withdrew this dispute', { timeout: 20_000 });
    await expect(page.getByTestId('dispute-message')).toHaveCount(0);

    expect(problems, 'quiet failures while disputing').toEqual([]);
  });

  test('the disputes page lists the purchases that can be disputed', async ({ signedIn: page }) => {
    await prefs(page);
    const problems = watch(page);
    await gotoApp(page, '/disputes');
    await expect(page.getByRole('heading', { level: 1, name: 'Disputes' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('purchase-list')).toContainText(SHOP, { timeout: 30_000 });
    await expect(page.getByTestId('error-state')).toHaveCount(0);
    expect(problems).toEqual([]);
  });

  test('a subscription is listed, and opens the page that manages it', async ({ signedIn: page }) => {
    await prefs(page);
    const problems = watch(page);
    await gotoApp(page, '/settings/subscriptions');
    await expect(page.getByRole('heading', { level: 1, name: 'Subscriptions' })).toBeVisible({ timeout: 30_000 });
    // Its own row, by the page it opens: the list also keeps the ones that ended.
    const row = page.getByTestId('subscription-list').locator(`a[href="${seed.subscriptionPath}"]`);
    await expect(row).toContainText(PLAN, { timeout: 30_000 });
    await expect(row).toContainText(SHOP);
    await row.click();
    await expect(page).toHaveURL(new RegExp(`${seed.subscriptionPath}$`), { timeout: 30_000 });
    await expect(page.getByText(PLAN).first()).toBeVisible({ timeout: 30_000 });
    expect(problems).toEqual([]);
  });

  test('in Urdu the screens read right to left, in Urdu', async ({ signedIn: page }) => {
    await prefs(page, { locale: 'ur' });
    await gotoApp(page, '/disputes');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('heading', { level: 1, name: 'تنازعات' })).toBeVisible({ timeout: 30_000 });
    await gotoApp(page, `/activity/${seed.paymentId}`);
    await expect(page.getByRole('heading', { level: 1, name: 'لین دین' })).toBeVisible({ timeout: 30_000 });
    // The business's name arrives wrapped in directional isolates (U+2068…U+2069),
    // so an English name keeps its order inside the Urdu sentence.
    await expect(page.getByTestId('purchase-panel')).toContainText(new RegExp(`\u2068?${SHOP}\u2069? سے آپ کی خریداری`), { timeout: 30_000 });
    // Western digits in Urdu, as Pakistani statements print them.
    await expect(page.locator('body')).not.toContainText(/[۰-۹٠-٩]/);
  });

  test('dark mode, and a phone, show the same screens whole', async ({ signedIn: page }) => {
    await prefs(page, { theme: 'dark' });
    await page.setViewportSize({ width: 375, height: 812 });
    for (const path of ['/disputes', '/settings/subscriptions', `/activity/${seed.paymentId}`]) {
      await gotoApp(page, path);
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 30_000 });
      await expect(page.locator('html')).toHaveClass(/dark/);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${path} is ${overflow}px wider than the phone`).toBeLessThanOrEqual(1);
    }
  });

  // --- Admin #27: the reviewer's side (P6.12) ------------------------------------------------

  let reviewedId = '';

  test('a reviewer decides a dispute in the admin console, for the business', async ({ page }) => {
    test.setTimeout(120_000);
    const { accessToken: ot } = await login(seed.owner);
    const { accessToken: ct } = await login(seed.customer);

    // A purchase the customer disputes and the business answers, so it waits for a decision.
    const s = await call<{ id: string }>(ot, 'POST', `/merchants/${seed.shopId}/checkout/sessions?mode=live`, { amount: '2.00', asset: 'USD', description: 'E2E clay cup' });
    const paid = await call<{ payment: { id: string } }>(ct, 'POST', `/checkout/sessions/${s.id}/pay`, { method: 'wallet' });
    const opened = await call<{ id: string }>(ct, 'POST', `/checkout/my-payments/${paid.payment.id}/disputes`, {
      reasonCode: 'not_as_described',
      reason: 'The cup arrived cracked along the rim.',
    });
    reviewedId = opened.id;
    await call(ot, 'POST', `/merchants/${seed.shopId}/disputes/${opened.id}/messages?mode=live`, { message: 'It left us whole — the courier signed for it undamaged.' });
    await call(ot, 'POST', `/merchants/${seed.shopId}/disputes/${opened.id}/submit?mode=live`, {});

    const { refreshToken } = await login(seed.reviewer);
    await page.addInitScript(
      ([key, token]) => {
        if (!window.localStorage.getItem(key as string)) window.localStorage.setItem(key as string, token as string);
      },
      ['ff_refresh', refreshToken],
    );
    await prefs(page);
    const problems = watch(page);

    await page.goto('/admin/disputes');
    await expect(page.getByTestId('admin-loading')).toBeHidden({ timeout: 30_000 });
    await expect(page.getByRole('heading', { level: 1, name: 'Dispute resolution' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('tab-review')).toHaveAttribute('aria-selected', 'true');
    const row = page.getByTestId('dispute-queue').locator(`a[href="/admin/disputes/${opened.id}"]`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.click();

    await expect(page.getByRole('heading', { level: 1, name: `Dispute with ${SHOP}` })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('dispute-state')).toHaveText('Waiting for a decision');
    await expect(page.getByTestId('dispute-thread')).toContainText('courier signed for it');
    // The claim, in the customer's words — on the page and as the thread's first message.
    await expect(page.getByRole('definition').filter({ hasText: 'The cup arrived cracked along the rim.' })).toBeVisible();
    await expect(page.getByTestId('dispute-money')).toContainText('USD');

    await page.getByTestId('decision-note').fill('The courier’s signed record shows it arrived undamaged.');
    await page.getByTestId('decide-business').click();
    const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog'));
    await expect(confirm).toContainText(`Decide for ${SHOP}?`);
    await confirm.getByRole('button', { name: 'Decide' }).click();

    await expect(page.getByTestId('dispute-outcome')).toContainText('Decided for the business', { timeout: 30_000 });
    await expect(page.getByTestId('dispute-outcome')).toContainText('signed record');
    await expect(page.getByTestId('dispute-outcome')).toContainText('The money has moved', { timeout: 30_000 });
    await expect(page.getByTestId('decide-business')).toHaveCount(0);
    expect(problems, 'quiet failures while deciding').toEqual([]);
  });

  test('the resolution center in Urdu, in dark mode and on a phone', async ({ page }) => {
    const { refreshToken } = await login(seed.reviewer);
    await page.addInitScript(
      ([key, token]) => {
        if (!window.localStorage.getItem(key as string)) window.localStorage.setItem(key as string, token as string);
      },
      ['ff_refresh', refreshToken],
    );
    await prefs(page, { locale: 'ur', theme: 'dark' });
    await page.setViewportSize({ width: 375, height: 812 });
    for (const path of ['/admin/disputes', ...(reviewedId ? [`/admin/disputes/${reviewedId}`] : [])]) {
      await page.goto(path);
      await expect(page.getByTestId('admin-loading')).toBeHidden({ timeout: 30_000 });
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 30_000 });
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      await expect(page.locator('html')).toHaveClass(/dark/);
      // Western digits in Urdu, as everywhere else.
      await expect(page.locator('main, body').first()).not.toContainText(/[۰-۹٠-٩]/);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${path} is ${overflow}px wider than the phone`).toBeLessThanOrEqual(1);
    }
    await page.goto('/admin/disputes');
    await expect(page.getByRole('heading', { level: 1, name: 'تنازعات کا فیصلہ' })).toBeVisible({ timeout: 30_000 });
  });

  test('a party to a dispute is told it cannot review it', async ({ signedIn: page }) => {
    test.skip(!reviewedId, 'needs the dispute the test above opened');
    await prefs(page);
    await page.goto(`/admin/disputes/${reviewedId}`);
    await expect(page.getByTestId('admin-loading')).toBeHidden({ timeout: 30_000 });
    await expect(page.getByText(/You are a party to this dispute/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('decide-business')).toHaveCount(0);
  });
});

/**
 * The Phase 6 threat model's clickjacking finding: the web app sent no security
 * headers, so any site could frame the hosted checkout over its own button.
 * Asked of the running server, on the pages that take money or carry a bearer
 * token in their path, and on the app's front door.
 */
test('the pages that take money cannot be framed by another site', async ({ request }) => {
  const id = '00000000-0000-4000-8000-000000000000';
  for (const path of ['/', `/checkout/${id}`, '/checkout/l/AbC123xyz0', '/invoice/Tok3nTok3nTok3nTok3nTok3', '/subscribe/Tok3nTok3nTok3nTok3nTok3']) {
    const res = await request.get(path);
    const h = res.headers();
    expect(h['x-frame-options'], path).toBe('SAMEORIGIN');
    expect(h['content-security-policy'], path).toContain("frame-ancestors 'self'");
    expect(h['referrer-policy'], path).toBe('strict-origin-when-cross-origin');
    expect(h['x-content-type-options'], path).toBe('nosniff');
  }
});

