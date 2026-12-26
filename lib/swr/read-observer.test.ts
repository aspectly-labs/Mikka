import assert from 'node:assert/strict'
import test from 'node:test'
import { acceptSWRRead, observeSWRRead, readBoundary, readFresh } from './read-observer'

test('only a committed, current SWR read covers a prior boundary for the same key', async () => {
  const cache = new Map<string, { data: object }>()
  const key = 'late-chat', before = readBoundary()
  const revalidate = async () => 'refetch'
  const fresh = (after = before) => readFresh(cache, key, after, revalidate, () => true, () => true)
  const discarded = await observeSWRRead(cache, key, () => ({}))
  cache.set(key, { data: discarded })
  assert.equal(await fresh(), 'refetch', 'unaccepted data cannot prove a read')

  const earlier = Promise.withResolvers<object>()
  const pending = observeSWRRead(cache, key, () => earlier.promise)
  const current = await observeSWRRead(cache, key, () => ({ items: ['authorized'] }))
  acceptSWRRead(cache, key, current)
  cache.set(key, { data: current })
  earlier.resolve({})
  await pending
  assert.equal(await fresh(), current, 'a superseded response cannot erase the committed proof')
  assert.equal(await fresh(readBoundary()), 'refetch', 'a later event invalidates the proof')
  cache.set(key, { data: discarded })
  assert.equal(await fresh(), 'refetch', 'replacing the cache invalidates the proof')
})
