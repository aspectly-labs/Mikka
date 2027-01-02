import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { formatBlueprintsError, readWorkspaceBlueprints } from './blueprint-http'
import { OPEN_FACTORY_SPEC_VERSION } from './blueprint-spec'

const scope = { ownerId: 'owner', workspaceId: randomUUID() }
const now = '2026-12-28T22:00:00.000Z'

function row(stage: string, status: string, outcome = 'pull_request') {
  return {
    id: randomUUID(), issueId: randomUUID(), threadId: randomUUID(), homeBotId: null, title: 'A task',
    stage, status, outcome, threadOnly: false, delegated: false, entrypoint: null, workerId: null,
    transitionIds: [] as string[], merged: false, mergeIssue: null, accepted: false, questionSince: null, turnKind: null, turnSince: null, updatedAt: now,
  }
}

test('Blueprint counts and recent work use the same public stage, status and human attention', async () => {
  const recentRows = [
    row('execute', 'running', 'answer'),
    row('execute', 'passed', 'answer'),
    row('clarify', 'waiting'),
    row('spec', 'passed'),
    row('spec', 'pending'),
    row('execute', 'running'),
    row('execute', 'waiting'),
    { ...row('execute', 'running'), questionSince: now },
    row('execute', 'passed', 'deliverable'),
    row('review', 'running'),
    row('review', 'failed'),
    row('review', 'blocked'),
    row('approval', 'pending'),
    { ...row('approval', 'pending'), merged: true },
    { ...row('approval', 'passed', 'deliverable'), accepted: true },
  ]
  const stageRows = recentRows.map(facts => ({ ...facts, cnt: 1 }))
  const pool = { query: async () => ({ rows: [{ stageRows, recentRows }] }) }
  const result = await readWorkspaceBlueprints(pool as never, scope)
  assert.equal(result.blueprint.specVersion, OPEN_FACTORY_SPEC_VERSION)
  assert.equal(result.blueprint.id, 'core')
  assert.match(result.blueprint.digest, /^[a-f0-9]{64}$/)
  assert.ok(result.blueprint.yaml.includes('id: core'))

  assert.deepEqual(result.stageCounts, {
    triage: { active: 0, waiting: 1, failed: 0, total: 1 },
    spec: { active: 0, waiting: 2, failed: 0, total: 2 },
    implement: { active: 2, waiting: 3, failed: 0, total: 6 },
    review: { active: 1, waiting: 0, failed: 2, total: 3 },
    handoff: { active: 0, waiting: 1, failed: 0, total: 3 },
  })
  assert.equal(result.needsYouCount, 4)
  assert.deepEqual(result.recentRuns.map(r => [r.stage, r.workStatus, r.workerId]), [
    ['implement', 'working', 'implementer'],
    ['implement', 'done', null],
    ['triage', 'needs_you', null],
    ['spec', 'needs_you', null],
    ['spec', 'waiting', null],
    ['implement', 'working', 'implementer'],
    ['implement', 'waiting', null],
    ['implement', 'needs_you', null],
    ['implement', 'waiting', null],
    ['review', 'working', 'reviewer'],
    ['review', 'blocked', null],
    ['review', 'blocked', null],
    ['handoff', 'needs_you', null],
    ['handoff', 'done', null],
    ['handoff', 'done', null],
  ])
})

test('Thread deliverables complete only at the direct thread entrypoint, and counts can exceed the recent page', async () => {
  const direct = { ...row('execute', 'passed', 'deliverable'), issueId: null, threadOnly: true, entrypoint: 'thread' }
  const unknown = { ...direct, id: randomUUID(), threadId: randomUUID(), entrypoint: null }
  const stageRows = [{ ...direct, cnt: 30 }, { ...unknown, cnt: 1 }]
  const pool = { query: async () => ({ rows: [{ stageRows, recentRows: [direct, unknown] }] }) }
  const result = await readWorkspaceBlueprints(pool as never, scope)
  assert.deepEqual(result.stageCounts.implement, { active: 0, waiting: 1, failed: 0, total: 31 })
  assert.equal(result.needsYouCount, 0)
  assert.deepEqual(result.recentRuns.map(r => [r.issueId, r.threadId, r.workStatus]), [
    [null, direct.threadId, 'done'], [null, unknown.threadId, 'waiting'],
  ])
})

test('Foreman answers end on handoff and dispatched answers end on implementation', async () => {
  const thread = { issueId: null, threadOnly: true }
  const recentRows = [
    { ...row('approval', 'passed', 'answer'), ...thread },
    { ...row('execute', 'passed', 'answer'), ...thread, delegated: true, entrypoint: 'thread' },
    { ...row('execute', 'waiting', 'deliverable'), ...thread, delegated: true, entrypoint: 'thread' },
  ]
  const stageRows = recentRows.map(facts => ({ ...facts, cnt: 1 }))
  const pool = { query: async () => ({ rows: [{ stageRows, recentRows }] }) }
  const result = await readWorkspaceBlueprints(pool as never, scope)
  assert.deepEqual(result.recentRuns.map(r => [r.stage, r.workStatus]), [
    ['handoff', 'done'], ['implement', 'done'], ['implement', 'needs_you'],
  ])
  assert.equal(result.stageCounts.implement.total, 2)
  assert.equal(result.stageCounts.handoff.total, 1)
  assert.equal(result.needsYouCount, 1)
})

test('Blueprint validation identifies invalid workspace and Bot filters and leaves DB corruption as a server error', async () => {
  const emptyPool = { query: async () => ({ rows: [{ stageRows: [], recentRows: [] }] }) }
  const ok = await readWorkspaceBlueprints(emptyPool as never, scope)
  assert.equal(ok.blueprint.id, 'core')
  assert.equal(ok.needsYouCount, 0)

  for (const invalid of [{ workspaceId: 'not-a-uuid' }, { botId: '' }, { botId: 'not-a-uuid' }]) {
    const error = await readWorkspaceBlueprints(emptyPool as never, { ...scope, ...invalid }).catch(e => e)
    const bad = formatBlueprintsError(error, 'req_test_bp_2')
    assert.equal(bad.status, 400)
    assert.equal(bad.headers.get('x-request-id'), 'req_test_bp_2')
    const { error: body } = await bad.json() as { error: { code: string; param: string; requestId: string } }
    assert.equal(body.code, 'VALIDATION_ERROR')
    assert.equal(body.param, Object.keys(invalid)[0])
    assert.equal(body.requestId, 'req_test_bp_2')
  }

  const corruptedPool = {
    query: async () => ({ rows: [{ stageRows: [{ stage: 'corrupted_stage' }], recentRows: [] }] }),
  }
  await assert.rejects(readWorkspaceBlueprints(corruptedPool as never, scope), error => {
    assert.throws(() => formatBlueprintsError(error, 'req_test_bp_db'), { name: 'ZodError' })
    return true
  })
})

test('Blueprint projection queries and returns review alongside spec and implement in workerAssignments', async () => {
  const botId = randomUUID()
  const reviewerId = randomUUID()
  let capturedSql = ''
  const pool = {
    query: async (sqlText: string) => {
      capturedSql = sqlText
      return {
        rows: [{
          stageRows: [],
          recentRows: [],
          workerAssignments: { spec: 'planner', implement: 'implementer', review: reviewerId },
        }],
      }
    },
  }
  const result = await readWorkspaceBlueprints(pool as never, { ...scope, botId })
  assert.match(capturedSql, /"defaultReviewerId"/)
  assert.deepEqual(result.workerAssignments, { spec: 'planner', implement: 'implementer', review: reviewerId })
})
