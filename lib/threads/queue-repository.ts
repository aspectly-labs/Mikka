import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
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
import { resolveAgentProfileDispatch } from '@/lib/factory/agent-profile'
import { factoryEventId } from '@/lib/factory/event-id'
import { buildFactoryExecutionEnvelope } from '@/lib/factory/execution-envelope'
import { maskFactoryNote } from '@/lib/factory/note-mask'
import { queueFactoryCloudRun } from '@/lib/factory/queue-cloud'
import { queueTaskRun } from '@/lib/factory/queue-local'
import { factoryDispatchDatabase } from '@/lib/factory/transaction'
import { createIssueForUserInTransaction } from '@/lib/issue-create'
import { bindAgentToConnection, resolveModelDispatch } from '@/lib/model-dispatch'
import { jsonbPath, jsonbText } from '@/lib/primitives/jsonb-predicates'
import { backlogTaskDraft } from '@/lib/task-create-form'
import { tiptapToText } from '@/lib/tiptap-text'
import { preferredThreadHarness } from './queue-admission'
import type { StandaloneAdmission, StartThreadInput } from './standalone-input'

type RepositoryStart = Omit<StandaloneAdmission, 'threadId' | 'sourceRun'> & {
  repositoryKey: string
  delivery: NonNullable<StartThreadInput['delivery']>
  key: string
  fingerprint: string
}

/** The caller owns the request lock, workspace lease and Factory transaction.
 * Only the admitted Factory queue can allocate this work thread. */
export async function queueRepositoryThread(client: PoolClient, input: RepositoryStart) {
  const { userId, workspaceId, botId, environmentId, machine, model, repositoryKey, message, key } = input
  const scope = { ownerId: userId, workspaceId, botId }
  const remote = repositoryKey.slice('v2/github.com/'.length)
  if (!repositoryKey.startsWith('v2/github.com/') || !repositoryBindingMatches(repositoryKey, remote)
    || !('repo' in await resolveRepository(userId, remote))) throw new ActionFailureError('projectRepositoryDenied')

  // A team Task may be shared while its thread is private. Keep the person's
  // words in the authenticated source and run note, including on later stages.
  const issue = await factoryDispatchDatabase(client).transaction(tx => createIssueForUserInTransaction(
    tx, userId, backlogTaskDraft('Pull request', ''), activityActor(userId), { workspaceId },
  ))
  if (!issue) throw new ActionFailureError('runInvalid')
  const issueId = issue.id
  const needsSpec = input.delivery === 'plan'
  const sourceEventId = factoryEventId('thread-start', userId + ':' + key)
  await db.insert(coordinatorEvents).values({
    id: sourceEventId, userId, botId, issueId, kind: 'user_message', dedupeKey: 'thread-start:' + sourceEventId,
    tier: 'background', deliveredAt: new Date(),
    payload: {
      source: 'thread_start', text: message, postedToChat: true, taskDestination: machine,
      threadRunSettings: { environmentId, model },
      factoryExecution: buildFactoryExecutionEnvelope({
        entrypoint: 'thread', issueId, requestedOutcome: 'pull_request', hasRepository: true, needsSpec,
      }),
    },
  })

  const device = machine.kind === 'device' ? machine : undefined
  const defaults = await readOwnedBotSettings(client, scope, botId)
  const { target, selectionMode, agentProfile } = await resolveAgentProfileDispatch(pool, scope, {
    issueId, stage: needsSpec ? 'spec' : 'execute', profileId: defaults?.defaultProfileId ?? undefined,
    defaultHarness: model ? await preferredThreadHarness(client, scope, model.id) : defaults?.defaultAgent ?? undefined,
    requestedModel: model, location: device ? 'local' : 'cloud', deviceId: device?.deviceId, agentId: device?.agentId,
    cloudPurpose: machine.kind === 'cloud' && (machine.provider === 'cloudflare' || taskProviderSelectionConfigured(workspaceId))
      ? 'repository_admission' : 'task',
  }, {
    transaction: client,
    // As for direct turns, dispatch against the available catalogue. Do not
    // refresh provider catalogues while holding the admission locks.
    resolve: (pool, scope, asked, location, deviceId, options) =>
      resolveModelDispatch(pool, scope, asked, location, deviceId, { ...options, skipCatalogueRefresh: true }),
  })
  if (target.kind === 'none' || (model && (target.matchedCatalogId ?? target.model) !== model.id))
    throw new ActionFailureError('threadModelUnavailable')
  const source = target.entry.source
  const note = maskFactoryNote(message)
  const common = {
    issueId, needsSpec, note, model: target.model, agentProfile,
    modelDispatch: workerModelDispatchFromTarget(target, { mode: selectionMode ?? 'preference', location: device ? 'local' : 'cloud' }),
    apiKeyId: source.kind === 'api_key' ? source.keyId : undefined,
  }
  let runId: string
  if (target.kind === 'device') {
    if (!device || target.deviceId !== device.deviceId || (device.agentId && target.agentId !== device.agentId))
      throw new ActionFailureError('executionPlaceInvalid')
    const local = await queueTaskRun(userId, {
      ...common, agentId: target.agentId, pinnedDeviceId: target.deviceId, repo: remote,
      subscriptionBindingId: target.subscriptionBindingId, requestKey: key,
    }, botId, undefined, sourceEventId, { origin: 'web' }, { client })
    runId = local.runId
  } else {
    if (device) throw new ActionFailureError('executionPlaceInvalid')
    const actor = { userId, workspaceId }
    await ensureBotTaskRuntime(pool, actor, botId, client)
    const runtime = await ensureRecordedBotHarnessRuntime(client, actor, botId, target.harness, { freshTask: true })
    if (!runtime) throw new ActionFailureError('executionPlaceInvalid')
    const repo = await ensureDeviceRepository(userId, runtime.deviceId, remote, client)
    const subscriptionBindingId = source.kind === 'subscription'
      ? await bindAgentToConnection(client, scope, runtime.agentId, target.harness, source.connectionId, target.model) : undefined
    const cloud = await queueFactoryCloudRun(pool, actor, {
      ...common, botId, agentId: runtime.agentId, deviceRepoId: repo.id, subscriptionBindingId,
      title: issue.title, body: tiptapToText(issue.content), sourceEventId, idempotencyKey: key, origin: 'web',
    }, { client })
    runId = cloud.runId
  }

  // The Factory brief ends its trusted task range with the person's note.
  // Expose only that exact suffix as the opening message, never the generic
  // issue title, stage guidance or standing instructions.
  const length = Array.from(note).length
  const start = sql`${agentRuns.promptTaskStart} + ${agentRuns.promptTaskLength} - ${length}`
  const project = jsonbPath(agentRuns.agentDefinition, 'projectExecution')
  const admission = jsonbText(jsonbPath(agentRuns.agentDefinition, 'repositoryAdmission'), 'remoteKey')
  const [saved] = await db.update(agentRuns).set({
    dispatchKey: key, dispatchFingerprint: input.fingerprint, promptTaskStart: start, promptTaskLength: length,
  })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
      eq(agentRuns.issueId, issueId), eq(agentRuns.botId, botId), eq(agentRuns.status, 'queued'),
      eq(agentRuns.kind, needsSpec ? 'plan' : 'implement'), isNull(agentRuns.continuesRunId), isNull(agentRuns.retryOf),
      eq(jsonbText(project, 'repositoryKey'), repositoryKey), eq(jsonbText(jsonbPath(project, 'environment'), 'id'), environmentId),
      needsSpec ? isNull(admission) : eq(admission, repositoryKey),
      sql`${agentRuns.promptTaskLength} >= ${length} and substr(${agentRuns.prompt}, ${start} + 1, ${length}) = ${note}`))
    .returning({ threadId: agentRuns.threadId })
  if (!saved?.threadId) throw new ActionFailureError('runInvalid')
  return { threadId: saved.threadId, runId, duplicate: false as const }
}
