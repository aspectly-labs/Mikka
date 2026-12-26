import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chatKeys } from '../swr/keys'
import { persistentReadData } from '../swr/cache-policy'

test('a saved bot chat keeps its continuation without persisting private tool targets', () => {
  const botId = '10000000-0000-4000-8000-000000000001'
  const tool = { call: 'call-1', name: 'github_call', state: 'error', at: 0, target: 'private/repo', displayName: 'GitHub · Dynamic operation', errorCode: 'upstream_denied', errorDetail: 'workspace_mismatch' }
  const full = { botId, version: 'a'.repeat(32), cursor: 500, continuation: { after: 490, cursor: 500, prefix: 'c'.repeat(32) }, items: [
    { position: 301, activity: { tools: [tool] } }, { position: 500 },
  ] }
  const projected = persistentReadData(chatKeys.detail(botId), full) as typeof full
  assert.deepEqual(projected.continuation, full.continuation)
  assert.ok(!JSON.stringify(projected).includes('private/repo'))
})
