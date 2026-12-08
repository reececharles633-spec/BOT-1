import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    // Components opt into jsdom with a `@vitest-environment jsdom` docblock;
    // the strategy/simulator suites stay on node.
    environment: 'node',
    setupFiles: ['src/test-setup.ts'],
    globals: false,
    testTimeout: 45_000,
    hookTimeout: 45_000,
    pool: 'forks',
    retry: 2,
  },
});
