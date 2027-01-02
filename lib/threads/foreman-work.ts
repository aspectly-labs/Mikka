import 'server-only'
import { assertThreadRepositoryAccess } from '../project-resources/thread-repositories'
import { and, eq, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { agentRuns, devices } from '../db/schema'
import { assignedTaskWorker } from '../coordinator/task-worker'
import type { TaskDestination } from '../task-destination'
import type { ThreadForemanInput } from '../eve/foreman/contract'
import { readOwnedThread } from '../thread-lifecycle-owner'
import { enqueueThreadWorker, wakeThreadExecution } from './standalone'
import type { Delegation } from '../factory/foreman-decision'
import type { AcceptedWork } from '../tenant-data/foreman-work'
import { foremanSettings } from './foreman-input'
import { formatReferencedFilesContext, pinnedThreadRepositories } from './repo-file-mentions'

export type WorkerRequest = {
  request_id: string
  request_hash: string
  settings: unknown
  environment_id: string
  message: string
  acceptedWork?: AcceptedWork
}

async function executionTarget(client:PoolClient, scope:ThreadForemanInput, decision:Delegation, authorizedMachine?: TaskDestination):Promise<TaskDestination> {
  const prior=decision.continuation
  if (!prior) {
    if (authorizedMachine) return authorizedMachine
    const {worker}=await assignedTaskWorker(client,scope,decision.stage)
    if(!worker) throw new ActionFailureError('executionPlaceInvalid')
    return worker.machine
  }
  // A change to a Worker's defaults affects the next assignment only.
  // Current work retains the exact producer, even when a reviewer ran last.
  const id=prior.stage==='review' ? prior.producerRunId : prior.runId
  if(!id) throw new ActionFailureError('threadCannotContinue')
  const [run]=await drizzle(client).select({kind:devices.kind,deviceId:devices.id,agentId:agentRuns.agentId})
    .from(agentRuns).innerJoin(devices,and(eq(devices.id,agentRuns.deviceId),eq(devices.ownerId,scope.ownerId),
      eq(devices.enabled,true),isNull(devices.removedAt)))
    .where(and(eq(agentRuns.id,id),eq(agentRuns.threadId,scope.threadId),eq(agentRuns.userId,scope.ownerId),
      eq(agentRuns.workspaceId,scope.workspaceId),eq(agentRuns.botId,scope.botId),isNull(agentRuns.deletedAt))).for('share')
  if(!run) throw new ActionFailureError('executionPlaceInvalid')
  return run.kind==='cloud' ? {kind:'cloud'} : {kind:'device',deviceId:run.deviceId,agentId:run.agentId}
}

// The model can describe the work. It cannot choose a computer, payer,
// credential, Factory, repository, publication type or approval policy.
export async function enqueueForemanWork(client: PoolClient, input: ThreadForemanInput, row: WorkerRequest, decision:Delegation, workerBrief?:string) {
  const { ownerId: userId, workspaceId, botId, threadId, attemptId } = input
  const { repositoryKey: requestedRepo, repositories, referencedFiles, delivery, workerModel, automation, branchContext, machine: authorizedMachine, model: requestedModel } = foremanSettings.parse(row.settings)
  const repositoryKey = requestedRepo ?? automation?.repositoryKey
  const branchTranscript = !decision.continuation ? branchContext?.transcript : undefined
  if (repositories) await assertThreadRepositoryAccess(userId, repositories)
  const referencedFilesContext = referencedFiles?.length
    ? await formatReferencedFilesContext(
        userId,
        workspaceId,
        referencedFiles,
        pinnedThreadRepositories({ repositories, repositoryKey, automation }),
        { fetchSnippets: false },
      ) ?? undefined
    : undefined
  const sealedReadOnly = Boolean(automation?.codeReview || automation?.readOnly || automation?.factoryExecution.readOnly)
  const initialOverride = !decision.continuation && (authorizedMachine !== undefined || requestedModel !== undefined)
  const machine=await executionTarget(client,input,decision,authorizedMachine)
  const key = 'standalone:' + row.request_id
  const message = row.message
  const brief = workerBrief?.trim() && workerBrief.trim() !== message.trim() ? workerBrief.trim() : undefined
  const target = {
    userId, workspaceId, threadId, botId, machine, repositoryKey, repositories, environmentId: row.environment_id, message, workerBrief: brief,
    ...(initialOverride && requestedModel ? { requestedModel } : {}),
    ...(initialOverride ? { directOverride: true as const } : {}),
  }
  const chain = await readOwnedThread(client, { ownerId: userId, workspaceId, threadId })
  if (decision.continuation?.runId !== chain?.latestRunId) throw new ActionFailureError('threadReplaced')
  if (decision.continuation?.issueId || row.acceptedWork || delivery || decision.needsSpec || automation?.codeReview || (automation && repositoryKey)) {
    if (decision.stage!=='spec' && decision.stage!=='execute') throw new ActionFailureError('threadCannotContinue')
    if (delivery && !repositoryKey) throw new ActionFailureError('threadCannotContinue')
    const { queueRepositoryThread } = await import('./queue-repository')
    const queued = await queueRepositoryThread(client, {
      ...target, workerModel, delegation:decision, key, fingerprint: row.request_hash,
      previousRunId: chain?.latestRunId, foremanAttemptId: attemptId, ownerMessage: row.message, acceptedWork:row.acceptedWork,
      automation, branchContext: branchTranscript, referencedFilesContext,
    })
    return workerWake(queued.runId, true)
  }
  if (decision.stage!=='execute') throw new ActionFailureError('threadCannotContinue')
  if (!chain) {
    const id = await enqueueThreadWorker(client, {
      ...target, readOnly: sealedReadOnly, scheduleEvidence: automation?.event, branchContext: branchTranscript, referencedFilesContext,
    }, key, row.request_hash, attemptId)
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
    ...target, machine: destination, sourceRun, readOnly: sealedReadOnly, scheduleEvidence: automation?.event, referencedFilesContext,
  }, 'thread:' + sourceRun.id + ':' + attemptId, row.request_hash, attemptId)
  return workerWake(id, false)

  function workerWake(runId: string, repository: boolean) {
    const device = machine?.kind === 'device' ? machine.deviceId : null
    return { runId, deviceId: device, wake: () => wakeThreadExecution(userId, workspaceId, runId, device, repository ? 'factoryPending' : 'standalonePending') }
  }
}
