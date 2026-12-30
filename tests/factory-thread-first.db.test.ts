// Option A Phase 1A PG17 regression suite:
// Decoupled thread-first factory_tasks schema, workspace trigger invariants,
// partial unique index, readFlowTask/handleFactoryFlow, readThreadFactoryTaskId,
// provider continuation adoption, scanner guards, and legacy issue cascade parity.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after } from 'node:test'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool, PoolClient } from 'pg'
import { dbUrl, seedAgent, seedBoundBot, seedIssue, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { cleanAllowedModels, seedAllowedModel } from './support/allowed-model'
import { seedNativeThread } from './support/native-thread'
import { syncDirectTurn } from '../lib/factory/direct-turn-store'
import { writeTransaction } from '../lib/operations/write-transaction'
import { inRequest, threadActionSession } from './support/thread-action-request'
import { AgentProfileStore } from '../lib/factory/agent-profile-store'
import { readWorkspaceBlueprints } from '../lib/factory/blueprint-http'
import { conversationDirectory } from '../lib/conversation-directory'
import { inbox } from '../lib/inbox/runtime'
import { listNeedsYou } from '../lib/needs-you'
import { tokenWorkspace } from '../lib/tokens/principal'
import { createThread } from '../lib/threads/store'
import { withPoolTransaction } from '../lib/db/pool-transaction'
import { adoptProviderContinuation, createFactoryStore } from '../lib/factory/store'
import { createFactoryHumanStore } from '../lib/factory/human-store'
import { handleFactoryFlow } from '../lib/factory/flow-http'
import { createFactorySpecApproval } from '../lib/factory/spec-approval'
import { readThreadFactoryTaskId } from '../lib/factory/thread-task-read'
import { factoryClaimTask } from '../lib/factory/claim'
import { pendingFactoryReconciliation } from '../lib/factory/reconcile-pending'
import { lockFactoryCompletionTasks, reconcileFactoryAfterCompletion } from '../lib/run-completion-effects'
import { sweepFactoryWatchdog } from '../lib/factory/watchdog'
import { continueActiveFactoryRequest } from '../lib/factory/request-epoch'
import { backfillCoordinatorChat } from '../lib/coordinator/coordinator-bot'

after(async () => {
  if (!dbUrl) return
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  await Promise.all([appPool.end(), workspacePool.end()])
})

async function insertThreadTask(
  tx: PoolClient,
  input: {
    userId: string
    threadId: string | null
    issueId?: string | null
    botId?: string | null
    workspaceId?: string | null
    sourceEventId?: string | null
    route?: Record<string, unknown>
    stage?: string
    status?: string
    runId?: string | null
  },
) {
  const taskId = randomUUID()
  const attemptId = randomUUID()
  const stage = input.stage ?? 'execute'
  const status = input.status ?? 'running'
  const route = input.route ?? { outcome: 'answer', factoryExecution: { entrypoint: 'thread' } }
  const { rows: [inserted] } = await tx.query<{ id: string; workspaceId: string | null; botId: string | null; attemptId: string }>(
    `INSERT INTO factory_tasks (id, "userId", "workspaceId", "botId", "issueId", "threadId", "sourceEventId", route, stage, status, "attemptId", reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, 'Thread-first factory fixture')
     RETURNING id, "workspaceId", "botId", "attemptId"`,
    [
      taskId,
      input.userId,
      input.workspaceId ?? null,
      input.botId ?? null,
      input.issueId ?? null,
      input.threadId,
      input.sourceEventId ?? null,
      JSON.stringify(route),
      stage,
      status,
      attemptId,
    ],
  )
  await tx.query(
    `INSERT INTO factory_attempts (id, "taskId", stage, ordinal, position, status, "runId", reason, output)
     VALUES ($1, $2, $3, 1, 1, $4, $5, 'Thread-first attempt', '{}'::jsonb)`,
    [attemptId, taskId, stage, status, input.runId ?? null],
  )
  return inserted
}

test('thread-first factory_tasks schema invariants, triggers, flow readers, and legacy issue parity', { skip: !dbUrl }, async t => {
  const { pool } = await import('../lib/db')
  const db = drizzle(pool)
  const ownerId = await seedUser(pool, 'factory-thread-owner')
  const otherUserId = await seedUser(pool, 'factory-thread-other')
  const wsA = await seedWorkspace(pool, ownerId, [
    { userId: ownerId, role: 'admin' },
    { userId: otherUserId, role: 'member' },
  ], 'Factory-WS-A')
  const wsB = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }], 'Factory-WS-B')

  const envA = randomUUID()
  const envB = randomUUID()
  await pool.query(
    `INSERT INTO workspace_environments (id, "workspaceId", name, configuration, "createdBy", "updatedBy")
     VALUES ($1, $3, 'Env A', '{}', $5, $5), ($2, $4, 'Env B', '{}', $5, $5)`,
    [envA, envB, wsA.id, wsB.id, ownerId],
  )
  const botA = await seedBoundBot(pool, wsA.id, ownerId, { environmentId: envA })
  const botA2 = await seedBoundBot(pool, wsA.id, ownerId, { environmentId: envA })
  const botB = await seedBoundBot(pool, wsB.id, ownerId, { environmentId: envB })
  const agentId = await seedAgent(pool, ownerId)

  t.after(async () => {
    await pool.query('DELETE FROM factory_tasks WHERE "userId" = ANY($1)', [[ownerId, otherUserId]])
    await pool.query('DELETE FROM coordinator_events WHERE "userId" = ANY($1)', [[ownerId, otherUserId]])
    await pool.query('DELETE FROM agent_runs WHERE "userId" = ANY($1)', [[ownerId, otherUserId]])
    await pool.query('DELETE FROM threads WHERE workspace_id = ANY($1::uuid[])', [[wsA.id, wsB.id]])
    await pool.query('DELETE FROM issues WHERE "userId" = ANY($1)', [[ownerId, otherUserId]])
    await pool.query('DELETE FROM agents WHERE "userId" = ANY($1)', [[ownerId, otherUserId]])
    await pool.query('DELETE FROM coordinator_bots WHERE "ownerId" = ANY($1)', [[ownerId, otherUserId]])
    await pool.query('DELETE FROM bots WHERE "workspaceId" = ANY($1::uuid[])', [[wsA.id, wsB.id]])
    await pool.query('DELETE FROM workspace_environments WHERE "workspaceId" = ANY($1::uuid[])', [[wsA.id, wsB.id]])
    await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId" = ANY($1::uuid[])', [[wsA.id, wsB.id]])
    await pool.query('DELETE FROM mikka_workspaces WHERE id = ANY($1::uuid[])', [[wsA.id, wsB.id]])
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[ownerId, otherUserId]])
  })

  const makeStore = (targetPool: Pool) => {
    const authorize = async (userId: string, issueId: string, tx: PoolClient) => {
      const { rows } = await tx.query('SELECT 1 FROM issues WHERE id=$1 AND "userId"=$2', [issueId, userId])
      return rows.length === 1
    }
    return createFactoryHumanStore(targetPool, botId => createFactoryStore(targetPool, authorize, botId))
  }

  await t.test('1. INSERT with issueId=NULL and valid threadId succeeds and auto-populates workspaceId', async () => {
    const botThread = await createThread(db, {
      workspaceId: wsA.id, ownerId, kind: 'work', botId: botA, environmentId: envA, title: 'Bot thread',
    })
    const botlessThread = await createThread(db, {
      workspaceId: wsA.id, ownerId, kind: 'work', botId: null, environmentId: null, title: 'Botless thread',
    })
    const createdWithBot = await withPoolTransaction(pool, tx =>
      insertThreadTask(tx, { userId: ownerId, threadId: botThread.id, botId: botA, workspaceId: null }))
    assert.equal(createdWithBot.workspaceId, wsA.id)
    assert.equal(createdWithBot.botId, botA)

    const createdBotless = await withPoolTransaction(pool, tx =>
      insertThreadTask(tx, { userId: ownerId, threadId: botlessThread.id, botId: null, workspaceId: null }))
    assert.equal(createdBotless.workspaceId, wsA.id)
    assert.equal(createdBotless.botId, null)

    // Coordinator-bot legacy backfill must NOT overwrite botId=NULL on thread-only factory_tasks rows.
    await pool.query(
      'INSERT INTO coordinator_bots ("ownerId", "workspaceId", "botId") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [ownerId, wsA.id, botA],
    )
    await backfillCoordinatorChat(pool, ownerId, { botId: botA, workspaceId: wsA.id })
    const { rows: [afterBackfill] } = await pool.query<{ botId: string | null }>(
      'SELECT "botId" FROM factory_tasks WHERE id = $1',
      [createdBotless.id],
    )
    assert.equal(afterBackfill.botId, null)
  })

  await t.test('2. INSERT with both issueId=NULL and threadId=NULL fails factory_tasks_subject_check', async () => {
    await assert.rejects(
      withPoolTransaction(pool, tx =>
        insertThreadTask(tx, { userId: ownerId, threadId: null, issueId: null, workspaceId: wsA.id })),
      (err: { code?: string; constraint?: string }) =>
        err.code === '23514' && err.constraint === 'factory_tasks_subject_check',
    )
  })

  await t.test('3. require_factory_task_workspace rejects cross-workspace threadId/botId, transfer, unresolved thread, and cascades thread delete', async () => {
    const threadA = await createThread(db, {
      workspaceId: wsA.id, ownerId, kind: 'work', botId: botA, environmentId: envA, title: 'Thread A',
    })
    const threadB = await createThread(db, {
      workspaceId: wsB.id, ownerId, kind: 'work', botId: botB, environmentId: envB, title: 'Thread B',
    })
    const issueA = await seedIssue(pool, ownerId, wsA.id)

    await assert.rejects(
      withPoolTransaction(pool, tx =>
        insertThreadTask(tx, { userId: ownerId, threadId: threadA.id, workspaceId: wsB.id, botId: botA })),
      /taskWorkspaceMismatch/,
    )
    await assert.rejects(
      withPoolTransaction(pool, tx =>
        insertThreadTask(tx, { userId: ownerId, threadId: threadA.id, workspaceId: wsA.id, botId: botB })),
      /taskWorkspaceMismatch/,
    )
    await assert.rejects(
      withPoolTransaction(pool, tx =>
        insertThreadTask(tx, { userId: ownerId, issueId: issueA, threadId: threadB.id, sourceEventId: randomUUID() })),
      /taskWorkspaceMismatch/,
    )
    await assert.rejects(
      withPoolTransaction(pool, tx =>
        insertThreadTask(tx, { userId: ownerId, threadId: randomUUID(), workspaceId: wsA.id })),
      /taskWorkspaceUnresolved/,
    )

    const valid = await withPoolTransaction(pool, tx =>
      insertThreadTask(tx, { userId: ownerId, threadId: threadA.id, botId: botA }))
    await assert.rejects(
      pool.query('UPDATE factory_tasks SET "workspaceId" = $2 WHERE id = $1', [valid.id, wsB.id]),
      /taskWorkspaceTransferDenied/,
    )

    // Deleting the thread cascades its thread-only factory_tasks row.
    await pool.query('DELETE FROM threads WHERE id = $1', [threadA.id])
    const remaining = await pool.query('SELECT 1 FROM factory_tasks WHERE id = $1', [valid.id])
    assert.equal(remaining.rowCount, 0)
  })

  await t.test('4. duplicate thread-only factory_tasks for same threadId fails factory_tasks_thread_only_uidx', async () => {
    const thread = await createThread(db, {
      workspaceId: wsA.id, ownerId, kind: 'work', botId: botA, environmentId: envA, title: 'Unique thread',
    })
    await withPoolTransaction(pool, tx => insertThreadTask(tx, { userId: ownerId, threadId: thread.id, botId: botA }))
    await assert.rejects(
      withPoolTransaction(pool, tx => insertThreadTask(tx, { userId: ownerId, threadId: thread.id, botId: botA })),
      (err: { code?: string; constraint?: string }) =>
        err.code === '23505' && err.constraint === 'factory_tasks_thread_only_uidx',
    )

    // An issue-linked task referencing the same threadId is outside the partial unique predicate.
    const issueId = await seedIssue(pool, ownerId, wsA.id)
    const issueTask = await withPoolTransaction(pool, tx =>
      insertThreadTask(tx, { userId: ownerId, issueId, threadId: thread.id, botId: botA, sourceEventId: randomUUID() }))
    assert.equal(issueTask.workspaceId, wsA.id)
  })

  await t.test('5. GET /api/factory/tasks/:id/flow projects answer, deliverable, and working thread-only tasks and enforces 404 boundaries', async () => {
    const humanStore = makeStore(pool)
    const approveSpec = createFactorySpecApproval(pool, humanStore)
    const getFlow = (actorUserId: string, taskId: string) => handleFactoryFlow(pool, humanStore, approveSpec, {
      actor: { userId: actorUserId, sessionId: 'test-session' },
      authorization: null,
      method: 'GET',
      taskId,
      origin: null,
      url: `https://app.invalid/api/factory/tasks/${taskId}/flow`,
    })

    // 5a. Passed answer thread-only task
    const answerThread = await createThread(db, {
      workspaceId: wsA.id, ownerId, kind: 'work', botId: botA, environmentId: envA, title: 'Answer thread',
    })
    const answerTask = await withPoolTransaction(pool, tx => insertThreadTask(tx, {
      userId: ownerId,
      threadId: answerThread.id,
      botId: botA,
      stage: 'execute',
      status: 'passed',
      route: { outcome: 'answer', factoryExecution: { entrypoint: 'thread' } },
    }))
    const answerRes = await getFlow(ownerId, answerTask.id)
    assert.equal(answerRes.status, 200)
    assert.deepEqual(
      {
        id: (answerRes.body as { id: string }).id,
        issueId: (answerRes.body as { issueId: string | null }).issueId,
        threadId: (answerRes.body as { threadId?: string | null }).threadId,
        stage: (answerRes.body as { stage: string }).stage,
        stages: (answerRes.body as { stages: string[] }).stages,
        completion: (answerRes.body as { completion?: string }).completion,
        workStatus: (answerRes.body as { workStatus: string }).workStatus,
      },
      {
        id: answerTask.id,
        issueId: null,
        threadId: answerThread.id,
        stage: 'completed',
        stages: ['triage', 'completed'],
        completion: 'answered',
        workStatus: 'done',
      },
    )

    // 5b. Passed deliverable thread-only task
    const deliverableThread = await createThread(db, {
      workspaceId: wsA.id, ownerId, kind: 'work', botId: botA, environmentId: envA, title: 'Deliverable thread',
    })
    const deliverableTask = await withPoolTransaction(pool, tx => insertThreadTask(tx, {
      userId: ownerId,
      threadId: deliverableThread.id,
      botId: botA,
      stage: 'execute',
      status: 'passed',
      route: { outcome: 'deliverable', factoryExecution: { entrypoint: 'thread' } },
    }))
    const deliverableRes = await getFlow(ownerId, deliverableTask.id)
    assert.equal(deliverableRes.status, 200)
    assert.equal((deliverableRes.body as { issueId: string | null }).issueId, null)
    assert.equal((deliverableRes.body as { threadId?: string | null }).threadId, deliverableThread.id)
    assert.equal((deliverableRes.body as { stage: string }).stage, 'completed')
    assert.deepEqual((deliverableRes.body as { stages: string[] }).stages, ['triage', 'implement', 'completed'])
    for (const field of ['acceptance', 'review', 'pullRequest']) {
      assert.equal((deliverableRes.body as Record<string, unknown>)[field], null)
    }
    assert.equal((deliverableRes.body as { completion?: string }).completion, 'delivered')
    assert.equal((deliverableRes.body as { workStatus: string }).workStatus, 'done')

    // 5c. Active working thread-only task
    const workingThread = await createThread(db, {
      workspaceId: wsA.id, ownerId, kind: 'work', botId: botA, environmentId: envA, title: 'Working thread',
    })
    const workingTask = await withPoolTransaction(pool, tx => insertThreadTask(tx, {
      userId: ownerId,
      threadId: workingThread.id,
      botId: botA,
      stage: 'execute',
      status: 'running',
      route: { outcome: 'deliverable', factoryExecution: { entrypoint: 'thread' } },
    }))
    const workingRes = await getFlow(ownerId, workingTask.id)
    assert.equal(workingRes.status, 200)
    assert.equal((workingRes.body as { stage: string }).stage, 'implement')
    assert.equal((workingRes.body as { workStatus: string }).workStatus, 'working')

    // 5d. Fail-closed boundaries: non-owner -> 404; issue-bound readTask & POST approve_spec -> 404
    assert.equal((await getFlow(otherUserId, workingTask.id)).status, 404)
    await assert.rejects(
      withPoolTransaction(pool, tx => humanStore.readTask(tx, ownerId, workingTask.id)),
      { code: 'factoryNotFound' },
    )
    const approveRes = await handleFactoryFlow(pool, humanStore, approveSpec, {
      actor: { userId: ownerId, sessionId: 'test-session' },
      authorization: null,
      method: 'POST',
      taskId: workingTask.id,
      origin: 'https://app.invalid',
      url: `https://app.invalid/api/factory/tasks/${workingTask.id}/flow`,
      body: { operation: 'approve_spec', input: { binding: { taskId: workingTask.id, revision: 1 }, eventId: randomUUID() } },
    })
    assert.equal(approveRes.status, 404)

    // 5e. Archived thread -> 404
    await pool.query('UPDATE threads SET archived_at = now() WHERE id = $1', [workingThread.id])
    assert.equal((await getFlow(ownerId, workingTask.id)).status, 404)
    await pool.query('UPDATE threads SET archived_at = NULL WHERE id = $1', [workingThread.id])
    assert.equal((await getFlow(ownerId, workingTask.id)).status, 200)

    // 5f. Archived bot -> 404
    await pool.query('UPDATE bots SET "archivedAt" = now() WHERE id = $1', [botA])
    assert.equal((await getFlow(ownerId, workingTask.id)).status, 404)
    await pool.query('UPDATE bots SET "archivedAt" = NULL WHERE id = $1', [botA])
    assert.equal((await getFlow(ownerId, workingTask.id)).status, 200)

    // 5g. Suspended workspace membership -> 404
    const quotaThread = await createThread(db, { workspaceId: wsA.id, ownerId, kind: 'work', botId: null })
    await seedRun(pool, {
      userId: ownerId, workspaceId: wsA.id, agentId, threadId: quotaThread.id, status: 'paused', pauseReason: 'quota_exhausted',
    })
    const questionThread = await createThread(db, { workspaceId: wsA.id, ownerId, botId: botA, environmentId: envA })
    await withPoolTransaction(pool, tx => insertThreadTask(tx, {
      userId: ownerId, threadId: questionThread.id, botId: botA, stage: 'clarify', status: 'waiting',
    }))
    const cards = async (workspaceId?: string) => (await listNeedsYou({ id: ownerId, [tokenWorkspace]: workspaceId }))
      .filter(item => item.threadId === questionThread.id || item.threadId === quotaThread.id)
      .map(item => item.kind).sort()
    assert.deepEqual(await cards(), ['limit', 'question'])
    assert.deepEqual(await cards(wsA.id), ['limit', 'question'])
    assert.deepEqual(await cards(wsB.id), [])
    await pool.query(
      `UPDATE mikka_workspace_members SET status = 'suspended' WHERE "workspaceId" = $1 AND "userId" = $2`,
      [wsA.id, ownerId],
    )
    try {
      assert.equal((await getFlow(ownerId, workingTask.id)).status, 404)
      assert.deepEqual(await cards(), [])
      assert.deepEqual(await cards(wsA.id), [])
    } finally {
      await pool.query(
        `UPDATE mikka_workspace_members SET status = 'active' WHERE "workspaceId" = $1 AND "userId" = $2`,
        [wsA.id, ownerId],
      )
    }
    assert.equal((await getFlow(ownerId, workingTask.id)).status, 200)
    assert.deepEqual(await cards(), ['limit', 'question'])
  })

  await t.test('6. readThreadFactoryTaskId resolves thread-only tasks by threadId and fails closed on archived/foreign/side', async () => {
    const thread = await createThread(db, {
      workspaceId: wsA.id, ownerId, kind: 'work', botId: botA, environmentId: envA, title: 'Lookup thread',
    })
    const runId = await seedRun(pool, {
      userId: ownerId, workspaceId: wsA.id, agentId, botId: botA, threadId: thread.id, issueId: null, status: 'running',
    })
    const task = await withPoolTransaction(pool, tx => insertThreadTask(tx, {
      userId: ownerId, threadId: thread.id, botId: botA, runId, stage: 'execute', status: 'running',
    }))

    assert.equal(
      await readThreadFactoryTaskId(pool, {
        viewerId: ownerId, ownerId, issueId: null, threadId: thread.id, workspaceId: wsA.id, issue: null,
      }),
      task.id,
    )
    assert.equal(
      await readThreadFactoryTaskId(pool, {
        viewerId: otherUserId, ownerId, issueId: null, threadId: thread.id, workspaceId: wsA.id, issue: null,
      }),
      null,
    )
    assert.equal(
      await readThreadFactoryTaskId(pool, {
        viewerId: ownerId, ownerId, issueId: null, threadId: thread.id, workspaceId: wsB.id, issue: null,
      }),
      null,
    )
    assert.equal(
      await readThreadFactoryTaskId(pool, {
        viewerId: ownerId, ownerId, issueId: null, threadId: thread.id, workspaceId: wsA.id, issue: null, threadRelation: 'side',
      }),
      null,
    )
    assert.equal(
      await readThreadFactoryTaskId(pool, {
        viewerId: ownerId, ownerId, issueId: null, threadId: thread.id, workspaceId: wsA.id, issue: null, threadRelation: 'fork', chainRunIds: [runId],
      }),
      task.id,
    )
    assert.equal(
      await readThreadFactoryTaskId(pool, {
        viewerId: ownerId, ownerId, issueId: null, threadId: thread.id, workspaceId: wsA.id, issue: null, threadRelation: 'fork', chainRunIds: [randomUUID()],
      }),
      null,
    )

    await pool.query('UPDATE threads SET archived_at = now() WHERE id = $1', [thread.id])
    assert.equal(
      await readThreadFactoryTaskId(pool, {
        viewerId: ownerId, ownerId, issueId: null, threadId: thread.id, workspaceId: wsA.id, issue: null,
      }),
      null,
    )
    await pool.query('UPDATE threads SET archived_at = NULL WHERE id = $1', [thread.id])
  })

  await t.test('7. adoptProviderContinuation enforces custody guards and issue scanners/request-epoch ignore thread-only tasks', async step => {
    // Provider recovery resumes a real delegated Worker, including its Blueprint receipt.
    const priorByos = process.env.MIKKA_BYOS_ENABLED
    process.env.MIKKA_BYOS_ENABLED = '1'
    step.after(async () => {
      if (priorByos === undefined) delete process.env.MIKKA_BYOS_ENABLED
      else process.env.MIKKA_BYOS_ENABLED = priorByos
      await cleanAllowedModels(pool, [ownerId])
      await pool.query('UPDATE agents SET "deviceId"=NULL WHERE id=$1', [agentId])
    })
    const deviceId = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType") VALUES ($1,$2,'Fixture','local','laptop')`, [deviceId, ownerId])
    await pool.query('UPDATE agents SET "deviceId"=$1 WHERE id=$2', [deviceId, agentId])
    await seedAllowedModel(pool, ownerId, { workspaceId: wsA.id, deviceIds: [deviceId] })
    const { threadId } = await seedNativeThread({ id: ownerId }, wsA.id, {
      expectedOwnerId: ownerId, expectedWorkspaceId: wsA.id, requestId: randomUUID(), message: 'Inspect the workspace',
      botId: botA, environmentId: envA, machine: { kind: 'device', deviceId },
    })
    const { rows: [{ id: priorRunId }] } = await pool.query<{ id: string }>('SELECT id FROM agent_runs WHERE thread_id=$1', [threadId])
    await writeTransaction(pool, async tx => {
      await tx.query(`UPDATE agent_runs SET status='running' WHERE id=$1 AND status='queued'`, [priorRunId])
      await syncDirectTurn(tx, priorRunId, ownerId)
      await tx.query(`UPDATE agent_runs SET status='failed', "finishedAt"=now(), "stopReason"='provider_failure',
        error='Upstream 503' WHERE id=$1`, [priorRunId])
    })
    const { rows: [task] } = await pool.query<{ id: string; revision: number; attemptId: string }>(
      'SELECT id, revision, "attemptId" FROM factory_tasks WHERE "threadId"=$1 AND "issueId" IS NULL', [threadId])
    const retry = { userId: ownerId, workspaceId: wsA.id, agentId, botId: botA, threadId, status: 'queued', retryOf: priorRunId }
    const retryRunId = await seedRun(pool, retry)
    const wrongBotRetryId = await seedRun(pool, { ...retry, botId: botA2 })
    const runningRetryId = await seedRun(pool, { ...retry, status: 'running' })

    // Issue-only scanners and active request-epoch continuation must ignore thread-only tasks.
    assert.equal(await continueActiveFactoryRequest(pool, ownerId, priorRunId, 'Follow-up on thread-only run'), false)
    assert.equal(await withPoolTransaction(pool, tx => factoryClaimTask(tx, priorRunId)), undefined)
    assert.deepEqual(
      (await pendingFactoryReconciliation(pool, ownerId, botA)).filter(row => row.id === task.id),
      [],
    )
    assert.equal(await withPoolTransaction(pool, tx => lockFactoryCompletionTasks(tx, ownerId, priorRunId)), false)
    assert.equal(
      await reconcileFactoryAfterCompletion(pool, ownerId, priorRunId, () => async () => {
        assert.fail('thread-only task must not invoke issue reconciler')
      }),
      0,
    )
    const watchdog = await sweepFactoryWatchdog(pool, {
      runtime: () => { assert.fail('thread-only task must not enter issue watchdog') },
      dispatch: async () => { assert.fail('thread-only task must not dispatch in issue watchdog') },
      wake: async () => { assert.fail('thread-only task must not wake in issue watchdog') },
    }, new Date(Date.now() + 120_000), Date.now() + 10_000, { userId: ownerId, runId: priorRunId })
    assert.equal(watchdog.scanned, 0)

    // Negative custody checks on adoptProviderContinuation for thread-only tasks.
    await assert.rejects(
      withPoolTransaction(pool, tx => adoptProviderContinuation(tx, ownerId, priorRunId, wrongBotRetryId)),
      { code: 'factoryRunMismatch' },
    )
    await assert.rejects(
      withPoolTransaction(pool, tx => adoptProviderContinuation(tx, ownerId, priorRunId, runningRetryId)),
      { code: 'factoryRunMismatch' },
    )
    await pool.query('UPDATE agent_runs SET "stopRequestedAt" = now() WHERE id = $1', [priorRunId])
    await assert.rejects(
      withPoolTransaction(pool, tx => adoptProviderContinuation(tx, ownerId, priorRunId, retryRunId)),
      { code: 'factoryRunMismatch' },
    )
    await pool.query('UPDATE agent_runs SET "stopRequestedAt" = NULL WHERE id = $1', [priorRunId])
    await pool.query(`UPDATE factory_tasks SET stage = 'approval' WHERE id = $1`, [task.id])
    await assert.rejects(
      withPoolTransaction(pool, tx => adoptProviderContinuation(tx, ownerId, priorRunId, retryRunId)),
      { code: 'factoryTransition' },
    )
    await pool.query(`UPDATE factory_tasks SET stage = 'execute' WHERE id = $1`, [task.id])

    // Valid adoption binds the retry run in-place without calling issue store.apply.
    const adopted = await withPoolTransaction(pool, tx =>
      adoptProviderContinuation(tx, ownerId, priorRunId, retryRunId, () => {
        assert.fail('thread-only continuation must not enter issue-bound store.apply')
      }))
    assert.equal(adopted, 1)

    const { rows: [updated] } = await pool.query<{ revision: number; attemptId: string; status: string }>(
      'SELECT revision, "attemptId", status FROM factory_tasks WHERE id = $1',
      [task.id],
    )
    assert.equal(updated.revision, task.revision + 1)
    assert.equal(updated.status, 'running')
    assert.notEqual(updated.attemptId, task.attemptId)

    const { rows: attempts } = await pool.query<{
      id: string; runId: string; status: string
      output: { recovery?: string; foremanEventId: string; delegation: unknown; blueprint: { digest: string; transitionIds: string[] } }
    }>(
      'SELECT id, "runId", status, output FROM factory_attempts WHERE "taskId" = $1 AND "runId" IS NOT NULL ORDER BY position ASC',
      [task.id],
    )
    assert.equal(attempts.length, 2)
    assert.equal(attempts[0].id, task.attemptId)
    assert.equal(attempts[0].status, 'failed')
    assert.equal(attempts[0].output.recovery, 'provider_failure')
    assert.equal(attempts[1].id, updated.attemptId)
    assert.equal(attempts[1].runId, retryRunId)
    assert.equal(attempts[1].status, 'running')
    const { foremanEventId, delegation, blueprint } = attempts[0].output
    assert.deepEqual(attempts[1].output, {
      foremanEventId, delegation,
      blueprint: { digest: blueprint.digest, transitionIds: [], resumedVia: blueprint.transitionIds.at(-1) },
    })

    // Replaying adoption against the superseded sourceRunId fails closed with factoryStale.
    await assert.rejects(
      withPoolTransaction(pool, tx => adoptProviderContinuation(tx, ownerId, priorRunId, randomUUID())),
      { code: 'factoryStale' },
    )
  })

  await t.test('8. legacy issue-linked tasks use single-query readFlowTask and DELETE FROM issues cascade remains 100% green', async () => {
    const issueId = await seedIssue(pool, ownerId, wsA.id)
    const sourceEventId = randomUUID()
    await pool.query(
      `INSERT INTO coordinator_events (id, "userId", "botId", "issueId", kind, "dedupeKey", payload)
       VALUES ($1, $2, $3, $4, 'user_message', $5, '{"text":"Run legacy issue flow"}')`,
      [sourceEventId, ownerId, botA, issueId, `legacy-issue-source:${sourceEventId}`],
    )
    const authorize = async (userId: string, id: string, tx: PoolClient) => {
      const { rows } = await tx.query('SELECT 1 FROM issues WHERE id=$1 AND "userId"=$2', [id, userId])
      return rows.length === 1
    }
    const botStore = createFactoryStore(pool, authorize, botA)
    const humanStore = makeStore(pool)
    const routed = await botStore.route(ownerId, {
      issueId,
      eventId: randomUUID(),
      sourceEventId,
      rationale: 'Legacy issue task',
      needsSpec: false,
    })
    assert.equal(routed.task.issueId, issueId)
    assert.equal(routed.task.threadId, null)
    assert.equal(routed.task.workspaceId, wsA.id)

    // Verify readFlowTask executes a single factory_tasks SELECT (no duplicate lookup when delegating to owned).
    await withPoolTransaction(pool, async tx => {
      let taskSelects = 0
      const observedTx = new Proxy(tx, {
        get(target, prop) {
          if (prop === 'query') {
            return (...args: unknown[]) => {
              if (typeof args[0] === 'string' && args[0].includes('FROM factory_tasks')) taskSelects++
              return (target.query as (...a: unknown[]) => unknown)(...args)
            }
          }
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const loaded = await botStore.readFlowTask(observedTx, ownerId, routed.task.id)
      assert.equal(loaded.id, routed.task.id)
      assert.equal(taskSelects, 1)
    })

    const flowRes = await handleFactoryFlow(pool, humanStore, createFactorySpecApproval(pool, humanStore), {
      actor: { userId: ownerId, sessionId: 'test-session' },
      authorization: null,
      method: 'GET',
      taskId: routed.task.id,
      origin: null,
      url: `https://app.invalid/api/factory/tasks/${routed.task.id}/flow`,
    })
    assert.equal(flowRes.status, 200)
    assert.equal((flowRes.body as { issueId: string | null }).issueId, issueId)
    assert.equal('threadId' in (flowRes.body as Record<string, unknown>), false)

    assert.equal(
      await readThreadFactoryTaskId(pool, {
        viewerId: ownerId,
        ownerId,
        issueId,
        workspaceId: wsA.id,
        issue: { userId: ownerId, scope: 'workspace', scopeVersion: 1, workspaceId: wsA.id, ownershipState: 'bound' },
      }),
      routed.task.id,
    )

    // Keep an unrelated thread-only task alive while cascading issue deletion.
    const survivingThread = await createThread(db, {
      workspaceId: wsA.id, ownerId, kind: 'work', botId: botA, environmentId: envA, title: 'Surviving thread',
    })
    const survivingTask = await withPoolTransaction(pool, tx =>
      insertThreadTask(tx, { userId: ownerId, threadId: survivingThread.id, botId: botA }))

    await pool.query('DELETE FROM issues WHERE id = $1', [issueId])
    assert.equal((await pool.query('SELECT 1 FROM factory_tasks WHERE id = $1', [routed.task.id])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM factory_tasks WHERE id = $1', [survivingTask.id])).rowCount, 1)
  })

  await t.test('Blueprint uses the authenticated Factory scope before totals and paging, including direct Threads', async () => {
    const workspaceId = wsB.id
    const target = { workspaceId, ownerId, botId: botB, environmentId: envB }
    const otherBot = await seedBoundBot(pool, workspaceId, ownerId, { environmentId: envB })
    const delivered = await createThread(db, { ...target, title: 'Direct deliverable' })
    const answer = await createThread(db, { ...target, title: 'Direct question' })
    const waiting = await createThread(db, { ...target, title: 'Waiting for a reply' })
    const hidden = await createThread(db, { ...target, title: 'Archived' })
    const mismatched = await createThread(db, { ...target, botId: otherBot })
    const foreign = await createThread(db, { ...target, ownerId: otherUserId })
    const task = (threadId: string, fields: Partial<Parameters<typeof insertThreadTask>[1]> = {}) =>
      withPoolTransaction(pool, tx => insertThreadTask(tx, { threadId, botId: botB, userId: ownerId, ...fields }))
    await task(delivered.id, { status: 'passed', route: { outcome: 'deliverable', factoryExecution: { entrypoint: 'thread' } } })
    await task(answer.id, { status: 'passed' })
    await task(waiting.id, { stage: 'clarify', status: 'waiting' })
    await task(hidden.id)
    await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [hidden.id])
    await task(mismatched.id)
    await task(foreign.id)
    for (let index = 0; index < 26; index++) {
      const thread = await createThread(db, { ...target, botId: otherBot })
      await task(thread.id, { botId: otherBot })
    }

    const { GET } = await import('../app/api/factory/blueprints/route')
    const session = await threadActionSession(ownerId, workspaceId)
    const request = (botId?: string) => {
      const url = new URL('/api/factory/blueprints', session.headers.origin)
      url.searchParams.set('workspaceId', workspaceId)
      if (botId !== undefined) url.searchParams.set('botId', botId)
      const req = new Request(url, { headers: session.headers })
      return inRequest(req, () => GET(req))
    }
    const get = async (botId?: string) => {
      const response = await request(botId)
      assert.equal(response.status, 200)
      assert.ok(response.headers.get('X-Request-Id'))
      return await response.json() as Awaited<ReturnType<typeof readWorkspaceBlueprints>>
    }
    const selected = await get(botB)
    assert.deepEqual(selected.recentRuns.map(r => r.transitionIds), [[],[],[]], 'stage alone never proves a transition')
    assert.deepEqual(selected.recentRuns.map(r => [r.threadId, r.issueId, r.title, r.stage, r.workStatus]), [
      [waiting.id, null, 'Waiting for a reply', 'triage', 'needs_you'],
      [answer.id, null, 'Direct question', 'triage', 'done'],
      [delivered.id, null, 'Direct deliverable', 'implement', 'done'],
    ])
    assert.deepEqual(selected.stageCounts.triage, { active: 0, waiting: 1, failed: 0, total: 2 })
    assert.deepEqual(selected.stageCounts.implement, { active: 0, waiting: 0, failed: 0, total: 1 })
    assert.equal(selected.needsYouCount, 1)

    const all = await get()
    assert.equal(all.recentRuns.length, 25)
    assert.deepEqual(all.stageCounts.triage, { active: 26, waiting: 1, failed: 0, total: 28 })
    assert.equal((await request('')).status, 400)
    await pool.query('UPDATE bots SET "archivedAt"=now() WHERE id=$1', [botB])
    assert.deepEqual((await get(botB)).recentRuns, [])
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspaceId, ownerId])
    assert.equal((await request(botB)).status, 403)
  })

  await t.test('a terminal Factory answer clears Inbox review status and old open pull requests', async () => {
    const workspaceId = wsA.id
    const botId = await seedBoundBot(pool, workspaceId, ownerId, { environmentId: envA })
    const issueId = await seedIssue(pool, ownerId, workspaceId, { registered: true })
    const thread = await createThread(db, { workspaceId, ownerId, botId, issueId, environmentId: envA })
    const runId = await seedRun(pool, { workspaceId, userId: ownerId, agentId, botId, issueId, threadId: thread.id, status: 'succeeded' })
    const pending = async () => {
      const entries = await inbox().list(ownerId, workspaceId, 'pending', 50, undefined, botId)
      const counts = await inbox().pendingCounts(ownerId, workspaceId, botId)
      return [counts.count, entries.items.map(item => [item.issueId, item.attentionKind])]
    }
    const review = () => pool.query(`UPDATE issues SET status='review',content='{"type":"doc"}' WHERE id=$1`, [issueId])
    const openPr = () => pool.query(`UPDATE issues SET status='todo',
      content='{"type":"doc","attrs":{"mikka":{"pullRequests":[{"state":"open"}]}}}' WHERE id=$1`, [issueId])
    await review()
    assert.deepEqual(await pending(), [1, [[issueId, 'pr_review']]])
    await openPr()
    assert.deepEqual(await pending(), [1, [[issueId, 'pr_review']]])
    const sourceEventId = randomUUID()
    await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload)
      VALUES ($1,$2,$3,$4,'user_message',$5,'{"text":"Task"}')`, [sourceEventId, ownerId, botId, issueId, sourceEventId])
    await withPoolTransaction(pool, tx => insertThreadTask(tx, {
      userId: ownerId, botId, issueId, threadId: null, sourceEventId, stage: 'execute', status: 'passed', runId,
      route: { outcome: 'answer' },
    }))
    assert.deepEqual(await pending(), [0, []])
    await review()
    assert.deepEqual(await pending(), [0, []])
  })

  await t.test('Blueprint, Inbox and Threads retain the primary Thread across review and handoff without reviving hidden task history', async () => {
    const workspaceId = wsA.id
    const botId = await seedBoundBot(pool, workspaceId, ownerId, { environmentId: envA })
    const scope = { workspaceId, ownerId, botId }
    const read = () => readWorkspaceBlueprints(pool, scope)
    const issueId = await seedIssue(pool, ownerId, workspaceId, { registered: true })
    const thread = await createThread(db, { ...scope, issueId, environmentId: envA, title: 'Primary' })
    const checker = await createThread(db, { ...scope, issueId, environmentId: envA, title: 'Independent check' })
    const run = { workspaceId, userId: ownerId, agentId, botId, issueId }
    const producer = await seedRun(pool, { ...run, threadId: thread.id, status: 'running' })
    const reviewer = await seedRun(pool, { ...run, threadId: checker.id, kind: 'acceptance', status: 'running' })
    const create = async (status: string, runId?: string) => {
      const sourceEventId = randomUUID()
      await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload)
        VALUES ($1,$2,$3,$4,'user_message',$5,'{"text":"Task"}')`, [sourceEventId, ownerId, botId, issueId, sourceEventId])
      return withPoolTransaction(pool, tx => insertThreadTask(tx, {
        userId: ownerId, botId, issueId, threadId: null, sourceEventId, stage: 'execute', status, runId,
        route: { outcome: 'pull_request', rationale: 'Private information' },
      }))
    }
    await create('failed')
    const task = await create('running', producer)
    const profiles = new AgentProfileStore(pool)
    const worker = await profiles.create(scope, { name: 'Release engineer' })
    const other = await profiles.create({ workspaceId, ownerId: otherUserId }, { name: 'Private profile' })
    const assign = (id: string) => pool.query(`UPDATE agent_runs
      SET "agentDefinition"=jsonb_build_object('agentProfile',jsonb_build_object('profileId',$2::text))
      WHERE id=$1`, [producer, id])
    await assign(other.id)
    assert.notEqual((await read()).recentRuns[0].workerId, other.id)
    await assign(worker.id)
    assert.equal((await read()).recentRuns[0].workerId, worker.id)

    await pool.query(`UPDATE agent_runs SET status='succeeded' WHERE id=$1`, [producer])
    await pool.query(`UPDATE factory_attempts SET status='passed' WHERE id=$1`, [task.attemptId])
    const reviewId = randomUUID(), handoffId = randomUUID()
    await pool.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason)
      VALUES ($1,$2,'review',1,2,'running',$3,'Independent review')`, [reviewId, task.id, reviewer])
    await pool.query(`UPDATE factory_tasks SET stage='review',status='running',"attemptId"=$1 WHERE id=$2`, [reviewId, task.id])
    const review = await read()
    assert.deepEqual(review.recentRuns.map(r => [r.id, r.issueId, r.threadId, r.stage]), [[task.id, issueId, thread.id, 'review']])
    assert.equal(review.stageCounts.implement.total, 0)
    assert.equal(review.stageCounts.review.active, 1)
    assert.equal(review.recentRuns[0].workerId, 'reviewer')
    assert.equal(JSON.stringify(review).includes('Private information'), false)

    const question = randomUUID(), candidate = randomUUID()
    await pool.query(`INSERT INTO factory_candidates(id,"taskId",sha,repository,environment,scope,"runId")
      VALUES ($1,$2,repeat('a',40),'o/r','preview','repo',$3)`, [candidate, task.id, producer])
    await pool.query(`INSERT INTO factory_questions
      (id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision",
       "waitingBinding",kind,question,request,status,reason,"sourceEventId")
      SELECT $1,"userId","issueId",id,"attemptId",stage,$2,'test',revision,'{}','decision','Which scope?','{}','open','test',"sourceEventId"
      FROM factory_tasks WHERE id=$3`, [question, reviewer, task.id])
    const open = await read()
    assert.equal(open.recentRuns[0].workStatus, 'needs_you')
    assert.equal(open.needsYouCount, 1)
    await pool.query('UPDATE factory_tasks SET "candidateId"=$1 WHERE id=$2', [candidate, task.id])
    assert.equal((await read()).needsYouCount, 0)
    await pool.query(`UPDATE factory_questions SET "candidateId"=$2,status='waiting_user',"expiresAt"=now()-interval '1 hour' WHERE id=$1`, [question, candidate])
    assert.equal((await read()).needsYouCount, 0)
    await pool.query(`UPDATE factory_questions SET "expiresAt"=null,"answerId"=$2 WHERE id=$1`, [question, randomUUID()])
    assert.equal((await read()).needsYouCount, 0)

    await pool.query(`UPDATE factory_attempts SET status='passed' WHERE id=$1`, [reviewId])
    await pool.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason)
      VALUES ($1,$2,'approval',1,3,'pending','Ready for handoff')`, [handoffId, task.id])
    await pool.query(`UPDATE factory_tasks SET stage='approval',status='pending',"attemptId"=$1 WHERE id=$2`, [handoffId, task.id])
    const handoff = await read()
    assert.equal(handoff.recentRuns[0].threadId, thread.id)
    assert.equal(handoff.needsYouCount, 1)
    // Approval has no run of its own. A later independent Thread on this Bot and issue cannot claim it.
    const sibling = await createThread(db, { ...scope, issueId, environmentId: envA, title: 'Separate work' })
    const siblingRun = await seedRun(pool, { ...run, threadId: sibling.id, status: 'succeeded', createdAt: new Date(Date.now() + 1000) })
    const pending = async (viewer = ownerId, filter = botId) => (await inbox().list(viewer, workspaceId, 'pending', 50, undefined, filter)).items
    const directory = async () => (await conversationDirectory(pool, ownerId, workspaceId, { botId })).items
    const reviews = async (workspace = workspaceId) => (await listNeedsYou({ id: ownerId, [tokenWorkspace]: workspace }))
      .filter(row => row.issueId === issueId && row.detail === 'pr_review').map(row => row.threadId)
    const detail = (runId: string, threadId?: string) => readThreadFactoryTaskId(pool, {
      viewerId: ownerId, ownerId, issueId, workspaceId, threadId, chainRunIds: [runId],
      issue: { userId: ownerId, scope: 'workspace', scopeVersion: 1, workspaceId, ownershipState: 'bound' },
    })
    const checkSubject = async (threadId: string, runId: string) => {
      const entries = await pending(), threads = await directory()
      assert.deepEqual({
        inbox: entries.map(row => [row.factoryTaskId, row.threadId, row.runId, row.attentionKind]),
        directory: threads.filter(row => row.factoryStage || row.needsYouKind).map(row => [row.threadId, row.id, row.attentionKind]),
        reviews: await reviews(),
        detail: [await detail(producer), await detail(reviewer), await detail(siblingRun, sibling.id)],
      }, {
        inbox: [[task.id, threadId, runId, 'pr_review']],
        directory: [[threadId, runId, 'pr_review']],
        reviews: [threadId],
        detail: [runId === producer ? task.id : null, null, runId === siblingRun ? task.id : null],
      })
      assert.equal(JSON.stringify([entries, threads]).includes('Private information'), false)
    }
    await checkSubject(thread.id, producer)
    const mergeId = randomUUID()
    await pool.query(`INSERT INTO factory_merges (id,"taskId","candidateId","userId","eventId","pullRequestUrl",sha,status,source,"headSha")
      VALUES ($1,$2,$3,$4,$5,'https://github.com/o/r/pull/1',repeat('a',40),'merged','github',repeat('b',40))`,
    [mergeId, task.id, candidate, ownerId, randomUUID()])
    const blocked = await read()
    assert.equal(blocked.stageCounts.handoff.failed, 1)
    assert.equal(blocked.recentRuns[0].workStatus, 'blocked')
    assert.deepEqual((await pending()).map(row => [row.threadId, row.reason, row.attentionKind]), [[thread.id, 'blocked', 'blocked']])
    assert.deepEqual((await directory()).filter(row => row.factoryStage).map(row => [row.threadId, row.workStatus, row.attentionKind]),
      [[thread.id, 'blocked', 'blocked']])
    await pool.query('UPDATE factory_merges SET "headSha"=sha WHERE id=$1', [mergeId])
    assert.equal((await read()).recentRuns[0].workStatus, 'done')
    assert.deepEqual(await pending(), [])
    assert.equal((await directory()).find(row => row.threadId === thread.id)?.workStatus, 'done')
    await pool.query('DELETE FROM factory_merges WHERE id=$1', [mergeId])
    assert.deepEqual(await reviews(wsB.id), [])
    assert.deepEqual(await inbox().pendingCounts(ownerId, workspaceId, botId), { count: 1, suggestionCount: 0 })
    assert.deepEqual(await pending(otherUserId), [])
    assert.deepEqual(await pending(ownerId, botA2), [])
    await pool.query('UPDATE factory_tasks SET "threadId"=$2 WHERE id=$1', [task.id, sibling.id])
    await pool.query(`UPDATE issues SET status='review' WHERE id=$1`, [issueId])
    await checkSubject(sibling.id, siblingRun)
    await pool.query(`UPDATE issues SET status='todo' WHERE id=$1`, [issueId])
    await pool.query('UPDATE factory_tasks SET "threadId"=NULL WHERE id=$1', [task.id])
    await pool.query('UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1', [producer])
    assert.equal((await read()).recentRuns[0].threadId, null)
    assert.deepEqual((await pending()).map(row => [row.threadId, row.runId]), [[null, null]])
    assert.deepEqual((await directory()).filter(row => row.factoryStage || row.needsYouKind), [])
    assert.deepEqual(await reviews(), [null])
    assert.equal(await detail(siblingRun), null)
    await pool.query(`UPDATE issues SET content='{"attrs":{"mikka":{"deletedAt":"2026-12-28"}}}' WHERE id=$1`, [issueId])
    assert.deepEqual((await read()).recentRuns, [])
    assert.deepEqual(await reviews(), [])
    await pool.query(`UPDATE issues SET content='{"type":"doc"}',status='done' WHERE id=$1`, [issueId])
    assert.deepEqual((await read()).recentRuns, [])
    assert.deepEqual(await reviews(), [])
    await pool.query(`UPDATE issues SET status='todo' WHERE id=$1`, [issueId])
    await pool.query(`UPDATE resource_access_policies SET visibility='quarantined' WHERE kind='task' AND id=$1`, [issueId])
    assert.deepEqual((await read()).recentRuns, [])
    assert.deepEqual(await pending(), [])
    assert.deepEqual(await directory(), [])
    assert.deepEqual(await reviews(), [])
    await pool.query(`UPDATE resource_access_policies SET visibility='private' WHERE kind='task' AND id=$1`, [issueId])
    assert.equal((await read()).recentRuns.length, 1)
    await pool.query(`UPDATE factory_tasks SET "sourceEventId"=$1 WHERE id=$2`, [randomUUID(), task.id])
    assert.deepEqual((await read()).recentRuns, [])
    assert.deepEqual(await reviews(), [])
    await create('cancelled')
    assert.deepEqual((await read()).recentRuns, [])
  })
})
