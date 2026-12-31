import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { threadModelChoice, threadModelKey } from './thread-model-choice'

test('a turn can select only one account, model and supported effort name', () => {
  const keyId = randomUUID(), connectionId = randomUUID()
  const key = { model: 'model', source: { kind: 'api_key' as const, keyId } }
  const seat = { model: 'model', source: { kind: 'subscription' as const, connectionId } }
  for (const choice of [key, seat]) {
    assert.deepEqual(threadModelChoice.parse(choice), choice)
    const pick = threadModelChoice.parse({ ...choice, effort: 'high' })
    assert.equal(pick.effort, 'high')
    assert.equal(threadModelKey(pick), threadModelKey(choice), 'profile credential identity is independent of effort')
    for (const extra of [{ effort: 'auto' }, { agentId: randomUUID() }, { harness: 'codex' }, { policy: {} }])
      assert.equal(threadModelChoice.safeParse({ ...choice, ...extra }).success, false)
  }
  assert.notEqual(threadModelKey(key), threadModelKey(seat))
  assert.equal(threadModelChoice.safeParse({ ...key, source: { ...key.source, connectionId } }).success, false)
})
