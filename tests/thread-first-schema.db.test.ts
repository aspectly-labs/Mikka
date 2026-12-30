// Stage 2 (Slice 1) PG17 contract tests for ADR 2026-12-06-1325:
// first-class `threads`, `agent_runs.thread_id`, DB-level Bot/Thread/Environment
// invariants, reparenting matrix, and idempotent Run Chain -> thread_id backfill.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after } from 'node:test'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { dbUrl, seedAgent, seedBot, seedBoundBot, seedPersonalWorkspace, seedIssue, seedRun, seedWorkRun, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { admitWorkThread, createThread, ensureBotHomeThread } from '../lib/threads/store'
import { withPoolTransaction } from '../lib/db/pool-transaction'
import { createBillingDualDatabase } from './support/billing-dual-db'
import { backfillBotEnvironments } from '../scripts/bot-environment-backfill.mjs'
import { backfillRunThreads } from '../scripts/migration-steps.mjs'

// Both top-level tests exercise production operations on the shared pools.
after(async () => {
  if (!dbUrl) return
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  await Promise.all([appPool.end(), workspacePool.end()])
})

async function seedBotWithEnv(pool: Pool, workspaceId: string, ownerId: string, environmentId: string | null, name: string) {
  const id = await seedBot(pool, workspaceId, ownerId, name)
  if (environmentId !== null) {
    await pool.query('UPDATE bots SET "environmentId" = $1 WHERE id = $2', [environmentId, id])
  }
  return id
}

async function seedCoordinator(pool: Pool, workspaceId: string, ownerId: string, environmentId: string | null) {
  const botId = await seedBotWithEnv(pool, workspaceId, ownerId, environmentId, `Coordinator-${randomUUID().slice(0, 6)}`)
  await pool.query('INSERT INTO coordinator_bots ("ownerId", "workspaceId", "botId") VALUES ($1, $2, $3)', [ownerId, workspaceId, botId])
  return botId
}

test('Eve writes its work thread in the run transaction and rejects continuations from another task', { skip: !dbUrl }, async t => {
  const { pool } = await import('../lib/db')
  const userId = await seedUser(pool, 'thread-writer')
  const workspaceId = await seedPersonalWorkspace(pool, userId)
  t.after(async () => {
    await pool.query('DELETE FROM agent_runs WHERE "userId"=$1', [userId])
    await pool.query('DELETE FROM threads WHERE owner_id=$1', [userId])
    await pool.query('DELETE FROM issues WHERE "userId"=$1', [userId])
    await pool.query('DELETE FROM bots WHERE "ownerId"=$1', [userId])
    await pool.query('DELETE FROM workspace_environments WHERE "workspaceId"=$1', [workspaceId])
    await pool.query('DELETE FROM mikka_workspaces WHERE "userId"=$1', [userId])
    await pool.query('DELETE FROM "user" WHERE id=$1', [userId])
  })
  const { ensureBotTaskRuntime } = await import('../lib/computer/task-runtime')
  const { cloudTaskIdentity } = await import('../lib/computer/cloud-task-target')
  const { queueEveFactoryStageRun } = await import('../lib/eve/factory/adapter')
  const botId = await seedBoundBot(pool, workspaceId, userId)
  const issueId = await seedIssue(pool, userId, workspaceId)
  const [{ agentId, repoId: deviceRepoId }] = await ensureBotTaskRuntime(pool, { userId, workspaceId }, botId)
  await pool.query(`UPDATE device_repos SET "repoPath"='v2/github.com/example/test',"remoteUrl"='https://github.com/example/test.git' WHERE id=$1`, [deviceRepoId])
  const taskId = randomUUID(), sourceEventId = randomUUID(), attemptId = randomUUID(), secondAttemptId = randomUUID()
  await withPoolTransaction(pool, async tx => {
    await tx.query(`INSERT INTO factory_tasks (id,"userId","issueId","botId","sourceEventId",route,stage,status,"attemptId",reason)
      VALUES ($1,$2,$3,$4,$5,'{"eveFactory":{"provider":"openrouter","model":"openrouter/vendor/selected-model"}}','spec','pending',$6,'test')`, [taskId, userId, issueId, botId, sourceEventId, attemptId])
    await tx.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason)
      VALUES ($1,$2,'spec',1,1,'pending','test'),($3,$2,'spec',2,2,'pending','test')`, [attemptId, taskId, secondAttemptId])
  })
  const otherIssueId = await seedIssue(pool, userId, workspaceId)
  const otherRunId = await seedWorkRun(pool, { userId, workspaceId, agentId, botId, issueId: otherIssueId })
  const input = { issueId, agentId, deviceRepoId }
  const outcomes = await Promise.allSettled([1, 2].map(() => withPoolTransaction(pool, tx =>
    queueEveFactoryStageRun(tx, userId, input, botId, { attemptId, sourceEventId }))))
  const root = outcomes.find(row => row.status === 'fulfilled')?.value
  assert.ok(root)
  assert.equal(root.runId, cloudTaskIdentity(userId, `factory:${attemptId}`).runId)
  assert.equal(outcomes.find(row => row.status === 'rejected')?.reason.code, 'eveFactoryRouteMismatch')
  const tx = await pool.connect()
  try {
    await tx.query('BEGIN')
    await assert.rejects(queueEveFactoryStageRun(tx, userId, input, botId, {
      attemptId: secondAttemptId, sourceEventId, previousRunId: otherRunId,
    }), { code: 'eveFactoryRouteMismatch' })
    const next = await queueEveFactoryStageRun(tx, userId, input, botId, { attemptId: secondAttemptId, sourceEventId, previousRunId: root.runId })
    const runs = await tx.query(`SELECT r.id FROM agent_runs r JOIN threads t ON t.id=r.thread_id JOIN bots b ON t.bot_id=b.id
      JOIN thread_machines m ON m."runId"=r.id AND m."repoId"=r."deviceRepoId" AND m."deviceId"=r."deviceId"
      WHERE t.owner_id=$1 AND t.workspace_id=$2 AND t.issue_id=$3 AND b.id=$4 AND t.environment_id=b."environmentId"`, [userId, workspaceId, issueId, botId])
    assert.deepEqual(runs.rows.map(row => row.id).sort(), [root.runId, next.runId].sort())
    assert.equal((await tx.query('SELECT id FROM threads WHERE issue_id=$1', [issueId])).rowCount, 1)
  } finally { await tx.query('ROLLBACK'); tx.release() }
  assert.equal((await pool.query('SELECT id FROM threads WHERE issue_id=$1', [issueId])).rowCount, 1)
  assert.equal((await pool.query('SELECT id FROM agent_runs WHERE "issueId"=$1', [issueId])).rowCount, 1)
})

test('first and ordinary Bots keep their Environment on Work Threads with or without a Task', { skip: !dbUrl }, async t => {
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const { createOwnedBot } = await import('../lib/bot-create')
  const { updateOwnedBot } = await import('../lib/bot-update')
  const db = drizzle(pool)
  const ownerId = await seedUser(pool, 'thread-admission-bot')
  const ws = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }])
  const foreign = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }])
  const scope = { ownerId, workspaceId: ws.id }
  t.after(async () => {
    try {
      await pool.query('DELETE FROM threads WHERE workspace_id=ANY($1::uuid[])', [[ws.id, foreign.id]])
      await pool.query('DELETE FROM coordinator_bots WHERE "ownerId"=$1', [ownerId])
      await pool.query('DELETE FROM bots WHERE "ownerId"=$1', [ownerId])
      await pool.query('DELETE FROM workspace_environments WHERE "workspaceId"=$1', [ws.id])
      await pool.query('DELETE FROM issues WHERE "userId"=$1', [ownerId])
      await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=ANY($1::uuid[])', [[ws.id, foreign.id]])
      await pool.query('DELETE FROM mikka_workspaces WHERE id=ANY($1::uuid[])', [[ws.id, foreign.id]])
      await pool.query('DELETE FROM "user" WHERE id=$1', [ownerId])
    } finally { await pool.end() }
  })

  const environmentId = randomUUID(), otherEnvironment = randomUUID()
  await pool.query(`INSERT INTO workspace_environments(id,"workspaceId",name,configuration,"createdBy","updatedBy")
    VALUES ($1,$3,'Explicit Work Environment','{}',$4,$4),($2,$3,'Other Environment','{}',$4,$4)`, [environmentId, otherEnvironment, ws.id, ownerId])
  const issueId = await seedIssue(pool, ownerId, ws.id)
  const config = { shape: 'cercle', environmentId }
  const first = await createOwnedBot(scope, { ...config, name: 'First Bot' }, { seed: true })
  await updateOwnedBot(scope, { botId: first.id, name: 'Renamed First Bot' })
  const ordinary = await createOwnedBot(scope, { ...config, name: 'Ordinary Bot' })
  assert.deepEqual((await pool.query(`SELECT b.name, marker."botId" AS first FROM bots b
    LEFT JOIN coordinator_bots marker ON marker."botId"=b.id WHERE b.id=$1`, [first.id])).rows[0],
  { name: 'Renamed First Bot', first: first.id })

  const input = { ...scope, botId: ordinary.id, issueId, environmentId }
  for (const request of [
    { ...input, botId: first.id },
    input,
    { ...input, issueId: null, environmentId: null },
  ]) {
    const id = await db.transaction(tx => admitWorkThread(tx, request))
    const { rows: [stored] } = await pool.query('SELECT owner_id,workspace_id,kind,issue_id,bot_id,environment_id FROM threads WHERE id=$1', [id])
    assert.deepEqual(stored, {
      owner_id: ownerId, workspace_id: ws.id, kind: 'work',
      issue_id: request.issueId, bot_id: request.botId, environment_id: environmentId,
    })
  }
  await assert.rejects(db.transaction(tx => admitWorkThread(tx, { ...input, environmentId: otherEnvironment })),
    { code: 'thread_environment_mismatch' })
  await assert.rejects(db.transaction(tx => admitWorkThread(tx, { ...input, workspaceId: foreign.id, issueId: null })),
    { code: 'thread_workspace_mismatch' })
})

test('threads DB invariants: bot_home uniqueness, immutable environment_id, rigid Bot binding, and reparenting matrix', { skip: !dbUrl }, async t => {
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const db = drizzle(pool)
  const ownerId = await seedUser(pool, 'thread-schema-owner')
  const heirId = await seedUser(pool, 'thread-schema-heir')
  const wsA = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }, { userId: heirId, role: 'member' }], 'WS-A')
  const wsB = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }], 'WS-B')
  const env1 = randomUUID()
  const env2 = randomUUID()
  const botA = await seedBotWithEnv(pool, wsA.id, ownerId, env1, 'Bot-A-Env1')
  const botB = await seedBotWithEnv(pool, wsA.id, ownerId, env1, 'Bot-B-Env1')
  const botC = await seedBotWithEnv(pool, wsA.id, ownerId, env2, 'Bot-C-Env2')
  const botOtherWs = await seedBotWithEnv(pool, wsB.id, ownerId, env1, 'Bot-Other-WS')
  const coordinatorA = await seedCoordinator(pool, wsA.id, ownerId, env2)

  t.after(async () => {
    await pool.query('DELETE FROM threads WHERE workspace_id = ANY($1)', [[wsA.id, wsB.id]])
    await pool.query('DELETE FROM coordinator_bots WHERE "ownerId" = $1', [ownerId])
    await pool.query('DELETE FROM bots WHERE "workspaceId" = ANY($1)', [[wsA.id, wsB.id]])
    await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId" = ANY($1)', [[wsA.id, wsB.id]])
    await pool.query('DELETE FROM mikka_workspaces WHERE id = ANY($1)', [[wsA.id, wsB.id]])
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[ownerId,heirId]])
    await pool.end()
  })

  // 1. bot_home unique per Bot (ensureBotHomeThread is idempotent; raw duplicate INSERT fails)
  const homeA = await db.transaction(tx=>ensureBotHomeThread(tx, { workspaceId: wsA.id, ownerId, botId: botA, title: 'Bot A Home' }))
  assert.ok(homeA)
  assert.equal(homeA.kind, 'bot_home')
  assert.equal(homeA.botId, botA)
  assert.equal(homeA.environmentId, env1)
  const homeA2 = await db.transaction(tx=>ensureBotHomeThread(tx, { workspaceId: wsA.id, ownerId, botId: botA, title: 'Ignored' }))
  assert.equal(homeA2?.id, homeA.id)

  await t.test('the existing Home index does not cause a former owner’s Home to be returned', async () => {
    const botId = await seedBotWithEnv(pool, wsA.id, ownerId, env1, 'Handoff')
    const former = await db.transaction(tx=>ensureBotHomeThread(tx,{workspaceId:wsA.id,ownerId,botId,title:'Former owner'}))
    assert.ok(former)
    const { transferBotOwnership } = await import('../lib/bot-access')
    await transferBotOwnership({userId:ownerId,workspaceId:wsA.id},botId,heirId)
    assert.equal(await db.transaction(tx=>ensureBotHomeThread(tx,{workspaceId:wsA.id,ownerId:heirId,botId})),null)
    assert.equal(await db.transaction(tx=>ensureBotHomeThread(tx,{workspaceId:wsA.id,ownerId,botId})),null)
    assert.deepEqual((await pool.query('SELECT id,owner_id FROM threads WHERE bot_id=$1',[botId])).rows,
      [{id:former.id,owner_id:ownerId}])
  })

  await assert.rejects(
    pool.query(`INSERT INTO threads (id, workspace_id, owner_id, kind, bot_id, environment_id) VALUES ($1, $2, $3, 'bot_home', $4, $5)`,
      [randomUUID(), wsA.id, ownerId, botA, env1]),
    (err: { code?: string }) => err.code === '23505',
    'duplicate bot_home for same Bot must violate unique index',
  )

  // bot_home requires non-null bot_id at DB CHECK level
  await assert.rejects(
    pool.query(`INSERT INTO threads (id, workspace_id, owner_id, kind, bot_id, environment_id) VALUES ($1, $2, $3, 'bot_home', NULL, NULL)`,
      [randomUUID(), wsA.id, ownerId]),
    (err: { code?: string }) => err.code === '23514',
    'bot_home with NULL bot_id must fail CHECK constraint',
  )

  // The default Bot home uses its assigned Environment
  const coordHome = await db.transaction(tx=>ensureBotHomeThread(tx, { workspaceId: wsA.id, ownerId, botId: coordinatorA }))
  assert.ok(coordHome)
  assert.equal(coordHome.environmentId, env2)

  // 2. Thread.environment_id is strictly immutable once created (DB trigger)
  const workA = await createThread(db, { workspaceId: wsA.id, ownerId, kind: 'work', botId: botA, environmentId: env1, title: 'Work A' })
  await assert.rejects(
    pool.query('UPDATE threads SET environment_id = $1 WHERE id = $2', [env2, workA.id]),
    /thread_environment_immutable/,
  )
  await assert.rejects(
    pool.query('UPDATE threads SET environment_id = NULL WHERE id = $1', [workA.id]),
    /thread_environment_immutable/,
  )

  const standaloneNull = await createThread(db, { workspaceId: wsA.id, ownerId, kind: 'work', botId: null, environmentId: null, title: 'No-repo' })
  await assert.rejects(
    pool.query('UPDATE threads SET environment_id = $1 WHERE id = $2', [env1, standaloneNull.id]),
    /thread_environment_immutable/,
  )

  // 3. PostgreSQL validates changes under the target Bot's share lock.
  const setBot = async (threadId: string, botId: string | null) => {
    const { rows } = await pool.query(
      'UPDATE threads SET bot_id = $1 WHERE id = $2 RETURNING id, bot_id, environment_id',
      [botId, threadId],
    )
    return rows
  }
  const binding = { id: workA.id, environment_id: env1 }
  assert.deepEqual(await setBot(workA.id, botB), [{ ...binding, bot_id: botB }])
  for (const wrongEnvironment of [botC, coordinatorA]) {
    await assert.rejects(setBot(workA.id, wrongEnvironment), /thread_environment_mismatch/)
  }
  await assert.rejects(setBot(workA.id, botOtherWs), /thread_bot_workspace_mismatch/)
  await assert.rejects(setBot(workA.id, randomUUID()), /thread_bot_not_found/)

  assert.deepEqual(await setBot(workA.id, null), [{ ...binding, bot_id: null }])
  await assert.rejects(setBot(workA.id, botC), /thread_environment_mismatch/)
  assert.deepEqual(await setBot(workA.id, botA), [{ ...binding, bot_id: botA }])
  for (const assigned of [botA, coordinatorA]) {
    await assert.rejects(setBot(standaloneNull.id, assigned), /thread_environment_mismatch/)
  }
  await assert.rejects(setBot(homeA.id, botB), /bot_home_not_reparentable/)
  await assert.rejects(setBot(homeA.id, null), /bot_home_not_reparentable/)
  await assert.rejects(setBot(coordHome.id, null), /bot_home_not_reparentable/)
  await assert.rejects(
    pool.query("UPDATE threads SET kind = 'bot_home' WHERE id = $1", [workA.id]),
    /thread_kind_immutable/,
  )
  await assert.rejects(
    pool.query('UPDATE threads SET workspace_id = $1 WHERE id = $2', [wsB.id, workA.id]),
    /thread_workspace_immutable/,
  )

  // 4. Rigid Bot environment invariants
  // No Bot may change a bound Environment
  await assert.rejects(
    pool.query('UPDATE bots SET "environmentId" = $1 WHERE id = $2', [env1, coordinatorA]),
    /bot_environment_immutable/,
  )
  // Standard Bot owning threads in env1 cannot change environmentId to env2
  await assert.rejects(
    pool.query('UPDATE bots SET "environmentId" = $1 WHERE id = $2', [env2, botA]),
    /bot_environment_immutable/,
  )

  // 5. Deleting a Bot cascades its bot_home thread while setting its work threads to standalone (preserving environment_id)
  await pool.query('DELETE FROM bots WHERE id = $1', [botA])
  const remainingHome = await pool.query('SELECT id FROM threads WHERE id = $1', [homeA.id])
  assert.equal(remainingHome.rowCount, 0, 'bot_home must cascade delete with its Bot')
  const survivedWork = await pool.query('SELECT bot_id, environment_id FROM threads WHERE id = $1', [workA.id])
  assert.equal(survivedWork.rowCount, 1)
  assert.equal(survivedWork.rows[0].bot_id, null)
  assert.equal(survivedWork.rows[0].environment_id, env1)

  // 6. Cross-workspace issue & run attachment guards (P1 tenant isolation)
  const foreignIssue = await seedIssue(pool, ownerId, wsB.id)
  await assert.rejects(
    createThread(db, { workspaceId: wsA.id, ownerId, kind: 'work', botId: null, environmentId: env1, issueId: foreignIssue }),
    (err: { code?: string }) => err.code === 'thread_issue_workspace_mismatch',
  )
  await assert.rejects(
    pool.query(`INSERT INTO threads (id, workspace_id, owner_id, kind, issue_id) VALUES ($1, $2, $3, 'work', $4)`,
      [randomUUID(), wsA.id, ownerId, foreignIssue]),
    /thread_issue_workspace_mismatch/,
  )
  const agentId = await seedAgent(pool, ownerId)
  const foreignRun = await seedRun(pool, { userId: ownerId, agentId, workspaceId: wsB.id })
  await assert.rejects(
    pool.query('UPDATE agent_runs SET thread_id = $1 WHERE id = $2', [workA.id, foreignRun]),
    /run_thread_workspace_mismatch/,
  )
  await pool.query('DELETE FROM agent_runs WHERE id = $1', [foreignRun])
  await pool.query('DELETE FROM agents WHERE id = $1', [agentId])
  await pool.query('DELETE FROM issues WHERE id = $1', [foreignIssue])
})

test('a persisted standalone Thread opens, targets the current turn and stops after 65 continuations', { skip: !dbUrl }, async t => {
  const { withActivitySession } = await import('./fixtures/activity-runtime.mjs')
  const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
  const { getIssueThread, stopThread } = await import('../app/actions/agents')
  const { conversationDirectory, directoryThreadReferences } = await import('../lib/conversation-directory')
  const { readOwnedThread } = await import('../lib/thread-lifecycle-owner')
  const { threadReplyTarget } = await import('../lib/thread-submission')
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const ownerId = await seedUser(pool, 'long-thread')
  const { id: workspaceId } = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }])
  const agentId = await seedAgent(pool, ownerId)
  t.after(async () => {
    await pool.query('DELETE FROM agent_runs WHERE "userId"=$1', [ownerId])
    await pool.query('DELETE FROM threads WHERE workspace_id=$1', [workspaceId])
    await pool.query('DELETE FROM agents WHERE "userId"=$1', [ownerId])
    await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [workspaceId])
    await pool.query('DELETE FROM mikka_workspaces WHERE id=$1', [workspaceId])
    await pool.query('DELETE FROM "user" WHERE id=$1', [ownerId])
    await pool.end()
  })
  const { id: threadId } = await createThread(drizzle(pool), { ownerId, workspaceId })
  const actor = { ownerId, workspaceId, threadId }
  const turns = Array.from({ length: 66 }, () => randomUUID())
  const root = turns[0], latest = turns.at(-1)!
  const started = Date.now() - turns.length * 1000
  for (const [index, id] of turns.entries()) {
    await pool.query(`INSERT INTO agent_runs
      (id,"userId","workspaceId","agentId",thread_id,"continuesRunId",status,prompt,"createdAt")
      VALUES ($1,$2,$3,$4,$5,$6,$7,'Long thread',$8)`,
    [id, ownerId, workspaceId, agentId, threadId, turns[index - 1] ?? null,
      id === latest ? 'running' : 'succeeded', new Date(started + index * 1000)])
  }
  const read = () => readOwnedThread(pool, actor)
  const directory = async () => (await conversationDirectory(pool, ownerId, workspaceId, { archived: 'any' })).items
  const chain = await read()
  assert.ok(chain)
  assert.equal(chain.rootRunId, root)
  assert.deepEqual(chain.attempts.map(turn => turn.runId), turns)
  assert.equal(await threadReplyTarget(pool, ownerId, chain, randomUUID()), latest)
  assert.equal(await readOwnedThread(pool, { ...actor, workspaceId: randomUUID() }), null)
  assert.equal(await readOwnedThread(pool, { ...actor, ownerId: randomUUID() }), null)
  assert.deepEqual((await directory()).map(item => [item.id, item.threadId]), [[root, threadId]])
  const references = [threadId, root, turns[32], latest]
  const resolved = await directoryThreadReferences(pool, ownerId, workspaceId, references)
  for (const reference of references) assert.equal(resolved.get(reference)?.runId, latest)
  const asOwner = <T>(work: () => Promise<T>) => withActivitySession(ownerId,
    () => runRequestScope(createRequestScope(new Request('http://localhost/mikka/api/rpc', {
      headers: { 'x-mikka-workspace-id': workspaceId },
    })), work), workspaceId)
  const detail = await asOwner(() => getIssueThread(null, threadId, { kind: 'history' }))
  assert.equal(detail.thread.threadId, threadId)
  assert.equal(detail.thread.latestRunId, latest)
  assert.deepEqual(detail.thread.attempts.map(turn => turn.runId), turns)
  const stop = (expectedLatestRunId: string) => asOwner(() => stopThread({ threadId, expectedLatestRunId }))
  await assert.rejects(stop(root), { code: 'threadReplaced' })
  assert.deepEqual(await stop(latest), { stoppedRunIds: [latest] })
  assert.ok((await read())?.attempts.at(-1)?.stopRequestedAt)

  // Preserve the unique root while adding a cycle through a second parent.
  await pool.query('UPDATE agent_runs SET "questionContinuation"=$1 WHERE id=$2', [{ originRunId: latest }, turns[32]])
  assert.equal(await read(), null)
  assert.deepEqual(await directory(), [])
  await pool.query('UPDATE agent_runs SET "questionContinuation"=NULL,thread_id=NULL WHERE id=$1', [turns[32]])
  assert.equal(await read(), null)
  assert.deepEqual(await directory(), [])
  const other = await createThread(drizzle(pool), { ownerId, workspaceId })
  await pool.query('UPDATE agent_runs SET thread_id=$1 WHERE id=$2', [other.id, turns[32]])
  assert.equal(await read(), null)
  assert.equal(await readOwnedThread(pool, { ...actor, threadId: other.id }), null)
  assert.deepEqual(await directory(), [])
})

test('backfillRunThreads maps historical Run Chains to deterministic thread_id idempotently', { skip: !dbUrl }, async t => {
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const ownerId = await seedUser(pool, 'thread-backfill-owner')
  const ws = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }], 'WS-Backfill')
  const env1 = randomUUID()
  const botId = await seedBotWithEnv(pool, ws.id, ownerId, env1, 'Backfill-Bot')
  const agentId = await seedAgent(pool, ownerId)
  const issueId = await seedIssue(pool, ownerId, ws.id)

  t.after(async () => {
    await pool.query('DELETE FROM agent_runs WHERE "userId" = $1', [ownerId])
    await pool.query('DELETE FROM threads WHERE workspace_id = $1', [ws.id])
    await pool.query('DELETE FROM issues WHERE "userId" = $1', [ownerId])
    await pool.query('DELETE FROM agents WHERE "userId" = $1', [ownerId])
    await pool.query('DELETE FROM bots WHERE "workspaceId" = $1', [ws.id])
    await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId" = $1', [ws.id])
    await pool.query('DELETE FROM mikka_workspaces WHERE id = $1', [ws.id])
    await pool.query('DELETE FROM "user" WHERE id = $1', [ownerId])
    await pool.end()
  })

  // Chain 1: root -> retryOf -> continuesRunId -> questionContinuation.originRunId
  const rootId = await seedRun(pool, { userId: ownerId, agentId, workspaceId: ws.id, botId, issueId })
  await pool.query('UPDATE agent_runs SET title = $1, "titleSource" = $2 WHERE id = $3', ['Historical Chain', 'manual', rootId])

  const retryId = await seedRun(pool, { userId: ownerId, agentId, workspaceId: ws.id, botId, issueId })
  await pool.query('UPDATE agent_runs SET "retryOf" = $1 WHERE id = $2', [rootId, retryId])

  const contId = await seedRun(pool, { userId: ownerId, agentId, workspaceId: ws.id, botId, issueId })
  await pool.query('UPDATE agent_runs SET "continuesRunId" = $1 WHERE id = $2', [retryId, contId])

  const qContId = await seedRun(pool, { userId: ownerId, agentId, workspaceId: ws.id, botId, issueId })
  await pool.query('UPDATE agent_runs SET "questionContinuation" = $1::jsonb WHERE id = $2', [
    JSON.stringify({ questionId: randomUUID(), originRunId: contId, originSessionId: 's1', followUp: 'go', requireSessionResume: true }),
    qContId,
  ])

  // Chain 2: standalone task-free run (issueId = null, botId = null)
  const standaloneRunId = await seedRun(pool, { userId: ownerId, agentId, workspaceId: ws.id, botId: null, issueId: null })
  const turn = randomUUID()
  await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","workspaceId",kind,status,origin)
    VALUES ($1,$2,$3,$4,'group_chat','running','web')`, [turn, ownerId, agentId, ws.id])
  const { conversationDirectory } = await import('../lib/conversation-directory')
  const directory = async () => (await conversationDirectory(pool, ownerId, ws.id, {})).items.map(item => item.id)
  assert.ok(!(await directory()).includes(turn), 'a live group turn is not a separate work thread')

  // Scope backfill to this isolated test workspace so concurrent DB suites are unaffected
  const first = await backfillRunThreads(pool, { workspaceId: ws.id })
  assert.equal(first.threadsCreated, 2)
  assert.equal(first.runsLinked, 5)
  assert.equal((await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [turn])).rows[0].thread_id, null)
  assert.ok((await directory()).includes(standaloneRunId))

  // Upgrades may encounter a status row linked by an earlier backfill.
  await pool.query("INSERT INTO threads (id, workspace_id, owner_id, kind) VALUES ($1,$2,$3,'work')", [turn, ws.id, ownerId])
  await pool.query('UPDATE agent_runs SET thread_id=id WHERE id=$1', [turn])
  assert.ok(!(await directory()).includes(turn))

  // Verify all 4 runs in Chain 1 share thread_id = rootId
  const chainRows = await pool.query<{ id: string; thread_id: string }>(
    'SELECT id, thread_id FROM agent_runs WHERE id = ANY($1)',
    [[rootId, retryId, contId, qContId]],
  )
  assert.equal(chainRows.rowCount, 4)
  for (const row of chainRows.rows) {
    assert.equal(row.thread_id, rootId, `run ${row.id} should point to root thread ${rootId}`)
  }

  // Verify Thread 1 metadata
  const t1 = (await pool.query('SELECT * FROM threads WHERE id = $1', [rootId])).rows[0]
  assert.equal(t1.workspace_id, ws.id)
  assert.equal(t1.kind, 'work')
  assert.equal(t1.bot_id, botId)
  assert.equal(t1.environment_id, env1)
  assert.equal(t1.issue_id, issueId)
  assert.equal(t1.title, 'Historical Chain')

  // Verify standalone run's Thread
  const t2 = (await pool.query('SELECT * FROM threads WHERE id = $1', [standaloneRunId])).rows[0]
  assert.equal(t2.workspace_id, ws.id)
  assert.equal(t2.kind, 'work')
  assert.equal(t2.bot_id, null)
  assert.equal(t2.environment_id, null)
  assert.equal(t2.issue_id, null)

  // Verify idempotency: second run does nothing
  const second = await backfillRunThreads(pool, { workspaceId: ws.id })
  assert.equal(second.threadsCreated, 0)
  assert.equal(second.runsLinked, 0)
})

test('APP/WS backfill preserves historical Bot chains across late writes and account deletion holds', { skip: !dbUrl }, async t => {
  const fixture = await createBillingDualDatabase()
  const app = new Pool({ connectionString: fixture.appDatabaseUrl, options: '-c lock_timeout=5000' })
  const workspace = new Pool({ connectionString: fixture.workspaceDatabaseUrl })
  t.after(async () => {
    try { await Promise.all([app.end(), workspace.end()]) }
    finally { await fixture.close() }
  })
  const userId = await seedUser(app, 'first-bot-backfill')
  const { id: workspaceId } = await seedWorkspace(workspace, userId, [])
  const agentId = await seedAgent(app, userId)
  const assertUnlinked = async (runs: string[]) => {
    assert.equal((await app.query('SELECT 1 FROM agent_runs WHERE id=ANY($1) AND thread_id IS NULL', [runs])).rowCount, runs.length)
    assert.equal((await app.query('SELECT 1 FROM threads WHERE id=ANY($1)', [runs])).rowCount, 0)
  }
  const scan = async () => {
    const standaloneBots = new Map<string, { workspaceId: string; workspaceMissing: boolean; rowVersion: string }>()
    const environments = await backfillBotEnvironments(app, workspace, { batch: 1, standaloneBots })
    return { environments, standaloneBots }
  }
  const migrate = async () => {
    const { environments, standaloneBots } = await scan()
    const threads = await backfillRunThreads(app, { standaloneBots, workspace })
    return { ...environments, ...threads }
  }
  const defaultEnvironment = async (id: string) => {
    const { rows } = await workspace.query('SELECT id, name FROM workspace_environments WHERE "workspaceId"=$1', [id])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, 'Default')
    return rows[0].id
  }
  const assertChain = async (runs: string[], workspaceId: string, botId: string | null, environmentId: string | null) => {
    const { rows } = await app.query(`SELECT t.id, t.owner_id, t.workspace_id, t.bot_id, t.environment_id, b."environmentId" AS bot_env
      FROM threads t JOIN agent_runs r ON r.thread_id=t.id LEFT JOIN bots b ON b.id=t.bot_id WHERE r.id=ANY($1)`, [runs])
    assert.equal(rows.length, runs.length)
    for (const row of rows) assert.deepEqual(row, {
      id: runs[0], owner_id: userId, workspace_id: workspaceId, bot_id: botId, environment_id: environmentId, bot_env: environmentId,
    })
  }

  await t.test('a workspace hold at Environment commit defers Bot binding until cancellation', async () => {
    const owner = await seedUser(app, 'deleting-workspace-owner')
    const { id: workspaceId } = await seedWorkspace(workspace, owner, [])
    const botId = await seedBot(app, workspaceId, userId)
    const root = await seedRun(app, { userId, agentId, workspaceId, botId })
    const child = await seedRun(app, { userId, agentId, workspaceId, continuesRunId: root })
    const job = randomUUID()
    // Commit the guard with placement so the APP write faces a newly frozen workspace.
    await workspace.query(`CREATE FUNCTION hold_at_placement() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO account_deletion_workspace_guards ("workspaceId","jobId") VALUES (NEW."workspaceId",'${job}');
          RETURN NEW;
        END $$;
      CREATE CONSTRAINT TRIGGER hold_at_placement AFTER INSERT ON workspace_environments
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW."workspaceId"='${workspaceId}'::uuid)
        EXECUTE FUNCTION hold_at_placement()`)

    assert.deepEqual(await migrate(), { bound: 0, created: 1, skipped: 1, threadsCreated: 0, runsLinked: 0 })
    const environmentId = await defaultEnvironment(workspaceId)
    assert.equal((await app.query('SELECT "environmentId" FROM bots WHERE id=$1', [botId])).rows[0].environmentId, null)
    await assertUnlinked([root, child])

    const released = await workspace.query('DELETE FROM account_deletion_workspace_guards WHERE "workspaceId"=$1 AND "jobId"=$2', [workspaceId, job])
    assert.equal(released.rowCount, 1)
    assert.deepEqual(await migrate(), { bound: 1, created: 0, skipped: 0, threadsCreated: 1, runsLinked: 2 })
    await assertChain([root, child], workspaceId, botId, environmentId)
    assert.deepEqual(await migrate(), { bound: 0, created: 0, skipped: 0, threadsCreated: 0, runsLinked: 0 })
    assert.equal(await defaultEnvironment(workspaceId), environmentId)
  })

  const invalidRepositoryRun = async (workspaceId: string, botId: string) => {
    await app.query('UPDATE bots SET repository=$2 WHERE id=$1', [botId, 'not a repository'])
    return seedRun(app, { userId, agentId, workspaceId, botId })
  }

  await t.test('a concurrent first binding wins over standalone fallback for the whole chain', async () => {
    const { id: workspaceId } = await seedWorkspace(workspace, userId, [])
    const existing = await seedBoundBot(app, workspaceId, userId, { workspacePool: workspace })
    const { rows: [{ environmentId }] } = await app.query('SELECT "environmentId" FROM bots WHERE id=$1', [existing])
    const botId = await seedBot(app, workspaceId, userId)
    const root = await invalidRepositoryRun(workspaceId, botId)
    const child = await seedRun(app, { userId, agentId, workspaceId, retryOf: root })
    const { standaloneBots } = await scan()
    const threads = await withPoolTransaction(app, async writer => {
      await writer.query('UPDATE bots SET "environmentId"=$2 WHERE id=$1', [botId, environmentId])
      return backfillRunThreads(app, { standaloneBots, workspace })
    })
    assert.deepEqual(threads, { threadsCreated: 0, runsLinked: 0 })
    await assertUnlinked([root, child])
    assert.deepEqual(await migrate(), { bound: 0, created: 0, skipped: 0, threadsCreated: 1, runsLinked: 2 })
    await assertChain([root, child], workspaceId, botId, environmentId)
  })

  // Of four standalone candidates, only the Bot with a missing workspace stays eligible.
  const removed = randomUUID()
  const unbound = await seedCoordinator(app, removed, userId, null)
  const historical = await seedRun(app, { userId, agentId, workspaceId: removed, botId: unbound })
  const botId = await seedCoordinator(app, workspaceId, userId, null)
  const runId = await invalidRepositoryRun(workspaceId, botId)
  const frozen = await seedUser(app, 'deletion-pending')
  const solo = await seedWorkspace(workspace, frozen, [{ userId: frozen, role: 'admin' }])
  const invalidOwnerRun = await invalidRepositoryRun(workspaceId, await seedBot(app, workspaceId, frozen))
  const invalidWorkspaceRun = await invalidRepositoryRun(solo.id, await seedBot(app, solo.id, userId))
  const { standaloneBots: firstStandalone, environments: firstEnvironments } = await scan()
  assert.deepEqual(firstEnvironments, { bound: 0, created: 0, skipped: 4 })

  // After the scan a repair clears a malformed repository and an older service writes a new Bot and chain.
  await app.query('UPDATE bots SET repository=NULL WHERE id=$1', [botId])
  const lateBot = await seedBot(app, workspaceId, userId)
  const lateRoot = await seedRun(app, { userId, agentId, workspaceId, botId: lateBot })
  const lateChild = await seedRun(app, { userId, agentId, workspaceId, continuesRunId: lateRoot })

  // The new owner and workspace guards each cover a scanned Bot and a newly written chain.
  const ownerBot = await seedBot(app, workspaceId, frozen)
  const workspaceBot = await seedBot(app, solo.id, userId)
  const ownerRoot = await seedRun(app, { userId, agentId, workspaceId, botId: ownerBot })
  const retry = await seedRun(app, { userId, agentId, workspaceId, retryOf: ownerRoot })
  const workspaceRoot = await seedRun(app, { userId, agentId, workspaceId: solo.id, botId: workspaceBot })
  const continuation = await seedRun(app, { userId, agentId, workspaceId: solo.id, continuesRunId: workspaceRoot })
  const heldRuns = [ownerRoot, retry, workspaceRoot, continuation, invalidOwnerRun, invalidWorkspaceRun]
  const job = randomUUID()
  await app.query('INSERT INTO account_deletion_guards ("subjectId","jobId") VALUES ($1,$2)', [frozen, job])
  await workspace.query('INSERT INTO account_deletion_workspace_guards ("workspaceId","jobId") VALUES ($1,$2)', [solo.id, job])

  const assertHeld = async () => {
    await assert.rejects(seedBot(app, workspaceId, frozen), { code: '55000' })
    await assert.rejects(workspace.query('UPDATE mikka_workspace_members SET name=\'blocked\' WHERE "workspaceId"=$1 AND "userId"=$2', [solo.id, frozen]), { code: '55000' })
    assert.equal((await app.query('SELECT 1 FROM bots WHERE id=ANY($1) AND "environmentId" IS NULL', [[ownerBot, workspaceBot]])).rowCount, 2)
    assert.equal((await workspace.query('SELECT 1 FROM workspace_environments WHERE "workspaceId"=$1', [solo.id])).rowCount, 0)
    await assertUnlinked(heldRuns)
  }

  await assertHeld()
  const firstThreads = await backfillRunThreads(app, { standaloneBots: firstStandalone, workspace })
  await assertUnlinked([runId, lateRoot, lateChild])
  await assertHeld()
  assert.deepEqual(firstThreads, { threadsCreated: 1, runsLinked: 1 })
  await assertChain([historical], removed, null, null)

  assert.deepEqual(await migrate(), { bound: 2, created: 1, skipped: 5, threadsCreated: 2, runsLinked: 3 })
  await assertHeld()
  const sharedEnv = await defaultEnvironment(workspaceId)
  await assertChain([runId], workspaceId, botId, sharedEnv)
  await assertChain([lateRoot, lateChild], workspaceId, lateBot, sharedEnv)
  assert.deepEqual(await migrate(), { bound: 0, created: 0, skipped: 5, threadsCreated: 0, runsLinked: 0 })
  await assertHeld()

  await app.query('DELETE FROM account_deletion_guards WHERE "subjectId"=$1 AND "jobId"=$2', [frozen, job])
  await workspace.query('DELETE FROM account_deletion_workspace_guards WHERE "workspaceId"=$1 AND "jobId"=$2', [solo.id, job])
  assert.deepEqual(await migrate(), { bound: 2, created: 1, skipped: 3, threadsCreated: 4, runsLinked: 6 })
  await assertChain([ownerRoot, retry], workspaceId, ownerBot, sharedEnv)
  await assertChain([workspaceRoot, continuation], solo.id, workspaceBot, await defaultEnvironment(solo.id))
  await assertChain([invalidOwnerRun], workspaceId, null, null)
  await assertChain([invalidWorkspaceRun], solo.id, null, null)
  assert.deepEqual(await migrate(), { bound: 0, created: 0, skipped: 3, threadsCreated: 0, runsLinked: 0 })

  await t.test('standalone fallback observes an owner guard committed while it waits', async t => {
    const owner = await seedUser(app, 'pending-owner')
    const root = await invalidRepositoryRun(workspaceId, await seedBot(app, workspaceId, owner))
    const { standaloneBots } = await scan()
    const job = randomUUID()
    const writer = await app.connect()
    try {
      await writer.query('BEGIN')
      await writer.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`mikka-account-write:${owner}`])
      await writer.query('INSERT INTO account_deletion_guards ("subjectId","jobId") VALUES ($1,$2)', [owner, job])
      const commit = t.waitFor(async () => {
        const waiting = await writer.query(`SELECT 1 FROM pg_locks
          WHERE locktype='advisory' AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)
        assert.ok(waiting.rowCount)
      }, { timeout: 3000 }).then(() => writer.query('COMMIT'))
      const [threads] = await Promise.all([backfillRunThreads(app, { standaloneBots, workspace }), commit])
      assert.deepEqual(threads, { threadsCreated: 0, runsLinked: 0 })
    } finally { writer.release(true) }
    await assertUnlinked([root])
    await app.query('DELETE FROM account_deletion_guards WHERE "subjectId"=$1 AND "jobId"=$2', [owner, job])
    assert.deepEqual(await migrate(), { bound: 0, created: 0, skipped: 4, threadsCreated: 1, runsLinked: 1 })
    await assertChain([root], workspaceId, null, null)
  })

  await t.test('a Run finishing between link staging and UPDATE rolls back and succeeds with fresh updated_at on retry', async () => {
    const root = await seedRun(app, { userId, agentId, workspaceId, botId })
    const child = await seedRun(app, { userId, agentId, workspaceId, continuesRunId: root })
    const finishedAt = new Date(Date.now() + 60_000)
    let raced = false
    const racingApp = {
      query: app.query.bind(app),
      connect: async () => {
        const client = await app.connect()
        const query = client.query.bind(client)
        return Object.assign(Object.create(client), {
          query: async (sql: string, values?: unknown[]) => {
            if (!raced && typeof sql === 'string' && sql.includes('UPDATE agent_runs target')) {
              raced = true
              await app.query('UPDATE agent_runs SET "finishedAt"=$2 WHERE id=$1', [child, finishedAt])
            }
            return query(sql, values)
          },
          release: (destroy?: boolean) => client.release(destroy),
        })
      },
    }

    await assert.rejects(
      backfillRunThreads(racingApp, { workspaceId, workspace }),
      (error: unknown) => error instanceof Error && (error.cause as Error | undefined)?.message === 'runThreadLinkCountMismatch',
    )
    assert.equal(raced, true)
    await assertUnlinked([root, child])
    const { rowCount: leftoverTemp } = await app.query("SELECT 1 FROM pg_class WHERE relname = 'backfill_links'")
    assert.equal(leftoverTemp, 0)

    const retried = await backfillRunThreads(app, { workspaceId, workspace })
    assert.deepEqual(retried, { threadsCreated: 1, runsLinked: 2 })
    await assertChain([root, child], workspaceId, botId, sharedEnv)
    const { rows: [thread] } = await app.query('SELECT updated_at FROM threads WHERE id=$1', [root])
    assert.equal(new Date(thread.updated_at).toISOString(), finishedAt.toISOString())
    assert.deepEqual(await backfillRunThreads(app, { workspaceId, workspace }), { threadsCreated: 0, runsLinked: 0 })
  })
})
