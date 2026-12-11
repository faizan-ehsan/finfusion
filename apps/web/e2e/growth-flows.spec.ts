import { test, expect, gotoApp, login, API_BASE } from './fixtures';
import type { Page } from '@playwright/test';

/**
 * The flows P07's Testing Requirements name, driven through the screens a
 * person uses (Phase 7 audit — `growth.spec.ts` only checked that the pages
 * render):
 *
 *  - **an agent serves a customer** — the seeded counter (Raza General Store,
 *    `scripts/seed.js`) takes a cash-in at `/a/cash-in`; the customer's code is
 *    read from their inbox, as they would read it from their phone, and typed
 *    into the form;
 *  - **a statement PDF** — made at `/statements` and downloaded;
 *  - **a nano-loan's lifecycle** — borrowed at `/loans`, its schedule shown,
 *    repaid in full from `/loans/:id`.
 *
 * Cashback and referral payouts are walked end to end through the gateway by
 * `scripts/verify-rewards.mjs` and the acceptance walk; they are paid by the
 * server in reaction to other services' events, with no screen in between.
 */

const AGENT = 'usman@finfusion.local';
const CUSTOMER = 'ayesha@finfusion.local';

async function call<T>(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function asAccount(page: Page, email: string): Promise<void> {
  const { refreshToken } = await login(email);
  await page.addInitScript(
    ([key, token]) => {
      if (!window.localStorage.getItem(key as string)) window.localStorage.setItem(key as string, token as string);
    },
    ['ff_refresh', refreshToken],
  );
}

const idem = (p: string) => ({ 'idempotency-key': `e2e-${p}-${Date.now()}-${Math.random().toString(36).slice(2)}` });

test.describe('P07 flows, through the screens', () => {
  test('an agent serves a customer: a cash-in, confirmed with the customer’s code', async ({ page }) => {
    test.setTimeout(120_000);
    const { accessToken: agentToken } = await login(AGENT);
    const me = await call<{ agent: { status: string; balances: { float: string } | null } | null }>(agentToken, 'GET', '/agents/me');
    test.skip(me.agent?.status !== 'approved' || Number(me.agent?.balances?.float ?? 0) < 100, 'needs the seeded agent network: node scripts/seed.js');
    const { accessToken: customerToken } = await login(CUSTOMER);

    await asAccount(page, AGENT);
    await page.goto('/a/cash-in');
    await expect(page.getByLabel('Customer', { exact: true })).toBeVisible({ timeout: 30_000 });
    const since = Date.now() - 2_000;
    await page.getByLabel('Customer', { exact: true }).fill('@ayesha');
    await page.getByLabel('Amount (PKR)').fill('100');
    await page.getByRole('button', { name: 'Send the customer a code' }).click();
    await expect(page.getByLabel('Six-digit code')).toBeVisible({ timeout: 30_000 });

    // The customer reads the code from their phone; here, from their inbox.
    let code: string | null = null;
    for (let i = 0; i < 40 && !code; i++) {
      const inbox = await call<{ data: Array<{ title?: string; body?: string; createdAt: string }> }>(customerToken, 'GET', '/notifications?limit=10');
      for (const n of inbox.data) {
        const m = /\b(\d{6})\b/.exec(`${n.title ?? ''} ${n.body ?? ''}`);
        if (m && Date.parse(n.createdAt) >= since) {
          code = m[1];
          break;
        }
      }
      if (!code) await page.waitForTimeout(500);
    }
    expect(code, 'the code reached the customer').toBeTruthy();
    await page.getByLabel('Six-digit code').fill(code!);
    await page.getByRole('button', { name: 'Confirm and add the money' }).click();
    await expect(page.getByRole('heading', { name: 'Cash-in done' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Rs 100.00 is in the customer’s wallet')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Serve the next customer' })).toBeVisible();
  });

  test('a monthly statement is made and downloads as a PDF', async ({ signedIn: page }) => {
    test.setTimeout(90_000);
    await gotoApp(page, '/statements');
    await page.getByRole('button', { name: 'Make the statement' }).click();
    const ready = page.getByRole('status').filter({ hasText: 'is ready' }).or(page.getByText(/\.pdf is ready/));
    await expect(ready.first()).toBeVisible({ timeout: 30_000 });
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download' }).first().click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/\.pdf$/);
  });

  test('a nano-loan: borrowed, its two installments shown, repaid in full', async ({ signedIn: page, account }) => {
    test.setTimeout(120_000);
    const { accessToken } = await login(account);
    type Elig = { eligible: boolean; reasons: string[]; openLoan: { id: string } | null; limit: string };
    let e = await call<Elig>(accessToken, 'GET', '/loans/eligibility');
    // A loan an earlier run left open is repaid first, so this run starts clean.
    if (e.openLoan) {
      await call(accessToken, 'POST', `/loans/${e.openLoan.id}/repay`, { mode: 'full' }, idem('repay-old'));
      e = await call<Elig>(accessToken, 'GET', '/loans/eligibility');
    }
    test.skip(!e.eligible, `this account cannot borrow now (${e.reasons.join(', ')})`);
    // Rs 1,050 to repay: make sure the PKR wallet can cover the charge.
    const wallets = await call<{ data: Array<{ asset: string; available: string }> }>(accessToken, 'GET', '/wallets');
    if (Number(wallets.data.find((w) => w.asset === 'PKR')?.available ?? 0) < 100) {
      const q = await call<{ id: string }>(accessToken, 'POST', '/fx/quote', { fromAsset: 'USD', toAsset: 'PKR', amount: '5' });
      await call(accessToken, 'POST', '/fx/convert', { quoteId: q.id }, idem('fx'));
    }

    await gotoApp(page, '/loans');
    await page.getByLabel('How much do you need?').fill('1000');
    await expect(page.getByText('You pay back')).toBeVisible();
    await page.getByLabel('I understand and accept these terms.').check();
    await page.getByRole('button', { name: 'Borrow Rs 1000' }).click();
    await expect(page).toHaveURL(/\/loans\/[0-9a-f-]{36}$/, { timeout: 30_000 });

    const schedule = page.getByRole('table', { name: 'Repayment schedule' });
    await expect(schedule).toBeVisible({ timeout: 30_000 });
    await expect(schedule.getByRole('row')).toHaveCount(3); // the header and two installments
    await page.getByRole('button', { name: /^Pay it all/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Pay the whole loan?');
    await dialog.getByRole('button', { name: 'Pay now' }).click();
    await expect(page.getByText('Paid in full. Thank you.')).toBeVisible({ timeout: 30_000 });
  });
});
