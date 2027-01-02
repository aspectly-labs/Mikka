import { existingIssue, bindEmptyWorkThread, type AcceptedWork } from '../tenant-data/foreman-work'
import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import type { Harness } from '@mikka/protocol/harness'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { ActionFailureError } from '@/lib/action-error'
import { activityActor } from '@/lib/activity-actor'
import { workerModelDispatchFromTarget } from '@/lib/agent-kit/worker'
import { readOwnedBotSettings } from '@/lib/bot-settings-store'
import { taskProviderSelectionConfigured } from '@/lib/cloud-computer/task-provider-admission'
import { ensureRecordedBotHarnessRuntime } from '@/lib/computer/bot-runtime-records'
import { ensureBotTaskRuntime } from '@/lib/computer/task-runtime'
import { resolveRepository } from '@/lib/coordinator/repository-resolution'
import { db, pool } from '@/lib/db'
import { agentRuns, coordinatorEvents } from '@/lib/db/schema'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { BUILTIN_AGENT_PROFILE_ID, resolveAgentProfileDispatch } from '@/lib/factory/agent-profile'
import { factoryEventId } from '@/lib/factory/event-id'
import { buildFactoryExecutionEnvelope } from '@/lib/factory/execution-envelope'
import { maskFactoryNote } from '@/lib/factory/note-mask'
import { queueFactoryCloudRun } from '@/lib/factory/queue-cloud'
import { queueTaskRun } from '@/lib/factory/queue-local'
import { factoryDispatchDatabase } from '@/lib/factory/transaction'
import { createIssueForUserInTransaction } from '@/lib/issue-create'
import { bindAgentToConnection, resolveModelDispatch } from '@/lib/model-dispatch'
import { jsonbPath, jsonbText } from '@/lib/primitives/jsonb-predicates'
import { backlogTaskDraft } from '@/lib/task-draft'
import { tiptapToText } from '@/lib/tiptap-text'
import type { ThreadModelChoice } from '@/lib/thread-model-choice'
import { repositoryWorkerChoice } from './repository-worker'
import type { StandaloneAdmission } from './standalone-input'
import { verifiedDelegation, type Delegation } from '../factory/foreman-decision'
import type { ForemanAutomation } from './foreman-input'

type RepositoryStart = Omit<StandaloneAdmission, 'sourceRun' | 'selection'> & {
  delegation: Delegation
  foremanAttemptId: string
  previousRunId?: string
  workerModel?: ThreadModelChoice
  ownerMessage?: string
  workerBrief?: string
  acceptedWork?: AcceptedWork
  automation?: ForemanAutomation
  branchContext?: string
  referencedFilesContext?: string
  key: string
  fingerprint: string
}

function repositoryDelegation(input: RepositoryStart) {
  const decision = verifiedDelegation(input.delegation)
  const freshDesktop = input.acceptedWork && !input.previousRunId && decision.outcome === 'deliverable'
  if (!input.foremanAttemptId || !input.threadId || input.previousRunId !== decision.continuation?.runId ||
      (input.acceptedWork && input.previousRunId) ||
      (input.workerModel && !input.previousRunId) || (!input.previousRunId && !['pull_request','answer','deliverable'].includes(decision.outcome)) ||
      (!input.repositoryKey && (input.machine.kind !== 'cloud' || (!freshDesktop &&
        (!decision.continuation?.issueId || decision.outcome === 'pull_request' || decision.stage !== 'execute')))) ||
      (decision.stage !== 'execute' && decision.stage !== 'spec'))
    throw new ActionFailureError('threadCannotContinue')
  return decision
}

/** The queued child must have taken the exact route Eve was granted. */
async function verifyQueuedStage(client: PoolClient, runId: string, sourceEventId: string, decision: Delegation) {
  const { digest, transitionIds, resumedVia } = decision
  const { rowCount } = await client.query(`SELECT 1 FROM factory_attempts a JOIN factory_tasks t
    ON t.id=a."taskId" AND t."attemptId"=a.id AND t.stage=a.stage AND t."sourceEventId"=$2
    WHERE a."runId"=$1 AND a.stage=$3 AND a.output->'blueprint'=$4::jsonb`,
    [runId, sourceEventId, decision.stage, { digest, transitionIds, resumedVia }])
  if (rowCount !== 1) throw new ActionFailureError('threadCannotContinue')
}

/** The Bot host supplies the registered agent for repository work.
 * A desktop continuation must already have its own registered checkout. */
async function cloudWorkspace(client: PoolClient, actor: { userId: string; workspaceId: string }, botId: string,
  harness: Harness, remote: string | undefined, continuation: Awaited<ReturnType<typeof repositoryWorkerChoice>>) {
  if (!remote && continuation) {
    if (!continuation.deviceRepoId) throw new ActionFailureError('threadCannotContinue')
    return { agentId: continuation.agentId, deviceRepoId: continuation.deviceRepoId }
  }
  if (remote) await ensureBotTaskRuntime(pool, actor, botId, client)
  const runtime = await ensureRecordedBotHarnessRuntime(client, actor, botId, harness, { freshTask: true })
  if (!runtime || (continuation && continuation.agentId !== runtime.agentId)) throw new ActionFailureError('executionPlaceInvalid')
  // A new desktop task starts from this Bot's registered private workspace.
  // Its own task machine is allocated after commit, independently of the old one.
  if (!remote) return { agentId:runtime.agentId, deviceRepoId:runtime.repoId }
  const repo = await ensureDeviceRepository(actor.userId, runtime.deviceId, remote, client)
  return { agentId: runtime.agentId, deviceRepoId: repo.id }
}

function repositoryExecutionEnvelope(input: {
  automation?: ForemanAutomation
  issueId: string
  outcome: Delegation['outcome']
  hasRepository: boolean
  needsSpec: boolean
  continuationReadOnly?: boolean
}) {
  const { automation, issueId, outcome, hasRepository, needsSpec, continuationReadOnly } = input
  const sealedReadOnly = Boolean(continuationReadOnly || automation?.codeReview || automation?.readOnly || automation?.factoryExecution.readOnly)
  const factoryExecution = automation
    ? buildFactoryExecutionEnvelope({
        entrypoint: 'automation', taskKind: 'dispatch_task', codeReview: Boolean(automation.codeReview),
        readOnly: sealedReadOnly, hasRepository, requestedOutcome: sealedReadOnly ? 'answer' : outcome,
        needsSpec: !sealedReadOnly && needsSpec,
      })
    : buildFactoryExecutionEnvelope({
        entrypoint: 'thread', issueId, requestedOutcome: outcome, hasRepository,
        needsSpec, readOnly: continuationReadOnly,
      })
  const scheduleMeta = automation ? {
    submissionId: automation.occurrenceId,
    schedule: {
      scheduleId: automation.scheduleId, occurrenceId: automation.occurrenceId,
      ...(automation.event ? { evidence: automation.event } : {}),
      ...(automation.codeReview ? { codeReview: true as const } : {}),
      ...(automation.source === 'webhook' ? { webhook: true as const }
        : automation.source === 'linear' ? { linear: true as const }
        : automation.source === 'slack' ? { slack: true as const }
        : automation.source === 'composio' ? { composio: true as const }
        : { event: true as const }),
    },
  } : undefined
  return { factoryExecution, scheduleMeta }
}

/** The caller owns the request lock, workspace lease and Factory transaction.
 * Only the admitted Factory queue can allocate this work thread. */
export async function queueRepositoryThread(client: PoolClient, input: RepositoryStart) {
  const { userId, workspaceId, botId, environmentId, machine, repositoryKey, message, key, automation } = input
  const decision = repositoryDelegation(input)
  const planning = decision.stage === 'spec'
  const { needsSpec } = decision
  const scope = { ownerId: userId, workspaceId, botId }
  const remote = repositoryKey?.slice('v2/github.com/'.length)
  if (repositoryKey !== undefined && (!remote || !repositoryKey.startsWith('v2/github.com/') ||
    !repositoryBindingMatches(repositoryKey, remote) || !('repo' in await resolveRepository(userId, remote))))
    throw new ActionFailureError('projectRepositoryDenied')

  // A team Task may be shared while its thread is private. Keep the person's
  // words in the authenticated source and run note, including on later stages.
  const issue = input.previousRunId ? await existingIssue(client, input) : await factoryDispatchDatabase(client).transaction(tx => createIssueForUserInTransaction(
    tx, userId, backlogTaskDraft(decision.outcome === 'pull_request' ? 'Pull request' : decision.outcome === 'answer' ? 'Report' : 'Deliverable', ''), activityActor(userId), { workspaceId },
  ))
  if (!issue) throw new ActionFailureError('runInvalid')
  const issueId = issue.id
  if (!input.previousRunId) {
    await bindEmptyWorkThread(client,{...scope,environmentId,threadId:input.threadId},issueId)
    if (automation) {
      const { recordScheduleSource } = await import('@/lib/schedules/store-queries')
      await recordScheduleSource(client, issueId, userId, workspaceId, automation.scheduleId)
    }
  }
  const sourceEventId = factoryEventId('thread-start', userId + ':' + key)
  const continuation = await repositoryWorkerChoice(client, input, issueId, decision)
  const previous = continuation?.previousRunId ?? input.previousRunId
  const defaults = continuation ? undefined : await readOwnedBotSettings(client, scope, botId)
  const { factoryExecution, scheduleMeta } = repositoryExecutionEnvelope({
    automation, issueId, outcome: decision.outcome, hasRepository: Boolean(remote), needsSpec,
    continuationReadOnly: continuation?.readOnly,
  })
  const writes = !planning && !factoryExecution.readOnly && factoryExecution.githubWriteAllowed
  await db.insert(coordinatorEvents).values({
    id: sourceEventId, userId, botId, issueId, kind: 'user_message', dedupeKey: 'thread-start:' + sourceEventId,
    tier: 'background', deliveredAt: new Date(),
    payload: {
      source: previous ? 'thread_continuation' : 'thread_start', text: input.ownerMessage ?? message,
      previousRunId: previous, foremanAttemptId: input.foremanAttemptId, workerBrief: input.workerBrief, acceptedWork:input.acceptedWork,
      ...(input.branchContext ? { branchContext: input.branchContext } : {}),
      ...(input.referencedFilesContext ? { referencedFilesContext: input.referencedFilesContext } : {}),
      profileId: continuation ? continuation.dispatch.agentProfile?.profileId ?? BUILTIN_AGENT_PROFILE_ID : defaults?.defaultProfileId ?? BUILTIN_AGENT_PROFILE_ID,
      plannerId: planning ? defaults?.defaultPlannerId ?? BUILTIN_AGENT_PROFILE_ID : undefined,
      threadSubmission: continuation?.threadSubmission,
      postedToChat: true, taskDestination: machine,
      threadRunSettings: { environmentId },
      ...scheduleMeta,
      factoryExecution,
    },
  })

  const device = machine.kind === 'device' ? machine : undefined
  const { target, selectionMode, agentProfile } = continuation?.dispatch ?? await resolveAgentProfileDispatch(pool, scope, {
    issueId, stage: decision.stage, profileId: (planning ? defaults?.defaultPlannerId : defaults?.defaultProfileId) ?? undefined,
    defaultHarness: defaults?.defaultAgent ?? undefined,
    requestedModel: input.requestedModel,
    directOverride: input.directOverride,
    withoutCloud: Boolean(device), location: device ? 'local' : 'cloud', deviceId: device?.deviceId, agentId: device?.agentId,
    cloudPurpose: !remote ? 'desktop' : machine.kind === 'cloud' && (machine.provider === 'cloudflare' || taskProviderSelectionConfigured(workspaceId))
      ? 'repository_admission' : 'task',
  }, {
    transaction: client,
    // As for direct turns, dispatch against the available catalogue. Do not
    // refresh provider catalogues while holding the admission locks.
    resolve: (pool, scope, asked, location, deviceId, options) =>
      resolveModelDispatch(pool, scope, asked, location, deviceId, { ...options, skipCatalogueRefresh: true }),
  })
  if (target.kind === 'none' || !selectionMode)
    throw new ActionFailureError('threadModelUnavailable')
  const source = target.entry.source
  const note = maskFactoryNote(message)
  const common = {
    issueId, needsSpec, note, model: target.model, agentProfile, threadRunId: previous, readOnly: factoryExecution.readOnly,
    modelDispatch: continuation?.modelDispatch ?? workerModelDispatchFromTarget(target, { mode: selectionMode, location: device ? 'local' : 'cloud' }),
    apiKeyId: source.kind === 'api_key' ? source.keyId : undefined,
  }
  let runId: string
  if (target.kind === 'device') {
    if (!remote || !device || target.deviceId !== device.deviceId || (device.agentId && target.agentId !== device.agentId))
      throw new ActionFailureError('executionPlaceInvalid')
    const local = await queueTaskRun(userId, {
      ...common, agentId: target.agentId, pinnedDeviceId: target.deviceId, repo: remote,
      subscriptionBindingId: target.subscriptionBindingId, requestKey: key,
    }, botId, undefined, sourceEventId, { origin: 'web' }, { client, threadRepositories: input.repositories })
    runId = local.runId
  } else {
    if (device) throw new ActionFailureError('executionPlaceInvalid')
    const actor = { userId, workspaceId }
    const { agentId, deviceRepoId } = await cloudWorkspace(client, actor, botId, target.harness, remote, continuation)
    const subscriptionBindingId = continuation ? continuation.subscriptionBindingId : source.kind === 'subscription'
      ? await bindAgentToConnection(client, scope, agentId, target.harness, source.connectionId, target.model) : undefined
    const cloud = await queueFactoryCloudRun(pool, actor, {
      ...common, botId, agentId, deviceRepoId, subscriptionBindingId,
      ...(!remote ? { desktopSourceRunId: input.previousRunId, allowGitHubWrite: false } : {}),
      title: issue.title, body: tiptapToText(issue.content), sourceEventId, idempotencyKey: key, origin: 'web',
    }, { client, threadRepositories: input.repositories })
    runId = cloud.runId
  }

  await verifyQueuedStage(client, runId, sourceEventId, decision)

  const project = jsonbPath(agentRuns.agentDefinition, 'projectExecution')
  const admission = jsonbText(jsonbPath(agentRuns.agentDefinition, 'repositoryAdmission'), 'remoteKey')
  const [saved] = await db.update(agentRuns).set({
    dispatchKey: key, dispatchFingerprint: input.fingerprint,
  })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
      eq(agentRuns.issueId, issueId), eq(agentRuns.botId, botId), eq(agentRuns.status, 'queued'),
      eq(agentRuns.kind, planning ? 'plan' : 'implement'),
      previous ? eq(agentRuns.continuesRunId, previous) : isNull(agentRuns.continuesRunId), isNull(agentRuns.retryOf),
      eq(jsonbPath(project, 'repositoryKey'), sql`${JSON.stringify(repositoryKey ?? null)}::jsonb`),
      eq(jsonbText(jsonbPath(project, 'environment'), 'id'), environmentId),
      writes && repositoryKey ? eq(admission, repositoryKey) : isNull(admission),
      factoryExecution.readOnly ? eq(jsonbText(agentRuns.agentDefinition, 'readOnly'), 'true') : undefined,
      eq(agentRuns.prompt, note), eq(agentRuns.promptTaskStart, 0), eq(agentRuns.promptTaskLength, Array.from(note).length)))
    .returning({ threadId: agentRuns.threadId })
  if (saved?.threadId !== input.threadId) throw new ActionFailureError('runInvalid')
  return { threadId: saved.threadId, runId, duplicate: false as const }
}
