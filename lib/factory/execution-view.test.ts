import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { FactoryTask } from './store'
import { readFactoryExecutionView } from './execution-view'

const task: FactoryTask = {
  id: randomUUID(), userId: 'owner', botId: null, issueId: randomUUID(), sourceEventId: randomUUID(),
  route: { issueId: 'x' } as never, stage: 'execute', status: 'running', revision: 3, attemptId: randomUUID(), candidateId: null, reason: 'test', scopeVersion: null,
}

const runId = randomUUID(), attemptId = randomUUID(), deviceId = randomUUID(), agentId = randomUUID()

const baseRow = {
  id: attemptId, stage: 'execute', status: 'running', position: 1,
  createdAt: new Date('2026-11-21T00:00:00Z'), finishedAt: null,
  candidateId: null, boundRunId: runId, recordedRoute: null, evidence: [],
  threadId: null,
  runId, runStatus: 'running', runCreatedAt: new Date('2026-11-21T00:01:00Z'), startedAt: new Date('2026-11-21T00:02:00Z'), runFinishedAt: null,
  agentId, agentName: 'Codex agent', harness: 'codex', model: 'gpt-5.6',
  deviceId, deviceName: 'Build server', deviceKind: 'local',
  candidateSha: null, hasMachine: false, computeSeconds: null,
}

function attemptFixture(rows: unknown[]) {
  const calls: string[] = []
  const tx = {
    async query(text: string) {
      if (text.startsWith('BEGIN') || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] }
      calls.push(text)
      if (text.includes('FROM factory_attempts a')) return { rows }
      throw new Error(`unexpected query: ${text.slice(0, 80)}`)
    },
    release() {},
  }
  const pool = { connect: async () => tx } as unknown as Pool
  const store = { readTask: async () => task }
  return { read: () => readFactoryExecutionView(pool, store, task.userId, task.id), calls }
}

test('#3087 envelope: task + attempt + run + route + cost assemble into one shape', async () => {
  const recorded = { version: 1, routeId: 'device.codex', place: 'device', executor: 'local_daemon', harness: 'codex', provider: null }
  const row = { ...baseRow, recordedRoute: recorded, candidateSha: 'a'.repeat(40), hasMachine: true, computeSeconds: '120',
    evidence: [{ artifact: 'artifact-1', kind: 'log' }, { artifact: 'artifact-2', kind: 'report' }] }
  const threadId = randomUUID()
  const { read, calls } = attemptFixture([{ ...row, threadId, pullUrl: 'https://github.com/o/r/pull/7' }])
  const view = await read()
  assert.equal(calls.length, 1)
  assert.equal(view.version, 1)
  assert.equal(view.task.id, task.id)
  assert.equal(view.task.stage, 'execute')
  assert.equal(view.executions.length, 1)
  const execution = view.executions[0]
  assert.equal(execution.attemptId, attemptId)
  assert.equal(execution.runId, runId)
  assert.equal(execution.threadId, threadId)
  assert.deepEqual(execution.route, recorded)
  assert.equal(execution.executor, 'local_daemon')
  assert.equal(execution.place, 'device')
  assert.equal(execution.harness, 'codex')
  assert.equal(execution.model, 'gpt-5.6')
  assert.equal(execution.sourceSha, 'a'.repeat(40))
  assert.deepEqual(execution.artifacts, [
    { ref: 'artifact-1', kind: 'log' }, { ref: 'artifact-2', kind: 'report' },
    { ref: 'https://github.com/o/r/pull/7', kind: 'pull_request' },
  ])
  assert.deepEqual(execution.cost, { source: 'thread_machines', computeSeconds: 120 })
  assert.equal(execution.timers.runStartedAt, '2026-11-21T00:02:00.000Z')
})

test('a known device and harness do not imply an execution route without a receipt', async () => {
  const { read } = attemptFixture([{ ...baseRow, deviceKind: 'cloud', harness: 'claude_code', hasMachine: true, computeSeconds: 5 }])
  const [execution] = (await read()).executions
  assert.equal(execution.route, null)
  assert.equal(execution.harness, null)
  assert.equal(execution.executor, null)
})

test('an invalid route receipt leaves the executor and harness unavailable', async () => {
  const { read } = attemptFixture([{ ...baseRow, recordedRoute: { harness: 'codex' } }])
  const [execution] = (await read()).executions
  assert.equal(execution.route, null)
  assert.equal(execution.executor, null)
  assert.equal(execution.place, null)
  assert.equal(execution.harness, null)
})

test('a retired provider receipt cannot turn into a native execution', async () => {
  const recordedRoute = { version: 1, routeId: 'cloud.eve_factory', place: 'cloud', executor: 'eve_factory', harness: null, provider: 'fixture' }
  const { read } = attemptFixture([{ ...baseRow, deviceKind: 'cloud', recordedRoute }])
  const [execution] = (await read()).executions
  assert.equal(execution.route, null)
  assert.equal(execution.executor, null)
  assert.equal(execution.provider, null)
  assert.equal(execution.harness, null)
})

test('an unbound or other-owner run is hidden and cost is marked unavailable', async () => {
  const { read } = attemptFixture([
    { ...baseRow, runId: null, pullUrl: 'https://github.com/o/r/pull/8' },                       // bound run failed the owner join
    { ...baseRow, id: randomUUID(), position: 2, boundRunId: null, runId: null, hasMachine: false },
  ])
  const view = await read()
  assert.equal(view.executions[0].runId, null)
  assert.equal(view.executions[0].runUnavailable, true)
  assert.deepEqual(view.executions[0].artifacts, [])
  assert.equal(view.executions[0].device, null)
  assert.equal(view.executions[0].agent, null)
  assert.equal(view.executions[1].runId, null)
  assert.equal(view.executions[1].runUnavailable, false)
  assert.equal(view.executions[1].threadId, null)
  assert.deepEqual(view.executions[1].cost, { source: 'unavailable', computeSeconds: null })
})

test('a run without an assigned thread keeps its execution ID without guessing a root', async () => {
  const { read } = attemptFixture([baseRow])
  const [execution] = (await read()).executions
  assert.equal(execution.threadId, null)
  assert.equal(execution.runId, runId)
})
