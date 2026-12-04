import { defineProject } from 'vitest/config';

export default defineProject({
  test: { name: 'worker', include: ['test/unit/**/*.test.ts'], root: import.meta.dirname },
});
