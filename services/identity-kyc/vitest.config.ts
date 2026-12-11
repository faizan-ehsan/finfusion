import { defineConfig } from 'vitest/config';

/**
 * The identity service had no tests at all until the Phase 0–7 audit — P01's
 * "≥80% domain coverage" was a sentence, and the only proof the service worked
 * was a live walk. This config makes the number something a run can fail on,
 * as every service since M02 has. Same shape as `services/engagement`.
 */
export default defineConfig({
  test: {
    setupFiles: ['./vitest.setup.ts'],
    // The suites share one Postgres database of their own; parallel files would fight over it.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/__tests__/**',
        // Declarations and wiring, not logic.
        'src/db/schema.ts',
        'src/db/db.module.ts',
        'src/**/*.dto.ts',
        'src/**/*.module.ts',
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
