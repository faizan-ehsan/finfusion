/**
 * Test runner for the web app.
 *
 * ## Node environment, not jsdom
 *
 * `jsdom`, `@testing-library/react` and `@vitejs/plugin-react` are not
 * installed, so React components cannot be rendered here. **These tests do not
 * cover rendering**, and that is written down rather than glossed.
 *
 * The original note claimed the machine had no network access to npm, which is
 * no longer true — `socket.io-client` was installed from the registry in P4.10e.
 * A justification that has quietly stopped being true is exactly what
 * `docs/known-gaps.md` warns about, so it is corrected here rather than left to
 * look like a standing constraint. Adding the renderer is now a choice, not a
 * blocker, and it belongs with P4.12's coverage gate where there is a number to
 * hold it to.
 *
 * What these tests *do* cover is the logic that P3.9 proved is where the defects
 * actually were — the client's understanding of the server's shapes, money
 * conversion, and derived predicates. Eleven wrong field names shipped in this
 * app because nothing checked them; not one of those bugs needed a DOM to catch,
 * and neither did the four wrong client method names P4.10 caught by typechecking
 * the hooks layer.
 */
// A plain object, not `defineConfig({...})`.
//
// `defineConfig` is a typing helper and importing it requires `vitest` to
// resolve from this package — which it does not, because pnpm links binaries
// and packages per-workspace-package and vitest lives with the services. The
// object is the same shape either way, so the import bought nothing and cost a
// startup error.
import { fileURLToPath } from 'node:url';

export default {
  /*
   * The `@/…` alias `tsconfig.json` defines.
   *
   * Absent until P4.10, because every spec until then lived in `src/lib` and
   * imported its neighbours relatively — so nothing ever exercised it and the
   * omission looked like it did not matter. The first spec to touch a module
   * that a component also imports failed to resolve `@/lib/cn`, which reads as
   * "the file does not exist" rather than "the runner cannot follow this path".
   *
   * Fixed here rather than by avoiding the alias in specs: a test setup that
   * silently cannot resolve what the app resolves is a gate that will keep
   * being wrong in new ways.
   */
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.spec.ts'],
    // The app is mostly `.tsx` components that cannot be rendered yet, so a
    // whole-project coverage figure would be dominated by files this runner is
    // structurally unable to reach and would say nothing useful. Coverage is
    // scoped to the modules actually under test.
    coverage: {
      provider: 'v8',
      include: ['src/lib/**/*.ts'],
      exclude: ['src/lib/**/*.tsx', 'src/lib/api.ts', 'src/lib/use-payments.ts'],
    },
  },
};
