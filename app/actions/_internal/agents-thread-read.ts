import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { readRunFailure } from '@mikka/protocol/run-failure'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool } from '@/lib/db'
import { agents, agentRuns, coordinatorEvents, runMessages, users } from '@/lib/db/schema'
import { deploymentSwitch } from '@/lib/deployment-switches'
import { runIsActive, type ThreadQuestionAnswer } from '@/lib/issue-run-conversation'
import { readThreadQuestionState, type ThreadQuestionDeadline } from '@/lib/issue-thread-questions'
import { projectIssueThreads, threadQuestionRunId, withRunChain, type IssueThread } from '@/lib/issue-threads'
import { parseUnifiedDiff, type ThreadChangesResult } from '@/lib/thread-changes'
import { readThreadChunks, threadChunkCursor, type ThreadChunkCursor } from '@/lib/thread-chunks'
import { readLatestThreadHistory, readThreadHistory } from '@/lib/thread-history-read'
import { threadHistoryInput, threadHistoryPosition, type ThreadHistoryInput, type ThreadHistoryPosition } from '@/lib/thread-history'
import { threadPromptView } from '@/lib/thread-prompt'
import { threadReadReceipts } from '@/lib/thread-reads'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { WorkspaceError } from '@/lib/workspace-error'
import {
  getWorkspaceReader, isReadOnlyForHuman, linkedThread, readHumanControlTarget, readableThread,
  threadColumns, threadCursorColumns, threadIdentityColumns,
  type ChainSummary, type IssueThreadDetail, type ThreadFullRow,
} from './agents-auth'

const THREAD_CHANGES_MAX_TEXT = 8 * 1024 * 1024
const THREAD_ACCESS_DENIED_CODES = new Set(['runNotFound', 'issueNotFound', 'authRequired', 'workspaceAccessDenied'])

type ReadChainFn = (userId: string, runId: string) => Promise<ChainSummary>

export async function readContextUsage(runIds: string[], rootRunId: string, latestRunId: string): Promise<import('@/lib/context-usage').ContextUsage> {
  return (await import('@/lib/context-usage-read')).readContextUsage(pool, runIds, rootRunId, latestRunId)
}

async function readThreadComposerModel(runId: string) {
  const { threadModelProjection } = await import('@/lib/context-usage')
  const { rows: [model] } = await pool.query<{ selectedModel: string | null; servedModel: string | null }>(
    `SELECT ${threadModelProjection} FROM agent_runs latest WHERE latest.id=$1`, [runId])
  return model?.selectedModel || model?.servedModel ? { selected: model.selectedModel, served: model.servedModel } : undefined
}

function goalRunIds(chain: ChainSummary) {
  return new Set(chain?.attempts.filter(attempt => attempt.nativeGoal).map(attempt => attempt.runId))
}

export async function threadQuestions(threads: readonly IssueThread[], viewerId: string): Promise<{ threads: IssueThread[]; deadline: ThreadQuestionDeadline | null }> {
  const asked = new Map(threads.flatMap(thread => {
    const runId = thread.ownedByCurrentUser ? threadQuestionRunId(thread) : null
    return runId ? [[thread.id, runId] as const] : []
  }))
  if (!asked.size || !deploymentSwitch('factoryRouting') || !deploymentSwitch('factoryLifecycle')) return { threads: [...threads], deadline: null }
  const { states, deadline } = await readThreadQuestionState(pool, [...new Set(asked.values())], viewerId)
  return { threads: await Promise.all(threads.map(async thread => {
    const question = states.get(asked.get(thread.id) ?? '') ?? null
    const questionWake = thread.ownedByCurrentUser && question === 'resuming' && (thread.continuation?.status ?? thread.status) === 'queued'
      ? await (await import('@/lib/factory/questions/wake')).questionWakeFailure(pool, viewerId, thread.latestRunId)
      : null
    return { ...thread, question, questionWake }
  })), deadline }
}

export async function readThreadIssueImpl(runId: string): Promise<{ issueId: string | null } | null> {
  if (!z.uuid().safeParse(runId).success) return null
  const [run] = await db.select({ ...threadIdentityColumns, issueId: agentRuns.issueId, workspaceId: agentRuns.workspaceId })
    .from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId)).where(eq(agentRuns.id, runId)).limit(1)
  try {
    if (!run) {
      const reader = await getWorkspaceReader()
      const chain = await linkedThread(reader.id, reader[tokenWorkspace], runId)
      return chain && chain.rootRunId !== runId.toLowerCase() ? await readThreadIssueImpl(chain.rootRunId) : null
    }
    if (run.issueId === null) {
      const user = await getWorkspaceReader()
      return run.userId === user.id && run.workspaceId === user[tokenWorkspace] ? { issueId: null } : null
    }
    await readableThread(run.issueId, runId, threadIdentityColumns)
    return { issueId: run.issueId }
  } catch (error) {
    if (error instanceof ActionFailureError && THREAD_ACCESS_DENIED_CODES.has(error.code)) return null
    if (error instanceof WorkspaceError) return null
    throw error
  }
}

async function readThreadMessages(runIds: string[], viewerId: string, ownerUserId: string, ids?: string[], goals?: ReadonlySet<string>): Promise<IssueThreadDetail['messages']> {
  if (ids && !ids.length) return []
  const { systemEventDataSchema } = await import('@mikka/protocol/slash-commands')
  const answer = viewerId === ownerUserId ? sql<ThreadQuestionAnswer | null>`(
    SELECT json_build_object('id', q.id, 'question', q.question)
    FROM factory_questions q
    JOIN agent_runs origin ON origin.id=q."originRunId" AND origin."issueId"=q."issueId" AND origin."userId"=q."userId"
    JOIN factory_tasks task ON task.id=q."taskId" AND task."issueId"=q."issueId"
      AND task."userId"=q."userId" AND task."workspaceId"=origin."workspaceId"
    WHERE q."answerId"=${runMessages.id} AND q."originRunId"=${runMessages.runId}
      AND q."userId"=${runMessages.userId} AND q."userId"=${viewerId}
      AND q."answeredAt"=${runMessages.createdAt} AND q."answeredAt"=${runMessages.deliveredAt}
      AND q."continuationRunId" IS NOT NULL AND q.answer#>>'{input,text}'=${runMessages.text}
      AND q."answerSource" IN ('human','human_event')
  )` : sql<null>`NULL`
  const messages = await db.select({ id: runMessages.id, sourceRunId: runMessages.runId, editable: sql<boolean>`${runMessages.origin}='owner' AND ${runMessages.deliveredAt} IS NOT NULL AND failure IS NULL`,
    submissionId: sql<string | null>`${coordinatorEvents.payload}#>>'{threadSubmission,requestId}'`,
    systemEvent: sql<unknown>`${coordinatorEvents.payload}->'threadSystemEvent'`,
    answer, text: runMessages.text, at: runMessages.createdAt, userId: runMessages.userId, name: users.name, email: users.email, image: users.image })
    .from(runMessages).leftJoin(users, eq(users.id, runMessages.userId))
    .leftJoin(coordinatorEvents, and(eq(coordinatorEvents.id, runMessages.id), eq(coordinatorEvents.userId, runMessages.userId),
      inArray(coordinatorEvents.kind, ['user_message', 'thread_system_event'])))
    .where(ids ? and(inArray(runMessages.runId, runIds), inArray(runMessages.id, ids)) : inArray(runMessages.runId, runIds))
    .orderBy(asc(runMessages.createdAt), asc(runMessages.id))
  const masker = messages.some(message => message.answer) ? (await import('@/lib/factory/note-mask')).maskFactoryNote : undefined
  const mapped = messages.map(message => {
    const parsedEvent = message.systemEvent ? systemEventDataSchema.safeParse(message.systemEvent) : null
    return {
      id: message.id, sourceRunId: message.sourceRunId, editable: !message.answer && message.editable && message.userId === viewerId && !(message.sourceRunId && goals?.has(message.sourceRunId)),
      ...(message.submissionId && message.userId === viewerId ? { submissionId: message.submissionId } : {}),
      ...(parsedEvent?.success ? { systemEvent: parsedEvent.data } : {}),
      ...(message.answer && masker ? { answer: { id: message.answer.id, question: masker(message.answer.question) } } : {}),
      text: message.text, at: message.at,
      author: message.name || message.email || '', image: message.image ?? null, mine: message.userId === viewerId,
    }
  })
  const { enrichSideNoteEvents } = await import('@/lib/thread-commands')
  return enrichSideNoteEvents(pool, ownerUserId, mapped)
}

async function readPagedThreadMessages(runIds: string[], viewerId: string, ownerUserId: string, ids: string[], append: boolean, goals?: ReadonlySet<string>) {
  if (!append) return { messages: await readThreadMessages(runIds, viewerId, ownerUserId, ids, goals), messageUpdates: undefined }
  const newest = await db.select({ id: runMessages.id }).from(runMessages).where(inArray(runMessages.runId, runIds))
    .orderBy(desc(runMessages.createdAt), desc(runMessages.id)).limit(32)
  const all = await readThreadMessages(runIds, viewerId, ownerUserId, [...new Set([...ids, ...newest.map(row => row.id)])], goals)
  const added = new Set(ids)
  return { messages: all.filter(row => added.has(row.id)), messageUpdates: all.filter(row => !added.has(row.id)) }
}

export async function readOlderIssueThreadImpl(issueId: string | null, runId: string, before: ThreadHistoryPosition, readChain: ReadChainFn) {
  const position = threadHistoryPosition.parse(before)
  const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
  const chain = await readChain(row.userId, row.id)
  const from = chain ? Math.max(0, chain.attempts.findIndex(attempt => attempt.runId === row.id)) : 0
  const runIds = chain ? chain.attempts.slice(from).map(attempt => attempt.runId) : [row.id]
  if (!runIds.includes(position.runId)) throw new ActionFailureError('runNotFound')
  const page = await readThreadHistory(runIds, 'before', position)
  return { chain: runIds.join(','), before: page.more ? page.earliest : null, chunks: page.chunks,
    messages: await readThreadMessages(runIds, user.id, row.userId, page.messageIds, goalRunIds(chain)) }
}

export async function readThreadSummaryImpl(issueId: string | null, runId: string, readChain: ReadChainFn) {
  const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
  if (row.userId !== user.id) return null
  const chain = await readChain(row.userId, row.id)
  const latestRunId = chain?.latestRunId ?? row.id
  const runIds = chain ? chain.attempts.map(attempt => attempt.runId) : [row.id]
  const [{ readThreadMachine }, { readThreadLocation }, { readThreadCost }] = await Promise.all([
    import('@/lib/thread-machine-view'), import('@/lib/thread-summary'), import('@/lib/thread-cost')])
  const [machine, context, location, threadCost] = await Promise.all([
    readThreadMachine(pool, user.id, runIds),
    readContextUsage(runIds, row.id, latestRunId),
    readThreadLocation(pool, user.id, latestRunId),
    row.workspaceId === null ? Promise.resolve(null) : readThreadCost(pool, { ownerId: user.id, workspaceId: row.workspaceId, runId: row.id, groupBy: 'thread' })])
  const { catalogIdFor, catalogModel } = await import('@/lib/model-catalog')
  const windowModel = context.composerModel?.served ?? context.composerModel?.selected ?? context.model
  const windowTokens = windowModel ? catalogModel(catalogIdFor(windowModel) ?? windowModel)?.contextWindow ?? null : null
  return {
    cost: threadCost?.totals ?? null,
    machine: machine ? { kind: machine.kind, size: location.machineSize, state: machine.state,
      ...(machine.cloud?.compute ? { e2bCompute: machine.cloud.compute } : {}) } : null,
    repository: location.repository,
    branch: location.branch,
    context: { ...context, windowTokens },
  }
}

async function resolveThreadFailureAndControls(args: {
  row: ThreadFullRow
  user: { id: string }
  chain: ChainSummary
  thread: IssueThread
  isSubagentRoot: (rootRunId: string, userId: string) => Promise<boolean>
}) {
  const { row, user, chain, thread, isSubagentRoot } = args
  const live = chain?.attempts.find(attempt => attempt.runId === thread.latestRunId)
  const stopRequestedAt = live && live.runId !== row.id ? live.stopRequestedAt : row.stopRequestedAt
  let error: string | null = null
  let failureDetails = readRunFailure(live && live.runId !== row.id ? live.failureDetails : row.failureDetails)
  if ((live?.status ?? row.status) === 'failed') {
    if (!live || live.runId === row.id) error = row.error ?? null
    else {
      const [failed] = await db.select({ error: agentRuns.error, failureDetails: agentRuns.failureDetails }).from(agentRuns)
        .where(and(eq(agentRuns.id, live.runId), eq(agentRuns.userId, row.userId),
          row.issueId === null ? isNull(agentRuns.issueId) : eq(agentRuns.issueId, row.issueId), eq(agentRuns.status, 'failed'))).limit(1)
      error = failed?.error ?? null
      failureDetails = readRunFailure(failed?.failureDetails)
    }
  }
  const questionWake = thread.questionWake ?? null
  if (questionWake) error = questionWake.error
  const liveStatus = live?.status ?? row.status
  const planWorking = Boolean(row.userId === user.id && chain?.codexPlanEnabled && runIsActive(liveStatus))
  let replyAvailable = row.userId === user.id
  let planAvailable = false
  let planSelectable = false
  let retryAvailable = row.userId === user.id && (!!questionWake || liveStatus === 'failed')
  let threadRelation = thread.threadRelation ?? null
  if (row.userId === user.id) {
    const target = await readHumanControlTarget(thread.latestRunId, user.id, row.issueId)
    const inheritedSubagent = !threadRelation && chain && chain.rootRunId !== row.id ? await isSubagentRoot(chain.rootRunId, user.id) : false
    if (inheritedSubagent) threadRelation = 'subagent'
    const nonInteractive = inheritedSubagent || isReadOnlyForHuman(target, row)
    planSelectable = Boolean(row.issueId && target?.planRepository && !nonInteractive)
    planAvailable = planSelectable && !stopRequestedAt && !runIsActive(liveStatus)
    if (!questionWake && live?.nativeGoal) retryAvailable = false
    if (nonInteractive || (!runIsActive(liveStatus) && !target)) {
      replyAvailable = false
      retryAvailable = false
    }
  }
  return { stopRequestedAt, error, failureDetails, questionWake, liveStatus, planWorking, replyAvailable, planAvailable, planSelectable, retryAvailable, threadRelation }
}

async function loadThreadAuxiliaries(args: {
  row: ThreadFullRow
  user: { id: string }
  issue: import('@/lib/factory/scope').FactoryIssueScope | null
  chain: ChainSummary
  runIds: string[]
  thread: IssueThread
  liveStatus: string
  replyAvailable: boolean
  history: ThreadHistoryInput | null
}) {
  const { row, user, issue, chain, runIds, thread, liveStatus, replyAvailable, history } = args
  const [{ threadLiveReferences, documentLiveWorkspace }, { workspacePool }] = await Promise.all([import('@/lib/live/panels'), import('@/lib/workspace-db')])
  const chainRunIds = chain ? chain.attempts.map(attempt => attempt.runId) : [row.id]
  const quotaView = row.userId === user.id ? import('@/lib/run-quota-view') : null
  const goalWorkspaceId = row.userId === user.id ? row.workspaceId : null
  const [runs, issueWorkspaceId, context, composerModel, delivery, quota, modelFallback, plan, goalDetails, runtimeCommands, factoryTaskId] = await Promise.all([
    threadLiveReferences(pool, workspacePool, runIds, user.id),
    row.issueId ? documentLiveWorkspace(pool, workspacePool, row.issueId, user.id) : null,
    history ? undefined : readContextUsage(chainRunIds, row.id, chain?.latestRunId ?? row.id),
    history ? readThreadComposerModel(thread.latestRunId) : undefined,
    row.userId === user.id ? import('@/lib/thread-delivery-queue').then(({ threadDeliveryView }) =>
      threadDeliveryView(pool, user.id, chain?.rootRunId ?? row.id, thread.latestRunId)) : undefined,
    quotaView?.then(({ threadQuotaView }) => threadQuotaView(user.id, chainRunIds, thread.latestRunId)),
    quotaView?.then(({ threadModelFallbackState }) => threadModelFallbackState(user.id, chainRunIds, thread.latestRunId)),
    row.userId === user.id && runIsActive(liveStatus) && runIds.includes(thread.latestRunId)
      ? import('@/lib/thread-plan-read').then(({ readRunPlan }) => readRunPlan(pool, { runId: thread.latestRunId, ownerId: user.id })) : undefined,
    goalWorkspaceId ? import('@/lib/thread-goal-view').then(async ({ readThreadGoal, readThreadGoalActions }) => {
      const goal = await readThreadGoal(pool, user.id, goalWorkspaceId, chainRunIds)
      const goalActions = replyAvailable && row.issueId && !runIsActive(liveStatus) && !thread.question
        ? await readThreadGoalActions({ ownerId: user.id, workspaceId: goalWorkspaceId, issueId: row.issueId,
          rootRunId: chain?.rootRunId ?? row.id, latestRunId: thread.latestRunId, goal, allowPlanSwitch: true }) : null
      return { goal, goalActions }
    }) : undefined,
    row.userId === user.id && history
      ? import('@/lib/thread-commands').then(({ readLatestThreadCommandPayload }) => readLatestThreadCommandPayload(pool, user.id, chainRunIds)) : undefined,
    row.userId === user.id && row.issueId && row.workspaceId
      ? import('@/lib/factory/thread-task-read').then(({ readThreadFactoryTaskId }) =>
        readThreadFactoryTaskId(pool, { viewerId: user.id, ownerId: row.userId, issueId: row.issueId, workspaceId: row.workspaceId, issue }))
      : null,
  ])
  return { runs, issueWorkspaceId, context, composerModel, delivery, quota, modelFallback, plan, goalDetails, runtimeCommands, factoryTaskId }
}

export async function readIssueThreadImpl(
  deps: {
    readChain: ReadChainFn
    readRootOrg: (rootRunId: string, userId: string) => Promise<{ tags: string[] | null; folder: string | null } | undefined>
    isSubagentRoot: (rootRunId: string, userId: string) => Promise<boolean>
  },
  issueId: string | null,
  runId: string,
  after?: ThreadChunkCursor | ThreadHistoryInput | null,
  threadId?: string,
): Promise<IssueThreadDetail> {
  const history = after && 'kind' in after ? threadHistoryInput.parse(after) : null
  const cursor = after && !history ? threadChunkCursor.parse(after) : null
  const resuming = Boolean(cursor || history?.after)
  const { readRevisions } = await import('@/lib/live/revision-read')
  const revisions = await readRevisions([{ kind: 'thread', id: runId }, { kind: 'run', id: runId },
    ...(threadId ? [{ kind: 'thread' as const, id: threadId }] : [])])
  const { row, user, issue } = resuming ? await readableThread(issueId, runId, threadCursorColumns) : await readableThread(issueId, runId, threadColumns)
  if (row.id !== runId.toLowerCase()) return readIssueThreadImpl(deps, issueId, row.id, after, runId)
  const named = resuming ? row : { ...row, prompt: threadPromptView(row.prompt, row.promptTaskStart, row.promptTaskLength).task }
  const chain = await deps.readChain(row.userId, row.id)
  let namedWithRootOrg = named
  if (chain && chain.rootRunId !== row.id) {
    const rootOrg = await deps.readRootOrg(chain.rootRunId, row.userId)
    if (rootOrg) namedWithRootOrg = { ...named, tags: rootOrg.tags ?? named.tags, folder: rootOrg.folder }
  }
  const [projected] = projectIssueThreads([namedWithRootOrg], row.issueId, user.id, new Set([user.id]))
  const from = chain ? Math.max(0, chain.attempts.findIndex(attempt => attempt.runId === row.id)) : 0
  const runIds = chain ? chain.attempts.slice(from).map(attempt => attempt.runId) : [row.id]
  const readReceipts = await threadReadReceipts(user.id, runIds)
  const [transcript, { threads: [thread], deadline: questionDeadline }] = await Promise.all([
    history ? readLatestThreadHistory(runIds, history.after).then(async page => ({
      chunks: page.chunks, cursor: null, append: false, historyPage: page.historyPage,
      ...await readPagedThreadMessages(runIds, user.id, row.userId, page.messageIds, page.historyPage.append, goalRunIds(chain)),
    })) : Promise.all([readThreadChunks(runIds, cursor), readThreadMessages(runIds, user.id, row.userId, undefined, goalRunIds(chain))])
      .then(([read, messages]) => ({ ...read, messages, messageUpdates: undefined, historyPage: undefined })),
    projected ? threadQuestions([withRunChain(projected, chain as Parameters<typeof withRunChain>[1])], user.id) : { threads: [], deadline: null },
  ])
  const { chunks, messages, messageUpdates, historyPage } = transcript
  const promptOmitted = resuming && (historyPage?.append ?? transcript.append)
  const stored = resuming && !promptOmitted ? (await db.select({ prompt: agentRuns.prompt, promptTaskStart: agentRuns.promptTaskStart, promptTaskLength: agentRuns.promptTaskLength }).from(agentRuns).where(eq(agentRuns.id, row.id)).limit(1))[0] ?? { prompt: '', promptTaskStart: null, promptTaskLength: null } : row
  const { task: prompt, hasInstructions } = threadPromptView(stored.prompt, stored.promptTaskStart, stored.promptTaskLength)
  if (!thread) throw new ActionFailureError('runNotFound')
  const controls = await resolveThreadFailureAndControls({ row, user, chain, thread, isSubagentRoot: deps.isSubagentRoot })
  const aux = await loadThreadAuxiliaries({ row, user, issue, chain, runIds, thread, liveStatus: controls.liveStatus, replyAvailable: controls.replyAvailable, history })
  return {
    readReceipts,
    delivery: controls.planWorking && aux.delivery ? { ...aux.delivery, modes: [] } : aux.delivery,
    live: { viewerId: user.id, runs: aux.runs, issueWorkspaceId: aux.issueWorkspaceId, questionDeadline, ...(Object.keys(revisions).length ? { revisions } : {}) },
    thread: { ...thread, issueId: row.issueId ?? null, factoryTaskId: aux.factoryTaskId ?? null, threadRelation: controls.threadRelation, failureDetails: controls.failureDetails, questionWake: controls.questionWake, prompt: promptOmitted ? '' : prompt, ...(!promptOmitted && hasInstructions ? { hasInstructions: true as const } : {}), stopRequestedAt: controls.stopRequestedAt, replyAvailable: controls.replyAvailable && !controls.planWorking, retryAvailable: controls.retryAvailable, quota: aux.quota ?? null, modelFallback: aux.modelFallback?.notices ?? null, modelFallbackPending: aux.modelFallback?.pending ?? false, error: controls.error, feedbackEligible: row.userId === user.id && ['succeeded', 'failed'].includes(row.status) && !!row.finishedAt && !!row.sessionId && !!row.deviceRepoId },
    chunks,
    messages,
    chunkCursor: transcript.cursor,
    chunksAppend: transcript.append,
    ...(historyPage ? { historyPage } : {}),
    ...(messageUpdates?.length ? { messageUpdates } : {}),
    context: aux.context,
    ...(aux.composerModel ? { composerModel: aux.composerModel } : {}),
    ...(aux.plan !== undefined ? { plan: aux.plan } : {}),
    ...(aux.goalDetails?.goal ? { goal: aux.goalDetails.goal } : {}),
    ...(aux.goalDetails?.goalActions ? { goalActions: aux.goalDetails.goalActions } : {}),
    ...(aux.runtimeCommands !== undefined ? { runtimeCommands: aux.runtimeCommands } : {}),
    planAvailable: controls.planAvailable,
    ...(row.userId === user.id && (controls.planSelectable || chain?.codexPlanEnabled) ? { codexPlanEnabled: Boolean(chain?.codexPlanEnabled) } : {}),
    ...(promptOmitted ? { promptOmitted: true as const } : {}),
  }
}

function safeHttpsUrl(value: string) {
  const parsed = URL.parse(value)
  return parsed?.protocol === 'https:' ? parsed.toString() : null
}

/** Shared checkpoint diff decoding and PR-file URL decoration for thread & turn changes. */
export async function decodeCheckpointDiff(
  checkpoint: { patch: Buffer | null; unavailableReason: string | null } | null | undefined,
  publicationQuery: () => Promise<{ url: string } | undefined>,
): Promise<ThreadChangesResult> {
  if (!checkpoint?.patch) return { state: 'none' }
  if (checkpoint.unavailableReason) return { state: 'tooLarge' }
  let text: string
  try { text = gunzipSync(checkpoint.patch, { maxOutputLength: THREAD_CHANGES_MAX_TEXT }).toString('utf8') } catch { return { state: 'tooLarge' } }
  const changes = parseUnifiedDiff(text)
  if (!changes.files.length) return { state: 'none' }
  const published = await publicationQuery()
  const prUrl = published && safeHttpsUrl(published.url)
  if (prUrl) for (const file of changes.files) file.url = `${prUrl.replace(/\/+$/, '')}/files#diff-${createHash('sha256').update(file.path).digest('hex')}`
  return { state: 'ready', changes }
}
