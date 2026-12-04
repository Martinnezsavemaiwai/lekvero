import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      'packages/shared',
      'packages/validation',
      'packages/db/vitest.unit.config.ts',
      'packages/glo-client',
      'apps/api',
      'apps/worker/vitest.unit.config.ts',
    ],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**', 'apps/api/src/**'],
    },
  },
});
