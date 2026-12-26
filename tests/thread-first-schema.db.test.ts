// Stage 2 (Slice 1) PG17 contract tests for ADR 2026-12-06-1325:
// first-class `threads`, `agent_runs.thread_id`, DB-level Bot/Thread/Environment
// invariants, reparenting matrix, and idempotent Run Chain -> thread_id backfill.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after } from 'node:test'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { dbUrl, seedAgent, seedBot, seedBoundBot, seedPersonalWorkspace, seedIssue, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { admitWorkThread, attachRunToThread, createThread, ensureBotHomeThread, reparentWorkThread } from '../lib/threads/store'
import { withPoolTransaction } from '../lib/db/pool-transaction'
import { ThreadInvariantError } from '../lib/threads/invariants'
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

test('import and Eve write their work thread in the run transaction', { skip: !dbUrl }, async t => {
  const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
  const original = { BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET, BETTER_AUTH_URL: process.env.BETTER_AUTH_URL }
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.BETTER_AUTH_SECRET = randomUUID()
  process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3191'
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
  const { auth } = await import('../lib/auth')
  const { POST } = await import('../app/api/agent-history/import/route')
  const session = await (await auth.$context).internalAdapter.createSession(userId)
  const createdAt = '2024-01-01T00:00:00.000Z', updatedAt = '2024-01-02T00:00:00.000Z'
  const body = JSON.stringify({
    provider: 'codex', sessionId: 'historical', sourceId: 'a'.repeat(64), title: 'History with a long title that exceeds six words', projectPath: null,
    createdAt, updatedAt, messageCount: 1, truncated: false, messages: [{ role: 'user', text: 'hello', at: createdAt }],
  })
  const post = (workspace: string, payload: BodyInit = body) => {
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST', headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json', 'x-mikka-workspace-id': workspace },
      body: payload, duplex: 'half',
    }
    const request = new Request(new URL('/api/agent-history/import', process.env.BETTER_AUTH_URL), init)
    return runRequestScope(createRequestScope(request), () => POST(request))
  }
  for (const payload of ['', '{']) assert.equal((await post(workspaceId, payload)).status, 400)
  const tooLarge = await post(workspaceId, '界'.repeat(700_000))
  assert.equal(tooLarge.status, 413)
  assert.deepEqual(await tooLarge.json(), { error: 'transcriptTooLarge' })
  const imports = await Promise.all([1, 2].map(async () => {
    const response = await post(workspaceId)
    assert.equal(response.status, 200)
    return response.json()
  }))
  assert.equal(imports[0].runId, imports[1].runId)
  assert.deepEqual(imports.map(row => row.reused).sort(), [false, true])
  const other = await seedWorkspace(pool, userId, [{ userId, role: 'admin' }])
  assert.equal((await post(other.id)).status, 403)
  assert.equal((await post(randomUUID())).status, 403)
  const revoked = await post(other.id, new ReadableStream({
    async pull(controller) {
      await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [other.id, userId])
      controller.enqueue(new TextEncoder().encode(body.replace('a'.repeat(64), 'b'.repeat(64))))
      controller.close()
    },
  }, { highWaterMark: 0 }))
  assert.equal(revoked.status, 403)
  assert.deepEqual(await revoked.json(), { error: 'workspaceAccessDenied' })
  const binding = await pool.query('SELECT thread_id,"titleSource" FROM agent_runs WHERE "userId"=$1', [userId])
  assert.deepEqual(binding.rows, [{ thread_id: imports[0].runId, titleSource: 'generated' }])
  const history = await pool.query('SELECT * FROM threads WHERE workspace_id=$1', [workspaceId])
  assert.equal(history.rowCount, 1)
  assert.deepEqual(history.rows[0], {
    id: imports[0].runId, owner_id: userId, workspace_id: workspaceId, issue_id: imports[0].issueId,
    kind: 'work', title: 'History with a long title that', bot_id: null, environment_id: null, archived_at: null,
    created_at: new Date(createdAt), updated_at: new Date(updatedAt),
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
      VALUES ($1,$2,$3,$4,$5,'{"eveFactory":{"provider":"openrouter"}}','spec','pending',$6,'test')`, [taskId, userId, issueId, botId, sourceEventId, attemptId])
    await tx.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason)
      VALUES ($1,$2,'spec',1,1,'pending','test'),($3,$2,'spec',2,2,'pending','test')`, [attemptId, taskId, secondAttemptId])
  })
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
    await assert.rejects(queueEveFactoryStageRun(tx, userId, input, botId, { attemptId: secondAttemptId, sourceEventId, previousRunId: imports[0].runId }), { code: 'eveFactoryRouteMismatch' })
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

test('renamed first and ordinary Bots admit Work Threads under the same explicit Environment', { skip: !dbUrl }, async t => {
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

  for (const botId of [first.id, ordinary.id]) {
    const input = { ...scope, botId, issueId, environmentId }
    const threadId = await db.transaction(tx => admitWorkThread(tx, input))
    assert.ok(threadId)
    assert.deepEqual((await pool.query(`SELECT owner_id, workspace_id, issue_id, kind, bot_id, environment_id
      FROM threads WHERE id=$1`, [threadId])).rows[0], {
      owner_id: ownerId, workspace_id: ws.id, issue_id: issueId, kind: 'work', bot_id: botId, environment_id: environmentId,
    })
    await assert.rejects(db.transaction(tx => admitWorkThread(tx, { ...input, environmentId: otherEnvironment })),
      { code: 'thread_environment_mismatch' })
    await assert.rejects(db.transaction(tx => admitWorkThread(tx, { ...input, workspaceId: foreign.id, issueId: null })),
      { code: 'thread_workspace_mismatch' })
  }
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

  // 3. Complete reparenting matrix (both domain helper and raw SQL trigger)
  // Allowed: work Thread Bot A (env1) -> Bot B (env1)
  const movedToB = await reparentWorkThread(db, { threadId: workA.id, workspaceId: wsA.id, targetBotId: botB })
  assert.equal(movedToB.id, workA.id)
  assert.equal(movedToB.botId, botB)
  assert.equal(movedToB.environmentId, env1)

  // Forbidden: work Thread Bot B (env1) -> Bot C (env2)
  await assert.rejects(
    reparentWorkThread(db, { threadId: workA.id, workspaceId: wsA.id, targetBotId: botC }),
    (err: unknown) => err instanceof ThreadInvariantError && err.code === 'thread_environment_mismatch',
  )
  await assert.rejects(
    pool.query('UPDATE threads SET bot_id = $1 WHERE id = $2', [botC, workA.id]),
    /thread_environment_mismatch/,
  )

  // Forbidden: work Thread (env1) -> Coordinator (env2)
  await assert.rejects(
    reparentWorkThread(db, { threadId: workA.id, workspaceId: wsA.id, targetBotId: coordinatorA }),
    (err: unknown) => err instanceof ThreadInvariantError && err.code === 'thread_environment_mismatch',
  )
  await assert.rejects(
    pool.query('UPDATE threads SET bot_id = $1 WHERE id = $2', [coordinatorA, workA.id]),
    /thread_environment_mismatch/,
  )

  // Forbidden: cross-workspace reparenting
  await assert.rejects(
    reparentWorkThread(db, { threadId: workA.id, workspaceId: wsA.id, targetBotId: botOtherWs }),
    (err: unknown) => err instanceof ThreadInvariantError && err.code === 'thread_workspace_mismatch',
  )
  await assert.rejects(
    pool.query('UPDATE threads SET bot_id = $1 WHERE id = $2', [botOtherWs, workA.id]),
    /thread_bot_workspace_mismatch/,
  )

  // Allowed: detach work Thread from Bot B -> standalone (null), preserving env1
  const detached = await reparentWorkThread(db, { threadId: workA.id, workspaceId: wsA.id, targetBotId: null })
  assert.equal(detached.botId, null)
  assert.equal(detached.environmentId, env1)

  // Allowed: attach standalone (env1) -> Bot A (env1)
  const reattached = await reparentWorkThread(db, { threadId: workA.id, workspaceId: wsA.id, targetBotId: botA })
  assert.equal(reattached.botId, botA)

  // Forbidden: attach standalone (null) -> Bot A (env1)
  await assert.rejects(
    reparentWorkThread(db, { threadId: standaloneNull.id, workspaceId: wsA.id, targetBotId: botA }),
    (err: unknown) => err instanceof ThreadInvariantError && err.code === 'thread_environment_mismatch',
  )

  // Forbidden: attach standalone (null) -> Coordinator (env2)
  await assert.rejects(reparentWorkThread(db, { threadId: standaloneNull.id, workspaceId: wsA.id, targetBotId: coordinatorA }), /thread_environment_mismatch/)

  // Forbidden: bot_home reparenting (helper and raw SQL trigger)
  await assert.rejects(
    reparentWorkThread(db, { threadId: homeA.id, workspaceId: wsA.id, targetBotId: botB }),
    (err: unknown) => err instanceof ThreadInvariantError && err.code === 'bot_home_not_reparentable',
  )
  await assert.rejects(
    pool.query('UPDATE threads SET bot_id = $1 WHERE id = $2', [botB, homeA.id]),
    /bot_home_not_reparentable/,
  )
  await assert.rejects(
    pool.query('UPDATE threads SET bot_id = NULL WHERE id = $1', [homeA.id]),
    /bot_home_not_reparentable/,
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
    attachRunToThread(db, { runId: foreignRun, workspaceId: wsB.id, threadId: workA.id }),
    (err: { code?: string }) => err.code === 'run_thread_workspace_mismatch',
  )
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
  assert.deepEqual((await read())?.attempts.map(turn => turn.runId), turns)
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

  // Verify attachRunToThread helper for newly created runs
  const db = drizzle(pool)
  const followUpRun = await seedRun(pool, { userId: ownerId, agentId, workspaceId: ws.id, botId, issueId })
  assert.equal(await attachRunToThread(db, { runId: followUpRun, workspaceId: ws.id, threadId: rootId }), true)
  assert.equal(await attachRunToThread(db, { runId: followUpRun, workspaceId: ws.id, threadId: rootId }), false)
})

test('historical first Bot runs use the Environment bound by the preceding APP/WS migration', { skip: !dbUrl }, async t => {
  const fixture = await createBillingDualDatabase()
  const app = new Pool({ connectionString: fixture.appDatabaseUrl })
  const workspace = new Pool({ connectionString: fixture.workspaceDatabaseUrl })
  t.after(async () => {
    try { await Promise.all([app.end(), workspace.end()]) }
    finally { await fixture.close() }
  })
  const userId = await seedUser(app, 'first-bot-backfill')
  const { id: workspaceId } = await seedWorkspace(workspace, userId, [])
  const agentId = await seedAgent(app, userId)
  const botId = await seedCoordinator(app, workspaceId, userId, null)
  const runId = await seedRun(app, { userId, agentId, workspaceId, botId })
  // The preceding migration skips Bots whose workspace is no longer present.
  const removed = randomUUID()
  const unbound = await seedCoordinator(app, removed, userId, null)
  const historical = await seedRun(app, { userId, agentId, workspaceId: removed, botId: unbound })

  await backfillBotEnvironments(app, workspace)
  const { rows: [env] } = await workspace.query('SELECT id FROM workspace_environments WHERE "workspaceId"=$1', [workspaceId])
  assert.ok(env)
  assert.deepEqual(await backfillRunThreads(app), { threadsCreated: 2, runsLinked: 2 })
  assert.deepEqual((await app.query(`SELECT t.id, t.owner_id, t.workspace_id, t.bot_id, t.environment_id
    FROM threads t JOIN agent_runs r ON r.thread_id=t.id WHERE r.id=$1`, [runId])).rows, [{
    id: runId, owner_id: userId, workspace_id: workspaceId, bot_id: botId, environment_id: env.id,
  }])
  assert.deepEqual((await app.query('SELECT owner_id, workspace_id, bot_id, environment_id FROM threads WHERE id=$1', [historical])).rows,
    [{ owner_id: userId, workspace_id: removed, bot_id: null, environment_id: null }])
  assert.deepEqual(await backfillRunThreads(app), { threadsCreated: 0, runsLinked: 0 })
})
