import { retryFields } from './run-retry'
import { workerDefinitionDigest } from './agent-kit/worker-digest'
import { admitWorkThread } from './threads/store'
import { scheduleThreadTitle } from '@/lib/thread-title-schedule'
import 'server-only'
import { runtimeEnv } from '@/lib/env/server'
import { admitProfileSelection } from './factory/profile-admission'
import { runListChanged } from './live/lists'
import { requestedRunSettings, storedRunSettings } from './task-run-settings'
import { runChanged } from './live/panels'
import { freezeExecutionIdentity, revalidateExecutionIdentity, rethrowIdentityFailure } from './execution-identity'
import type { PoolClient } from 'pg'
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { db, pool, withDatabaseClient } from './db'
import { agents, agentRuns, bots, coordinatorEvents, deviceRepos, devices, issues, runPublications } from './db/schema'
import { ActionFailureError } from './action-error'
import { issueForUser } from './issue-access'
import { issueVisibility } from './issue-visibility'
import { frozenThreadRepositories } from '@/lib/project-resources/startup-repositories'
import { checkoutSourceForIssue, runCheckoutColumns } from './project-resources/run-checkout'
import { continuationCheckout, resolveContinuationEnvironment } from './project-resources/continuation-environment'
import { localExecutionHarnesses } from './device-agents'
import { daemonTestMode, repositoryBindingMatches } from '@mikka/protocol/repository'
import { taskDestinationSchema } from './task-destination'
import { readIssueMetadata } from './issue-metadata'
import { issueAttrsContent } from '@/lib/issue-summary-columns'
import { taskIdentifiers } from './task-identifier-server'
import { publicationBranch } from './run-publication-policy'
import { publicationDefaults } from './code-review/settings-storage'
import { admitRepositoryTask, matchesRepositoryAdmission } from './repository-admission'
import { localRunSealingMatchesReplay, resolveLocalRunSealing } from './factory/execution-envelope'
import { lockCliAgentPolicy, lockCliTaskScope } from './agent-tool-approval/policy-store'
import type { WorkerDefinitionSnapshot } from './agent-kit/worker'
import { dispatchFingerprint, type DispatchCredential, type DispatchInput } from './run-dispatch'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'
import { notifyDeviceWork } from './device-gateway-notify'
import type { RunInvalidReason } from './run-invalid-reason'
import { captureTraceContext } from './tracing/context'
import { copyRunPrompt } from './run-prompt-copy'
import type { RunOrigin, RunOriginRef } from './run-origin'
import type { ProjectExecutionSnapshot } from './project-resources/contracts'
import { assertRunProjectExecution } from './project-resources/run-lease'
import { assertFrozenProjectExecution, assertProjectExecutionTarget, requireProjectResourceLease, withProjectExecution } from './project-resources/store'
import { initializeWorkVisibility } from './settings/work-creation'

const admissionColumns = {
  id: agentRuns.id, userId: agentRuns.userId, issueId: agentRuns.issueId, workspaceId: agentRuns.workspaceId,
  botId: agentRuns.botId, agentId: agentRuns.agentId, deviceId: agentRuns.deviceId, deviceRepoId: agentRuns.deviceRepoId,
  baseBranch: agentRuns.baseBranch, agentDefinition: agentRuns.agentDefinition, dispatchFingerprint: agentRuns.dispatchFingerprint,
  status: agentRuns.status, stopRequestedAt: agentRuns.stopRequestedAt, attempt: agentRuns.attempt,
  threadId: agentRuns.threadId, threadRelation: agentRuns.threadRelation,
}

/** Sibling continuations and retries compete only with their own thread; primary runs ignore independent siblings. */
function siblingAdmissionScope(
  input: { frozenSourceRunId?: string; retryAttempt?: number; factoryContext?: import('./factory/dispatch').FactoryQueueContext },
  source: { id: string; attempt: number; threadId: string | null; threadRelation: string | null } | undefined,
) {
  const retry = input.frozenSourceRunId && source ? retryFields(source, input.retryAttempt ?? source.attempt) : null
  const binding = input.factoryContext?.repositoryThread ?? source
  const siblingRelation = retry?.threadRelation ?? (binding?.threadRelation === 'side' ? 'side' as const : null)
  const activeScope = siblingRelation && binding?.threadId
    ? eq(agentRuns.threadId, binding.threadId)
    : isNull(agentRuns.threadRelation)
  return { retry, siblingRelation, activeScope, threadSource: binding }
}

type AcceptLocalRunInput = {
  id: string; userId: string; issueId: string; agentId: string; deviceId: string; deviceRepoId: string
  source?: 'mcp' | null; /** Evidence-only entry provenance; required for every new run (lib/run-origin.ts). */ origin: RunOrigin; originRef?: RunOriginRef | null; botId: string | null; prompt: string; /** Code-point task range; initial briefs start at zero. */ promptTaskStart?: number | null; promptTaskLength?: number | null; definition: WorkerDefinitionSnapshot; requestEventId?: string
  dispatch?: DispatchInput & DispatchCredential; continuation?: boolean; sourceRunId?: string; profileSourceRunId?: string
  /** A host-authorized device recovery retains config without the same-Agent replay exception. */
  refreshTaskEnvironment?: true
  frozenSourceRunId?: string
  retryAttempt?: number
  replayRunId?: string
  factoryContext?: import('./factory/dispatch').FactoryQueueContext
}

type AcceptLocalRunResult = { runId: string; status?: typeof agentRuns.$inferSelect.status; replayed?: boolean }

type LocalAdmissionRow = Pick<
  typeof agentRuns.$inferSelect,
  'id' | 'userId' | 'issueId' | 'workspaceId' | 'botId' | 'agentId' | 'deviceId' | 'deviceRepoId'
  | 'baseBranch' | 'agentDefinition' | 'dispatchFingerprint' | 'status' | 'stopRequestedAt'
  | 'attempt' | 'threadId' | 'threadRelation'
>

const invalidRun = (reason: RunInvalidReason) => new ActionFailureError('runInvalid', { reason })

async function resolveProjectExecutionAndAdmit(
  input: AcceptLocalRunInput,
  existing: PoolClient | undefined,
  sourceId: string | undefined,
): Promise<AcceptLocalRunResult> {
  const { predicate } = await issueVisibility(input.userId)
  const [target] = await drizzle(existing ?? pool).select({ workspaceId: issues.workspaceId, ...runCheckoutColumns })
    .from(issues)
    .innerJoin(deviceRepos, and(eq(deviceRepos.id, input.deviceRepoId), eq(deviceRepos.userId, input.userId)))
    .leftJoin(agentRuns, checkoutSourceForIssue(input.userId, sourceId))
    .where(and(eq(issues.id, input.issueId), predicate))
  if (!target?.workspaceId) throw invalidRun('issueUnavailable')
  let environmentId: string | null | undefined
  let preserveChosen: boolean | undefined
  let frozenCheckout = false
  let baseBranch = target.baseBranch
  if (sourceId) {
    ({ environmentId, preserveChosen, frozenCheckout, baseBranch } = continuationCheckout(target, input.refreshTaskEnvironment === true))
  } else if (input.factoryContext?.repositoryThread) {
    environmentId = input.factoryContext.repositoryThread.environmentId
    preserveChosen = false
  } else if (!input.continuation || (input.factoryContext && input.requestEventId)) {
    environmentId = (await requestedRunSettings(existing ?? pool, input.userId, input.requestEventId)).environmentId
  }
  return withProjectExecution(
    {
      threadRepositories: frozenThreadRepositories(target.sourceExecution) ?? input.factoryContext?.threadRepositories,
      userId: input.userId, botId: input.botId, workspaceId: target.workspaceId, issueId: input.issueId,
      repositoryKey: target.repoPath, baseBranch, runtime: 'local', harness: input.definition.harness, frozenCheckout,
      ...(environmentId !== undefined ? { environmentId, ...(preserveChosen !== undefined ? { preserveChosen } : {}) } : {}),
    },
    snapshot => acceptLocalRun(input, existing, snapshot),
    Boolean(existing),
  )
}

async function verifyTaskDestinationEvent(tx: typeof db, client: PoolClient, input: AcceptLocalRunInput) {
  // Context comes from the host turn, never an input-schema field.
  const { userId, botId, issueId, kind, deliveredAt, payload } = coordinatorEvents
  const [event] = await tx.select({
    userId, botId, issueId, kind, deliveredAt, destination: sql`${payload}->'taskDestination'`,
    run: sql`${payload}->'threadRunSettings'`,
  }).from(coordinatorEvents).where(input.requestEventId
    ? eq(coordinatorEvents.id, input.requestEventId)
    : and(eq(issueId, input.issueId), eq(kind, 'user_message'), sql`${payload} ? 'taskDestination'`))
    .orderBy(desc(coordinatorEvents.createdAt)).limit(1).for('update')
  if (input.requestEventId || event) {
    const destination = taskDestinationSchema.safeParse(event?.destination)
    if (!input.requestEventId || !event || event.userId !== input.userId || event.botId !== input.botId || (event.issueId !== input.issueId && !(input.continuation && event.issueId === null)) || event.kind !== 'user_message' || !event.deliveredAt || !destination.success || destination.data.kind !== 'device' || destination.data.deviceId !== input.deviceId) throw invalidRun('taskDestinationMismatch')
    if (event.issueId === null) {
      const { rows: [binding] } = await client.query(`SELECT t.id FROM factory_tasks t JOIN issues i ON i.id=t."issueId"
          WHERE t."userId"=$1 AND t."issueId"=$2 AND t."sourceEventId"=$3 AND t."botId" IS NOT DISTINCT FROM $4::uuid
            AND i."ownershipState"='bound' AND t."workspaceId"=i."workspaceId"`, [input.userId, input.issueId, input.requestEventId, input.botId])
      if (!binding) throw invalidRun('taskDestinationMismatch')
    }
  }
  return event
}

async function verifyLocalRunTargets(
  tx: typeof db,
  client: PoolClient,
  input: AcceptLocalRunInput,
  taskScope: unknown,
  projectExecution: ProjectExecutionSnapshot,
) {
  const [task] = await tx.select({ id: issues.id, userId: issues.userId, workspaceId: issues.workspaceId, ownershipState: issues.ownershipState, scope: issues.scope, scopeVersion: issues.scopeVersion, title: issues.title, issuedIdentifier: issues.issuedIdentifier, content: issueAttrsContent }).from(issues).where(eq(issues.id, input.issueId)).for('update')
  if (!task || task.ownershipState !== 'bound' || !task.workspaceId || !await issueForUser(input.userId, task.id, false, tx, { withoutBody: true })) throw invalidRun('issueUnavailable')
  if (JSON.stringify(await lockCliTaskScope(client, input.userId, task.id)) !== JSON.stringify(taskScope)) throw invalidRun('issueUnavailable')
  const [agent] = await tx.select().from(agents).where(and(eq(agents.id, input.agentId), eq(agents.userId, input.userId))).for('share')
  const [device] = await tx.select().from(devices).where(and(eq(devices.id, input.deviceId), eq(devices.ownerId, input.userId), eq(devices.kind, 'local'))).for('share')
  if (!agent || agent.deviceId !== input.deviceId || agent.harness !== input.definition.harness || !device?.enabled || !localExecutionHarnesses(device.harnesses).includes(agent.harness)) throw invalidRun('deviceUnavailable')
  const [repo] = await tx.select().from(deviceRepos).where(and(eq(deviceRepos.id, input.deviceRepoId), eq(deviceRepos.userId, input.userId), eq(deviceRepos.deviceId, input.deviceId))).for('share')
  if (!repo?.remoteUrl || !repositoryBindingMatches(repo.repoPath, repo.remoteUrl, { allowFile: daemonTestMode(runtimeEnv()) })) throw invalidRun('repositoryMismatch')
  assertProjectExecutionTarget(projectExecution, { userId: input.userId, workspaceId: task.workspaceId, repositoryKey: repo.repoPath, runtime: 'local', harness: agent.harness })
  const [bot] = input.botId ? await tx.select().from(bots).where(and(eq(bots.id, input.botId), eq(bots.ownerId, input.userId))).for('share') : []
  if (input.botId && (!bot || bot.workspaceId !== task.workspaceId)) throw invalidRun('botUnavailable')
  return { task: { ...task, workspaceId: task.workspaceId }, repo: { ...repo, remoteUrl: repo.remoteUrl } }
}

async function matchesPriorLocalRunReplay(
  tx: typeof db,
  client: PoolClient,
  params: {
    input: AcceptLocalRunInput
    taskId: string
    workspaceId: string
    repo: { id: string; repoPath: string; remoteUrl: string }
    context: { workspaceId: string; requestEventId?: string }
    readOnly: boolean
    githubWriteBlocked: boolean
  },
  prior: LocalAdmissionRow,
): Promise<boolean> {
  const { input, taskId, workspaceId, repo, context, readOnly, githubWriteBlocked } = params
  await revalidateExecutionIdentity(client, prior)
  const accepted = prior.agentDefinition?.repositoryAdmission
  const sameRun = prior.userId === input.userId && prior.botId === input.botId && prior.issueId === taskId && prior.deviceId === input.deviceId && prior.agentId === input.agentId && prior.deviceRepoId === repo.id
  const sealedReplay = localRunSealingMatchesReplay({
    readOnly,
    githubWriteBlocked,
    priorReadOnly: prior.agentDefinition?.readOnly === true,
    priorGitHubWriteAllowed: prior.agentDefinition?.factoryExecution?.githubWriteAllowed,
    priorHasRepositoryAdmission: Boolean(accepted),
    sameRun,
  })
  if (sealedReplay !== null) return sealedReplay
  const [publication] = await tx.select().from(runPublications).where(eq(runPublications.runId, prior.id)).limit(1)
  return sameRun &&
    publication?.userId === input.userId && publication.issueId === taskId && prior.workspaceId === workspaceId && publication.remoteKey === repo.repoPath &&
    Boolean(accepted && publication.branch === accepted.targetBranch && matchesRepositoryAdmission(accepted, { ...context, userId: input.userId, issueId: taskId, deviceId: input.deviceId, agentId: input.agentId, remoteKey: repo.repoPath, remoteUrl: repo.remoteUrl, targetBranch: accepted.targetBranch }))
}

async function prepareRunPublication(
  tx: typeof db,
  params: {
    input: AcceptLocalRunInput
    task: { id: string; userId: string; workspaceId: string; scope: typeof issues.$inferSelect.scope; scopeVersion: number; title: string; issuedIdentifier: string | null; content: Parameters<typeof readIssueMetadata>[0] }
    repo: { repoPath: string; remoteUrl: string }
    context: { workspaceId: string; requestEventId?: string }
    effectiveExecution: ProjectExecutionSnapshot | undefined
    effectiveBaseBranch: string | null
    definition: WorkerDefinitionSnapshot
  },
): Promise<typeof runPublications.$inferInsert> {
  const { input, task, repo, context, effectiveExecution, effectiveBaseBranch, definition } = params
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'issue-publication:' + task.id}, 0))`)
  const [previous] = await tx.select().from(runPublications).where(and(eq(runPublications.issueId, task.id), eq(runPublications.remoteKey, repo.repoPath), sql`${runPublications.branch} is not null`)).orderBy(asc(runPublications.createdAt)).limit(1)
  if (previous && effectiveExecution?.projectId && previous.baseBranch !== effectiveBaseBranch) throw new ActionFailureError('projectRepositoryDenied')
  const identifier = previous?.identifier ?? (await taskIdentifiers([{ id: task.id, ownerId: task.userId, scope: task.scope, number: readIssueMetadata(task.content).number, issuedIdentifier: task.issuedIdentifier }], tx)).get(task.id) ?? null
  if (definition.traceContext && identifier) definition.traceContext.taskNumber = identifier
  const defaults = await publicationDefaults({ userId: input.userId, workspaceId: task.workspaceId }, tx)
  const branch = previous?.branch ?? publicationBranch(identifier, defaults.branchPrefix)
  if (!branch) throw invalidRun('taskIdentifierRequired')
  const admission = admitRepositoryTask({ ...context, userId: input.userId, issueId: task.id, deviceId: input.deviceId, agentId: input.agentId, remoteKey: repo.repoPath, remoteUrl: repo.remoteUrl, targetBranch: branch, now: new Date() })
  if (!admission) throw invalidRun('repositoryMismatch')
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'repository-branch:' + repo.repoPath + ':' + branch}, 0))`)
  const [collision] = await tx.select({ runId: runPublications.runId }).from(runPublications).where(and(eq(runPublications.remoteKey, repo.repoPath), eq(runPublications.branch, branch), ne(runPublications.issueId, task.id))).limit(1)
  if (collision) throw invalidRun('branchInUse')
  definition.repositoryAdmission = admission
  return {
    runId: input.id, userId: input.userId, issueId: task.id, scopeVersion: task.scopeVersion, issueTitle: task.title,
    remoteUrl: repo.remoteUrl, remoteKey: repo.repoPath, identifier, branch, baseBranch: effectiveBaseBranch, pushApproved: true,
    titlePrefix: defaults.titlePrefix, autoMerge: defaults.autoMerge, defaultDraft: defaults.draft,
  }
}

async function admitLocalRunInTransaction(
  client: PoolClient,
  input: AcceptLocalRunInput,
  sourceId: string | undefined,
  projectExecution: ProjectExecutionSnapshot,
): Promise<AcceptLocalRunResult> {
  const tx = db
  const { readOnly, githubWriteBlocked, sealedEnvelope } = resolveLocalRunSealing({
    definitionReadOnly: input.definition.readOnly,
    definitionEnvelope: input.definition.factoryExecution,
    factoryContext: input.factoryContext,
  })
  if (input.definition.projectExecution) assertFrozenProjectExecution(input.definition.projectExecution, projectExecution)
  // The setters acquire these locks before reading runs or updating workers.
  // Internal hosts prelock the same policy before taking their domain locks.
  const taskScope = await lockCliTaskScope(client, input.userId, input.issueId)
  await lockCliAgentPolicy(client, input.userId, input.agentId, input.botId, taskScope)
  const dispatchHash = input.dispatch?.requestKey ? dispatchFingerprint(input.dispatch) : null
  if (input.dispatch?.requestKey)
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['dispatch-key', input.userId, input.dispatch.requestKey])}, 0))`)
  // Take the issue fence before any continuation source row lock. Deletion
  // holds this fence while tombstoning the chain; the reverse order can deadlock.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['dispatch-issue', input.userId, input.issueId])}, 0))`)
  const event = await verifyTaskDestinationEvent(tx, client, input)
  const { task, repo } = await verifyLocalRunTargets(tx, client, input, taskScope, projectExecution)
  // Server-selected references, never the Bot owner's personal credentials.
  const authority = { userId: input.userId, botId: input.botId, deviceId: input.deviceId, agentDefinition: input.definition }
  const executionIdentity = await (input.definition.executionIdentity
    ? revalidateExecutionIdentity(client, authority)
    : freezeExecutionIdentity(client, authority, undefined, task.workspaceId)).catch(rethrowIdentityFailure)
  if (!executionIdentity || executionIdentity.workspaceId !== task.workspaceId) throw new ActionFailureError('executionAccountUnavailable')
  const questionSource = input.definition.agentProfile && input.sourceRunId
    ? await (await import('./factory/questions/execution-continuation')).questionExecutionQueueSource(client,
      { userId: input.userId, issueId: task.id, botId: input.botId, sourceRunId: input.sourceRunId }) : null
  const profileOriginRunId = await admitProfileSelection(client, { ownerId: input.userId, workspaceId: executionIdentity.workspaceId, issueId: task.id,
    harness: input.definition.harness, model: input.definition.model, entry: input.definition.modelDispatch?.entry, apiKeyId: input.definition.apiKey?.keyId, subscriptionBindingId: input.definition.subscription?.bindingId, selection: input.definition.agentProfile, sourceRunId: questionSource ?? input.profileSourceRunId, factoryContext: input.factoryContext })
  // A question's host receipt grants the same native execution. Its origin,
  // child and wake receipt must keep the exact original definition digest.
  const [source] = sourceId ? await tx.select(admissionColumns).from(agentRuns)
    .where(and(eq(agentRuns.id, sourceId), eq(agentRuns.userId, input.userId), eq(agentRuns.issueId, task.id), eq(agentRuns.workspaceId, task.workspaceId), isNull(agentRuns.deletedAt))).for('share') : []
  if (sourceId && (!source || source.threadRelation === 'fork')) throw invalidRun('sourceRunMismatch')
  const retainSource = source && resolveContinuationEnvironment(source.agentDefinition?.projectExecution, input.refreshTaskEnvironment).retainSourceSnapshot
  if (retainSource) assertRunProjectExecution(source, source.agentDefinition?.projectExecution, projectExecution)
  const effectiveExecution = input.definition.projectExecution ?? (retainSource ? source.agentDefinition?.projectExecution : projectExecution)
  const effectiveBaseBranch = effectiveExecution ? effectiveExecution.baseBranch : projectExecution.baseBranch
  const definition = {
    ...input.definition,
    ...(readOnly ? { readOnly: true as const } : {}),
    ...(sealedEnvelope ? { factoryExecution: sealedEnvelope } : {}),
    ...(effectiveExecution ? { projectExecution: structuredClone(effectiveExecution) } : {}),
    executionIdentity,
    ...(profileOriginRunId && !questionSource ? { profileOriginRunId } : {}),
  }
  if (!questionSource) definition.definitionDigest = workerDefinitionDigest(definition)
  const context = { workspaceId: task.workspaceId, ...(input.requestEventId ? { requestEventId: input.requestEventId } : {}) }
  const replayParams = { input, taskId: task.id, workspaceId: task.workspaceId, repo, context, readOnly, githubWriteBlocked }
  if (input.sourceRunId && (source?.id !== input.sourceRunId || source.stopRequestedAt ||
    source.status === 'cancelled' || !await matchesPriorLocalRunReplay(tx, client, replayParams, source))) throw invalidRun('sourceRunMismatch')
  if (input.dispatch?.requestKey) {
    const [prior] = await tx.select(admissionColumns).from(agentRuns).where(and(eq(agentRuns.userId, input.userId), eq(agentRuns.dispatchKey, input.dispatch.requestKey))).limit(1)
    if (prior) {
      if ((input.replayRunId && input.replayRunId !== prior.id) || prior.dispatchFingerprint !== dispatchHash || !await matchesPriorLocalRunReplay(tx, client, replayParams, prior)) throw new ActionFailureError('runDispatchKeyConflict')
      return { runId: prior.id, status: prior.status, replayed: true }
    }
  }
  if (input.requestEventId && !input.continuation) {
    const [prior] = await tx.select(admissionColumns).from(agentRuns).where(and(eq(agentRuns.userId, input.userId), eq(agentRuns.issueId, task.id), isNull(agentRuns.deletedAt), sql`${agentRuns.agentDefinition}->'repositoryAdmission'->>'requestEventId' = ${input.requestEventId}`)).limit(1)
    if (prior) {
      if ((input.replayRunId && input.replayRunId !== prior.id) || !await matchesPriorLocalRunReplay(tx, client, replayParams, prior)) throw invalidRun('sourceRunMismatch')
      return { runId: prior.id }
    }
  }
  if (input.replayRunId) throw new ActionFailureError('runDispatchKeyConflict')
  const { retry, siblingRelation, activeScope, threadSource } = siblingAdmissionScope(input, source)
  const [conflict] = await tx.select({ id: agentRuns.id }).from(agentRuns).where(and(eq(agentRuns.userId, input.userId), eq(agentRuns.issueId, task.id), inArray(agentRuns.status, [...UNFINISHED_RUN_STATUSES]), or(isNull(agentRuns.deletedAt), ne(agentRuns.status, 'queued')), activeScope)).limit(1)
  if (conflict) throw new ActionFailureError('runAlreadyActive', { runId: conflict.id })
  // Internal retries can inherit a profile without continuing its history.
  const continuesRunId = input.continuation ? input.factoryContext?.previousRunId : threadSource && input.profileSourceRunId
  const threadId = await admitWorkThread(tx, {
    ownerId: input.userId, workspaceId: task.workspaceId, issueId: task.id, botId: input.botId,
    environmentId: effectiveExecution?.environment?.id ?? null, source: threadSource,
    threadIntake: input.factoryContext?.factoryExecution?.entrypoint === 'thread' || input.factoryContext?.factoryExecution?.entrypoint === 'automation',
  })
  const traceContext = captureTraceContext({ runId: input.id, threadId, taskId: task.id, posthogDistinctId: input.userId })
  if (traceContext) definition.traceContext = traceContext
  const publication = !githubWriteBlocked
    ? await prepareRunPublication(tx, { input, task, repo, context, effectiveExecution, effectiveBaseBranch, definition })
    : undefined
  // The conversation is named once this commits (decision 2026-11-13-1405); a run that continues one takes its title.
  scheduleThreadTitle(tx, input.id, input.userId, 'created')
  const request = storedRunSettings(event?.run, input.requestEventId)
  const conversationPinnedAt = publication && input.requestEventId && !input.continuation && !input.sourceRunId && request.pin ? sql`clock_timestamp()` : null
  await tx.insert(agentRuns).values({ id: input.id, threadId, continuesRunId, conversationPinnedAt, workspaceId: task.workspaceId, userId: input.userId, botId: input.botId, issueId: task.id, agentId: input.agentId, deviceId: input.deviceId, deviceRepoId: repo.id, status: 'queued', kind: 'implement', source: input.source ?? null, origin: input.origin, originRef: input.originRef ?? null, baseBranch: effectiveBaseBranch, ...copyRunPrompt({ prompt: input.prompt, promptTaskStart: input.promptTaskStart ?? 0, promptTaskLength: input.promptTaskLength ?? null }), agentDefinition: definition, dispatchKey: input.dispatch?.requestKey ?? null, dispatchFingerprint: dispatchHash, ...(retry ?? { threadRelation: siblingRelation }) })
  if (!sourceId && !input.factoryContext?.repositoryThread) {
    const visibilityEvent = input.factoryContext?.sourceEventId ?? input.requestEventId
    const settings = visibilityEvent === input.requestEventId ? request : await requestedRunSettings(client, input.userId, visibilityEvent)
    await initializeWorkVisibility(client, { userId: input.userId, workspaceId: task.workspaceId },
      { kind: 'thread', id: input.id, visibility: settings.visibility })
  }
  if (publication) await tx.insert(runPublications).values(publication)
  await runListChanged(tx, input.id)
  await runChanged(tx, input.id)
  return input.dispatch?.requestKey ? { runId: input.id, status: 'queued' as const, replayed: false } : { runId: input.id }
}

/** Existing rows and JSON only: admission, run and publication commit together. */
export async function acceptLocalRun(
  input: AcceptLocalRunInput,
  existing?: PoolClient,
  projectExecution?: ProjectExecutionSnapshot,
): Promise<AcceptLocalRunResult> {
  const sourceId = input.frozenSourceRunId ?? input.sourceRunId ?? input.profileSourceRunId
  if (!projectExecution) return resolveProjectExecutionAndAdmit(input, existing, sourceId)
  requireProjectResourceLease(input.userId, projectExecution.workspaceId)
  const client = existing ?? await pool.connect()
  try {
    if (!existing) await client.query('BEGIN')
    const result = await withDatabaseClient(client, () => admitLocalRunInTransaction(client, input, sourceId, projectExecution))
    if (!existing) await client.query('COMMIT')
    // A Factory/Skill caller with an existing client owns the commit and wake.
    if (!existing && result && !('replayed' in result && result.replayed)) notifyDeviceWork(input.deviceId)
    return result
  } catch (error) { if (!existing) await client.query('ROLLBACK'); throw error }
  finally { if (!existing) client.release() }
}

/** A resumed task retains its original, server-bound device selection. */
export async function acceptedEventStillMatches(admission: import('./repository-admission').RepositoryAdmission, botId: string | null, executor: Pick<typeof db, 'select'> = db) {
  if (!admission.requestEventId) return true
  const [event] = await executor.select().from(coordinatorEvents).where(and(eq(coordinatorEvents.id, admission.requestEventId), eq(coordinatorEvents.userId, admission.userId), sql`(${coordinatorEvents.issueId} = ${admission.issueId} or (${coordinatorEvents.issueId} is null and exists (select 1 from factory_tasks t join issues i on i.id=t."issueId" where t."userId" = ${admission.userId} and t."issueId" = ${admission.issueId} and t."sourceEventId" = ${admission.requestEventId} and t."botId" is not distinct from ${botId}::uuid and (i."ownershipState"='bound' and t."workspaceId"=i."workspaceId"))))`, eq(coordinatorEvents.kind, 'user_message'), botId ? eq(coordinatorEvents.botId, botId) : isNull(coordinatorEvents.botId))).limit(1)
  const destination = taskDestinationSchema.safeParse(event?.payload.taskDestination)
  return Boolean(event?.deliveredAt && destination.success && destination.data.kind === 'device' && destination.data.deviceId === admission.deviceId)
}
