import { test, expect, gotoApp } from './fixtures';

/**
 * Mutation proof for the error check in `screens.spec.ts`.
 *
 * `screens.spec.ts` asserts `getByTestId('error-state')` has count 0 on every
 * M04 screen. That assertion is only worth anything if the locator would
 * actually find an error state when one exists — otherwise it is a gate that
 * passes by not looking, which is worse than no gate because it also stops
 * anyone else from checking.
 *
 * The first version of that assertion used `getByRole('alert')` and was wrong
 * in the opposite direction: it matched Next.js's shadow-DOM route announcer on
 * every screen and failed all thirteen. Both failure modes — never firing and
 * always firing — are invisible without a test like this one.
 *
 * So: break the API on purpose, and require the gate to notice.
 */
test('the error gate fires when a screen really fails', async ({ signedIn: page }) => {
  // Fail the biller directory specifically. The screen renders, the request
  // goes out, and `useBillers` surfaces `ErrorState` — the exact path a real
  // outage takes.
  await page.route('**/api/v1/billers**', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'internal_error', message: 'Injected failure', traceId: 'e2e-mutation' },
      }),
    }),
  );

  await gotoApp(page, '/bills');

  // The screen still renders its heading...
  await expect(page.getByRole('heading', { name: 'Pay a bill', exact: true })).toBeVisible();

  // ...and the gate sees the error. If this ever goes to 0, the green in
  // screens.spec.ts means nothing.
  await expect(page.getByTestId('error-state')).toHaveCount(1);
});

test('the loading gate is a real element, not a missing one', async ({ signedIn: page }) => {
  /**
   * `gotoApp` waits for `page-loading` to be hidden. `toBeHidden()` also passes
   * for an element that does not exist at all — so if the testid were never
   * rendered (say, because the app was built before it was added), every
   * navigation would "succeed" instantly without ever waiting for the auth gate.
   *
   * This asserts the element genuinely exists in the shipped build by catching
   * it while it is still on screen, before hydration finishes.
   */
  const seen = page.waitForSelector('[data-testid="page-loading"]', {
    state: 'attached',
    timeout: 15_000,
  });
  await page.goto('/savings');
  await expect(await seen).toBeTruthy();
});
