import 'server-only'
import { and, eq, or, sql } from 'drizzle-orm'
import { afterJob } from '@/lib/background'
import { agentRuns, devices, runCaptures } from '@/lib/db/schema'
import { liveGoalDeviceClaim, type GoalDeviceClaim } from '@/lib/thread-goal-completion'

/** Finish this authenticated run's recording before its terminal event is
 * visible to Factory or PR publication. Remote IO stays outside the completion
 * transaction; a failed capture remains failed and cannot satisfy handoff. */
export async function finishOwnedRunRecordings(userId: string, runId: string, scopeDeviceId?: string | null, goalClaim?: GoalDeviceClaim) {
  const { db } = await import('@/lib/db')
  const [recording] = await db.select({ id: runCaptures.id }).from(runCaptures)
    .innerJoin(agentRuns, and(eq(agentRuns.id, runCaptures.runId), eq(agentRuns.userId, runCaptures.userId)))
    .innerJoin(devices, and(eq(devices.id, agentRuns.deviceId), eq(devices.ownerId, agentRuns.userId)))
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(runCaptures.status, 'recording'),
      scopeDeviceId ? eq(devices.id, scopeDeviceId) : undefined,
      goalClaim ? or(sql`(${agentRuns.agentDefinition}->'codexGoal') IS NULL`, liveGoalDeviceClaim(goalClaim)) : undefined)).limit(1)
  if (!recording) return
  const { screenCaptures } = await import('./screen')
  await screenCaptures.stopRunRecordings([runId])
}

/**
 * When runs end, however they end, stop the screen recordings they left
 * going and keep what was recorded. Runs after the response; never holds up
 * or fails the run's own ending.
 */
export function stopRecordingsAfter(runIds: readonly string[]) {
  const stop = async () => {
    try {
      const { runRecordings } = await import('./store')
      if (!(await runRecordings(runIds)).length) return
      const { screenCaptures } = await import('./screen')
      await screenCaptures.stopRunRecordings(runIds)
    } catch (error) {
      console.error('Could not stop run recordings', { name: error instanceof Error ? error.name : 'UnknownError' })
    }
  }
  // Outside a request (a script, a test) there is no `after`; run it detached.
  afterJob('after:stop-recordings', stop, { orRun: true })
}
