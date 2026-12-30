import 'server-only'
import { and, eq, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { withDatabaseClient } from '../db'
import { agentRuns } from '../db/schema'
import type { ThreadForemanInput } from '../eve/foreman/contract'
import { readOwnedThread } from '../thread-lifecycle-owner'
import { enqueueThreadWorker, wakeThreadExecution } from './standalone'
import type { Delegation } from '../factory/foreman-decision'
import { foremanSettings } from './foreman-input'

export type WorkerRequest = {
  request_id: string
  request_hash: string
  settings: unknown
  environment_id: string
  message: string
}

// The model can describe the work. It cannot choose a computer, payer,
// credential, Factory, repository, publication type or approval policy.
export async function enqueueForemanWork(client: PoolClient, input: ThreadForemanInput, row: WorkerRequest, brief: string, decision:Delegation) {
  const { ownerId: userId, workspaceId, botId, threadId, attemptId } = input
  const { machine, repositoryKey, delivery, workerModel } = foremanSettings.parse(row.settings)
  if (!machine) throw new ActionFailureError('executionPlaceInvalid')
  if (machine.kind === 'device') {
    const usable = await client.query(`SELECT 1 FROM devices WHERE id=$1 AND "ownerId"=$2
      AND kind='local' AND enabled AND "removedAt" IS NULL FOR SHARE`, [machine.deviceId, userId])
    if (!usable.rowCount) throw new ActionFailureError('executionPlaceInvalid')
  }
  const key = 'standalone:' + row.request_id
  const message = row.message === brief ? row.message : row.message + '\n\n' + brief
  const target = { userId, workspaceId, threadId, botId, machine, environmentId: row.environment_id, message }
  const chain = await readOwnedThread(client, { ownerId: userId, workspaceId, threadId })
  if (decision.continuation?.runId !== chain?.latestRunId) throw new ActionFailureError('threadReplaced')
  if (decision.continuation?.issueId || delivery) {
    if (decision.stage!=='spec' && decision.stage!=='execute') throw new ActionFailureError('threadCannotContinue')
    if (!repositoryKey) throw new ActionFailureError('threadCannotContinue')
    const { queueRepositoryThread } = await import('./queue-repository')
    const queued = await withDatabaseClient(client, () => queueRepositoryThread(client, {
      ...target, repositoryKey, workerModel, delegation:decision, key, fingerprint: row.request_hash,
      previousRunId: chain?.latestRunId, foremanAttemptId: attemptId, ownerMessage: row.message,
    }))
    return workerWake(queued.runId, true)
  }
  if (decision.stage!=='execute') throw new ActionFailureError('threadCannotContinue')
  if (!chain) {
    const id = await enqueueThreadWorker(client, { ...target, repositoryKey }, key, row.request_hash, attemptId)
    return workerWake(id, false)
  }
  const [sourceRun] = await drizzle(client).select().from(agentRuns).where(and(
    eq(agentRuns.id, chain.latestRunId), eq(agentRuns.threadId, threadId),
    eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
    eq(agentRuns.botId, botId), isNull(agentRuns.issueId), isNull(agentRuns.deletedAt),
  )).for('update')
  if (!sourceRun || !sourceRun.finishedAt || UNFINISHED_RUN_STATUSES.some(status => status === sourceRun.status) ||
      (machine.kind === 'device' && machine.deviceId !== sourceRun.deviceId)) throw new ActionFailureError('threadCannotContinue')
  const destination = machine.kind === 'device' ? { ...machine, agentId: sourceRun.agentId } : machine
  const id = await enqueueThreadWorker(client, {
    ...target, machine: destination, sourceRun,
  }, 'thread:' + sourceRun.id + ':' + attemptId, row.request_hash, attemptId)
  return workerWake(id, false)

  function workerWake(runId: string, repository: boolean) {
    const device = machine?.kind === 'device' ? machine.deviceId : null
    return { runId, wake: () => wakeThreadExecution(userId, workspaceId, runId, device, repository ? 'factoryPending' : 'standalonePending') }
  }
}
