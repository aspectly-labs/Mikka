import { withDeviceRoute } from '@/lib/device-route'
import { RouteResponse } from '@/lib/server-runtime/server'
import { afterJob } from '@/lib/background'
import { and, eq } from 'drizzle-orm'
import { runCompleteRequest } from '@mikka/protocol/run'
import { completionFailureDetails } from '@/lib/run-failure-details'
import { authenticateDevice } from '@/lib/device-link'
import { persistRunCompletion } from '@/lib/run-publications'
import { startRunPublication } from '@/lib/run-publication-workflow'
import { wakeCoordinator } from '@/lib/coordinator/wake'
import { stopRecordingsAfter } from '@/lib/captures/run-end'
import { db } from '@/lib/db'
import { agentRuns, devices } from '@/lib/db/schema'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { ImprovementError } from '@/lib/self-improvement/contract'
import { secretMaskerFor } from '@/lib/secrets/runtime'
import { maskDeep } from '@/lib/secrets/mask'
import { judgeRunOutcome } from '@/lib/run-outcome-judge'

// The run's bounded recording finalizer finishes before its terminal receipt.
export const maxDuration = 120

/** The first completion is immutable; retries also recover a failed enqueue. */
async function handlePOST(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  const caller = await authenticateDevice(request)
  if (!caller) return RouteResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { runId } = await params
  const rawBody = await request.json().catch(() => {
    // boundary-fallback: malformed JSON replay still runs the completed-run idempotency check before returning 400
    return null
  })
  const parsed = runCompleteRequest.safeParse(rawBody)
  if (!parsed.success) {
    // A malformed replay cannot change a completed run. Preserve the daemon's
    // idempotent acknowledgement without skipping valid publication retries.
    const [ended] = await db.select({ status: agentRuns.status }).from(agentRuns).innerJoin(devices, eq(devices.id, agentRuns.deviceId))
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, caller.userId), eq(devices.ownerId, caller.userId), ...(caller.scopeDeviceId ? [eq(devices.id, caller.scopeDeviceId)] : []))).limit(1)
    if (ended && !(UNFINISHED_RUN_STATUSES as readonly string[]).includes(ended.status)) return new RouteResponse(null, { status: 204 })
    return RouteResponse.json({ error: 'Invalid completion.' }, { status: 400 })
  }
  let result: Awaited<ReturnType<typeof persistRunCompletion>>
  // 4e2 ②: report / error text from a cloud worker is masked before it is stored.
  const failureDetails = completionFailureDetails(parsed.data, runId)
  const { failureDetails: _suppliedFailure, ...body } = parsed.data
  const completion = maskDeep({ ...body, ...(failureDetails ? { failureDetails } : {}) }, await secretMaskerFor({ workspaceId: caller.scopeWorkspaceId, ownerId: caller.userId }))
  try { result = await persistRunCompletion(caller.userId, runId, completion, caller.scopeDeviceId, caller) }
  catch (error) {
    if (error instanceof ImprovementError) return RouteResponse.json({ error: error.code }, { status: 409 })
    throw error
  }
  if (!result) return RouteResponse.json({ error: 'Unknown run.' }, { status: 404 })
  stopRecordingsAfter([runId])
  if (result.publicationPending) {
    try { await startRunPublication(runId) }
    catch { return RouteResponse.json({ error: 'Result publication is temporarily unavailable.' }, { status: 503, headers: { 'Retry-After': '15' } }) }
  } else {
    afterJob('after:coordinator-wake', () => wakeCoordinator(result.userId))
    // How it came out, for the right column (R-52); a run still publishing is judged by the minute sweep.
    afterJob('after:run-outcome-judge', () => judgeRunOutcome(runId).catch(() => {
      // boundary-fallback: optional post-run LLM outcome judge fails soft and is retried by the minute recovery sweep
      return null
    }))
  }
  return new RouteResponse(null, { status: 204 })
}

export const POST = withDeviceRoute(handlePOST)
