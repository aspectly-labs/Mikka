import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { emptyRunReport } from '@mikka/protocol/run'
import type { Pool } from 'pg'
import { agentRuns } from '../../lib/db/schema'

/** Hosted startup fixtures control the device and provider, while the real
 * Factory owns the source event, stage choice, attempt and worker binding. */
export async function bindCloudWorkerFixture(pool: Pool, input: {
  userId: string; issueId: string; botId: string; runId: string; needsSpec?: boolean
  review?: { agentId: string; deviceId: string; workspaceId: string }
}) {
  const { userId, issueId, botId, runId, needsSpec } = input
  const { createFactoryStore } = await import('../../lib/factory/store')
  const { factoryBinding } = await import('../../lib/factory/dispatch')
  const { factoryAuthorize } = await import('../../lib/factory/authorize')
  const { factoryTestLifecycle } = await import('../helpers/factory-test-authority')
  const { bindFactoryStoreWorkspace } = await import('../../lib/factory/background-workspace')
  const store = bindFactoryStoreWorkspace(pool, createFactoryStore(pool, factoryAuthorize, botId, factoryTestLifecycle), botId)
  const sourceEventId = randomUUID()
  await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload)
    VALUES ($1::uuid,$2,$3,$4,'user_message',$1::text,'{"text":"Continue the fixture task"}')`,
  [sourceEventId, userId, botId, issueId])
  let { task } = await store.route(userId, { issueId, sourceEventId, eventId: randomUUID(), needsSpec,
    rationale: 'Prepare the requested work on the selected cloud machine.' })
  if (input.review) {
    const { seedRun } = await import('./workspace-admin-db')
    const { addFactoryVisualEvidence } = await import('../helpers/factory-visual-evidence')
    const producer = await seedRun(pool, { userId, issueId, botId, ...input.review, prompt: 'Implement the fixture', status: 'queued' })
    const first = await store.apply(userId, factoryBinding(task), task.attemptId, { action: 'bind_run', runId: producer })
    const sha = 'd'.repeat(40), sessionId = randomUUID(), environment = 'fixture'
    await drizzle(pool).update(agentRuns).set({ status: 'succeeded', stopReason: 'submitted', sessionId,
      startedAt: new Date(), finishedAt: new Date(), report: { ...emptyRunReport('Candidate ready'), sourceCommit: sha,
        publish: { commit: sha }, verify: { status: 'passed' } } })
      .where(and(eq(agentRuns.userId, userId), eq(agentRuns.id, producer)))
    await addFactoryVisualEvidence(pool, producer)
    let state = await store.apply(userId, factoryBinding(first.task), randomUUID(), { action: 'candidate', runId: producer,
      candidate: { sha, repository: 'fixture/repo', environment, scope: 'fixture' } })
    state = await store.apply(userId, factoryBinding(state.task), randomUUID(), { action: 'finish', status: 'passed',
      reason: 'Fixture implementation ready', evidence: [{ artifact: 'run-report:' + producer, kind: 'report', runId: producer,
        sessionId, candidateId: state.task.candidateId, sha, environment, recordedAt: new Date().toISOString() }], output: {} })
    task = (await store.apply(userId, factoryBinding(state.task), randomUUID(), { action: 'advance',
      stage: 'review', reason: 'Independent review of the fixture candidate' })).task
  }
  return (await store.apply(userId, factoryBinding(task), task.attemptId, { action: 'bind_run', runId })).task
}
