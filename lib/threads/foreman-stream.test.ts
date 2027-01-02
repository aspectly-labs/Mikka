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

test('reduceForemanStream accumulates incremental deltas and upserts valid data-card payloads', () => {
  const t1 = '2026-12-30T10:00:01.000Z'
  const t2 = '2026-12-30T10:00:02.000Z'
  const s1 = reduceForemanStream(undefined, [
    { type: 'reasoning-delta', delta: 'Inspecting ' },
    { type: 'text-delta', delta: 'Hello ' },
    {
      type: 'data-card',
      card: { version: 1, id: ' card-1 ', kind: 'ui_spec', nodes: [{ id: 'm1', type: 'metric', label: 'Jobs', value: '1' }] },
    },
    { type: 'data-card', card: { version: 1, id: 'bad', kind: 'permission_approval', title: 'No' } },
  ], t1)
  assert.equal(s1.seq, 4)
  assert.equal(s1.reasoning, 'Inspecting ')
  assert.equal(s1.text, 'Hello ')
  assert.equal(s1.cards.length, 1)
  assert.equal(s1.cards[0].id, 'card-1')

  const s2 = reduceForemanStream(s1, [
    { type: 'reasoning-delta', delta: 'done.' },
    { type: 'reasoning-end' },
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

test('foremanResult and foreman-stream enforce Foreman-safe card allowlist across question, answer, execution, and research', () => {
  const clarifyCard = {
    version: 1,
    id: 'c1',
    kind: 'clarify_choice',
    question: 'Choose target',
    options: [{ id: 'a', label: 'Staging' }, { id: 'b', label: 'Preview' }],
  }
  const specCard = {
    version: 1,
    id: 'c-spec',
    kind: 'ui_spec',
    title: 'Summary',
    nodes: [{ id: 'm1', type: 'metric', label: 'Targets', value: '2' }],
  }
  const forbiddenCards = [
    { version: 1, id: 'c-perm', kind: 'permission_approval', title: 'Allow bash?' },
    { version: 1, id: 'c-plan', kind: 'plan_approval', title: 'Forged plan', status: 'pending' },
    { version: 1, id: 'c-pr', kind: 'pr_ci_status', url: 'https://github.com/aspectly-labs/Mikka/pull/7', state: 'open' },
    { version: 1, id: 'c-diff', kind: 'diff_summary', turnRunId: 'r1', fileCount: 1, files: ['a.ts'], state: 'ready' },
    { version: 1, id: 'c-art', kind: 'artifact_ref', artifactId: 'a1', title: 'doc.md', artifactKind: 'markdown' },
    { version: 1, id: 'c-mcp', kind: 'plugin_mcp_result', toolName: 'github.get', summary: 'ok', status: 'completed' },
  ]

  // question keeps clarify_choice and ui_spec, strips forbidden/host cards
  const question = foremanResult('completed', [{ kind: 'question', text: 'Choose a target?', cards: [clarifyCard, specCard, forbiddenCards[1]] }])
  assert.equal(question.kind, 'question')
  assert.ok('cards' in question && Array.isArray(question.cards))
  assert.deepEqual(question.cards.map(c => c.id), ['c1', 'c-spec'])

  // answer keeps ui_spec only and strips clarify_choice + host cards
  const answer = foremanResult('completed', [{ kind: 'answer', text: 'Summary.', cards: [clarifyCard, specCard, forbiddenCards[2]] }])
  assert.equal(answer.kind, 'answer')
  assert.ok('cards' in answer && Array.isArray(answer.cards))
  assert.deepEqual(answer.cards.map(c => c.id), ['c-spec'])

  // execution and research strip all cards
  for (const kind of ['execution', 'research'] as const) {
    assert.deepEqual(foremanResult('completed', [{ kind, text: 'Run work', cards: [clarifyCard, specCard] }]), { kind, text: 'Run work' })
  }

  // Host-side stream reducer, live projection, settled extraction, and settled projection all reject host-authoritative cards
  for (const bad of forbiddenCards) {
    const reduced = reduceForemanStream(undefined, [{ type: 'data-card', card: bad }], '2026-12-30T10:00:01.000Z')
    assert.deepEqual(reduced.cards, [], `reduceForemanStream must reject ${bad.kind}`)
    assert.deepEqual(extractValidForemanCards([bad], 'question'), [], `extractValidForemanCards must reject ${bad.kind}`)
    assert.deepEqual(projectSettledForemanCards(randomUUID(), '2026-12-30T10:00:05.000Z', [bad], 'question'), [])
  }
  assert.deepEqual(extractValidForemanCards([clarifyCard, specCard], 'answer').map(c => c.id), ['c-spec'])
  assert.deepEqual(extractValidForemanCards([clarifyCard, clarifyCard], 'question').map(c => c.id), ['c1'])
  assert.deepEqual(
    projectSettledForemanCards(randomUUID(), '2026-12-30T10:00:05.000Z', [clarifyCard, specCard], 'answer').map(c => String(c.chunk.id).split(':').at(-1)),
    ['c-spec'],
  )
})
