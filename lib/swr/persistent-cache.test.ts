import assert from 'node:assert/strict'
import test from 'node:test'
import { PersistentReadCache } from './persistent-cache'
import type { ReadStorage } from './indexed-db'

const scope = { userId: 'user', workspaceId: 'workspace', build: 'build', role: 'admin' }
const memoryStorage = (): ReadStorage => ({
  activate: async () => [],
  write: async () => {},
  remove: async () => {},
  clear: async () => {},
})
test('disk hydration notifies provider subscribers without a user mutation', async () => {
  const { initCache, SWRGlobalState } = await import('swr/_internal')
  const key = 'preferences'
  const cache = new PersistentReadCache(scope, {
    activate: async () => [{ key, rawKey: key, data: { theme: 'disk' }, savedAt: 1 }],
    write: async () => {},
    remove: async () => {},
    clear: async () => {},
  })
  initCache(cache, {})
  const state = SWRGlobalState.get(cache)
  assert.ok(state)
  const notifications: unknown[] = []
  const unsubscribe = state[6](key, current => notifications.push(current.data))
  try {
    await cache.hydrate()
    assert.deepEqual(notifications, [{ theme: 'disk' }])
    assert.deepEqual(cache.get(key)?.data, { theme: 'disk' })
  } finally { unsubscribe() }
})
