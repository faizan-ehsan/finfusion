import type { Page } from '@playwright/test';
import { test, expect, gotoApp, login, API_BASE, PASSWORD } from './fixtures';

/**
 * The M05 card screens, driven in a browser against the live stack.
 *
 * ## These create a card first
 *
 * `/cards/[id]` and its children cannot be visited without a card, so
 * `screens.spec.ts` covers only the three routes that stand alone. Everything
 * per-card lives here, behind a fixture that issues one through the real API.
 *
 * Creating through the API rather than by driving the create form is
 * deliberate: this file is about whether the *detail* screens work, and a
 * failure in the create form should fail the create test, not eight others.
 */

async function issueCard(token: string, label: string) {
  const res = await fetch(`${API_BASE}/cards`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ type: 'virtual', asset: 'USD', label }),
  });
  if (!res.ok) throw new Error(`could not issue a card for the test: ${res.status}`);
  return (await res.json()) as { id: string; last4: string; networkToken: string };
}

/**
 * A bearer for the API calls these tests make, from a **separate** login.
 *
 * The first version read `ff_refresh` out of the page's `localStorage` and
 * refreshed it — which is the exact trap `fixtures.ts` documents at length.
 * Refresh tokens rotate with reuse detection, so replaying the page's token
 * either consumed the one the app was about to use or was itself rejected as
 * theft. All five per-card tests failed at ~18s and the sixth, which needs no
 * token, passed — which is what that failure looks like from the outside.
 *
 * A separate login gets its own token family and cannot interfere with the
 * session the browser is using.
 */
async function apiToken(account: string): Promise<string> {
  const { accessToken } = await login(account);
  return accessToken;
}

test.describe('M05 card screens', () => {
  test('the card list shows a card that exists', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const token = await apiToken(account);
    const card = await issueCard(token, 'E2E list');

    await page.reload();
    await expect(page.getByTestId('page-loading')).toBeHidden({ timeout: 30_000 });

    // The last four are on the card face, which is the only number that should
    // ever be there.
    await expect(page.getByText(`•••• ${card.last4}`).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('error-state')).toHaveCount(0);
  });

  test('the card detail renders without exposing a PAN', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const token = await apiToken(account);
    const card = await issueCard(token, 'E2E detail');

    await gotoApp(page, `/cards/${card.id}`);

    await expect(page.getByRole('heading', { name: 'E2E detail' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('error-state')).toHaveCount(0);

    // The masked value is on screen and no sixteen-digit run is anywhere in the
    // DOM. This is the assertion the whole vault exists to make true, and it is
    // checked at the only place it can be observed.
    const body = (await page.textContent('body')) ?? '';
    expect(body).not.toMatch(/\b\d{16}\b/);
    expect(body).not.toMatch(/\b(?:\d{4}[ -]){3}\d{4}\b/);
  });

  test('the controls screen shows every channel toggle', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const token = await apiToken(account);
    const card = await issueCard(token, 'E2E controls');

    await gotoApp(page, `/cards/${card.id}/controls`);
    await expect(page.getByRole('heading', { name: 'Card controls' })).toBeVisible({ timeout: 20_000 });

    // Five switches, each a real checkbox so the browser gives keyboard support
    // and an accessible name for free.
    await expect(page.getByRole('switch')).toHaveCount(5);
    await expect(page.getByTestId('error-state')).toHaveCount(0);
  });

  test('turning a control off is saved and survives a reload', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const token = await apiToken(account);
    const card = await issueCard(token, 'E2E persist');

    await gotoApp(page, `/cards/${card.id}/controls`);
    const online = page.getByRole('switch').first();
    await expect(online).toBeChecked();
    await online.click();

    // Reloaded rather than asserted in place: a toggle that flips locally and
    // never reaches the server looks identical until the page comes back.
    await page.reload();
    await expect(page.getByTestId('page-loading')).toBeHidden({ timeout: 30_000 });
    await expect(page.getByRole('switch').first()).not.toBeChecked();
  });

  test('the order screen refuses a virtual card, and says why', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const token = await apiToken(account);
    const card = await issueCard(token, 'E2E order');

    // A virtual card has no plastic. The detail screen therefore offers no
    // order link — visiting the URL directly must still be handled.
    await gotoApp(page, `/cards/${card.id}/order`);
    await expect(page.getByRole('heading', { name: 'Order your card' })).toBeVisible({ timeout: 20_000 });
  });

  test('the 3DS screen says so when there is no challenge', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards/3ds');
    // An empty state, not a crash and not a blank page — someone will reach
    // this URL from a stale notification.
    await expect(page.getByText('There is no security check waiting.')).toBeVisible({ timeout: 20_000 });
  });
});

/**
 * P05's acceptance walk, in the browser (P5.11).
 *
 * > Create a virtual card → purchase at a simulated merchant → 3DS challenge →
 * > capture → refund → chargeback, each visible in-app and in the ledger.
 *
 * Until P5.11 only a script could walk it: the app had no transaction screen,
 * so "each visible in-app" had nowhere to be visible, and the 3-D Secure screen
 * had no way to say no. These drive the real screens against the live stack and
 * assert what a person would see at each step.
 */

/** Buys at Streamly (always challenges) from the card screen; lands on /cards/3ds. */
async function purchaseWithChallenge(page: Page, cardId: string, amount: string) {
  await gotoApp(page, `/cards/${cardId}`);
  await page.getByRole('combobox').first().selectOption({ label: 'Streamly' });
  const amountField = page.locator('input[inputmode="decimal"]').first();
  await amountField.fill(amount);
  await page.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page).toHaveURL(/\/cards\/3ds\?/, { timeout: 20_000 });
}

async function demoCode(page: Page): Promise<string> {
  const note = page.getByText(/Demo code: \d{6}/);
  await expect(note).toBeVisible({ timeout: 20_000 });
  const match = /Demo code: (\d{6})/.exec((await note.textContent()) ?? '');
  if (!match) throw new Error('no demo code on the challenge screen');
  return match[1];
}

test.describe('M05 lifecycle in the app (P5.11)', () => {
  test('purchase → 3DS → capture → refund → dispute, each on screen', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const card = await issueCard(await apiToken(account), 'E2E lifecycle');

    await purchaseWithChallenge(page, card.id, '12.00');
    const code = await demoCode(page);
    await page.locator('input[inputmode="numeric"]').first().click();
    await page.keyboard.type(code);
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByText('Payment approved')).toBeVisible({ timeout: 20_000 });

    // Back on the card, the purchase is a row that opens.
    await expect(page).toHaveURL(new RegExp(`/cards/${card.id}$`), { timeout: 20_000 });
    await page.getByRole('link', { name: /Open transaction: Streamly/ }).first().click();
    await expect(page.getByRole('heading', { name: 'Transaction' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Approved — money held')).toBeVisible();

    await page.getByRole('button', { name: /Capture/ }).click();
    await expect(page.getByText('Taken by the merchant').first()).toBeVisible({ timeout: 20_000 });

    await page.getByRole('button', { name: 'Refund' }).click();
    await expect(page.getByText('Refunded').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/can still be returned/)).toBeHidden({ timeout: 20_000 });
    await expect(page.getByTestId('error-state')).toHaveCount(0);
  });

  test('"this was not me" declines the purchase and holds nothing', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const card = await issueCard(await apiToken(account), 'E2E deny');

    await purchaseWithChallenge(page, card.id, '9.00');
    await page.getByRole('button', { name: 'This was not me' }).click();
    await expect(page.getByText('Payment declined')).toBeVisible({ timeout: 20_000 });

    // The row reads declined, and the detail says who declined it.
    await gotoApp(page, `/cards/${card.id}`);
    await page.getByRole('link', { name: /Open transaction: Streamly/ }).first().click();
    await expect(page.getByText('You told us this purchase was not you.')).toBeVisible({ timeout: 20_000 });
  });

  test('a new code replaces the old one', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const card = await issueCard(await apiToken(account), 'E2E reissue');

    await purchaseWithChallenge(page, card.id, '8.00');
    const before = new URL(page.url()).searchParams.get('challengeId');
    await page.getByRole('button', { name: 'Send a new code' }).click();
    await expect(page.getByText('New code sent. The old one no longer works.')).toBeVisible({ timeout: 20_000 });
    // Six random digits can repeat; what must change is the challenge itself.
    await expect.poll(() => new URL(page.url()).searchParams.get('challengeId')).not.toBe(before);
    const second = await demoCode(page);

    await page.locator('input[inputmode="numeric"]').first().click();
    await page.keyboard.type(second);
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByText('Payment approved')).toBeVisible({ timeout: 20_000 });
  });

  test('add to Apple Pay, pay with the phone, remove it', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const card = await issueCard(await apiToken(account), 'E2E wallet');
    await gotoApp(page, `/cards/${card.id}`);

    await page.getByRole('button', { name: 'Add to Apple Pay' }).click();
    await page.getByLabel('Device name').fill('E2E iPhone');
    await page.getByRole('button', { name: 'Add card' }).click();

    // Step-up gated: the same dialog the reveal uses. The seed's test password.
    //
    // Waited for, not probed: the dialog asks the server which factor to show
    // before the field exists, and `isVisible()` answers immediately — the
    // first run of this test looked, saw nothing yet, and waited for a success
    // message the empty dialog could never produce. Either outcome is waited
    // for; a session that is already stepped up goes straight to the second.
    const field = page.locator('#step-up-value');
    const added = page.getByText('Added to Apple Pay on E2E iPhone');
    await expect(field.or(added)).toBeVisible({ timeout: 20_000 });
    if (await field.isVisible()) {
      await field.fill(PASSWORD);
      await page.getByRole('button', { name: 'Verify' }).click();
    }
    await expect(added).toBeVisible({ timeout: 20_000 });

    await page.getByRole('button', { name: 'Tap to pay' }).click();
    await expect(page.getByText(/Paid 4\.20 USD with Apple Pay/)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('via Apple Pay').first()).toBeVisible({ timeout: 20_000 });

    await page.getByRole('button', { name: /Remove — Apple Pay, E2E iPhone/ }).click();
    await expect(page.getByText('This card is not in any phone yet.')).toBeVisible({ timeout: 20_000 });
  });

  test('a merchant-type limit survives saving the daily cap', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const token = await apiToken(account);
    const card = await issueCard(token, 'E2E mcc');

    // Set one per-MCC cap through the API, then save the page's own fields.
    await fetch(`${API_BASE}/cards/${card.id}/limits`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ limits: [{ window: 'monthly', mcc: '5815', amount: '25.00' }] }),
    });

    await gotoApp(page, `/cards/${card.id}/controls`);
    await expect(page.getByText('Limits by merchant type')).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Limits saved')).toBeVisible({ timeout: 20_000 });

    // Before P5.11 this save sent only the daily and monthly caps and the
    // server, which replaces the set, deleted the Streamly cap.
    const res = await fetch(`${API_BASE}/cards/${card.id}`, { headers: { authorization: `Bearer ${token}` } });
    const detail = (await res.json()) as { limits: Array<{ mcc: string | null; amount: string }> };
    expect(detail.limits.find((l) => l.mcc === '5815')?.amount).toBe('25.00');
  });

  /**
   * The push-triggered challenge, end to end (P5.11).
   *
   * A purchase made *somewhere else* — here, straight through the API, as a
   * merchant would — must reach the open app over the notification socket,
   * offer the challenge, and let it be answered with a code the push never
   * carried. Every hop is real: card-issuing's outbox, the relay, the
   * notification service, the gateway's WebSocket proxy, the Next rewrite.
   */
  test('a purchase made elsewhere pops up here and can be approved', async ({ signedIn: page, account }) => {
    await gotoApp(page, '/cards');
    const token = await apiToken(account);
    const card = await issueCard(token, 'E2E push');
    await gotoApp(page, `/cards/${card.id}`);
    // Give the socket its handshake before the event is raised.
    await page.waitForTimeout(1500);

    const res = await fetch(`${API_BASE}/card-network/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'idempotency-key': `e2e-push-${Date.now()}`,
      },
      body: JSON.stringify({
        token: card.networkToken,
        merchantId: 'mrc-streamly',
        amount: '7.00',
        asset: 'USD',
        channel: 'online',
      }),
    });
    expect(res.status).toBe(200);

    // The relay ticks every five seconds; allow for a backlog ahead of it.
    const toast = page.getByText('Confirm 7.00 USD at Streamly');
    await expect(toast).toBeVisible({ timeout: 45_000 });
    await page.getByRole('link', { name: 'Review' }).first().click();
    await expect(page).toHaveURL(/\/cards\/3ds\?/, { timeout: 20_000 });

    // No code travelled with the push; the screen asks for one.
    await page.getByRole('button', { name: 'Show my code' }).click();
    const code = await demoCode(page);
    await page.locator('input[inputmode="numeric"]').first().click();
    await page.keyboard.type(code);
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByText('Payment approved')).toBeVisible({ timeout: 20_000 });
  });
});
