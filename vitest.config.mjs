import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      // Plain Node tests use tests/support/server-only.mjs for the same marker-only mapping.
      'server-only': new URL('./tests/support/server-only-empty.mjs', import.meta.url).pathname,
    },
  },
  test: { environment: 'node' },
})
