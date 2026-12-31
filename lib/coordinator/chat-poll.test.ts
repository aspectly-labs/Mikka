import assert from 'node:assert/strict'
import test from 'node:test'
import { refreshChatMetadata, type UnchangedChat } from './chat-poll'

test('joined transcripts reauthorize held and new decorations separately, without mutating their shared result', async () => {
  const source = { kind: 'issue' as const, id: 'new', title: 'Shared task', number: null, identifier: null, status: 'todo', priority: 'normal' }
  const shared = Object.freeze({ sources: Object.freeze({ new: source }), artifacts: Object.freeze({}) })
  const requests: { sourceIds: string[]; artifactIds: string[] }[] = []
  const held = { sourceIds: ['old', 'new'], artifactIds: ['removed'] }
  const first = await refreshChatMetadata(shared, held, async ids => { requests.push(ids); return { sources: { new: source }, artifacts: {} } })
  // Same body object, but the second request starts after source access was revoked.
  const revoked = await refreshChatMetadata(shared, held, async ids => { requests.push(ids); return { sources: {}, artifacts: {} } })
  assert.deepEqual(requests, Array(2).fill({ sourceIds: ['new', 'old'], artifactIds: ['removed'] }))
  assert.notEqual(first, shared); assert.notEqual(revoked, shared)
  assert.deepEqual(first.sources, { new: source }); assert.deepEqual(revoked.sources, {})
  assert.deepEqual(shared.sources, { new: source }, 'a sibling authorization result cannot rewrite the shared body')
  const flow = { stage: 'completed' as const, stages: ['triage' as const, 'completed' as const], completion: 'answered' as const, workStatus: 'done' as const }
  const unchanged: UnchangedChat = { unchanged: true, expectedQuestionId: null, version: 'v1', cursor: 4, working: false, error: null, factoryFlow: flow, botId: 'b', enabled: true }
  const quiet = await refreshChatMetadata(unchanged, held, async () => ({ sources: {}, artifacts: {} }))
  assert.deepEqual(quiet.metadata, { sources: {}, artifacts: {} }, 'unchanged responses still clear revoked historical cards')
  assert.equal(quiet.expectedQuestionId, null)
  assert.deepEqual(quiet.factoryFlow, flow, 'unchanged responses retain factoryFlow across metadata refresh')
})
