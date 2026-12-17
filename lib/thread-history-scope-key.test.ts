import assert from 'node:assert/strict'
import test from 'node:test'
import { threadHistoryInput } from './thread-history'
import { threadHistoryScopeKey } from './thread-history-scope-key'

test('all history readers can round-trip both long scopes and existing short cursors', () => {
  const ids = Array.from({ length: 110 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
  assert.equal(threadHistoryScopeKey(ids.slice(0, 108)), ids.slice(0, 108).join(','))
  const key = threadHistoryScopeKey(ids)
  assert.equal(threadHistoryInput.safeParse({ kind: 'history', after: { chain: key, count: 1, position: { at: '2026-12-17T00:00:00.000Z', lane: 0, runId: ids[0], seq: 1, id: ids[0] } } }).success, true)
  assert.match(key, /^v1:[A-Za-z0-9_-]{43}$/)
  assert.equal(threadHistoryScopeKey(ids.slice()), key)
  assert.notEqual(threadHistoryScopeKey(ids.slice(1)), key)
  assert.notEqual(threadHistoryScopeKey(ids.slice().reverse()), key)
})
