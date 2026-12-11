import { test, expect, login, richestAccount, API_BASE } from './fixtures';

const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';

/**
 * The login screen and the route guard, driven for real.
 *
 * This is the only spec that types into the login form. Everything else installs
 * a session through the `signedIn` fixture, because testing a login form forty
 * times tests it once and wastes thirty-nine minutes.
 */
test.describe('authentication', () => {
  test('the login screen signs a real seeded account in', async ({ page }) => {
    const email = await richestAccount();

    await page.goto('/login');

    // Asserted before typing. If the login screen itself failed to render, every
    // later failure in this file would be a mystery about the wrong thing.
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();

    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    // Waiting for the URL rather than for a spinner to vanish means a login that
    // 401s fails here, with a useful message, instead of timing out downstream.
    await page.waitForURL('**/home', { timeout: 30_000 });
    await expect(page.getByTestId('page-loading')).toBeHidden({ timeout: 30_000 });
  });

  test('a wrong password is refused and says so on screen', async ({ page }) => {
    const email = await richestAccount();

    await page.goto('/login');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password', { exact: true }).fill('definitely-not-the-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    // The failure has to be *visible*. A form that silently does nothing on a
    // bad password is a support ticket, and no node-environment test can see it.
    await expect(page.locator('.text-danger').first()).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/login/);
  });

  test('a signed-out visitor is sent to /login from a protected route', async ({ page }) => {
    // No session installed: this page starts with an empty localStorage, which
    // is exactly what a stranger with a bookmarked URL has.
    await page.goto('/savings');
    await expect(page).toHaveURL(/\/login/, { timeout: 30_000 });
  });

  test('an installed session survives a reload', async ({ signedIn: page }) => {
    await page.goto('/home');
    await expect(page.getByTestId('page-loading')).toBeHidden({ timeout: 30_000 });
    await expect(page).not.toHaveURL(/\/login/);

    // The reload matters: it re-runs `AppLayout.hydrate()` against a refresh
    // token that the first load already rotated. If the client ever fails to
    // store the rotated token, the app silently logs the user out on refresh —
    // and reuse detection would revoke the family on top. This is the one test
    // that would catch that.
    await page.reload();
    await expect(page.getByTestId('page-loading')).toBeHidden({ timeout: 30_000 });
    await expect(page).not.toHaveURL(/\/login/);
  });

  test('login is case-sensitive on the password', async () => {
    const email = await richestAccount();

    const res = await fetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD.toLowerCase() }),
    });
    expect(res.status).toBe(401);

    // ...and the correctly-cased one still works, so the assertion above is
    // about case handling and not about an account that is simply broken.
    await expect(login(email)).resolves.toHaveProperty('accessToken');
  });
});
