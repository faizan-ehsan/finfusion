import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./vitest.setup.ts'],
    // Integration specs share one Postgres; running files in parallel makes
    // them fight over advisory locks and connection slots for no benefit.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/__tests__/**',
        // Declarations and process wiring, not logic: schema tables, the Nest
        // module graph, the bootstrap entrypoint and the env schema. Counting
        // them would measure how much boilerplate exists, not how much
        // behaviour is tested.
        'src/db/schema.ts',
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
