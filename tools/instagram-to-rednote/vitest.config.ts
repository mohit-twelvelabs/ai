import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // The browser integration suite launches Chromium per case and takes
    // minutes, so it is opt-in via `pnpm test:integration` rather than part of
    // the fast default run.
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.integration.test.ts', 'node_modules/**'],
    environment: 'node',
  },
})
