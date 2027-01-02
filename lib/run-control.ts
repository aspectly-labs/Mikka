import { isDeepStrictEqual } from 'node:util'
import { syncDirectTurn } from './factory/direct-turn-store'
import { MAILBOX_NOTIFICATION_LIMIT } from './mailbox-notification-budget'
import { and, eq, sql } from 'drizzle-orm'
import { ActionFailureError } from './action-error'
import { agentRuns, bots, deviceRepos, runMessages } from './db/schema'
import { matchesRepositoryAdmission } from './repository-admission'
import { replyCapabilities } from './tenant-data/standalone-replies'
import { standaloneRunBinding } from './tenant-data/thread-bindings'
import { ownsCloudTaskWorkspace } from './computer/cloud-task-target'
import { remoteKey } from '@mikka/protocol/repository'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'
import type { db } from './db'
import { notifyDeviceWork } from './device-gateway-notify'
import { afterDatabaseCommit } from './db/commit-effects'
import { runChanged } from './live/panels'
import { runListChanged } from './live/lists'
import { pristineNativeThreadPlaceholderSql, retireNativePlaceholderLifecycleSql } from './computer/queued-thread-placeholder'

type RunControlDatabase = Pick<typeof db, 'transaction'>
type RunMessageWriter = Pick<typeof db, 'select' | 'insert' | 'execute'>
type SupersededFactoryQueue = Readonly<{ taskId: string; workspaceId: string }>

// Only Codex exposes a native active-turn steer receipt.
export async function assertActiveTurnSteer(tx: Pick<RunMessageWriter, 'execute'>, userId: string, runId: string) {
  const { rows: [run] } = await tx.execute(replyCapabilities(userId, runId))
  if (run?.status !== 'running' || run.stopRequestedAt || run.harness !== 'codex' || !run.canSteer)
    throw new ActionFailureError('threadDeliveryUnavailable')
}

/** Lock the owned run before checking its state so completion and messages serialize. */
export async function sendOwnedRunMessage(database: RunControlDatabase, userId: string, input: { runId: string; text: string; messageId?: string }, origin: 'user' | 'peer' = 'user') {
  const deviceId = await database.transaction(tx => sendOwnedRunMessageInTransaction(tx, userId, input, origin))
  notifyDeviceWork(deviceId)
}

/** Compose with an existing authorization transaction. The caller owns its
 * commit and the subsequent device wake; no second inbox or nested commit. */
export async function sendOwnedRunMessageInTransaction(tx: RunMessageWriter, userId: string,
  input: { runId: string; text: string; messageId?: string; fileContext?: typeof runMessages.$inferInsert.fileContext }, origin: 'user' | 'peer' = 'user') {
  const [run] = await tx.select({ id: agentRuns.id, status: agentRuns.status, stopRequestedAt: agentRuns.stopRequestedAt,
    agentDefinition: agentRuns.agentDefinition, deviceRepoId: agentRuns.deviceRepoId, deviceId: agentRuns.deviceId,
    issueId: agentRuns.issueId, threadId: agentRuns.threadId, agentId: agentRuns.agentId, botId: agentRuns.botId, workspaceId: agentRuns.workspaceId })
    .from(agentRuns).where(and(eq(agentRuns.id, input.runId), eq(agentRuns.userId, userId))).limit(1).for('update')
  if (!run) throw new ActionFailureError('runNotFound')
  if (input.messageId) {
    const [prior] = await tx.select().from(runMessages).where(eq(runMessages.id, input.messageId)).limit(1)
    if (prior) {
      if (prior.runId !== run.id || prior.userId !== userId || prior.origin !== (origin === 'user' ? 'owner' : 'peer')
        || prior.text !== input.text
        || !isDeepStrictEqual(prior.fileContext, input.fileContext ?? null)) throw new ActionFailureError('submissionConflict')
      return null
    }
  }
  if (run.stopRequestedAt || !UNFINISHED_RUN_STATUSES.some(status => status === run.status)) throw new ActionFailureError('runNotFound')
  if (run.deviceRepoId) {
    const standalone = !run.issueId && run.threadId && run.workspaceId
      ? standaloneRunBinding(userId, run.workspaceId, run.id) : null
    const [repo] = await tx.select().from(deviceRepos).where(and(
      eq(deviceRepos.id, run.deviceRepoId), eq(deviceRepos.userId, userId),
      standalone ? sql`(${standalone})=${run.threadId}` : undefined,
    )).limit(1)
    if (!repo) throw new ActionFailureError('runInvalid')
    const execution = run.agentDefinition?.projectExecution
    const isolated = execution?.repositoryKey === null && repo.remoteUrl === null && (standalone
      ? repo.localPath === null && repo.baseBranch === null && repo.repoPath === `thread:${run.threadId}`
      : run.issueId && run.workspaceId === execution.workspaceId &&
        await ownsCloudTaskWorkspace(tx, { userId, workspaceId: run.workspaceId }, run.id))
    if ((!repo.remoteUrl && !isolated) || (standalone && repo.deviceId !== run.deviceId))
      throw new ActionFailureError('runInvalid')
    let key: string | undefined
    try { if (repo.remoteUrl) key = remoteKey(repo.remoteUrl) } catch (error) { throw new ActionFailureError('runInvalid', undefined, undefined, { cause: error }) }
    if (standalone && !isolated && (key !== execution?.repositoryKey || repo.repoPath !== key)) throw new ActionFailureError('runInvalid')
    // The receipt binds the task to its repository and branch.
    const receipt = run.agentDefinition?.repositoryAdmission
    if (receipt) {
      if (!key || !repo.remoteUrl) throw new ActionFailureError('runInvalid')
      const [bot] = run.botId ? await tx.select().from(bots).where(and(eq(bots.id, run.botId), eq(bots.ownerId, userId))).for('share') : []
      if ((run.botId && bot?.workspaceId !== run.workspaceId) || !run.issueId || !run.deviceId || repo.deviceId !== run.deviceId || repo.repoPath !== key || !matchesRepositoryAdmission(receipt, { userId, issueId: run.issueId, deviceId: run.deviceId, agentId: run.agentId,
        remoteKey: key, remoteUrl: repo.remoteUrl, targetBranch: receipt.targetBranch, workspaceId: run.workspaceId ?? undefined, workspaceLinked: receipt.workspaceLinked, requestEventId: receipt.requestEventId })
        || !await (await import('./run-admission-store')).acceptedEventStillMatches(receipt, run.botId, tx)) throw new ActionFailureError('runInvalid')
    }
  }
  const id = input.messageId ?? crypto.randomUUID()
  await tx.insert(runMessages).values({ id, runId: run.id, userId, text: input.text,
    fileContext: input.fileContext,
    origin: origin === 'user' ? 'owner' : 'peer', mailboxWakeDepth: origin === 'user' ? -1 : MAILBOX_NOTIFICATION_LIMIT })
  await runChanged(tx, run.id)
  return run.deviceId
}

/** Stop requests preserve the original timestamp. A queue without native
 * custody can stop in this transaction; an allocated machine owns its ACK.
 * True means this call ended the Run; invoke afterRunEnded after commit. */
export async function stopOwnedRun(database: RunControlDatabase, userId: string, runId: string, explicitStopRequested = false,
  supersededFactoryQueue?: SupersededFactoryQueue): Promise<boolean> {
  let ended = false
  await database.transaction(async tx => {
    const [run] = await tx.select({ id: agentRuns.id, issueId: agentRuns.issueId, status: agentRuns.status, pauseReason: agentRuns.pauseReason,
      stopRequestedAt: agentRuns.stopRequestedAt, deviceId: agentRuns.deviceId, workspaceId: agentRuns.workspaceId })
      .from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId))).limit(1).for('update')
    if (!run || !UNFINISHED_RUN_STATUSES.some(status => status === run.status)) throw new ActionFailureError('runNotFound')
    const now = new Date()
    // A queued cloud run with a thread_machines binding may already hold (or be acquiring) a
    // sandbox. Ending it here would skip machine release, so it keeps the stop-request path
    // and the machine lifecycle acknowledges it. (Follow-up: release the binding directly.)
    let machineBound = run.status === 'queued'
      && (await tx.execute(sql`SELECT 1 FROM thread_machines WHERE "runId"=${runId} LIMIT 1`)).rows.length > 0
    // Request replacement composes under its Task and pre-fenced Run; leave
    // non-machine and actually allocated Runs to their existing stop owner.
    if (supersededFactoryQueue && !machineBound) return false
    const queueWorkspace = supersededFactoryQueue?.workspaceId ?? (explicitStopRequested ? run.workspaceId : null)
    let nativePlaceholderEnded = false
    if (machineBound && queueWorkspace) {
      // Owner replacement and explicit Stop can fence a passive observer.
      // Neither can end a Run whose exact reservation has native custody.
      const endedPlaceholder = await tx.execute(sql`UPDATE thread_machines m
        SET state='ended',"endedAt"=now(),"lifecycleAt"=NULL,lifecycle=${sql.raw(retireNativePlaceholderLifecycleSql)}
        FROM agent_runs r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=r."workspaceId"
        WHERE r.id=${runId} AND r."userId"=${userId} AND r."workspaceId"=${queueWorkspace} AND r.status='queued'
          AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL AND r."worktreePath" IS NULL
          AND r."finishedAt" IS NULL AND r."leaseExpiresAt" IS NULL AND r."questionContinuation" IS NULL AND r."deletedAt" IS NULL
          AND (${explicitStopRequested} OR r."stopRequestedAt" IS NOT NULL)
          AND EXISTS (SELECT 1 FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId"
            WHERE a."runId"=r.id AND t.id=COALESCE(${supersededFactoryQueue?.taskId ?? null}::uuid,t.id)
              AND t."userId"=r."userId" AND t."workspaceId"=r."workspaceId" AND t."issueId"=r."issueId")
          AND m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=r."workspaceId" AND m."botId"=b."botId"
          AND (${sql.raw(pristineNativeThreadPlaceholderSql)})
        RETURNING m."runId"`)
      if (!endedPlaceholder.rowCount && supersededFactoryQueue) return false
      nativePlaceholderEnded = Boolean(endedPlaceholder.rowCount)
      if (nativePlaceholderEnded) machineBound = false
    }
    // A run paused on its quota has no machine working on it: it ends here too.
    const quotaPaused = run.status === 'paused' && run.pauseReason === 'quota_exhausted'
    if ((run.status === 'queued' && !machineBound) || quotaPaused) {
      await tx.update(agentRuns).set({ status: 'stopped', pauseReason: null, stopRequestedAt: run.stopRequestedAt ?? now, finishedAt: now, updatedAt: now,
        ...(nativePlaceholderEnded && explicitStopRequested ? { explicitStopRequested: true } : {}) })
        .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
      await runListChanged(tx, runId)
      ended = true
      if (!run.issueId) await syncDirectTurn(tx, runId, userId)
      await runChanged(tx, runId)
      return true
    }
    if (run.stopRequestedAt) return false
    await tx.update(agentRuns).set({ stopRequestedAt: now, explicitStopRequested, updatedAt: now })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
    await runListChanged(tx, runId)
    afterDatabaseCommit(tx, `stop:${runId}`, () => notifyDeviceWork(run.deviceId))
    await runChanged(tx, runId)
    return false
  })
  return ended
}
