import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, factoryAttempts, runPublications } from '../../lib/db/schema'
import type { Pool } from 'pg'
import { MIN_DAEMON_VERSION } from '@mikka/protocol/device'
import { factoryResourceWorkspace } from './factory-resource-boundary'

/** Start the assigned local Worker, including its Factory claim and native session. */
export async function startFactoryRun(pool: Pool, userId: string, deviceId: string, runId: string) {
  const { guardFactoryClaim } = await import('../../lib/factory/runtime')
  const { claimLocalRun } = await import('../../lib/computer/claim')
  const { issueDeviceToken } = await import('../../lib/device-link')
  const { PATCH } = await import('../../app/v1/runs/[runId]/route')
  const [row] = await drizzle(pool).select({
    taskId: factoryAttempts.taskId, definition: agentRuns.agentDefinition, branch: runPublications.branch,
  }).from(agentRuns)
    .innerJoin(factoryAttempts, eq(factoryAttempts.runId, agentRuns.id))
    .leftJoin(runPublications, eq(runPublications.runId, agentRuns.id))
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.deviceId, deviceId)))
  const binding = row?.definition?.subscription?.bindingId
  assert.ok(binding)
  const claimed = await factoryResourceWorkspace(pool)(userId, row.taskId, () =>
    claimLocalRun(pool, runId, deviceId, new Date(Date.now() + 90_000), binding,
      async tx => { await guardFactoryClaim(tx, userId, deviceId, runId) }))
  assert.equal(claimed, 'claimed')
  const token = await issueDeviceToken(userId)
  const started = await PATCH(new Request(`http://localhost/v1/runs/${runId}`, {
    method: 'PATCH', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
      'x-mikka-device-session': '1', 'x-mikka-client-version': MIN_DAEMON_VERSION },
    body: JSON.stringify({ state: 'running', sessionId: randomUUID() }),
  }), { params: Promise.resolve({ runId }) })
  assert.equal(started.status, 204)
  return row
}
