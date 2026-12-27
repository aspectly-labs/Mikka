import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
import { EventEmitter } from 'node:events'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { captureFixtureLiveEffects } from '../tests/support/live-runtime'
import { observeCommitEffects } from './db/commit-effects'

const scheduledAfter = captureFixtureLiveEffects()

let transaction = false
let locked = false
let rollbackFails = false
/** The task's latest run, as latestTaskRun reads it; null when the task has no thread. */
let latest: Record<string, unknown> | null = null
let chain: { threadId: string; rootRunId: string } | null
const messages: { runId: string; text: string }[] = []
const stops: string[] = []
const executed: unknown[][] = []
const releases: boolean[] = []
const writer = { async query(sql: string) {
  assert.match(sql, /^\s*UPDATE agent_runs\s/)
  return { command: 'UPDATE', rows: [], rowCount: 1 }
} } as unknown as PoolClient
observeCommitEffects(writer)
const dialect = new PgDialect()
// The application write autocommits independently of the task-lock checkout.
const database = { session: { client: writer }, async execute(statement: SQL) {
  const query = dialect.sqlToQuery(statement)
  assert.match(query.sql, /threadReplacedBy/)
  executed.push(query.params)
  return writer.query(query.sql, query.params)
} }
const client = {
  async query(sql: string) {
    if (sql === 'BEGIN') transaction = true
    else if (sql.startsWith('SELECT pg_advisory_xact_lock')) {
      assert.ok(transaction, 'the transaction pins the pooled backend while work runs')
      locked = true
    } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      if (sql === 'ROLLBACK' && rollbackFails) throw new Error('connection lost')
      transaction = false
      locked = false
    } else throw new Error(`Unsupported by transaction pooling: ${sql}`)
    return { rows: [] }
  },
  release(discard: boolean) { releases.push(discard) },
}
let dispatchToTask: typeof import('./thread-dispatch').dispatchToTask
before(async () => {
  const applicationPool = { options: {}, end: async () => undefined }
  mock.module(new URL('./db/request-scope.ts', import.meta.url).href, { namedExports: { currentDatabasePool: () => applicationPool } })
  mock.module('pg', { namedExports: { Pool: class extends EventEmitter {
    connect() { return Promise.resolve(client) }
    end() { return Promise.resolve() }
  } } })
  mock.module(new URL('./agent-run-statuses.ts', import.meta.url).href, { namedExports: { UNFINISHED_RUN_STATUSES: ['queued', 'running'] } })
  mock.module(new URL('./db/index.ts', import.meta.url).href, { namedExports: { db: database, pool: { connect: async () => client, query: async () => ({ rows: latest ? [latest] : [] }) } } })
  mock.module(new URL('./threads/read.ts', import.meta.url).href, { namedExports: { readRunChain: async () => chain } })
  mock.module(new URL('./run-control.ts', import.meta.url).href, { namedExports: { sendOwnedRunMessage: async (_db: unknown, _user: string, message: { runId: string; text: string }) => { messages.push(message) } } })
  mock.module(new URL('./agent-runs.ts', import.meta.url).href, { namedExports: { requestRunStop: async (_user: string, runId: string) => { stops.push(runId) } } })
  ;({ dispatchToTask } = await import('./thread-dispatch'))
})
beforeEach(() => {
  chain = { threadId: 'persisted', rootRunId: 'root' }
  starts.length = 0
  transaction = false; locked = false; rollbackFails = false; releases.length = 0; latest = null; messages.length = 0; stops.length = 0; executed.length = 0; scheduledAfter.length = 0
})

test('an unavailable machine releases the task lock so the same task can be retried', async () => {
  assert.deepEqual(await dispatchToTask('owner', 'task', { start: async () => {
    assert.ok(transaction && locked)
    return { error: 'machineUnavailable' }
  } }), { error: 'machineUnavailable' })
  assert.equal(locked, false)
  assert.deepEqual(await dispatchToTask('owner', 'task', { start: async () => {
    assert.ok(transaction && locked)
    latest = { threadId: 'created' }
    return { runId: 'run' }
  } }), { runId: 'run', thread: 'new', threadId: 'created' })
  assert.equal(locked, false)
  assert.deepEqual(releases, [false, false])
})

test('a dispatch exception rolls back its lock and preserves the original failure', async () => {
  const failure = new Error('provider refused')
  await assert.rejects(dispatchToTask('owner', 'task', { start: async () => { throw failure } }), error => error === failure)
  assert.equal(locked, false)
  assert.deepEqual(releases, [false])
})

test('a failed rollback discards the connection without hiding the dispatch error', async () => {
  rollbackFails = true
  const failure = new Error('provider refused')
  await assert.rejects(dispatchToTask('owner', 'task', { start: async () => { throw failure } }), error => error === failure)
  assert.deepEqual(releases, [true])
})

// Ordinary follow-ups use the primary thread.
const run = (status: string) => ({ id: 'run-1', threadId: 'persisted', status, stopRequestedAt: null, agentId: 'agent', deviceRepoId: null, botId: null, stopReason: null, error: null, summary: 'Added the README', lastReply: null, remoteUrl: 'https://github.com/alexj11324/Mikka_test', harness: 'claude_code', readOnly: false, cloudWorkspaceId: null, cloudBotId: null })
const starts: unknown[] = []
const start = async (previous: unknown) => { starts.push(previous); latest = { threadId: 'new-thread' }; return { runId: 'run-2' } }

test('a missing binding never turns a Run ID into a thread or starts a second dispatch', async () => {
  const creation = { eventId: 'event', workspaceId: 'workspace', botId: 'bot' }
  latest = run('done')
  assert.deepEqual(await dispatchToTask('owner', 'task', { creation, start }), { thread: 'existing', runId: 'run-1', threadId: 'persisted' })
  latest = { ...run('running'), threadId: null }
  await assert.rejects(dispatchToTask('owner', 'task', { creation, start }), { code: 'runNotFound' })
  await assert.rejects(dispatchToTask('owner', 'task', { note: 'follow up', start }), { code: 'threadCannotContinue' })
  latest = { ...run('done'), threadId: null }
  await assert.rejects(dispatchToTask('owner', 'task', { start }), { code: 'threadCannotContinue' })
  assert.deepEqual([messages, starts], [[], []])
  latest = null
  await assert.rejects(dispatchToTask('owner', 'task', { start: async () => ({ runId: 'missing' }) }), { code: 'runNotFound' })
})

test('a missing or mismatched root aborts replacement before stopping or starting work', async () => {
  latest = run('running')
  for (chain of [null, { threadId: 'other', rootRunId: 'elsewhere' }]) {
    await assert.rejects(dispatchToTask('owner', 'task', { newThread: true, explicit: async () => true, start }), { code: 'threadCannotContinue' })
  }
  assert.deepEqual([stops, starts, executed], [[], [], []])
})

test('an unbound replacement cannot mark the previous thread as replaced', async () => {
  latest = run('done')
  await assert.rejects(dispatchToTask('owner', 'task', { newThread: true, explicit: async () => true,
    start: async () => { latest = null; return { runId: 'missing' } },
  }), { code: 'runNotFound' })
  assert.deepEqual(executed, [])
})

test('a follow-up on a working thread goes to it as a message; no new thread starts', async () => {
  latest = run('running')
  const result = await dispatchToTask('owner', 'task', { note: '再加一节安装说明', start })
  assert.deepEqual(result, { thread: 'message', runId: 'run-1', threadId: 'persisted', status: 'messageSent' })
  assert.deepEqual(messages, [{ runId: 'run-1', text: '再加一节安装说明' }])
  assert.deepEqual(starts, [], 'nothing queued')
})

test('a follow-up on an ended thread runs the same thread again', async () => {
  latest = run('done')
  const result = await dispatchToTask('owner', 'task', { note: '再加一节安装说明', start })
  assert.ok('thread' in result)
  assert.equal(result.thread, 'continued')
  assert.deepEqual([(result as { continuesRunId: string }).continuesRunId, (result as { threadId: string }).threadId], ['run-1', 'persisted'])
  assert.equal((starts[0] as { id: string }).id, 'run-1', 'started as the next run of that thread')
  assert.deepEqual(executed, [], 'a dispatch must not relink an admitted or replayed run')
  assert.equal(scheduledAfter.length, 0, 'dispatch must not repeat the admission notification')
})

test('asking for a new thread is honoured only when the person said so; otherwise the thread is kept', async () => {
  latest = run('running')
  const kept = await dispatchToTask('owner', 'task', { note: '再加一节安装说明', newThread: true, explicit: async () => false, start })
  assert.ok('thread' in kept)
  assert.equal(kept.thread, 'message', 'the model asked, the person did not')
  assert.deepEqual(stops, [])
  const fresh = await dispatchToTask('owner', 'task', { note: '另开一个线程重新做', newThread: true, explicit: async () => true, start })
  assert.deepEqual(fresh, { runId: 'run-2', thread: 'new', threadId: 'new-thread', replacedThreadId: 'persisted' })
  assert.deepEqual(stops, ['run-1'], 'the old thread stops: one thread works on a task at a time')
  assert.deepEqual(executed, [['run-2', 'root', 'owner']])
  assert.ok(scheduledAfter.length > 0, 'the autocommitted replacement registers live response work')
})

test('an explicit replacement finishes the old stop even when an epoch already set the stop flag', async () => {
  latest = { ...run('queued'), stopRequestedAt: new Date() }
  const result = await dispatchToTask('owner', 'task', { newThread: true, explicit: async () => true, start })
  assert.deepEqual(result, { runId: 'run-2', thread: 'new', threadId: 'new-thread', replacedThreadId: 'persisted' })
  assert.deepEqual(stops, ['run-1'])
  assert.ok(scheduledAfter.length > 0, 'the autocommitted replacement registers live response work')
})

test('primary task thread predicate excludes fork and side sibling threads while taskThreadRunPredicate keeps forks for budget labels (#4073)', async () => {
  const { currentTaskThreadRunSql, primaryTaskThreadRunPredicate, taskThreadRunPredicate } = await import('./task-thread-run')
  assert.doesNotMatch(taskThreadRunPredicate('r'), /threadRelation" IS DISTINCT FROM 'fork'/)
  assert.match(primaryTaskThreadRunPredicate('r'), /threadRelation" IS DISTINCT FROM 'fork'/)
  assert.match(currentTaskThreadRunSql, /threadRelation" IS DISTINCT FROM 'side'/)
  assert.match(currentTaskThreadRunSql, /threadRelation" IS DISTINCT FROM 'fork'/)
})

test('a follow-up refresh keeps the checkout pinned without an Environment, including a null branch', async () => {
  const { continuationCheckout } = await import('./project-resources/continuation-environment')
  const target = { baseBranch: 'main', sourceBranch: 'candidate-sha', sourceExecution: { baseBranch: 'release', environment: null } }
  assert.deepEqual(continuationCheckout(target, true), {
    environmentId: null, preserveChosen: false, frozenCheckout: true, baseBranch: 'release',
  })
  assert.equal(continuationCheckout({ ...target, sourceExecution: { baseBranch: null, environment: null } }, true).baseBranch, null)
  assert.equal(continuationCheckout({ ...target, sourceExecution: null }, false).baseBranch, 'candidate-sha')
  assert.equal(continuationCheckout({ ...target, sourceExecution: null }, true).baseBranch, 'main')
})

test('continuations refresh only the revision of the original Environment (#4073)', async () => {
  const { resolveContinuationEnvironment, continuationCheckout } = await import('./project-resources/continuation-environment')
  const environment = { id: 'env-a' }
  const source = { environment, baseBranch: 'feature' }
  const target = { baseBranch: 'main', sourceBranch: null }
  assert.deepEqual(continuationCheckout({ ...target, sourceExecution: source }, true),
    { environmentId: 'env-a', preserveChosen: false, frozenCheckout: false, baseBranch: 'main' })
  assert.deepEqual(continuationCheckout({ ...target, sourceExecution: { ...source, environment: { ...environment, chosen: true } } }, true),
    { environmentId: 'env-a', preserveChosen: true, frozenCheckout: false, baseBranch: 'feature' })
  assert.deepEqual(resolveContinuationEnvironment(source), { pinnedEnvironmentId: 'env-a', retainSourceSnapshot: true })
  assert.deepEqual(resolveContinuationEnvironment({ environment: null }, true), { pinnedEnvironmentId: null, retainSourceSnapshot: true })
  assert.deepEqual(resolveContinuationEnvironment(null), { pinnedEnvironmentId: undefined, retainSourceSnapshot: true })
  assert.deepEqual(resolveContinuationEnvironment(null, true), { pinnedEnvironmentId: undefined, retainSourceSnapshot: false })
})
