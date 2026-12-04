import { defineProject } from 'vitest/config';

// Requires DATABASE_URL (admin connection to PostgreSQL 17). Reuses the db package's
// template-database setup. Run from the repo root: pnpm test:db
export default defineProject({
  test: {
    name: 'worker-integration',
    root: import.meta.dirname,
    include: ['test/integration/**/*.test.ts'],
    globalSetup: ['../../packages/db/test/integration/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
