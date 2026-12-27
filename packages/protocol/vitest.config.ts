import { defaultExclude, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Node-only contracts whose exact runtime behavior is under test use node:test explicitly.
    exclude: [...defaultExclude, 'src/node-session-control-delivery.test.mjs', 'src/credential-identity.test.mjs', 'src/cron-schedule.test.mjs'],
  },
})
