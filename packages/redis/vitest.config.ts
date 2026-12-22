import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    exclude: ['**/functional/**', '**/cluster/**', '**/node_modules/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts'],
      reporter: ['text', 'json-summary', 'json'],
      // Floors at the current level, rounded down (ratchet up, never down).
      thresholds: {
        statements: 98,
        branches: 97,
        functions: 100,
        lines: 100,
      },
    },
  },
});
