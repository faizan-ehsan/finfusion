import { defineConfig } from 'vitest/config';

/**
 * Mirrors `services/card-issuing/vitest.config.ts`, which explains both halves:
 * the setup file loads the repo `.env` before any module reads configuration,
 * and the threshold is P06's "≥80% coverage" as something a run can fail on
 * rather than a sentence in a prompt.
 */
export default defineConfig({
  test: {
    setupFiles: ['./vitest.setup.ts'],
    // Integration specs share one Postgres; parallel files fight over slots.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/__tests__/**',
        // Declarations and wiring, not logic — see card-issuing's config.
        'src/db/schema.ts',
        'src/db/db.module.ts',
        // A single type alias; there is nothing in it to execute.
        'src/db/executor.ts',
        // Interfaces and `Same<A, B>` assertions for tsc (P7.7): checked at
        // compile time, imported by nothing at run time.
        'src/views/wire-views.ts',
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
