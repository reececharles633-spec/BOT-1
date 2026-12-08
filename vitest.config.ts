import { defineConfig } from 'vitest/config';
import path from 'node:path';

// The strategy suite talks to a real WebSocket host on :8787. It runs in its own
// project so the default `npm test` stays hermetic (no server, no ports, no
// flakiness in CI or in a sandbox); `npm run test:integration` opts in.
const integration = process.env.VITEST_INTEGRATION === 'true';

export default defineConfig({
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  test: {
    include: integration
      ? ['src/**/*.test.ts', 'src/**/*.test.tsx']
      : ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    exclude: integration ? ['node_modules/**'] : ['node_modules/**', 'src/strategies/**/*.test.ts'],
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
