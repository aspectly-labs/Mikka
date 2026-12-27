import assert from 'node:assert/strict'
import test from 'node:test'
import { computerLiveState } from './state-deadline'
import { computerStateSchema } from '@mikka/protocol/computer'

const workspaceId = '30000000-0000-4000-8000-000000000001'
test('computer deadlines choose the earliest observed expiry with a server-relative delay', () => {
  const now = Date.parse('2030-01-01T00:00:00.000Z')
  assert.deepEqual(computerLiveState(workspaceId, [new Date(now + 900_000), null, new Date(now + 300_000), new Date(now + 8_000)], now), {
    workspaceId, deadline: { at: '2030-01-01T00:00:08.000Z', afterMs: 8_000 },
  })
  assert.deepEqual(computerLiveState(workspaceId, [new Date(now + 8_000)], now + 7_000), {
    workspaceId, deadline: { at: '2030-01-01T00:00:08.000Z', afterMs: 1_000 },
  }, 'a fresh read of the same expiry only reports the remaining time')
  assert.deepEqual(computerLiveState(workspaceId, [], now), { workspaceId })
  assert.deepEqual(computerLiveState(workspaceId, [new Date(now - 1_000)], now), {
    workspaceId, deadline: { at: '2029-12-31T23:59:59.000Z', afterMs: 0 },
  }, 'an elapsed observation has one stable deadline key, not a new periodic timer')
})

test('wire parsing preserves deadline metadata and remains compatible with mock or older responses', () => {
  const legacy = { machine: 'sleeping', control: 'idle' }
  assert.deepEqual(computerStateSchema.parse(legacy), legacy)
  const live = computerLiveState(workspaceId, [new Date('2030-01-01T00:00:08.000Z')], Date.parse('2030-01-01T00:00:00.000Z'))
  assert.deepEqual(computerStateSchema.parse({ ...legacy, live }), { ...legacy, live })
  assert.equal(computerStateSchema.safeParse({ ...legacy, live: { workspaceId: 'not-a-workspace' } }).success, false)
})
