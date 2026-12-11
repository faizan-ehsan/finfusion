import { defineConfig } from 'vitest/config';

/**
 * Mirrors `services/payments/vitest.config.ts`, deliberately.
 *
 * The card service had no vitest config at all, which cost two things. The
 * repo's `.env` was never loaded, so the integration suite authenticated with
 * the harness's fallback credentials and failed on the connection rather than
 * on anything it was testing. And there was no coverage threshold, so P05's
 * "≥80% coverage" was a sentence in a prompt rather than something a run could
 * fail on — which is the difference between a requirement and a wish.
 */
export default defineConfig({
  test: {
    setupFiles: ['./vitest.setup.ts'],
    // Integration specs share one Postgres; running files in parallel makes them
    // fight over connection slots for no benefit.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/__tests__/**',
        // Declarations and process wiring, not logic: schema tables, request
        // DTOs (decorators only), the Nest module graph, the database module's
        // provider factories, the bootstrap entrypoint and the env schema.
        // Counting them would measure how much boilerplate exists, not how much
        // behaviour is tested.
        'src/db/schema.ts',
        'src/db/db.module.ts',
        'src/**/*.dto.ts',
        'src/app.module.ts',
        'src/main.ts',
        'src/config/env.ts',
      ],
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
