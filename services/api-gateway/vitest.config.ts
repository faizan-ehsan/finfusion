import { defineConfig } from 'vitest/config';

/**
 * The gateway had one test — the route-table check — until the Phase 0–7
 * audit. `app.ts` now carries the behaviour and `gateway.spec.ts` drives it
 * over real sockets; this makes the coverage number something a run can fail
 * on, as every service since M02 has.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/__tests__/**', 'src/main.ts'],
      reporter: ['text-summary', 'text'],
      thresholds: {
        statements: 80,
        lines: 80,
        functions: 80,
        branches: 70,
      },
    },
  },
});
