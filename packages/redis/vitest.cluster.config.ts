import { defineConfig } from 'vitest/config';
import functional from './vitest.functional.config.js';

// The functional suite's settings (importing it also loads .env), other files.
export default defineConfig({
  test: { ...functional.test, include: ['tests/cluster/**/*.test.ts'] },
});
