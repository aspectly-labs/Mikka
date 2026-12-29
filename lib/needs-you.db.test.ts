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
      thread_id uuid,kind text,status text,"pauseReason" text,"updatedAt" timestamptz,"botId" uuid,"deletedAt" timestamptz);
    CREATE TABLE threads (id uuid PRIMARY KEY,owner_id text,workspace_id uuid,issue_id uuid,bot_id uuid,kind text DEFAULT 'work',archived_at timestamptz);
    CREATE TABLE bots (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid,"archivedAt" timestamptz);
    CREATE TABLE factory_attempts (id uuid PRIMARY KEY, "taskId" uuid, "runId" uuid);
    CREATE TABLE factory_tasks (id uuid PRIMARY KEY,"userId" text,"issueId" uuid,"threadId" uuid,"workspaceId" uuid,"attemptId" uuid,stage text,status text,"botId" uuid)`)
  })
})
after(async () => { mock.restoreAll(); await scope.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end() })

const questions = new Map<string, { needsYou: { kind: string; since: string } }>()
const insertRun = (pool: { query: (s: string, v?: unknown[]) => Promise<unknown> }, row: {
  id: string; userId?: string; issueId?: string | null; workspaceId?: string | null
  threadId?: string | null; kind?: string; status?: string; pauseReason?: string | null
}) => pool.query(
  `INSERT INTO agent_runs(id,"userId","issueId","workspaceId",thread_id,kind,status,"pauseReason","updatedAt")
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,now())`,
  [row.id, row.userId ?? 'owner', row.issueId ?? null, row.workspaceId ?? null,
   row.threadId ?? null, row.kind ?? 'task', row.status ?? 'paused', row.pauseReason ?? 'quota_exhausted'])

test('quota links name only persisted work, never run IDs or group state', () => run(async () => {
  const { pool } = await import('./db')
  const { listNeedsYou } = await import('./needs-you')
  const issueId = randomUUID(), workspaceId = randomUUID(), threadId = randomUUID()
  await pool.query('INSERT INTO threads(id,owner_id,workspace_id,issue_id) VALUES ($1,$2,$3,$4)', [threadId, 'owner', workspaceId, issueId])
  await insertRun(pool, { id: randomUUID(), issueId, workspaceId, threadId })
  await insertRun(pool, { id: randomUUID(), issueId, workspaceId })
  await insertRun(pool, { id: randomUUID(), issueId, workspaceId, threadId: randomUUID(), kind: 'group_chat' })
  const items = await listNeedsYou({ id: 'owner' })
  assert.equal(items.length, 1)
  assert.equal(items[0].threadId, threadId)
  assert.equal(items[0].detail, 'quota_exhausted')
}))

test('questions use the current attempt and share a single quota card across retries', () => run(async () => {
  const { pool } = await import('./db')
  const { listNeedsYou } = await import('./needs-you')
  const userId = 'question-owner'
  const issueId = randomUUID(), workspaceId = randomUUID(), threadId = randomUUID(), directThreadId = randomUUID()
  const root = randomUUID(), retry = randomUUID(), foreign = randomUUID()
  await pool.query('INSERT INTO threads(id,owner_id,workspace_id,issue_id) VALUES ($1,$2,$3,$4),($5,$2,$3,NULL)', [threadId, userId, workspaceId, issueId, directThreadId])
  await insertRun(pool, { id: root, userId, issueId, workspaceId, threadId })
  await insertRun(pool, { id: retry, userId, issueId, workspaceId, threadId })
  await insertRun(pool, { id: foreign, userId: 'foreign', issueId, workspaceId, threadId: randomUUID() })
  const since = new Date().toISOString()
  for (const runId of [retry, null, foreign]) {
    const task = randomUUID(), attempt = randomUUID()
    await pool.query(`INSERT INTO factory_tasks VALUES ($1,$2,$3,NULL,$4,$5,'clarify','waiting')`, [task, userId, issueId, workspaceId, attempt])
    await pool.query('INSERT INTO factory_attempts VALUES ($1,$2,$3)', [attempt, task, runId])
    questions.set(task, { needsYou: { kind: 'question', since } })
  }
  const threadTask = randomUUID(), threadAttempt = randomUUID()
  await pool.query(`INSERT INTO factory_tasks VALUES ($1,$2,NULL,$3,$4,$5,'clarify','waiting')`, [threadTask, userId, directThreadId, workspaceId, threadAttempt])
  await pool.query('INSERT INTO factory_attempts VALUES ($1,$2,NULL)', [threadAttempt, threadTask])
  questions.set(threadTask, { needsYou: { kind: 'question', since } })
  for (const fault of ['archived', 'owner', 'workspace', 'bot', 'kind', 'issue']) {
    const invalid = randomUUID(), task = randomUUID()
    await pool.query(`INSERT INTO threads VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [invalid, fault === 'owner' ? 'another' : userId, fault === 'workspace' ? randomUUID() : workspaceId,
        fault === 'issue' ? issueId : null, fault === 'bot' ? randomUUID() : null,
        fault === 'kind' ? 'group' : 'work', fault === 'archived' ? new Date() : null])
    await pool.query(`INSERT INTO factory_tasks VALUES ($1,$2,NULL,$3,$4,NULL,'clarify','waiting')`, [task, userId, invalid, workspaceId])
    questions.set(task, { needsYou: { kind: 'question', since } })
  }
  const items = await listNeedsYou({ id: userId })
  assert.deepEqual(items.filter(item => item.kind === 'limit').map(item => item.threadId), [threadId])
  const prompts = items.filter(item => item.kind === 'question')
  assert.deepEqual(prompts.map(item => item.threadId).sort(), [directThreadId, threadId, null, null].sort())
  assert.deepEqual(prompts.filter(item => item.threadId === directThreadId).map(item => item.issueId), [null])
  assert.ok(prompts.filter(item => item.threadId !== directThreadId).every(item => item.issueId === issueId))
}))

test('quota items of other users and non-quota pauses are not listed', () => run(async () => {
  const { pool } = await import('./db')
  const { listNeedsYou } = await import('./needs-you')
  await insertRun(pool, { id: randomUUID(), threadId: randomUUID(), userId: 'someone-else' })
  await insertRun(pool, { id: randomUUID(), threadId: randomUUID(), userId: 'owner2', pauseReason: 'user_paused' })
  await insertRun(pool, { id: randomUUID(), threadId: randomUUID(), userId: 'owner2', status: 'running' })
  const items = await listNeedsYou({ id: 'owner2' })
  assert.equal(items.filter(i => i.kind === 'limit').length, 0)
}))
