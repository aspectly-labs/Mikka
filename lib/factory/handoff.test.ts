import assert from 'node:assert/strict'
import test from 'node:test'
import type { PoolClient } from 'pg'
import type { FactoryTask } from './store'
import { persistFactoryHandoff } from './handoff'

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
  assert.equal(handoff.digest, '4a41434fc9a3cc28238da4fc930128c956e21ffdfc6a6faa42b05e3327647a93')
  assert.equal(handoff.goal.recordedAt, date.toISOString())
  assert.equal(handoff.checkpoint?.storedAt, date.toISOString())
  assert.equal(handoff.externalEffects.publications[0].updatedAt, date.toISOString())
  assert.equal(handoff.externalEffects.effects[0].finishedAt, date.toISOString())
  assert.match(handoff.risks.join(' '), /executing, uncertain, processing/)
  assert.equal(handoff.externalEffects.operations[0].receipt, null)
  assert.equal(handoff.externalEffects.effects[0].receipt.updatedAt, timestamp, 'receipt strings are not database Date columns')
  assert.equal(handoff.externalEffects.effects[0].receipt.note.length, 10000)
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
