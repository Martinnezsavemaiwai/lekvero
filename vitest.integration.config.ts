import { defineConfig } from 'vitest/config';

// Everything that needs PostgreSQL 17 (DATABASE_URL = admin connection): `pnpm test:db`.
// Also runs the worker's unit tests so the coverage gate sees ALL worker tests.
export default defineConfig({
  test: {
    projects: [
      'packages/db/vitest.integration.config.ts',
      'apps/worker/vitest.integration.config.ts',
      'apps/worker/vitest.unit.config.ts',
    ],
    coverage: {
      provider: 'v8',
      include: ['apps/worker/src/**'],
      // bin.ts is a 15-line wiring entry point; every behaviour it calls is covered.
      exclude: ['apps/worker/src/bin.ts'],
      reporter: ['text-summary', 'text'],
      thresholds: { lines: 85, statements: 85, functions: 85, branches: 85 },
    },
  },
});
