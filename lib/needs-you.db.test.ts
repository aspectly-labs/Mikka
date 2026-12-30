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
let beforeFlowRead: (() => Promise<void>) | undefined
before(async () => {
  const { db, pool } = await import('./db')
  mock.module('@/lib/workspace-db', { namedExports: { workspaceDb: db, workspacePool: pool } })
  const flow = await import('./factory/public-flow')
  mock.module(new URL('./factory/public-flow.ts', import.meta.url).href, { namedExports: {
    ...flow,
    readFactoryFlowStates: async (...args: Parameters<typeof flow.readFactoryFlowStates>) => {
      await beforeFlowRead?.()
      return flow.readFactoryFlowStates(...args)
    },
  } })
  await admin.query(`CREATE SCHEMA ${schema}`)
  await run(async () => {
    for (const table of ['resource_access_policies', 'resource_access_grants', 'factory_candidates', 'factory_merges', 'devices',
      'factory_deliverable_acceptances', 'factory_questions', 'factory_thread_turns']) {
      await pool.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING DEFAULTS)`)
    }
    const acl = await admin.query<{ definition: string }>(`
      SELECT pg_get_functiondef('public.mikka_resource_acl_allowed(text,text,uuid,text,uuid,text)'::regprocedure) AS definition`)
    await pool.query(acl.rows[0].definition.replace('public.mikka_resource_acl_allowed', 'mikka_resource_acl_allowed'))
    await pool.query(`CREATE TABLE mikka_workspaces (id uuid PRIMARY KEY,"userId" text,kind text,"twoFactorRequiredAt" timestamptz,"createdAt" timestamptz);
    CREATE TABLE mikka_workspace_members ("workspaceId" uuid,"userId" text,status text);
    CREATE TABLE mikka_organization_workspaces ("workspaceId" uuid,"organizationId" uuid);
    CREATE TABLE agent_runs (id uuid PRIMARY KEY,"userId" text,"issueId" uuid,"workspaceId" uuid,
      thread_id uuid,kind text,status text,outcome text,"pauseReason" text,"stopReason" text,"failureDetails" jsonb,"updatedAt" timestamptz,"botId" uuid,"deletedAt" timestamptz,
      "threadRelation" text,"threadReplacedBy" uuid,"createdAt" timestamptz DEFAULT now(),"deviceId" uuid,
      "deviceRepoId" uuid,"agentDefinition" jsonb,"dispatchKey" text,"dispatchFingerprint" text,"conversationArchivedAt" timestamptz,"finishedAt" timestamptz,
      "retryOf" uuid,"continuesRunId" uuid,"questionContinuation" jsonb);
    CREATE TABLE threads (id uuid PRIMARY KEY,owner_id text,workspace_id uuid,issue_id uuid,bot_id uuid,kind text DEFAULT 'work',
      archived_at timestamptz,environment_id uuid,title text,pinned_at timestamptz,hidden_at timestamptz,restored_at timestamptz);
    CREATE TABLE bots (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid,"archivedAt" timestamptz,"environmentId" uuid);
    CREATE TABLE issues (id uuid PRIMARY KEY,"workspaceId" uuid,"ownershipState" text,status text,content jsonb);
    CREATE TABLE coordinator_events (id uuid PRIMARY KEY,"userId" text,"issueId" uuid,kind text,"botId" uuid);
    CREATE TABLE factory_attempts (id uuid PRIMARY KEY, "taskId" uuid, "runId" uuid, stage text, position integer,
      "createdAt" timestamptz DEFAULT now(), "finishedAt" timestamptz,status text,output jsonb,"candidateId" uuid);
    CREATE TABLE factory_tasks (id uuid PRIMARY KEY,"userId" text,"issueId" uuid,"threadId" uuid,"workspaceId" uuid,"attemptId" uuid,
      stage text,status text,"botId" uuid,"sourceEventId" uuid,route jsonb,"candidateId" uuid,reason text,revision int)`)
  })
})
after(async () => { mock.restoreAll(); await scope.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end() })

async function membership(owner: string) {
  const { pool } = await import('./db')
  const workspaceId = randomUUID()
  await pool.query(`INSERT INTO mikka_workspaces VALUES ($1,$2,'team')`, [workspaceId, owner])
  await pool.query(`INSERT INTO mikka_workspace_members VALUES ($1,$2,'active')`, [workspaceId, owner])
  return workspaceId
}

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
  const issueId = randomUUID(), workspaceId = await membership('owner'), threadId = randomUUID()
  await pool.query('INSERT INTO threads(id,owner_id,workspace_id,issue_id) VALUES ($1,$2,$3,$4)', [threadId, 'owner', workspaceId, issueId])
  await insertRun(pool, { id: randomUUID(), issueId, workspaceId, threadId })
  await insertRun(pool, { id: randomUUID(), issueId, workspaceId })
  await insertRun(pool, { id: randomUUID(), issueId, workspaceId, threadId: randomUUID(), kind: 'group_chat' })
  assert.deepEqual(await listNeedsYou({ id: 'owner' }), [], 'a stale issue id is not an active quota decision')
  await pool.query(`INSERT INTO issues VALUES ($1,$2,'bound','todo','{}')`, [issueId, workspaceId])
  await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
    VALUES('task',$1,$2,'owner','private','created')`, [issueId, workspaceId])
  const items = await listNeedsYou({ id: 'owner' })
  assert.equal(items.length, 1)
  assert.equal(items[0].threadId, threadId)
  assert.equal(items[0].detail, 'quota_exhausted')
}))

test('questions use the current attempt and share a single quota card across retries', () => run(async () => {
  const { pool } = await import('./db')
  const { listNeedsYou } = await import('./needs-you')
  const userId = 'question-owner'
  const issueId = randomUUID(), workspaceId = await membership(userId), threadId = randomUUID(), directThreadId = randomUUID()
  const root = randomUUID(), retry = randomUUID(), foreign = randomUUID()
  await pool.query('INSERT INTO threads(id,owner_id,workspace_id,issue_id) VALUES ($1,$2,$3,$4),($5,$2,$3,NULL)', [threadId, userId, workspaceId, issueId, directThreadId])
  await insertRun(pool, { id: root, userId, issueId, workspaceId, threadId })
  await insertRun(pool, { id: retry, userId, issueId, workspaceId, threadId })
  await insertRun(pool, { id: foreign, userId: 'foreign', issueId, workspaceId, threadId: randomUUID() })
  await pool.query(`INSERT INTO issues VALUES ($1,$2,'bound','todo','{}')`, [issueId, workspaceId])
  await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
    VALUES('task',$1,$2,$3,'private','created')`, [issueId, workspaceId, userId])
  for (const runId of [retry, null, foreign]) {
    const task = randomUUID(), attempt = randomUUID(), event = randomUUID()
    await pool.query(`INSERT INTO coordinator_events VALUES ($1,$2,$3,'user_message')`, [event, userId, issueId])
    await pool.query(`INSERT INTO factory_tasks VALUES ($1,$2,$3,NULL,$4,$5,'clarify','waiting',NULL,$6)`, [task, userId, issueId, workspaceId, attempt, event])
    await pool.query('INSERT INTO factory_attempts VALUES ($1,$2,$3)', [attempt, task, runId])
  }
  const threadTask = randomUUID(), threadAttempt = randomUUID()
  await pool.query(`INSERT INTO factory_tasks VALUES ($1,$2,NULL,$3,$4,$5,'clarify','waiting')`, [threadTask, userId, directThreadId, workspaceId, threadAttempt])
  await pool.query('INSERT INTO factory_attempts VALUES ($1,$2,NULL)', [threadAttempt, threadTask])
  for (const fault of ['archived', 'owner', 'workspace', 'bot', 'kind', 'issue']) {
    const invalid = randomUUID(), task = randomUUID()
    await pool.query(`INSERT INTO threads VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [invalid, fault === 'owner' ? 'another' : userId, fault === 'workspace' ? randomUUID() : workspaceId,
        fault === 'issue' ? issueId : null, fault === 'bot' ? randomUUID() : null,
        fault === 'kind' ? 'group' : 'work', fault === 'archived' ? new Date() : null])
    await pool.query(`INSERT INTO factory_tasks VALUES ($1,$2,NULL,$3,$4,NULL,'clarify','waiting')`, [task, userId, invalid, workspaceId])
  }
  const items = await listNeedsYou({ id: userId })
  assert.deepEqual(items.filter(item => item.kind === 'limit').map(item => item.threadId), [threadId])
  const prompts = items.filter(item => item.kind === 'question')
  assert.deepEqual(prompts.map(item => item.threadId).sort(), [directThreadId, threadId, null, null].sort())
  assert.deepEqual(prompts.filter(item => item.threadId === directThreadId).map(item => item.issueId), [null])
  assert.ok(prompts.filter(item => item.threadId !== directThreadId).every(item => item.issueId === issueId))
  const visible = async () => (await listNeedsYou({ id: userId })).filter(item => item.kind === 'question').map(item => item.threadId)
  const limits = async () => (await listNeedsYou({ id: userId })).filter(item => item.kind === 'limit').map(item => item.threadId)
  await pool.query(`UPDATE resource_access_policies SET visibility='quarantined' WHERE id=$1`, [issueId])
  assert.deepEqual(await visible(), [directThreadId])
  await pool.query("UPDATE factory_tasks SET stage='monitor',status='blocked' WHERE id=$1", [threadTask])
  assert.deepEqual(await visible(), [], 'an old thread-only task cannot surface a blocked prompt')
  await pool.query("UPDATE factory_tasks SET stage='clarify',status='waiting' WHERE id=$1", [threadTask])
  assert.deepEqual(await limits(), [])
  await pool.query(`UPDATE resource_access_policies SET visibility='private' WHERE id=$1`, [issueId])
  await pool.query(`UPDATE issues SET status='done' WHERE id=$1`, [issueId])
  assert.deepEqual(await limits(), [])
  await pool.query(`UPDATE issues SET status='todo',content='{"attrs":{"mikka":{"deletedAt":"2026-12-27"}}}' WHERE id=$1`, [issueId])
  assert.deepEqual(await limits(), [])
  await pool.query(`UPDATE issues SET content='{}' WHERE id=$1`, [issueId])
  assert.deepEqual(await limits(), [threadId])
  await pool.query(`UPDATE coordinator_events SET kind='matter_handoff' WHERE "issueId"=$1`, [issueId])
  assert.deepEqual(await visible(), [directThreadId])
}))

test('a direct question keeps its timestamp when a follow-up starts before the flow read', t => run(async () => {
  const { pool } = await import('./db')
  const { listNeedsYou } = await import('./needs-you')
  const id = 'follow-up-owner', workspaceId = await membership(id)
  const threadId = randomUUID(), task = randomUUID(), botId = randomUUID(), environmentId = randomUUID()
  const first = randomUUID(), next = randomUUID(), priorRun = randomUUID(), nextRun = randomUUID()
  const asked = '2026-01-01T10:00:00.000Z'
  await pool.query('INSERT INTO bots VALUES ($1,$2,$3,NULL,$4)', [botId, id, workspaceId, environmentId])
  await pool.query('INSERT INTO threads(id,owner_id,workspace_id,bot_id,environment_id) VALUES ($1,$2,$3,$4,$5)', [threadId, id, workspaceId, botId, environmentId])
  await pool.query(`INSERT INTO agent_runs
    (id,"userId","workspaceId",thread_id,"botId",kind,status,"deviceRepoId","agentDefinition","dispatchKey","dispatchFingerprint")
    VALUES ($1,$2,$3,$4,$5,'implement','stopped',$6,$7,'standalone:initial','receipt')`,
    [priorRun, id, workspaceId, threadId, botId, randomUUID(), { factoryExecution: { entrypoint: 'thread' },
      executionIdentity: { botId, workspaceId }, projectExecution: { workspaceId, environment: { id: environmentId } } }])
  await pool.query(`INSERT INTO factory_tasks VALUES
    ($1,$2,NULL,$3,$4,$5,'clarify','waiting',$6,NULL,'{"factoryExecution":{"entrypoint":"thread"}}',NULL,'direct_turn')`,
    [task, id, threadId, workspaceId, first, botId])
  await pool.query(`INSERT INTO factory_attempts VALUES ($1,$2,$3,'clarify',1,$4,$4)`, [first, task, priorRun, asked])
  const read = () => listNeedsYou({ id })
  const waiting = [{ kind: 'question', issueId: null, threadId, createdAt: asked, detail: 'question' }]
  assert.deepEqual(await read(), waiting)
  await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1`, [workspaceId])
  assert.deepEqual(await read(), [])
  await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1`, [workspaceId])
  t.after(() => { beforeFlowRead = undefined })
  beforeFlowRead = async () => {
    beforeFlowRead = undefined
    await pool.query(`WITH successor AS (
      INSERT INTO agent_runs(id,"userId","workspaceId",thread_id,"botId",kind,status,"deviceRepoId","agentDefinition")
      SELECT $1,"userId","workspaceId",thread_id,"botId",kind,'queued',"deviceRepoId","agentDefinition"
      FROM agent_runs WHERE id=$2 RETURNING id
    ), admitted AS (
      INSERT INTO factory_attempts SELECT $3,$4,id,'clarify',2,now(),NULL FROM successor RETURNING id
    ) UPDATE factory_tasks SET "attemptId"=admitted.id,status='pending' FROM admitted WHERE factory_tasks.id=$4`,
      [nextRun, priorRun, next, task])
  }
  assert.deepEqual(await read(), waiting)
  assert.deepEqual(await read(), [])
}))

test('quota items of other users and non-quota pauses are not listed', () => run(async () => {
  const { pool } = await import('./db')
  const { listNeedsYou } = await import('./needs-you')
  const userId = 'owner2', workspaceId = await membership(userId), threadId = randomUUID()
  await pool.query('INSERT INTO threads VALUES ($1,$2,$3)', [threadId, userId, workspaceId])
  await insertRun(pool, { id: randomUUID(), workspaceId, threadId, userId: 'someone-else' })
  await insertRun(pool, { id: randomUUID(), workspaceId, threadId, userId, pauseReason: 'user_paused' })
  await insertRun(pool, { id: randomUUID(), workspaceId, threadId, userId, status: 'running' })
  const items = await listNeedsYou({ id: 'owner2' })
  assert.equal(items.filter(i => i.kind === 'limit').length, 0)
}))
