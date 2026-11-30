import assert from 'node:assert/strict'
import test from 'node:test'
import { unstable_serialize, type Cache, type Key, type useSWRConfig } from 'swr'
import { prefetchScopedRead } from './prefetch'
import { PersistentReadCache } from './persistent-cache'
import { settingsKeys } from './keys'

const scope = { userId: 'user', workspaceId: 'workspace', build: 'build', role: 'admin' }
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}
const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve() }
const scopedMutate = (cache: Cache) => (async (key: Key, value: unknown) => {
  const id = unstable_serialize(key)
  cache.set(id, { ...cache.get(id), data: value })
  return value
}) as ReturnType<typeof useSWRConfig>['mutate']

test('intent prefetch deduplicates per provider without sharing one account result with another', async () => {
  const one: Cache = new Map(), two: Cache = new Map()
  const key = settingsKeys.issuePrefix(), held = deferred<{ prefix: string }>()
  let reads = 0
  const read = () => { reads++; return held.promise }
  const first = prefetchScopedRead(one, scopedMutate(one), key, read)
  const duplicate = prefetchScopedRead(one, scopedMutate(one), key, read)
  const other = prefetchScopedRead(two, scopedMutate(two), key, async () => ({ prefix: 'TWO' }))
  await settle()
  assert.equal(reads, 1)
  held.resolve({ prefix: 'ONE' })
  await Promise.all([first, duplicate, other])
  assert.deepEqual(one.get(key)?.data, { prefix: 'ONE' })
  assert.deepEqual(two.get(key)?.data, { prefix: 'TWO' })
  await prefetchScopedRead(one, scopedMutate(one), key, read)
  assert.equal(reads, 1)
})

test('mounted reads and optimistic writes win over late speculative results', async () => {
  for (const next of [{ isValidating: true }, { data: { prefix: 'SAVED' } }]) {
    const cache: Cache = new Map(), key = settingsKeys.issuePrefix(), held = deferred<unknown>()
    const request = prefetchScopedRead(cache, scopedMutate(cache), key, () => held.promise)
    await settle()
    cache.set(key, next)
    held.resolve({ prefix: 'OLD' })
    await request
    assert.equal(cache.get(key), next)
  }
})

test('a shell entry left by a paused mounted read does not block speculative recovery', async () => {
  const cache: Cache = new Map(), key = settingsKeys.issuePrefix()
  cache.set(key, { _k: key } as never)
  let reads = 0
  await prefetchScopedRead(cache, scopedMutate(cache), key, async () => { reads++; return { prefix: 'READ' } })
  assert.equal(reads, 1)
  assert.deepEqual(cache.get(key)?.data, { prefix: 'READ' })
})

test('failed intent reads can be attempted by later user intent and do not loop on their own', async () => {
  const cache: Cache = new Map(), key = settingsKeys.issuePrefix()
  let reads = 0
  const read = async () => { reads++; throw new TypeError('offline') }
  await prefetchScopedRead(cache, scopedMutate(cache), key, read)
  await settle()
  assert.equal(reads, 1)
  assert.equal(cache.get(key), undefined)
  await prefetchScopedRead(cache, scopedMutate(cache), key, read)
  assert.equal(reads, 2)
})

test('speculative reads start before cache hydration finishes', async () => {
  const gate = deferred<never[]>()
  const cache = new PersistentReadCache(scope, {
    activate: () => gate.promise,
    write: async () => {},
    remove: async () => {},
    clear: async () => {},
  })
  const hydration = cache.hydrate()
  const mutate = scopedMutate(cache)
  let durable = 0, transient = 0
  const transientRead = prefetchScopedRead(cache, mutate, ['settings:api-keys', 'workspace'] as const, async () => { transient++; return { keys: [] } })
  const durableRead = prefetchScopedRead(cache, mutate, settingsKeys.issuePrefix(), async () => { durable++; return { prefix: 'MIK' } })
  await settle()
  assert.equal(transient, 1)
  assert.equal(durable, 1)
  gate.resolve([])
  await Promise.all([hydration, transientRead, durableRead])
  assert.deepEqual(cache.get(unstable_serialize(settingsKeys.issuePrefix()))?.data, { prefix: 'MIK' })
})


test('a fresh prefetch response wins over a concurrently restored disk snapshot', async () => {
  const gate = deferred<never[]>()
  const key = settingsKeys.issuePrefix(), id = unstable_serialize(key)
  const cache = new PersistentReadCache(scope, {
    activate: async () => gate.promise.then(() => [{ key: id, rawKey: key, data: { prefix: 'DISK' }, savedAt: 1 }]),
    write: async () => {},
    remove: async () => {},
    clear: async () => {},
  })
  const hydration = cache.hydrate()
  const network = deferred<{ prefix: string }>()
  const request = prefetchScopedRead(cache, scopedMutate(cache), key, () => network.promise)
  gate.resolve([])
  await hydration
  assert.deepEqual(cache.get(id)?.data, { prefix: 'DISK' })
  network.resolve({ prefix: 'NETWORK' })
  await request
  assert.deepEqual(cache.get(id)?.data, { prefix: 'NETWORK' })
})


test('a mounted read in flight still wins over prefetch after a disk restore', async () => {
  const gate = deferred<never[]>()
  const key = settingsKeys.issuePrefix(), id = unstable_serialize(key)
  const cache = new PersistentReadCache(scope, {
    activate: async () => gate.promise.then(() => [{ key: id, rawKey: key, data: { prefix: 'DISK' }, savedAt: 1 }]),
    write: async () => {},
    remove: async () => {},
    clear: async () => {},
  })
  const hydration = cache.hydrate()
  const network = deferred<{ prefix: string }>()
  const request = prefetchScopedRead(cache, scopedMutate(cache), key, () => network.promise)
  cache.set(id, { ...cache.get(id), isValidating: true })
  gate.resolve([])
  await hydration
  network.resolve({ prefix: 'PREFETCH' })
  await request
  assert.deepEqual(cache.get(id)?.data, { prefix: 'DISK' })
  assert.equal(cache.get(id)?.isValidating, true)
})
