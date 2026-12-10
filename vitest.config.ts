import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Each test boots its own in-process Postgres, which takes a moment.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
})
