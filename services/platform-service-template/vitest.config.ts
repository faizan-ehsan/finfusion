import { defineConfig } from 'vitest/config';

/**
 * Coverage over the parts of the template that decide something — the auth
 * guard and token verifier, the error envelope, idempotency, the OpenAPI 3.1
 * upgrade. Phase 0–7 audit: none of the first three had a test where they live.
 *
 * `bootstrap.ts`, the modules, health, metrics and `documents/pdf.ts` are
 * wiring or are exercised through the services that use them (every service
 * boots through `bootstrapService`; the statement and invoice suites render
 * PDFs), so they are left out of this package's number rather than tested
 * twice.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['src/auth/**', 'src/audit/**', 'src/filters/**', 'src/idempotency/**', 'src/openapi31.ts', 'src/deployment.ts', 'src/throttle/**'],
      exclude: ['src/**/__tests__/**'],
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
