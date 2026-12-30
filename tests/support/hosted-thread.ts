import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, type TestContext } from 'node:test'
import type { Pool } from 'pg'
import type { ThreadForemanResult } from '@mikka/protocol/eve-foreman'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns } from '../../lib/db/schema'

type HostedWorker = { ownerId: string; workspaceId: string; botId: string; runId: string; text: string; modelId: string }

/** Replace only the hosted model. Exercise the signed-in reply, Blueprint
 * decision, Worker admission, machine handoff and lifecycle wake. */
export async function submitHostedWorker(t: TestContext, pool: Pool, input: HostedWorker,
  result?: ThreadForemanResult) {
  const outcome: ThreadForemanResult = result ?? { kind: 'execution', text: input.text }
  const driver = mock.module('../../lib/eve/foreman/driver', { namedExports: { driveThreadForeman: async () => {} } })
  t.after(() => driver.restore())
  const { replyFactoryThread } = await import('../../lib/threads/foreman-intake')
  const { bindForemanSession, finishForemanTurn } = await import('../../lib/threads/foreman-runtime')
  const { ownerId, workspaceId, botId, runId, text, modelId } = input
  const { rows: [thread] } = await drizzle(pool).execute<{ id: string; lastTurn: string | null }>(sql`
    SELECT r.thread_id AS id, f.attempt_id AS "lastTurn"
    FROM ${agentRuns} r LEFT JOIN factory_thread_turns f ON r.thread_id=f.thread_id AND f.owner_id=r."userId"
      AND f.workspace_id=r."workspaceId" AND f.bot_id=r."botId"
    WHERE r.id=${runId} AND r."userId"=${ownerId} AND r."workspaceId"=${workspaceId} AND r."botId"=${botId}
    ORDER BY f.created_at DESC LIMIT 1`)
  assert.ok(thread?.id)
  const requestId = randomUUID()
  await replyFactoryThread({ ownerId, workspaceId }, { text, threadId: thread.id, expectedLatestRunId: runId,
    expectedTurnId: thread.lastTurn, expectedOwnerId: ownerId, expectedWorkspaceId: workspaceId, requestId,
    foremanModel: { id: modelId } })
  const active = async () => (await pool.query(`SELECT attempt_id,worker_run_id,outcome,failure_code
    FROM factory_thread_turns WHERE thread_id=$1 AND owner_id=$2 AND request_id=$3`, [thread.id, ownerId, requestId])).rows[0]
  const turn = { ownerId, workspaceId, threadId: thread.id, botId, attemptId: (await active()).attempt_id }
  const session = randomUUID()
  await bindForemanSession(turn, session)
  await finishForemanTurn(turn, session, outcome)
  return active()
}

export async function resumeHostedWorker(t: TestContext, pool: Pool, input: HostedWorker, kind:'execution'|'research'='execution') {
  const completed = await submitHostedWorker(t, pool, input, {kind,text:input.text})
  assert.deepEqual([completed.outcome, completed.failure_code], ['execution', null])
  assert.ok(completed.worker_run_id)
  return { runId: completed.worker_run_id as string, continued: true as const }
}
