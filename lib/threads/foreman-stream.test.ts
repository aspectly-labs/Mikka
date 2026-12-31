import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import {
  extractValidForemanCards,
  projectForemanStreamChunks,
  projectSettledForemanCards,
  reduceForemanStream,
} from './foreman-stream'
import { foremanResult } from '../eve/foreman/session'

test('reduceForemanStream accumulates incremental deltas, tool progress, and upserts valid data-card payloads', () => {
  const t1 = '2026-12-30T10:00:01.000Z'
  const t2 = '2026-12-30T10:00:02.000Z'
  const s1 = reduceForemanStream(undefined, [
    { type: 'reasoning-delta', delta: 'Inspecting ' },
    { type: 'tool-start', toolCallId: 'tool-1', toolName: 'render_ui', summary: 'Metrics' },
    { type: 'text-delta', delta: 'Hello ' },
    {
      type: 'data-card',
      card: { version: 1, id: ' card-1 ', kind: 'ui_spec', nodes: [{ id: 'm1', type: 'metric', label: 'Jobs', value: '1' }] },
    },
    { type: 'data-card', card: { version: 1, id: 'bad', kind: 'permission_approval', title: 'No' } },
  ], t1)
  assert.equal(s1.seq, 5)
  assert.equal(s1.reasoning, 'Inspecting ')
  assert.equal(s1.text, 'Hello ')
  assert.equal(s1.cards.length, 1)
  assert.equal(s1.cards[0].id, 'card-1')

  const s2 = reduceForemanStream(s1, [
    { type: 'reasoning-delta', delta: 'done.' },
    { type: 'reasoning-end' },
    { type: 'tool-finish', toolCallId: 'tool-1', status: 'completed', output: { ok: true } },
    { type: 'text-delta', delta: 'world!' },
    { type: 'text-end' },
    {
      type: 'data-card',
      card: { version: 1, id: 'card-1', kind: 'ui_spec', nodes: [{ id: 'm1', type: 'metric', label: 'Jobs', value: '2' }] },
    },
  ], t2)
  assert.equal(s2.reasoning, 'Inspecting done.')
  assert.equal(s2.reasoningDone, true)
  assert.equal(s2.text, 'Hello world!')
  assert.equal(s2.textDone, true)
  assert.equal(s2.tools[0].status, 'completed')
  assert.equal(s2.cards.length, 1, 'same card id must upsert, never duplicate')
  assert.equal(((s2.cards[0] as { nodes: Array<{ value: string }> }).nodes)[0].value, '2')
})

test('projectForemanStreamChunks produces strictly ordered chunks after turn.at and avoids duplication once settled', () => {
  const attemptId = randomUUID()
  const turnAt = '2026-12-30T10:00:00.000Z'
  const finishedAt = '2026-12-30T10:00:05.000Z'
  const card = {
    version: 1,
    id: 'summary-card',
    kind: 'ui_spec',
    title: 'Checks',
    nodes: [{ id: 'm1', type: 'metric', label: 'Passed', value: '12' }],
  }
  const activeState = reduceForemanStream(undefined, [
    { type: 'reasoning-delta', delta: 'Checking...' },
    { type: 'reasoning-end' },
    { type: 'data-card', card },
    { type: 'text-delta', delta: 'All 12 checks passed.' },
  ], '2026-12-30T10:00:01.000Z')

  // Active phase (outcome === null): live chunks appear strictly after turnAt
  const liveChunks = projectForemanStreamChunks(attemptId, turnAt, activeState)
  assert.ok(liveChunks.length >= 4)
  for (const item of liveChunks) {
    assert.ok(item.at.getTime() > Date.parse(turnAt), 'stream chunk must sort after person prompt')
  }
  assert.deepEqual(liveChunks.map(c => c.chunk.type), ['reasoning-delta', 'reasoning-end', 'data-card', 'text-delta'])

  // Settled phase (outcome === 'answer'): ephemeral stream cleared; only persisted data-card remains after finishedAt
  const settledChunks = projectSettledForemanCards(attemptId, finishedAt, [card, card])
  assert.equal(settledChunks.length, 1, 'duplicate card IDs deduplicated on settle')
  assert.equal(settledChunks[0].chunk.type, 'data-card')
  assert.ok(settledChunks[0].at.getTime() > Date.parse(finishedAt))
  assert.equal(settledChunks.some(c => c.chunk.type === 'text-delta' || c.chunk.type === 'reasoning-delta'), false)
})

test('foremanResult retains valid cards only on answer/question and strips cards on execution/research', () => {
  const validCard = {
    version: 1,
    id: 'c1',
    kind: 'clarify_choice',
    question: 'Choose target',
    options: [{ id: 'a', label: 'Staging' }, { id: 'b', label: 'Preview' }],
  }
  const invalidCard = { version: 1, id: 'c2', kind: 'permission_approval', title: 'Allow bash?' }

  const answer = foremanResult('completed', [{ kind: 'answer', text: 'Here are the options.', cards: [validCard, invalidCard] }])
  assert.equal(answer.kind, 'answer')
  assert.ok('cards' in answer && Array.isArray(answer.cards) && answer.cards.length === 1)
  assert.equal(answer.cards[0].id, 'c1')

  const exec = foremanResult('completed', [{ kind: 'execution', text: 'Implement fix', cards: [validCard] }])
  assert.deepEqual(exec, { kind: 'execution', text: 'Implement fix' })

  const extracted = extractValidForemanCards([validCard, invalidCard, validCard])
  assert.equal(extracted.length, 1)
  assert.equal(extracted[0].id, 'c1')
})
