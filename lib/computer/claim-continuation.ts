import 'server-only'
import { and, desc, eq, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { isDeepStrictEqual } from 'node:util'
import { isClaudeGoalControl } from '@mikka/protocol/slash-commands'
import { workerDefinitionDigest } from '@/lib/agent-kit/worker-digest'
import { db, pool } from '@/lib/db'
import { agentRuns } from '@/lib/db/schema'
import { profileNativeSessionMatches } from '@/lib/factory/profile-native-session'
import { latestCheckpoint } from '@/lib/run-leases'
import { checkpointRecoveryError } from '@/lib/run-retry'

type Run = typeof agentRuns.$inferSelect
type Claim = { run: Run; agent: { harness: string }; harness: string; standalone: boolean }

const sourceFields = {
  id: agentRuns.id, baseBranch: agentRuns.baseBranch, sessionId: agentRuns.sessionId, deviceId: agentRuns.deviceId,
  agentId: agentRuns.agentId, agentDefinition: agentRuns.agentDefinition, deviceRepoId: agentRuns.deviceRepoId,
  startedAt: agentRuns.startedAt, deviceTokenId: agentRuns.deviceTokenId, worktreePath: agentRuns.worktreePath,
  status: agentRuns.status,
}

function sourceScope(run: Run) {
  return and(eq(agentRuns.userId, run.userId), run.issueId ? eq(agentRuns.issueId, run.issueId) : and(
    isNull(agentRuns.issueId), eq(agentRuns.threadId, run.threadId!), eq(agentRuns.workspaceId, run.workspaceId!), isNull(agentRuns.deletedAt)))
}

function nativeSession({ run, agent, harness, standalone }: Claim, source?: Pick<Run, 'sessionId' | 'agentDefinition' | 'agentId'>) {
  if (!source?.sessionId) return
  const previous = source.agentDefinition, definition = run.agentDefinition
  const priorHarness = previous?.harness ?? (previous == null && source.agentId === run.agentId ? agent.harness : undefined)
  if (priorHarness !== harness) return
  const matches = standalone
    ? previous?.executionIdentity && definition?.executionIdentity &&
      isDeepStrictEqual(previous.executionIdentity, definition.executionIdentity) &&
      workerDefinitionDigest(previous) === workerDefinitionDigest(definition)
    : profileNativeSessionMatches(previous, definition)
  return matches ? source.sessionId : undefined
}

export async function readClaimContinuation(claim: Claim) {
  const { run, standalone } = claim
  const projectEnvironment = run.agentDefinition?.projectExecution?.environment
  const version = !run.retryOf && run.continuesRunId && (await pool.query(
    'SELECT 1 FROM thread_reply_versions WHERE "resultRunId"=$1 AND "userId"=$2 AND "workspaceId"=$3', [run.id, run.userId, run.workspaceId])).rowCount
  // #4072. Claim timestamps already exist before a workspace is prepared.
  // Only an acknowledged cancellation can supersede that evidence.
  const prelaunchWorkspace = sql<string | null>`CASE WHEN
    ${agentRuns.status} = 'cancelled' AND ${agentRuns.stopReason} = 'cancelled'
    AND ${agentRuns.stopRequestedAt} IS NOT NULL AND ${agentRuns.sessionId} IS NULL
    AND ${agentRuns.report} #>> '{safePoint,session}' = 'not_started'
    AND ${agentRuns.report} #>> '{safePoint,checkpoint}' = 'unavailable'
    THEN ${agentRuns.report} #>> '{safePoint,workspace}' END`
  const [parent] = !version && !run.retryOf && run.continuesRunId
    ? await db.select({ ...sourceFields, prelaunchWorkspace }).from(agentRuns)
      .where(and(eq(agentRuns.id, run.continuesRunId), sourceScope(run))).limit(1)
    : []
  if (standalone && !run.retryOf && run.continuesRunId && !parent)
    return { error: 'Thread source unavailable.' }
  // A cancelled queue entry or failed provisioning never reached a daemon.
  // Keep its history, but resume only the last workspace that actually ran.
  const unclaimed = standalone && parent && (parent.status === 'failed' || parent.status === 'stopped' || parent.status === 'cancelled') &&
    !parent.startedAt && !parent.deviceTokenId && !parent.sessionId && !parent.worktreePath
  // A ready first checkout is itself a resume target. Later preparations
  // use that same checkout, so prefer the last executed run (and its own
  // session ID), falling back to the earliest ready checkout if none ran.
  const revisitSource = standalone && (unclaimed || parent?.prelaunchWorkspace === 'absent' || parent?.prelaunchWorkspace === 'ready')
  const ready = sql`${prelaunchWorkspace} = 'ready'`
  const [source] = revisitSource
    ? await db.select(sourceFields).from(agentRuns).where(and(sourceScope(run),
      ne(agentRuns.id, run.id), sql`${prelaunchWorkspace} IS DISTINCT FROM 'absent'`,
      or(ready, isNotNull(agentRuns.startedAt), isNotNull(agentRuns.deviceTokenId),
        isNotNull(agentRuns.sessionId), isNotNull(agentRuns.worktreePath), eq(agentRuns.status, 'succeeded'))))
      .orderBy(sql`CASE WHEN ${ready} THEN ${agentRuns.createdAt} END ASC NULLS FIRST`,
        desc(agentRuns.createdAt), desc(agentRuns.id)).limit(1)
    : [parent]
  const previousEnvironment = source?.agentDefinition?.projectExecution?.environment
  const freshEnvironmentCheckout = Boolean(source && (source.baseBranch !== run.baseBranch ||
    previousEnvironment?.id !== projectEnvironment?.id || previousEnvironment?.revision !== projectEnvironment?.revision))
  if (standalone && source && (freshEnvironmentCheckout || source.deviceId !== run.deviceId || source.deviceRepoId !== run.deviceRepoId))
    return { error: 'Original thread workspace unavailable.', code: 'checkpointRecoveryUnavailable' }
  const earlier = freshEnvironmentCheckout ? undefined : source
  const resumeSessionId = earlier?.deviceId === run.deviceId ? nativeSession(claim, earlier) : undefined
  return { earlier, freshEnvironmentCheckout, resumeSessionId }
}

export async function readClaimRetry(claim: Claim) {
  const { run, standalone } = claim
  const [lost] = run.retryOf
    ? await db.select({ ...sourceFields, stopReason: agentRuns.stopReason, report: agentRuns.report }).from(agentRuns)
      .where(and(eq(agentRuns.id, run.retryOf), sourceScope(run))).limit(1)
    : []
  if (standalone && run.retryOf && !lost) return { error: 'Retry source unavailable.' }
  const lostControl = lost?.agentDefinition?.followUpControl
  if (isClaudeGoalControl(lost?.agentDefinition?.harness, lostControl)) return { claudeGoal: true as const }
  const providerCheckpointUnavailable = lost?.stopReason === 'provider_failure' && lost.report?.providerCheckpoint === 'unavailable'
  const resumeFrom = run.retryOf && !providerCheckpointUnavailable ? await latestCheckpoint(run.retryOf) : null
  const recoveryError = run.retryOf
    ? providerCheckpointUnavailable ? 'A usable final recovery snapshot is unavailable. Continue in the original worktree.'
      : checkpointRecoveryError(resumeFrom) ?? (!resumeFrom ? 'No uploaded recovery snapshot is available.' : null)
    : null
  const sameWorkspace = lost?.deviceId === run.deviceId && (!standalone ||
    (lost.deviceRepoId === run.deviceRepoId && lost.baseBranch === run.baseBranch &&
      isDeepStrictEqual(lost.agentDefinition?.projectExecution, run.agentDefinition?.projectExecution)))
  return { lost, lostControl, resumeFrom, recoveryError, sameWorkspace, resumeSessionId: sameWorkspace ? nativeSession(claim, lost) : undefined }
}
