import { defaultExclude, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Node-only contracts use node:test explicitly so AsyncLocalStorage behavior is the exact runtime contract.
    exclude: [...defaultExclude, 'src/node-session-control-delivery.test.mjs', 'src/credential-identity.test.mjs'],
  },
})
