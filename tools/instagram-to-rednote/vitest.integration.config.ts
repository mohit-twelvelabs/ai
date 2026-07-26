import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.integration.test.ts'],
    environment: 'node',
    // Each case launches a browser and drives a full publish flow.
    testTimeout: 120_000,
    hookTimeout: 60_000,
    // Chromium instances are heavy; one at a time keeps the run predictable.
    fileParallelism: false,
  },
})
