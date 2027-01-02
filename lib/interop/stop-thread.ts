import 'server-only'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { requestRunStop } from '@/lib/agent-runs'
import { db, pool } from '@/lib/db'
import { agentRuns, factoryThreadTurns, threads } from '@/lib/db/schema'
import { readOwnedThread } from '@/lib/thread-lifecycle-owner'
import { stopForemanTurn } from '@/lib/threads/foreman-runtime'
import { InteropError } from './errors'
import { admitPrincipal, type InteropPrincipal } from './principal'
import { publishThreadStream } from './thread-stream'

const uuid = z.uuid()

export interface StopInteropThreadResult {
  threadId: string
  stopped: boolean
  alreadyIdle: boolean
  stoppedRunIds: string[]
  stoppedTurnId: string | null
}

/**
 * Stops an owned Thread through the same canonical Foreman (`stopForemanTurn`)
 * and Worker (`requestRunStop`) primitives used by the web UI.
 *
 * Accepts either a Thread ID or any run UUID belonging to that Thread.
 * Cross-tenant, foreign, missing, archived, or soft-deleted threads fail closed
 * with `interop_not_found`. Stopping an already-idle owned Thread is idempotent.
 */
export async function stopInteropThread(
  principal: Extract<InteropPrincipal, { kind: 'account' }>,
  runId: string,
): Promise<StopInteropThreadResult> {
  if (!uuid.safeParse(runId).success) throw new InteropError('interop_not_found')
  await admitPrincipal(principal)
  const { userId, workspaceId } = principal
  const normalizedId = runId.toLowerCase()

  const chain = await readOwnedThread(pool, { ownerId: userId, workspaceId, runId: normalizedId })
  const threadId = chain?.threadId ?? normalizedId

  const [threadRow] = await db
    .select({ id: threads.id, ownerId: threads.ownerId, kind: threads.kind, archivedAt: threads.archivedAt })
    .from(threads)
    .where(and(eq(threads.id, threadId), eq(threads.workspaceId, workspaceId)))
    .limit(1)

  if (chain) {
    const [rootRun] = await db
      .select({ deletedAt: agentRuns.deletedAt })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, chain.rootRunId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId)))
      .limit(1)
    if (
      !rootRun
      || rootRun.deletedAt !== null
      || threadRow?.archivedAt != null
      || (threadRow?.ownerId && threadRow.ownerId !== userId)
    ) {
      throw new InteropError('interop_not_found')
    }
  } else if (!threadRow || threadRow.ownerId !== userId || threadRow.archivedAt !== null || threadRow.kind !== 'work') {
    throw new InteropError('interop_not_found')
  }

  const [activeTurn] = await db
    .select({ attemptId: factoryThreadTurns.attemptId })
    .from(factoryThreadTurns)
    .where(and(
      eq(factoryThreadTurns.threadId, threadId),
      eq(factoryThreadTurns.ownerId, userId),
      eq(factoryThreadTurns.workspaceId, workspaceId),
      isNull(factoryThreadTurns.outcome),
    ))
    .limit(1)

  if (activeTurn) {
    try {
      const stopped = await stopForemanTurn(userId, workspaceId, threadId, activeTurn.attemptId)
      if (chain) publishThreadStream(chain.rootRunId, { kind: 'status', runId: chain.latestRunId })
      return {
        threadId,
        stopped: true,
        alreadyIdle: false,
        stoppedRunIds: stopped.stoppedRunIds,
        stoppedTurnId: stopped.stoppedTurnId,
      }
    } catch (error) {
      if (!(error instanceof ActionFailureError && error.code === 'threadReplaced')) throw error
      // The Foreman turn settled concurrently; fall through to check whether a worker run started.
    }
  }

  const latestChain = activeTurn
    ? await readOwnedThread(pool, { ownerId: userId, workspaceId, threadId })
    : chain
  const hasUnfinishedRun = Boolean(
    latestChain?.attempts.some(attempt => UNFINISHED_RUN_STATUSES.some(status => status === attempt.status)),
  )

  if (latestChain && hasUnfinishedRun) {
    try {
      const { stoppedRunIds } = await requestRunStop(userId, latestChain.latestRunId, 'chain')
      publishThreadStream(latestChain.rootRunId, { kind: 'status', runId: latestChain.latestRunId })
      return {
        threadId,
        stopped: true,
        alreadyIdle: false,
        stoppedRunIds,
        stoppedTurnId: null,
      }
    } catch (error) {
      if (error instanceof ActionFailureError && error.code === 'runChainEnded') {
        return { threadId, stopped: false, alreadyIdle: true, stoppedRunIds: [], stoppedTurnId: null }
      }
      if (error instanceof ActionFailureError && (error.code === 'runNotFound' || error.code === 'workspaceAccessDenied')) {
        throw new InteropError('interop_not_found', { cause: error })
      }
      throw error
    }
  }

  return {
    threadId,
    stopped: false,
    alreadyIdle: true,
    stoppedRunIds: [],
    stoppedTurnId: null,
  }
}
