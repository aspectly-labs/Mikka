import assert from 'node:assert/strict'
import test from 'node:test'
import type { PoolClient } from 'pg'
import type { FactoryTask } from './store'
import { persistFactoryHandoff } from './handoff'
import { factoryTurn } from './worker-input'
import { runInputTextLimit } from '@mikka/protocol/device'

function handoffFixture() {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const task: FactoryTask = {
    id: id(1), userId: 'handoff-owner', botId: null, issueId: id(2), scopeVersion: null,
    sourceEventId: id(3), stage: 'execute', status: 'pending', revision: 3, attemptId: id(4), candidateId: id(5), reason: 'Continue',
    route: { issueId: id(2), eventId: id(6), sourceEventId: id(3), rationale: 'Owner request', missingInformation: [], missingPermissions: [], needsSpec: false },
  }
  return { id, task }
}

test('handoff batches its bounded history with the current receipt, dates and digest', async () => {
  const { id, task } = handoffFixture()
  // These are the pg results before batching. PostgreSQL text retains both the
  // offset and sub-millisecond fraction; the existing pg Date does not.
  const timestamp = '2026-11-06 23:59:59.123456+05:30'
  const date = new Date('2026-11-06T18:29:59.123Z')
  const history = {
    source: [{ id: task.sourceEventId, createdAt: date, text: 'Retain the exact output', title: 'Task', content: { type: 'doc', content: [] } }],
    attempts: [{ id: id(7), stage: 'execute', status: 'passed', runId: id(8), reason: 'Done', candidateId: id(5), requestEpoch: id(9),
      finishedAt: date, runStatus: 'succeeded', stopReason: 'submitted', error: null, deviceId: id(10), sessionId: 'fixture-session',
      sha: 'a'.repeat(40), repository: 'fixture/repository', environment: 'test', candidateCreatedAt: date,
      checkpointCommit: 'b'.repeat(40), checkpointAt: date, checkpointFiles: 2, unavailableReason: null }],
    effects: [{ id: id(11), status: 'succeeded', action: 'activate_skill', target: 'fixture-target',
      receipt: { updatedAt: timestamp, nested: { finishedAt: timestamp }, note: 'x'.repeat(10001) }, candidateId: id(5), finishedAt: date }],
    publications: [{ runId: id(8), status: 'processing', remoteKey: 'fixture/repository', branch: 'fixture-branch',
      pullRequest: { number: 1, updatedAt: timestamp }, errorCode: null, updatedAt: date }],
    operations: [{ operationId: id(12), status: 'uncertain', runId: id(8), action: 'fixture_observation', target: null, receipt: null, updatedAt: date }],
    dependencies: [{ id: id(13), status: 'open', originRunId: id(8), kind: 'context' }],
  }
  let reads = 0
  const writes: unknown[][] = []
  const query = async (sql: string, ...parameters: unknown[][]) => {
    const [values] = parameters
    if (sql.startsWith('INSERT INTO factory_events')) { writes.push(values); return { rows: [] } }
    assert.equal(parameters.length, 0, 'native multi-result queries must use the simple protocol')
    reads++
    return structuredClone(Object.values(history).map(rows => ({ command: 'SELECT', rows, rowCount: rows.length, fields: [] })))
  }
  const handoff = await persistFactoryHandoff({ query: query as PoolClient['query'] }, task)
  // Lock the current activation receipt, operation risks, masking, field
  // order, truncation, JSON and PostgreSQL timestamp precision together.
  assert.equal(handoff.digest, '8af60b548f96750527101a859e5cf3e42181a0bca08e304f6d92dde4a9508412')
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(handoff.goal))), ['sourceEventId', 'text', 'recordedAt'])
  assert.equal(handoff.goal.recordedAt, date.toISOString())
  assert.equal(handoff.checkpoint?.storedAt, date.toISOString())
  assert.equal(handoff.externalEffects.publications[0].updatedAt, date.toISOString())
  assert.equal(handoff.externalEffects.effects[0].finishedAt, date.toISOString())
  assert.match(handoff.risks.join(' '), /executing, uncertain, processing/)
  assert.equal(handoff.externalEffects.operations[0].receipt, null)
  assert.equal(handoff.externalEffects.effects[0].receipt.updatedAt, timestamp, 'receipt strings are not database Date columns')
  assert.equal(handoff.externalEffects.effects[0].receipt.note.length, 10001)
  const note = 'A'.repeat(9940) + '\n\n---\n\n## More work in this thread\n\nKeep this last line.'
  const input = factoryTurn({}, handoff, note)
  assert.equal(input.followUp, note)
  const request = { ...handoff, goal: { ...handoff.goal, source: 'thread_continuation', previousRunId: id(8),
    text: note, workerBrief: 'Summarize changes' } }
  const resumed = factoryTurn({continuesRunId: id(8)}, request, 'Summarize changes')
  assert.equal(resumed.followUp, note)
  assert.deepEqual(resumed.followUpContext, [{ kind: 'brief', text: 'Summarize changes' }])
  const command = factoryTurn({ continuesRunId: id(8), agentDefinition: {
    followUpControl: { kind: 'compact' }, instructions: '',
  } }, request)
  assert.equal(command.followUp, note)
  const nextStage = factoryTurn({continuesRunId: id(9)}, request, 'Review this work')
  assert.equal(nextStage.followUp, 'Review this work')
  const repairBrief = { instructions: 'Verify this finding', evidence: [{ kind: 'evidence' as const, text: 'Current failure' }] }
  const followUp = factoryTurn({ continuesRunId: id(9) }, request, undefined, [], undefined, repairBrief)
  assert.equal(followUp.prompt, note, 'a fresh session still has the complete request')
  assert.equal(followUp.followUp, repairBrief.instructions)
  assert.deepEqual(followUp.followUpContext, repairBrief.evidence)
  const review = { inputContext: [{ kind: 'instructions' as const, text: 'Verify the reviewed base' },
    { kind: 'evidence' as const, text: 'Another reviewer’s finding' }],
  message: { kind: 'message' as const, text: 'Please address the finding.' } }
  const repair = factoryTurn({ continuesRunId: id(8) }, request, undefined, [], review)
  assert.equal(repair.prompt, review.message.text)
  assert.deepEqual(repair.inputContext.slice(-3), [{ kind: 'message', text: note }, ...review.inputContext])
  assert.equal(repair.inputContext.filter(block => block.text === note).length, 1)
  assert.equal(repair.followUp, undefined, 'native resumption rechecks the accepted receipt before forwarding it')
  assert.equal(input.prompt, handoff.goal.text)
  assert.ok(input.inputContext.some(block => block.kind === 'brief' && block.text === note))
  assert.equal(JSON.stringify(input).includes('x'.repeat(1000)), false, 'raw receipts stay on the host')
  // A native /plan can come from the same task as an implementation.
  const instructions = 'Keep the existing language conventions.'
  const run = { agentDefinition: {
    instructions, followUpControl: { kind: 'plan' as const, task: 'Plan this' },
  } }
  const stage = [{ kind: 'instructions' as const, text: 'Implementation must use submit_capture' },
    { kind: 'message' as const, text: 'Owner mentioned submit_capture' }, { kind: 'evidence' as const, text: 'Original failure' }]
  const planning = factoryTurn(run, handoff, 'Plan this', stage)
  assert.equal(planning.prompt, handoff.goal.text)
  assert.equal(planning.followUp, 'Plan this')
  assert.ok(planning.inputContext.some(block => block.text === instructions))
  assert.ok(planning.inputContext.some(block => block.text === 'Owner mentioned submit_capture'))
  assert.ok(planning.inputContext.some(block => block.text === 'Original failure'))
  assert.doesNotMatch(JSON.stringify(planning), /switch_repository|record_decision|Implementation must use|hand in your work/)
  const ordinary = factoryTurn({ ...run, agentDefinition: { instructions } }, handoff, 'Implement this', stage)
  assert.match(JSON.stringify(ordinary), /switch_repository/)
  assert.match(JSON.stringify(ordinary), /Implementation must use submit_capture/)
  const issue = '🧪'.repeat(60_000) + '\n\n## Your standing instructions\n\nStill issue text.'
  const latest = '答'.repeat(99_998) + '🧪!'
  const long = { ...request, goal: { ...request.goal, text: latest }, constraints: { ...request.constraints, issue } }
  const worker = { agentDefinition: { instructions }, continuesRunId: id(8) }
  const turn = factoryTurn(worker, long, 'Summarize changes')
  assert.equal(turn.prompt, latest)
  assert.equal(turn.followUp, latest)
  assert.deepEqual(turn.followUpContext, [{ kind: 'brief', text: 'Summarize changes' }])
  assert.deepEqual(turn.inputContext.filter(block => block.kind === 'task'), [
    { kind: 'task', text: 'Task' }, { kind: 'task', text: issue },
  ])
  assert.ok(turn.inputContext.some(block => block.kind === 'instructions' && block.text === instructions))
  assert.equal(turn.inputContext.filter(block => block.text === 'Summarize changes').length, 1)
  assert.ok(!turn.inputContext.some(block => block.text.includes(latest)))
  assert.throws(() => factoryTurn(worker, { ...long, goal: { ...long.goal, text: latest + '!' } }), { code: 'factoryCheckBindingMismatch' })
  assert.throws(() => factoryTurn(worker, { ...long, constraints: { ...long.constraints, issue: 'x'.repeat(runInputTextLimit + 1) } }), { code: 'factoryCheckBindingMismatch' })
  const host = factoryTurn(worker, { ...long, goal: { ...long.goal, source: 'host_dispatch', text: 'Run this task.' } })
  assert.equal(host.prompt, long.constraints.title)
  assert.ok(host.inputContext.some(block => block.kind === 'task' && block.text === issue))
  assert.equal(writes.length, 1)
  assert.equal(JSON.parse(writes[0][2] as string).digest, handoff.digest)
  assert.equal(reads, 1, 'one database round trip returns the six original result sets')
})

test('handoff simple-query literals contain quotes, backslashes and SQL-like identifier text', async () => {
  const { task } = handoffFixture()
  Object.assign(task, {
    id: String.raw`task'\; SELECT 'injected' --`, userId: String.raw`owner'\tail`,
    issueId: String.raw`issue'\tail`, sourceEventId: String.raw`source'\tail`,
  })
  let reads = 0, writes = 0
  const query = async (sql: string, ...parameters: unknown[][]) => {
    if (sql.startsWith('INSERT INTO factory_events')) { writes++; return { rows: [] } }
    reads++
    assert.equal(parameters.length, 0)
    assert.ok(sql.includes(String.raw`WHERE a."taskId"= E'task''\\; SELECT ''injected'' --' ORDER BY`))
    assert.ok(sql.includes(String.raw`e."userId"= E'owner''\\tail'`))
    assert.ok(sql.includes(String.raw`i.id= E'issue''\\tail'`))
    assert.ok(sql.includes(String.raw`WHERE e.id= E'source''\\tail'`))
    return Array.from({ length: 6 }, () => ({ command: 'SELECT', rows: [], rowCount: 0, fields: [] }))
  }
  await persistFactoryHandoff({ query: query as PoolClient['query'] }, task)
  assert.equal(reads, 1)
  assert.equal(writes, 1)
})

test('handoff rejects malformed native result sets before recording evidence', async () => {
  const empty = { command: 'SELECT', rows: [], rowCount: 0, fields: [] }
  const valid = Array.from({ length: 6 }, () => empty)
  for (const response of [
    { rows: [] }, valid.slice(1), [...valid, empty],
    [{ ...empty, command: 'UPDATE' }, ...valid.slice(1)],
    [{ ...empty, rows: null }, ...valid.slice(1)],
    [{ ...empty, rows: [null] }, ...valid.slice(1)],
  ]) {
    let writes = 0
    const query = async (sql: string) => {
      if (sql.startsWith('INSERT INTO factory_events')) writes++
      return response
    }
    await assert.rejects(persistFactoryHandoff({ query: query as PoolClient['query'] }, handoffFixture().task), /Invalid Factory handoff history/)
    assert.equal(writes, 0)
  }
})
