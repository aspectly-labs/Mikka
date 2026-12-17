import assert from 'node:assert/strict'
import { after, before, mock, test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { createRequestDatabaseScope } from './db/request-scope'

const url = process.env.E2E_DATABASE_URL
if (!url || !['127.0.0.1', 'localhost'].includes(new URL(url).hostname) || !new URL(url).pathname.endsWith('_e2e')) throw new Error('An isolated loopback *_e2e database is required')
const schema = `needsyou_${randomUUID().replaceAll('-', '')}`
const admin = new Pool({ connectionString: url })
const target = new URL(url)
target.searchParams.set('options', `-c search_path=${schema}`)
const scope = createRequestDatabaseScope(target.toString())
const run = <T>(fn: () => T) => scope.run(fn)
before(async () => {
  mock.module('@/lib/tokens/scope', { namedExports: {
    namedOutsideToken: async () => false,
  } })
  mock.module('@/lib/factory/public-flow', { namedExports: {
    readFactoryFlowStates: async () => questions,
  } })
  await admin.query(`CREATE SCHEMA ${schema}`)
  await run(async () => {
    const { pool } = await import('./db')
    await pool.query(`CREATE TABLE agent_runs (id uuid PRIMARY KEY,"userId" text,"issueId" uuid,"workspaceId" uuid,
      thread_id uuid,
      "retryOf" uuid,"continuesRunId" uuid,"questionContinuation" jsonb,status text,"pauseReason" text,"updatedAt" timestamptz);
    CREATE TABLE factory_attempts (id uuid PRIMARY KEY, "taskId" uuid, "runId" uuid);
    CREATE TABLE factory_tasks (id uuid PRIMARY KEY,"userId" text,"issueId" uuid,"workspaceId" uuid,"attemptId" uuid,stage text,status text)`)
  })
})
after(async () => { mock.restoreAll(); await scope.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end() })

const questions = new Map<string, { needsYou: { kind: string; since: string } }>()
const insertRun = (pool: { query: (s: string, v?: unknown[]) => Promise<unknown> }, row: {
  id: string; userId?: string; issueId?: string | null; workspaceId?: string | null
  retryOf?: string | null; continuesRunId?: string | null; originRunId?: string | null
  status?: string; pauseReason?: string | null
}) => pool.query(
  `INSERT INTO agent_runs(id,"userId","issueId","workspaceId","retryOf","continuesRunId","questionContinuation",status,"pauseReason","updatedAt")
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`,
  [row.id, row.userId ?? 'owner', row.issueId ?? null, row.workspaceId ?? null,
   row.retryOf ?? null, row.continuesRunId ?? null,
   row.originRunId ? JSON.stringify({ originRunId: row.originRunId }) : null,
   row.status ?? 'paused', row.pauseReason ?? 'quota_exhausted'])

test('limit items name the chain root across retryOf, continuesRunId and question origins', () => run(async () => {
  const { pool } = await import('./db')
  const { listNeedsYou } = await import('./needs-you')
  const issue = randomUUID(), otherIssue = randomUUID(), ws = randomUUID()
  // A paused root run names itself.
  const root = randomUUID(), orphan = randomUUID()
  await insertRun(pool, { id: root, issueId: issue, workspaceId: ws })
  // Each parent edge gets its own chain — a paused descendant of a RUNNING
  // root, so a drop or a missed edge surfaces as a missing/own-id item.
  const retryBase = randomUUID(), continueBase = randomUUID(), originBase = randomUUID()
  const retried = randomUUID(), continued = randomUUID(), resumed = randomUUID()
  await insertRun(pool, { id: retryBase, issueId: issue, workspaceId: ws, status: 'running', pauseReason: null })
  await insertRun(pool, { id: continueBase, issueId: issue, workspaceId: ws, status: 'running', pauseReason: null })
  await insertRun(pool, { id: originBase, issueId: issue, workspaceId: ws, status: 'running', pauseReason: null })
  await insertRun(pool, { id: retried, issueId: issue, workspaceId: ws, retryOf: retryBase })
  await insertRun(pool, { id: continued, issueId: issue, workspaceId: ws, continuesRunId: continueBase })
  await insertRun(pool, { id: resumed, issueId: issue, workspaceId: ws, originRunId: originBase })
  // An origin pointing at another task is outside the fence: the run is its own root.
  await insertRun(pool, { id: orphan, issueId: issue, workspaceId: ws, originRunId: randomUUID() })
  // ...and a real cross-task parent exists but must not be followed. It stays
  // running (not quota-paused) so it does not list itself.
  const otherRoot = randomUUID(), moved = randomUUID()
  await insertRun(pool, { id: otherRoot, issueId: otherIssue, workspaceId: ws, status: 'running', pauseReason: null })
  await insertRun(pool, { id: moved, issueId: issue, workspaceId: ws, originRunId: otherRoot })
  const items = await listNeedsYou({ id: 'owner' })
  const limits = items.filter(i => i.kind === 'limit')
  const byThread = new Map(limits.map(i => [i.threadId, i]))
  assert.ok(byThread.has(root), 'paused root names itself')
  assert.equal(byThread.get(root)?.detail, 'quota_exhausted')
  for (const [child, base] of [[retried, retryBase], [continued, continueBase], [resumed, originBase]] as const) {
    assert.ok(byThread.has(base), 'parent edge collapses to the chain root')
    assert.ok(!byThread.has(child), 'paused descendant never self-lists')
  }
  assert.ok(byThread.has(orphan), 'dangling origin: the paused run is its own root')
  assert.ok(byThread.has(moved), 'cross-task origin is fenced: the paused run is its own root')
  assert.ok(!byThread.has(otherRoot), 'the other task\'s root is not claimed')
}))

test('questions use the current attempt and share a single quota card across retries', () => run(async () => {
  const { pool } = await import('./db')
  const { listNeedsYou } = await import('./needs-you')
  const userId = 'question-owner'
  const issueId = randomUUID(), workspaceId = randomUUID(), threadId = randomUUID()
  const root = randomUUID(), retry = randomUUID(), foreign = randomUUID()
  await insertRun(pool, { id: root, userId, issueId, workspaceId })
  await insertRun(pool, { id: retry, userId, issueId, workspaceId, retryOf: root })
  await insertRun(pool, { id: foreign, userId: 'foreign', issueId, workspaceId })
  await pool.query('UPDATE agent_runs SET thread_id=$1 WHERE id=$2', [threadId, root])
  const since = new Date().toISOString()
  for (const runId of [retry, null, foreign]) {
    const task = randomUUID(), attempt = randomUUID()
    await pool.query(`INSERT INTO factory_tasks VALUES ($1,$2,$3,$4,$5,'clarify','waiting')`, [task, userId, issueId, workspaceId, attempt])
    await pool.query('INSERT INTO factory_attempts VALUES ($1,$2,$3)', [attempt, task, runId])
    questions.set(task, { needsYou: { kind: 'question', since } })
  }
  const items = await listNeedsYou({ id: userId })
  assert.deepEqual(items.filter(item => item.kind === 'limit').map(item => item.threadId), [threadId])
  const prompts = items.filter(item => item.kind === 'question')
  assert.deepEqual(prompts.map(item => item.threadId).sort(), [threadId, null, null].sort())
  assert.ok(prompts.every(item => item.issueId === issueId))
}))

test('quota items of other users and non-quota pauses are not listed', () => run(async () => {
  const { pool } = await import('./db')
  const { listNeedsYou } = await import('./needs-you')
  await insertRun(pool, { id: randomUUID(), userId: 'someone-else' })
  await insertRun(pool, { id: randomUUID(), userId: 'owner2', pauseReason: 'user_paused' })
  await insertRun(pool, { id: randomUUID(), userId: 'owner2', status: 'running' })
  const items = await listNeedsYou({ id: 'owner2' })
  assert.equal(items.filter(i => i.kind === 'limit').length, 0)
}))
