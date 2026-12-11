import { defineConfig } from 'vitest/config';

/**
 * Node environment: the protocol, the checkout flow (driven through a stand-in
 * `window`), amounts, words, configuration and the whole server side are unit
 * tested here.
 *
 * `button.ts` and `global.ts` render into a real DOM — a shadow root, focus,
 * `insertAdjacentElement`, `document.currentScript` — which a Node test can only
 * imitate, and `jsdom` cannot be installed offline (`apps/web/vitest.config.ts`
 * has the same note). They are exercised instead in a real browser, against
 * the real stack, by `scripts/verify-demo-shop.mjs`: the button rendered from
 * its configuration, an amount refused and accepted, the popup opened from the
 * click, the result reported back, Urdu laid out right to left. That is the
 * stronger test for code whose whole job is to behave in a browser.
 */
export default defineConfig({
  test: {
    coverage: {
      include: ['src/**/*.ts'],
      exclude: ['src/**/__tests__/**', 'src/button.ts', 'src/global.ts', 'src/types.ts'],
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
  },
});
