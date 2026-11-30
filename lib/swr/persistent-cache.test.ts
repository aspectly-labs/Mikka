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
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

test('a paused startup read registered after hydration still resumes once', async () => {
  const cache = new PersistentReadCache(scope, memoryStorage())
  await cache.hydrate()
  cache.resumeHydrationReads()
  let reads = 0
  const untrack = cache.trackHydrationRead('settings', async () => { reads++; return true })
  await tick()
  assert.equal(reads, 1)
  untrack()
})

test('an unmounted late hydration registration does not resume', async () => {
  const cache = new PersistentReadCache(scope, memoryStorage())
  await cache.hydrate()
  let reads = 0
  const untrack = cache.trackHydrationRead('settings', async () => { reads++; return true })
  untrack()
  await tick()
  assert.equal(reads, 0)
})

test('late hydration recovery does not replace fresher data', async () => {
  const cache = new PersistentReadCache(scope, memoryStorage())
  await cache.hydrate()
  cache.set('settings', { _k: 'settings', data: { fresh: true } })
  let reads = 0
  const untrack = cache.trackHydrationRead('settings', async () => { reads++; return true })
  await tick()
  assert.equal(reads, 0)
  untrack()
})

test('two late readers of one key recover through one callback', async () => {
  const cache = new PersistentReadCache(scope, memoryStorage())
  await cache.hydrate()
  let reads = 0
  const untracks = [
    cache.trackHydrationRead('settings', async () => { reads++; return true }),
    cache.trackHydrationRead('settings', async () => { reads++; return true }),
  ]
  await tick()
  assert.equal(reads, 1)
  for (const untrack of untracks) untrack()
})

test('a manual hydration resume does not duplicate a queued late recovery', async () => {
  const cache = new PersistentReadCache(scope, memoryStorage())
  await cache.hydrate()
  let reads = 0
  const untrack = cache.trackHydrationRead('settings', async () => { reads++; return true })
  cache.resumeHydrationReads()
  await tick()
  assert.equal(reads, 1)
  untrack()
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
