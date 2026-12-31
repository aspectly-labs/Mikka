import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { randomUUID } from 'node:crypto'

export async function assertApprovedThread(pool: Pool, scope: { ownerId: string; workspaceId: string },
  plan: { id: string; thread_id: string }, implementation: { id: string; thread_id: string }) {
  const { readOwnedThread } = await import('../../lib/thread-lifecycle-owner')
  const { sendThreadMessage } = await import('../../lib/thread-continue')
  const { directoryThreadReferences } = await import('../../lib/conversation-directory')
  const { threadReplyTarget } = await import('../../lib/thread-submission')
  assert.ok(plan.thread_id)
  assert.equal(implementation.thread_id, plan.thread_id, 'the approved Worker remains in the plan’s work thread')
  const expected = {
    rootRunId: plan.id, latestRunId: implementation.id, threadId: plan.thread_id,
    attempts: [{ runId: plan.id, stage: 'spec' }, { runId: implementation.id, stage: 'execute' }],
  }
  const fromPlan = await readOwnedThread(pool, { ...scope, runId: plan.id })
  assert.ok(fromPlan)
  assert.partialDeepStrictEqual(fromPlan, expected)
  assert.partialDeepStrictEqual(await readOwnedThread(pool, { ...scope, runId: implementation.id }), expected)
  assert.partialDeepStrictEqual(await readOwnedThread(pool, { ...scope, threadId: plan.thread_id }), expected)
  const ids = [plan.id, implementation.id, plan.thread_id]
  const links = await directoryThreadReferences(pool, scope.ownerId, scope.workspaceId, ids)
  for (const id of ids) assert.equal(links.get(id)?.runId, implementation.id)
  const requestId = randomUUID()
  const message = 'Keep the original specification and add a regression check.'
  for (let i = 0; i < 2; i++) {
    const target = await threadReplyTarget(pool, scope.ownerId, fromPlan, requestId)
    assert.equal(target, implementation.id)
    assert.deepEqual(await sendThreadMessage(scope.ownerId, target, message, 'user', requestId, 'queue'),
      { runId: implementation.id, continued: false })
  }
  const { rows } = await pool.query(`SELECT "rootRunId","runId",status FROM thread_queued_messages
    WHERE "userId"=$1 AND "workspaceId"=$2 AND "requestId"=$3 AND text=$4`,
  [scope.ownerId, scope.workspaceId, requestId, message])
  assert.deepEqual(rows, [{ rootRunId: plan.id, runId: implementation.id, status: 'queued' }])
}
