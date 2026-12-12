import { chatProjectionHash } from './chat-projection-version'
import { z } from 'zod'
import { conversationUsage, type ConversationUsage } from './context-usage'
import { type RunFailure } from '@mikka/protocol/run-failure'
import { sourcedEventMessage } from './message-safety'
import { visibleRuns } from '@/lib/agent-runs'
import { threadNamePrompt } from '@/lib/run-bot-name'
import { credentialMasker, maskCredentials, maskDeep } from '@/lib/secrets/mask'
import { toolCitations } from './tool-detail'
import { issuesForUser } from '@/lib/issues-for-user'
import { issueVisibility, type IssueReader } from '@/lib/issue-visibility'
import 'server-only'
import { taskReviewSummaries } from '../coding-workspace/task-review/summaries'
import { COORDINATOR_WELCOME_MARK } from '@/lib/agent-welcome'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'
import type { ModelMessage } from 'ai'
import { db, pool } from '@/lib/db'
import { botReadState } from '@/lib/conversation-reads-store'
import { agentRuns, bots, coordinatorEvents, coordinatorMessages, coordinatorSessions, issueMembers, issues, runChunks, type CoordinatorEventTier } from '@/lib/db/schema'
import { chatItems, eventPrompt, type ChatItem, type StoredMessage } from '@/lib/coordinator/context'
import { citedIds, namedCitations, type CitationName, type CitationSource } from '@/lib/coordinator/citations'
import { readIssueMetadata } from '@/lib/issue-metadata'
import { issueAttrsContent, issueLatestRun } from '@/lib/issue-summary-columns'
import { threadGroup, type ThreadOutcome } from '@/lib/thread-groups'
import { taskIdentifiers } from '@/lib/task-identifier-server'
import { artifactSummaries, type ArtifactSummary } from '@/lib/artifacts/store'
import { runSummaryText } from '@/lib/issue-run-conversation'
import { threadName } from '@/lib/issue-threads'
import { SUBAGENT_FACTS_SQL, subagentFacts } from '@/lib/subagent-run-read'
import { coordinatorChatState, coordinatorTurnStoppable } from './chat-state'
import { compactChatMessage, compactChatToolMetadata, summaryChatMessage } from './chat-projection'
import { projectMessageDisplays } from './display-projection'
import type { ChatToolMetadata, ChatToolMetadataRow } from './chat-tool-metadata'
import { coordinatorLeaseActive } from './lease'
import { readPreferences } from '@/lib/preferences'
import { TRIAGE_RETRY_COOLDOWN_MS, triageDecisionReceipt } from './triage-batch'
import { decisionTimeoutMs } from './decision-timeout'
import type { TriageCompletion } from './triage-batch'
import type { DecisionFailureReason } from './decision-failure'
import { jsonbFlagIsNotTrue } from '../primitives/jsonb-predicates'
import { scheduleChatResultSchema } from '@/lib/schedules/chat-result'
import { botChatChanged } from '../live/chats'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { activeTaskWorkspaces, requireTaskWorkspace } from '@/lib/task-workspace'
import { ActionFailureError } from '@/lib/action-error'
import type { TaskReviewSummary } from '../coding-workspace/task-review/projection'
import { taskReviewSourceHint } from '../coding-workspace/task-review/summary-selection'
import { nativePendingForChat } from '../eve/pending'

// Product history projection, triage, personal memory and retry bookkeeping.
// eve owns conversation execution, queueing, cancellation and live streams.

/** Inbox events moved into the conversation per take. */
const INBOX_BATCH = 50


// Every bot chats on this harness, the Coordinator included (it is a bot row,
// lib/coordinator/coordinator-bot.ts). `botId` picks the chat; each chat has
// its own conversation, memory, inbox and lease.
const sessionOf = (userId: string, botId: string) => and(eq(coordinatorSessions.userId, userId), eq(coordinatorSessions.botId, botId))
const messagesOf = (userId: string, botId: string) => and(eq(coordinatorMessages.userId, userId), eq(coordinatorMessages.botId, botId))
const eventsOf = (userId: string, botId: string) => and(eq(coordinatorEvents.userId, userId), eq(coordinatorEvents.botId, botId))

async function chatReader(userId: string, botId: string): Promise<Exclude<IssueReader, string>> {
  const [bot] = await db.select({ workspaceId: bots.workspaceId }).from(bots).where(and(eq(bots.id, botId), eq(bots.ownerId, userId))).limit(1)
  if (!bot) throw new ActionFailureError('botNotFound')
  await requireTaskWorkspace(userId, bot.workspaceId)
  return { id: userId, [tokenWorkspace]: bot.workspaceId }
}

/** The person's chats (the Coordinator's among them) with events that should start a turn. */
export async function wakingChats(userId: string): Promise<string[]> {
  const rows = await db.selectDistinct({ botId: coordinatorEvents.botId }).from(coordinatorEvents).where(and(eq(coordinatorEvents.userId, userId), isNotNull(coordinatorEvents.botId), isNull(coordinatorEvents.deliveredAt), or(isNull(coordinatorEvents.tier), ne(coordinatorEvents.tier, 'background'))))
  return rows.flatMap(row => row.botId ? [row.botId] : [])
}

export async function pendingEveDeliveryEvents(userId: string, botId: string, eventId?: string) {
  return db.select({ id: coordinatorEvents.id, workspaceId: bots.workspaceId }).from(coordinatorEvents)
    .innerJoin(bots, and(eq(bots.id, coordinatorEvents.botId), eq(bots.ownerId, coordinatorEvents.userId)))
    .where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt),
      or(eq(coordinatorEvents.kind, 'user_message'), ne(coordinatorEvents.tier, 'background')),
      or(jsonbFlagIsNotTrue(coordinatorEvents.payload, 'planMode'), lte(coordinatorEvents.nextWakeAt, sql`now()`)),
      eventId ? eq(coordinatorEvents.id, eventId) : undefined))
    .orderBy(asc(coordinatorEvents.createdAt), asc(coordinatorEvents.id)).limit(INBOX_BATCH)
}

/** Direct user delivery first. Runtime ordering uses the last attempt, falling
 * back to original creation time. Trying a slow event advances the durable
 * cursor instead of repeatedly hiding all events after the oldest batch. */
export async function untriagedEvents(userId: string, botId: string, priorityEventId?: string) {
  const reader = await chatReader(userId, botId)
  const retryBefore = new Date(Date.now() - TRIAGE_RETRY_COOLDOWN_MS - decisionTimeoutMs())
  const events = await db.select().from(coordinatorEvents)
    .where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt), isNull(coordinatorEvents.tier),
      or(eq(coordinatorEvents.kind, 'user_message'), isNull(coordinatorEvents.lastTriageAttemptAt), lt(coordinatorEvents.lastTriageAttemptAt, retryBefore))))
    .orderBy(...(priorityEventId ? [desc(eq(coordinatorEvents.id, priorityEventId))] : []), desc(eq(coordinatorEvents.kind, 'user_message')), asc(sql`coalesce(${coordinatorEvents.lastTriageAttemptAt}, ${coordinatorEvents.createdAt})`), asc(coordinatorEvents.id)).limit(INBOX_BATCH)
  const runIds = [...new Set(events.flatMap(event => event.runId ? [event.runId] : []))]
  // Reuse the existing visibility gate; teammate projections stay restricted.
  const observed = new Map((runIds.length ? await visibleRuns(reader, { runIds, limit: runIds.length, brief: true }) : [])
    .map(run => [run.id, { id: run.id, status: run.status, finishedAt: run.finishedAt }]))
  return events.map(event => ({ ...event, observedRun: event.runId ? observed.get(event.runId) ?? null : null }))
}

export async function setEventTier(id: string, tier: CoordinatorEventTier, scope: { userId: string; botId: string }): Promise<boolean> {
  const applied = await db.update(coordinatorEvents).set({ tier }).where(and(eq(coordinatorEvents.id, id), isNull(coordinatorEvents.deliveredAt), isNull(coordinatorEvents.tier), eventsOf(scope.userId, scope.botId))).returning({ id: coordinatorEvents.id })
  if (applied.length) await botChatChanged(db, scope.userId, scope.botId)
  return applied.length === 1
}

type TriageEventRecord = typeof coordinatorEvents.$inferSelect
export async function claimTriageAttempt(event: TriageEventRecord, scope: { userId: string; botId: string }): Promise<Date | null> {
  const now = new Date(), retryBefore = new Date(now.getTime() - TRIAGE_RETRY_COOLDOWN_MS - decisionTimeoutMs())
  const [claimed] = await db.update(coordinatorEvents).set({ lastTriageAttemptAt: now })
    .where(and(eventsOf(scope.userId, scope.botId), eq(coordinatorEvents.id, event.id), ne(coordinatorEvents.kind, 'user_message'),
      isNull(coordinatorEvents.deliveredAt), isNull(coordinatorEvents.tier),
      event.lastTriageAttemptAt ? sql`date_trunc('milliseconds', ${coordinatorEvents.lastTriageAttemptAt}) = ${event.lastTriageAttemptAt}` : isNull(coordinatorEvents.lastTriageAttemptAt),
      or(isNull(coordinatorEvents.lastTriageAttemptAt), lt(coordinatorEvents.lastTriageAttemptAt, retryBefore))))
    .returning({ attemptedAt: coordinatorEvents.lastTriageAttemptAt })
  return claimed?.attemptedAt ?? null
}

/** Winning attempt and the exact event payload must still match. Persisting the
 * actual host receipt with the tier does not turn that choice into permission. */
export async function completeTriageAttempt(event: TriageEventRecord & { observedRun?: { id: string; status: string; finishedAt: Date | string | null } | null }, scope: { userId: string; botId: string }, attemptedAt: Date, judgment: TriageCompletion): Promise<boolean> {
  const receipt = triageDecisionReceipt(event, attemptedAt, judgment)
  const applied = await db.update(coordinatorEvents).set({ tier: judgment.tier, triageDecision: receipt })
    .where(and(eventsOf(scope.userId, scope.botId), eq(coordinatorEvents.id, event.id), eq(coordinatorEvents.kind, event.kind),
      event.runId ? eq(coordinatorEvents.runId, event.runId) : isNull(coordinatorEvents.runId),
      event.issueId ? eq(coordinatorEvents.issueId, event.issueId) : isNull(coordinatorEvents.issueId),
      // pg Date values expose milliseconds, whereas default now() can contain
      // microseconds. Compare the same observable precision, not a rounded
      // parameter against the full timestamp (which would reject real events).
      sql`date_trunc('milliseconds', ${coordinatorEvents.createdAt}) = ${event.createdAt}`,
      eq(coordinatorEvents.payload, event.payload), eq(coordinatorEvents.lastTriageAttemptAt, attemptedAt),
      isNull(coordinatorEvents.deliveredAt), isNull(coordinatorEvents.tier)))
    .returning({ id: coordinatorEvents.id })
  if (applied.length) await botChatChanged(db, scope.userId, scope.botId)
  return applied.length === 1
}

export async function recordTriageFailure(event: TriageEventRecord, scope: { userId: string; botId: string }, attemptedAt: Date, reason: DecisionFailureReason): Promise<void> {
  await db.update(coordinatorEvents).set({ triageDecision: sql`coalesce(${coordinatorEvents.triageDecision}, '{}'::jsonb) || ${JSON.stringify({ lastErrorReason: reason, lastErrorAt: attemptedAt.toISOString() })}::jsonb` })
    .where(and(eventsOf(scope.userId, scope.botId), eq(coordinatorEvents.id, event.id),
      eq(coordinatorEvents.lastTriageAttemptAt, attemptedAt), eq(coordinatorEvents.payload, event.payload),
      isNull(coordinatorEvents.deliveredAt), isNull(coordinatorEvents.tier)))
}

/**
 * 重新发送 on a failed message: marks it retried (`mikkaRetried`) and sends its
 * text again in one transaction, so the chat and the model's history keep only
 * the new attempt. The mark is set only on this person's own user message in
 * this chat that carries a failure; any other position is ignored and the send
 * goes ahead as an ordinary message, saying nothing about what that position
 * holds. The message and its failure stay stored. A message already retried
 * (a double click, two sends at once) sends nothing more: null.
 */
export async function sendRetryOf<T>(userId: string, botId: string, position: number, send: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>): Promise<T | null> {
  return db.transaction(async tx => {
    const target = sql`"userId"=${userId} AND "botId"=${botId}::uuid AND position=${position} AND message->>'role'='user' AND message ? 'mikkaFailure'`
    // The row lock makes a second send wait, then find the mark and stop.
    const marked = await tx.execute(sql`UPDATE coordinator_messages SET message = message || '{"mikkaRetried":true}'::jsonb
      WHERE ${target} AND NOT message ? 'mikkaRetried' RETURNING position`)
    if (!marked.rows.length && (await tx.execute(sql`SELECT 1 FROM coordinator_messages WHERE ${target} AND message ? 'mikkaRetried'`)).rows.length) return null
    return send(tx)
  })
}

/** The summary so far, the memory, and every message after the summary, oldest first. */
type LoadedConversation = { summary: string | null; memory: string; messages: StoredMessage[] }

/** Hard tail cap on post-summary rows read into a single Coordinator turn if folding lags. */
export const COORDINATOR_CONVERSATION_ROW_LIMIT = 500

async function readConversationRows(userId: string, botId: string) {
  const [session] = await db.select().from(coordinatorSessions).where(sessionOf(userId, botId)).limit(1)
  const through = session?.summaryThrough ?? 0
  const recent = await db.select({ position: coordinatorMessages.position, message: coordinatorMessages.message })
    .from(coordinatorMessages)
    .where(and(messagesOf(userId, botId), gt(coordinatorMessages.position, through)))
    .orderBy(desc(coordinatorMessages.position))
    .limit(COORDINATOR_CONVERSATION_ROW_LIMIT)
  if (recent.length === COORDINATOR_CONVERSATION_ROW_LIMIT) {
    console.warn('coordinator_conversation_rows_capped', { botId, limit: COORDINATOR_CONVERSATION_ROW_LIMIT })
  }
  return { session, rows: [...recent].sort((left, right) => left.position - right.position) }
}

function conversationWithMemory({ session, rows }: Awaited<ReturnType<typeof readConversationRows>>, memoryEnabled: boolean): LoadedConversation {
  // 使用记忆 off (the app's 记忆 setting): the prompt leaves the memory out; it stays saved.
  const memory = memoryEnabled ? session?.memory ?? '' : ''
  // A failed message retried with 重新发送 is not said twice: the new attempt stands for it.
  return { summary: session?.summary ?? null, memory, messages: rows.filter(row => (row.message as { mikkaRetried?: unknown }).mikkaRetried !== true && !(row.message as { mikkaSuperseded?: unknown }).mikkaSuperseded).map(row => {
    const { mikkaStreamId: _streamId, mikkaStopped: _stopped, mikkaFailure: _failure, mikkaFailureDetails: _details, mikkaRetried: _retried, mikkaSuperseded: _superseded, mikkaScheduleResult: _schedule, mikkaDisplay: _display, ...message } = row.message
    const schedule = scheduleChatResultSchema.safeParse(_schedule)
    // Status-only receipts have a localized display line, not an empty model reply.
    if (message.role === 'assistant' && !message.content && schedule.success) {
      const task = schedule.data.task
      message.content = `Schedule ${JSON.stringify(schedule.data.title)} ${schedule.data.status}.${task ? ` Task ${JSON.stringify(task.title)} has status ${task.status}.` : ''}`
    }
    return { position: row.position, message: message as unknown as ModelMessage }
  }) }
}

export async function loadConversation(userId: string, botId: string): Promise<LoadedConversation> {
  const conversation = await readConversationRows(userId, botId)
  return conversationWithMemory(conversation, (await readPreferences(userId)).memoryEnabled)
}

export { loadProductPromptContext } from './prompt-context'

/** Replaces every message at or before `through` with `summary`. The messages stay stored. */
export async function saveSummary(userId: string, summary: string, through: number, botId: string): Promise<void> {
  await db.update(coordinatorSessions).set({ summary, summaryThrough: through, updatedAt: new Date() })
    .where(sessionOf(userId, botId))
}

/** Rewrites the memory with `edit`, under a row lock so two edits do not lose each other. */
export async function editMemory<T>(userId: string, edit: (memory: string) => { memory: string; result: T } | { error: string }, botId: string): Promise<T | { error: string }> {
  return db.transaction(async tx => {
    await tx.insert(coordinatorSessions).values({ userId, botId }).onConflictDoNothing()
    const [session] = await tx.select({ memory: coordinatorSessions.memory }).from(coordinatorSessions)
      .where(sessionOf(userId, botId)).for('update')
    const outcome = edit(session?.memory ?? '')
    if ('error' in outcome) return outcome
    // A credential never persists in memory.
    await tx.update(coordinatorSessions).set({ memory: maskCredentials(outcome.memory), updatedAt: new Date() }).where(sessionOf(userId, botId))
    return outcome.result
  })
}

export interface ChatView {
  items: ChatItem[]
  /** Active Workflow lease for this exact owner and bot. */
  streamRunId?: string
  /** Last stored message position, excluding pending inbox items. */
  cursor?: number
  /** Server-owned IDs already represented in these stored assistant messages. */
  persistedStreamIds?: string[]
  /** A turn is active, or pending input is new or holds its first live delivery lease. */
  working: boolean
  /** Why the last turn failed, when no turn has answered since. */
  error: string | null
  /** Under a wake code: the last turn's own stored failure, for 详情 (chat-state.ts). */
  cause?: string
  /** Safe persisted diagnostics; available without a second read. */
  failureDetails?: RunFailure
  /** The issues and runs the replies cite, by id, that this person can see. */
  sources: Record<string, CitationSource>
  /** The artifacts shown as cards, by id. */
  artifacts: Record<string, ArtifactSummary>
  continuation?: { after: number; prefix: string; cursor: number }
  /** A disk projection requests a one-time display-metadata repair. */
  restoreToolMetadata?: true
  /** Response-only, consumed before the snapshot enters SWR or persistence. */
  toolMetadata?: ChatToolMetadata
  historyBefore?: number
  /**
   * How full this conversation is, in the same estimate the fold uses
   * (lib/coordinator/context-usage.ts). An estimate from stored text, never a
   * provider count; it shows how near the next fold is, not a share of a
   * window Mikka does not store.
   */
  context?: ConversationUsage
}

/** The reasoning text of this person's stored messages at `positions` in one chat, in order; stored messages are already masked (appendMessages). */
export async function storedReasoning(userId: string, botId: string, positions: readonly number[]): Promise<string[]> {
  await chatReader(userId, botId)
  if (!positions.length) return []
  const rows = await db.select({ message: coordinatorMessages.message }).from(coordinatorMessages)
    .where(and(messagesOf(userId, botId), inArray(coordinatorMessages.position, [...positions]))).orderBy(asc(coordinatorMessages.position))
  return rows.flatMap(({ message }) => message.role === 'assistant' && Array.isArray(message.content)
    ? (message.content as { type?: unknown; text?: unknown }[]).flatMap(part => part.type === 'reasoning' && typeof part.text === 'string' && part.text.trim() ? [part.text] : [])
    : [])
}

/** Keep marker IDs stable while the existing visibility gate reads execution data.
 * Historical teammate links still go through the bare, shared projection. */
async function citationTargets(reader: IssueReader, ids: string[]) {
  const workspaceId = typeof reader === 'string' ? undefined : reader[tokenWorkspace]
  const targets = new Map(ids.filter(id => z.uuid().safeParse(id).success).map(id => [id, id]))
  if (workspaceId && targets.size) {
    const { directoryThreadReferences } = await import('../conversation-directory')
    const references = await directoryThreadReferences(pool, reader, workspaceId, [...targets.keys()])
    for (const [id, reference] of references) targets.set(id, reference.runId)
  }
  return targets
}

/** Looks up the issues and runs cited in `texts`, and the `threads` dispatched, keeping only what `userId` may see. */
export async function citationSources(reader: IssueReader, texts: readonly string[], threads: readonly string[] = [],
  options: { includeReview?: false } = {}): Promise<Record<string, CitationSource>> {
  const userId = typeof reader === 'string' ? reader : reader.id
  const cited = citedIds(texts)
  const issueIds = cited.issueIds
  const targets = await citationTargets(reader, [...new Set([...cited.runIds, ...threads])])
  const runIds = [...new Set(targets.values())]
  const sources: Record<string, CitationSource> = {}
  if (!issueIds.length && !runIds.length) return sources
  // These bounded, database-only reads preserve the complete principal. If a
  // review needs external I/O, run them again before projecting any payload.
  const readRows = async () => {
    const visibility = issueIds.length
      ? await issueVisibility(reader, false, undefined, db, { onlyIssueIds: issueIds, withTeamLinks: false }) : null
    const issueRows = issueIds.length ? await db.select({ id: issues.id, ownerId: issues.userId, scope: issues.scope, title: issues.title, status: issues.status, priority: issues.priority, content: issueAttrsContent, run: issueLatestRun, codingReview: taskReviewSourceHint, issuedIdentifier: issues.issuedIdentifier })
      .from(issues)
      .where(and(inArray(issues.id, issueIds), visibility!.predicate)) : []
    const runs = runIds.length ? await visibleRuns(reader, { runIds, limit: runIds.length, brief: true }) : []
    const runIssueIds = [...new Set(runs.flatMap(row => row.issueId ? [row.issueId] : []))]
    const tasks = await issuesForUser(reader, runIssueIds, false, db, { projection: 'citation', withTeamLinks: false })
    return { issueRows, runs, tasks }
  }
  let current = await readRows()
  const reviewIds = options.includeReview === false ? [] : [...new Set([
    ...current.issueRows.filter(row => row.codingReview).map(row => row.id),
    ...[...current.tasks.values()].filter(task => task.codingReview).map(task => task.id),
  ])]
  const reviews = reviewIds.length ? await taskReviewSummaries(reader, reviewIds) : new Map<string, TaskReviewSummary>()
  if (reviewIds.length) current = await readRows()
  const { issueRows, runs, tasks } = current
  // A teammate's run arrives as the bare projection (no agent id): its prompt, report and steps stay with its owner.
  const ownIds = runs.filter(row => row.agentId).map(row => row.id)
  // The prompt and tool count belong to the same authorized owner runs. One
  // bounded projection avoids opening a third APP connection beside tasks.
  const ownedRuns = ownIds.length ? await db.select({ id: agentRuns.id, prompt: threadNamePrompt, title: agentRuns.title, facts: sql<unknown>`${sql.raw(SUBAGENT_FACTS_SQL('agent_runs'))}`,
      steps: sql<number>`(select count(*) from ${runChunks} c where c."runId" = agent_runs.id
        and c.chunk->>'type' = 'tool-input-available')`.mapWith(Number),
    }).from(agentRuns).where(and(inArray(agentRuns.id, ownIds), eq(agentRuns.userId, userId))) : []
  const prompts = new Map(ownedRuns.map(row => [row.id, row.prompt]))
  const titles = new Map(ownedRuns.map(row => [row.id, row.title]))
  const steps = new Map(ownedRuns.map(row => [row.id, row.steps]))
  const facts = new Map(ownedRuns.map(row => [row.id, subagentFacts(row.facts)]))
  // Every cited and run task's display identifier in one lookup.
  const identifiers = await taskIdentifiers([
    ...issueRows.map(row => ({ id: row.id, ownerId: row.ownerId, scope: row.scope, number: readIssueMetadata(row.content).number, issuedIdentifier: row.issuedIdentifier })),
    ...[...tasks.values()].map(task => ({ id: task.id, ownerId: task.userId, scope: task.scope, number: readIssueMetadata(task.content).number, issuedIdentifier: task.issuedIdentifier })),
  ])
  for (const { content, ownerId: _owner, scope: _scope, issuedIdentifier: _issued, codingReview: _codingReview, ...row } of issueRows) {
    const metadata = readIssueMetadata(content)
    const review = reviews.get(row.id)
    if (!metadata.deletedAt) sources[row.id] = { kind: 'issue', ...row, number: metadata.number ?? null, identifier: identifiers.get(row.id) ?? null,
      pullRequests: metadata.pullRequests, ...(review ? { review } : {}) }
  }
  const byId = new Map(runs.map(run => [run.id, run]))
  for (const [id, target] of targets) {
    const row = byId.get(target)
    if (!row) continue
    const task = row.issueId ? tasks.get(row.issueId) ?? null : null
    const review = task ? reviews.get(task.id) : undefined
    const issue = task ? { id: task.id, title: task.title, number: readIssueMetadata(task.content).number ?? null, identifier: identifiers.get(task.id) ?? null, status: task.status, run: task.latestRun, ...(review ? { review } : {}) } : null
    const pullRequests = task ? readIssueMetadata(task.content).pullRequests : []
    const group = threadGroup({ id: row.id, status: row.status, issueId: task?.id ?? null, createdAt: row.createdAt.toISOString(), outcome: (row.outcome ?? null) as ThreadOutcome | null }, task ? { status: task.status, metadata: { pullRequests } } : undefined)
    sources[id] = { kind: 'run', id, agentName: row.agentName, harness: row.harness, status: row.status, outcome: row.outcome ?? null, stopReason: row.stopReason ?? null, group, issue,
      pullRequests,
      // The full source and compact bot preview use the same authorized name, including a teammate's public harness.
      title: titles.get(row.id) ?? null,
      name: titles.get(row.id) || threadName(prompts.get(row.id) ?? '', issue && row.agentId ? '' : row.agentName), summary: runSummaryText(row), steps: steps.get(row.id) ?? 0,
      createdAt: row.createdAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null,
      ...(facts.has(row.id) ? { subagent: facts.get(row.id)! } : {}) }
  }
  return sources
}

/**
 * What `namedCitations` writes for each cited task and thread: a task's title
 * and a thread's name, under the same visibility as `citationSources` and
 * nothing more (no identifiers, reports, steps or pull requests). The bot
 * list's preview line reads this on every poll.
 */
export async function citationNames(reader: IssueReader, texts: readonly string[]): Promise<Record<string, CitationName>> {
  const userId = typeof reader === 'string' ? reader : reader.id
  const { issueIds, runIds } = citedIds(texts)
  const names: Record<string, CitationName> = {}
  if (!issueIds.length && !runIds.length) return names
  const targets = await citationTargets(reader, runIds)
  const teams = await (await import('@/lib/team-access')).accessibleTeamScopes(userId)
  const [tasks, runs] = await Promise.all([
    issueIds.length ? (async () => db.selectDistinct({ id: issues.id, title: issues.title }).from(issues)
      .leftJoin(issueMembers, and(eq(issueMembers.issueId, issues.id), eq(issueMembers.memberId, userId)))
      .where(and(inArray(issues.id, issueIds), (await issueVisibility(reader, false, undefined, db, { onlyIssueIds: issueIds, teams })).predicate,
        sql`coalesce(${issues.content}->'attrs'->'mikka', ${issues.content}->'attrs'->'orvilo')->>'deletedAt' is null`)))() : [],
    // Loaded here: unit tests stub agent-runs with the names the store's other callers use.
    runIds.length ? import('@/lib/agent-runs').then(runs => runs.visibleRunNames(reader, [...new Set(targets.values())], teams)) : [],
  ])
  for (const task of tasks) names[task.id] = { kind: 'issue', title: task.title }
  // A teammate's thread is named by its harness, as its bare projection (workspaceRunView) is.
  const byId = new Map(runs.map(run => [run.id, run]))
  for (const [id, target] of targets) {
    const run = byId.get(target)
    if (run) names[id] = { kind: 'run', name: run.own ? run.title || threadName(run.promptHead ?? '', run.hasIssue ? '' : run.agentName) : threadName('', run.harness) }
  }
  return names
}

type ChatReadObservation = { expiries: Date[]; observedAt: number }

/** Both full and version reads derive their deadline from the session/inbox they already read. */
function chatReadObservation(session: Parameters<typeof coordinatorChatState>[0], waiting: Parameters<typeof coordinatorChatState>[1], now: Date): ChatReadObservation {
  return { expiries: [
    ...(coordinatorLeaseActive(session, now) && session?.leaseUntil ? [session.leaseUntil] : []),
    ...waiting.flatMap(event => event.tier !== 'background' && event.kind !== 'matter_handoff' && event.wakeAttempts === 1 && event.wakeLeaseUntil && event.wakeLeaseUntil > now ? [event.wakeLeaseUntil] : []),
  ], observedAt: now.getTime() }
}

/** The latest of the conversation for the chat, oldest first. */
export async function chatView(userId: string, limit = 200, botId: string, window: { after?: number; through?: number } = {}): Promise<ChatView> {
  return (await chatViewState(userId, limit, botId, window)).chat
}

/** Full readers sharing the live chat cache need its deadline, without a second version/body read. */
export async function chatViewState(userId: string, limit = 200, botId: string, window: { after?: number; through?: number } = {}): Promise<{ chat: ChatView } & ChatReadObservation> {
  const reader = await chatReader(userId, botId)
  const sessionRead = db.select({ leaseHolder: coordinatorSessions.leaseHolder, leaseUntil: coordinatorSessions.leaseUntil, lastError: coordinatorSessions.lastError, lastErrorAt: coordinatorSessions.lastErrorAt, lastFailure: coordinatorSessions.lastFailure,
    // Read alongside the session so the context figure measures the same fold boundary the prompt uses.
    summary: coordinatorSessions.summary, summaryThrough: coordinatorSessions.summaryThrough })
    .from(coordinatorSessions).where(sessionOf(userId, botId)).limit(1).as('chat_session')
  // Compact parts: the chat never shows reasoning text or whole tool inputs and outputs (chat-projection.ts).
  const messagesRead = db.select({ id: coordinatorMessages.id, position: coordinatorMessages.position, message: compactChatMessage.as('message'), createdAt: coordinatorMessages.createdAt })
    .from(coordinatorMessages).where(and(messagesOf(userId, botId), window.after === undefined ? undefined : gt(coordinatorMessages.position, window.after), window.through === undefined ? undefined : sql`${coordinatorMessages.position} <= ${window.through}`))
    .orderBy(desc(coordinatorMessages.position)).limit(limit + 1).as('chat_messages')
  type MessageRow = { id: string; position: number; message: Record<string, unknown>; createdAt: string }
  const storedRead = db.select({ rows: sql<MessageRow[]>`coalesce(jsonb_agg(to_jsonb(${sql.identifier('chat_messages')}) order by ${messagesRead.position} desc), '[]'::jsonb)`.as('rows') })
    .from(messagesRead).as('chat_stored')
  const waitingRead = db.select({ kind: coordinatorEvents.kind, tier: coordinatorEvents.tier, wakeAttempts: coordinatorEvents.wakeAttempts,
    wakeLeaseUntil: coordinatorEvents.wakeLeaseUntil, wakeLastError: coordinatorEvents.wakeLastError, issueId: coordinatorEvents.issueId,
    runId: coordinatorEvents.runId, payload: coordinatorEvents.payload, createdAt: coordinatorEvents.createdAt }).from(coordinatorEvents)
    .where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt), window.through === undefined ? undefined : sql`false`))
    .orderBy(asc(coordinatorEvents.createdAt)).limit(INBOX_BATCH).as('chat_waiting')
  type WaitingRow = Pick<typeof coordinatorEvents.$inferSelect, 'kind' | 'tier' | 'wakeAttempts' | 'wakeLastError' | 'issueId' | 'runId' | 'payload'> & { wakeLeaseUntil: string | null; createdAt: string }
  // Claiming an inbox atomically changes all three tables. A session read from
  // before that commit with messages/inbox from after it invents a failed turn.
  // One bounded statement keeps their snapshot together without a held lock.
  const [snapshot] = await db.select({ nativePending:nativePendingForChat(userId,botId), leaseHolder: sessionRead.leaseHolder, leaseUntil: sessionRead.leaseUntil, lastError: sessionRead.lastError, lastErrorAt: sessionRead.lastErrorAt, lastFailure: sessionRead.lastFailure,
    summary: sessionRead.summary, summaryThrough: sessionRead.summaryThrough, rows: storedRead.rows,
    waiting: sql<WaitingRow[]>`coalesce((select jsonb_agg(to_jsonb(${sql.identifier('chat_waiting')}) order by ${waitingRead.createdAt}) from ${waitingRead}), '[]'::jsonb)`,
  }).from(storedRead).leftJoin(sessionRead, sql`true`)
  const session = { nativePending:snapshot.nativePending, leaseHolder: snapshot.leaseHolder, leaseUntil: snapshot.leaseUntil, lastError: snapshot.lastError, lastErrorAt: snapshot.lastErrorAt, lastFailure: snapshot.lastFailure }
  const rows = await projectMessageDisplays(db, userId, snapshot.rows.map(row => ({ ...row, createdAt: new Date(row.createdAt) })))
  const hasMore = rows.length > limit
  rows.splice(limit)
  // Events still in the inbox: the person's own messages show at once, ahead of the turn that takes them.
  const waiting = snapshot.waiting.map(event => ({ ...event, createdAt: new Date(event.createdAt), wakeLeaseUntil: event.wakeLeaseUntil ? new Date(event.wakeLeaseUntil) : null }))
  const last = rows[0]?.position ?? window.after ?? 0
  const lastMessage = rows[0] && { role: String(rows[0].message.role), ...(typeof rows[0].message.mikkaStreamId === 'string' ? { streamId: rows[0].message.mikkaStreamId } : {}), createdAt: rows[0].createdAt }
  // A retry (重试, or an interrupted turn) re-answers a message already in the chat (postedToChat): no second bubble.
  const pending = waiting.filter(event => event.kind === 'user_message' && event.payload.postedToChat !== true && event.payload.source !== 'coordinator_welcome'
    && (event.payload.source === 'person' || !String(event.payload.text ?? '').startsWith(COORDINATOR_WELCOME_MARK))).map((event, index) => ({
    position: last + index + 1, createdAt: event.createdAt, message: maskDeep(sourcedEventMessage(event, eventPrompt(event)),credentialMasker), pending: true as const,
  }))
  const read = chatItems([...rows.reverse().map(row => ({ ...row, message: row.message as unknown as ModelMessage })), ...pending])
  // An older page (history): a welcome failure there was answered by what came after it, so it is not shown.
  const items = window.through !== undefined ? read.filter(item => !item.welcome) : read
  const sourceTexts = [...items.filter(item => item.from === 'coordinator').map(item => item.text),
    // An event line names its thread or task as a chip; its stored text is the model's, never shown.
    ...items.flatMap(item => item.line ? [item.line.runId && `[[run:${item.line.runId}]]`, item.line.issueId && `[[issue:${item.line.issueId}]]`].filter((text): text is string => !!text) : []),
    ...items.flatMap(item => item.activity?.tools.flatMap(toolCitations) ?? [])]
  const sourceThreads = items.flatMap(item => item.threads)
  const sourceIds = citedIds(sourceTexts)
  const after = Math.max(0, (items.findLast(item => !item.pending)?.position ?? 1) - 1)
  const now = new Date()
  const chat: ChatView = {
    items,
    cursor: last,
    persistedStreamIds: [...new Set(rows.flatMap(({message}) => message.role === 'assistant' && typeof message.mikkaStreamId === 'string' ? [message.mikkaStreamId] : []))],
    ...(coordinatorLeaseActive(session) && session?.leaseHolder?.startsWith('wrun_') ? { streamRunId: session.leaseHolder } : {}),
    ...coordinatorChatState(session, waiting, now, lastMessage),
    sources: await citationSources(reader, sourceTexts, sourceThreads),
    artifacts: await artifactSummaries(reader, items.flatMap(item => [...item.artifacts, ...(item.quote ? [item.quote.artifactId] : [])])),
    continuation: { after, prefix: await chatPrefix(userId, botId, after), cursor: last },
    ...(hasMore && rows[0] ? { historyBefore: rows[0].position } : {}),
    // How full this conversation is, in the same estimate the fold uses. Measured
    // over the turns after the last fold, which is what the next prompt carries.
    context: conversationUsage(
      typeof snapshot.summary === 'string' ? snapshot.summary : null,
      rows.filter(row => row.position > (snapshot.summaryThrough ?? 0)).map(row => ({ position: row.position, message: row.message as unknown as ModelMessage })),
    ),
  }
  // Citation metadata can wait on GitHub. Its Task checks do not authorize
  // the already-read transcript, even if every provider result was absent.
  if (sourceIds.issueIds.length || sourceIds.runIds.length || sourceThreads.length) {
    const current = await chatReader(userId, botId)
    if (current[tokenWorkspace] !== reader[tokenWorkspace]) throw new ActionFailureError('botNotFound')
  }
  return { chat, ...chatReadObservation(session, waiting, now) }
}

/** Hash only the bounded prefix that preceded the last rendered item; no message body crosses the wire. */
async function chatPrefix(userId: string, botId: string, through: number) {
  const rows = db.select({ id: coordinatorMessages.id, position: coordinatorMessages.position, message: coordinatorMessages.message }).from(coordinatorMessages)
    .where(and(messagesOf(userId, botId), sql`${coordinatorMessages.position} <= ${through}`)).orderBy(desc(coordinatorMessages.position)).limit(200).as('chat_prefix')
  const [result] = await db.select({ hash: sql<string>`md5(coalesce(string_agg(${rows.id}::text || ':' || md5(${rows.message}::text), ',' order by ${rows.position}), ''))` }).from(rows)
  return chatProjectionHash(result.hash)
}

/** Hash and metadata share one statement snapshot, so a concurrent prefix edit
 * cannot pair an old proof with new tool labels. Only these aggregates leave
 * PostgreSQL; the stored message is read there solely to prove the prefix. */
async function chatPrefixMetadata(userId: string, botId: string, through: number, cursor: number) {
  const rows = db.select({ id: coordinatorMessages.id, position: coordinatorMessages.position, message: coordinatorMessages.message, parts: compactChatToolMetadata.as('parts') })
    .from(coordinatorMessages).where(and(messagesOf(userId, botId), sql`${coordinatorMessages.position} <= ${through}`)).orderBy(desc(coordinatorMessages.position)).limit(200).as('chat_prefix')
  const [result] = await db.select({
    hash: sql<string>`md5(coalesce(string_agg(${rows.id}::text || ':' || md5(${rows.message}::text), ',' order by ${rows.position}), ''))`,
    rows: sql<ChatToolMetadataRow[]>`coalesce(jsonb_agg(jsonb_build_object('position', ${rows.position}, 'parts', ${rows.parts}) order by ${rows.position}) filter (where ${rows.position} >= ${Math.max(0, cursor - 199)} and jsonb_array_length(${rows.parts}) > 0), '[]'::jsonb)`,
  }).from(rows)
  return { ...result, hash: chatProjectionHash(result.hash) }
}

/** The web chat's first screen: the latest messages, older ones a page at a time
 * (`historyBefore`). Each full read transfers every message body on it. */
export const CHAT_FIRST_PAGE = 50

/** Replay the last rendered item too, so tool results and multi-step replies merge exactly as a full read. */
export async function chatUpdate(userId: string, botId: string, continuation?: NonNullable<ChatView['continuation']> & { restoreToolMetadata?: true }) {
  const prefix = continuation && continuation.after <= continuation.cursor
    ? continuation.restoreToolMetadata ? await chatPrefixMetadata(userId, botId, continuation.after, continuation.cursor)
      : { hash: await chatPrefix(userId, botId, continuation.after), rows: undefined }
    : undefined
  if (continuation && prefix && prefix.hash === continuation.prefix) {
    const latest = await chatVersion(userId, 200, botId)
    if (continuation.cursor <= latest.cursor) {
      const tail = await chatView(userId, 200, botId, { after: continuation.after })
      // A reconnect after a long absence must not silently skip a window of messages.
      // The tail carries its own coherent state. The earlier version read may
      // predate an inbox claim and must not overwrite a now-running tail.
      if (!tail.historyBefore) return { ...tail, after: continuation.after, baseCursor: continuation.cursor,
        ...(prefix.rows ? { toolMetadata: { baseCursor: continuation.cursor, prefix: continuation.prefix, rows: prefix.rows } } : {}) }
    }
  }
  return chatView(userId, CHAT_FIRST_PAGE, botId)
}

/** What a chat poll needs to know without reading the conversation: its version and live state. */
export interface ChatVersion {
  /** Changes whenever the chat's stored messages (the latest `limit`) or its waiting inbox change. */
  version: string
  cursor: number
  streamRunId?: string
  working: boolean
  error: string | null
  cause?: string
}

/** The version plus when `working` changes with no write: the active turn's or a first wake's lease runs out. */
export type ChatVersionState = ChatVersion & ChatReadObservation

/**
 * The chat's version, computed in the database from the same latest `limit`
 * messages `chatView` shows (a hash of each message), plus its waiting inbox
 * and state. Only a few dozen bytes leave the database, where `chatView`
 * sends the messages themselves.
 */
export async function chatVersion(userId: string, limit = 200, botId: string): Promise<ChatVersion> {
  const { expiries: _expiries, observedAt: _observedAt, ...version } = await chatVersionState(userId, limit, botId)
  return version
}

export async function chatVersionState(userId: string, limit = 200, botId: string): Promise<ChatVersionState> {
  await chatReader(userId, botId)
  const sessionRead = db.select({ leaseHolder: coordinatorSessions.leaseHolder, leaseUntil: coordinatorSessions.leaseUntil, lastError: coordinatorSessions.lastError, lastErrorAt: coordinatorSessions.lastErrorAt, failureVersion: sql<string>`md5(coalesce(${coordinatorSessions.lastFailure}::text, ''))`.as('failureVersion') })
    .from(coordinatorSessions).where(sessionOf(userId, botId)).limit(1).as('chat_session')
  const latest = db.select({ id: coordinatorMessages.id, position: coordinatorMessages.position, message: coordinatorMessages.message, createdAt: coordinatorMessages.createdAt })
    .from(coordinatorMessages).where(messagesOf(userId, botId)).orderBy(desc(coordinatorMessages.position)).limit(limit).as('latest')
  const storedRead = db.select({
    last: sql<number>`coalesce(max(${latest.position}), 0)::int`.as('last'),
    hash: sql<string>`md5(coalesce(string_agg(${latest.id}::text || ':' || md5(${latest.message}::text), ',' order by ${latest.position}), ''))`.as('hash'),
    role: sql<string | null>`(array_agg(${latest.message}->>'role' order by ${latest.position} desc))[1]`.as('role'),
    streamId: sql<string | null>`(array_agg(${latest.message}->>'mikkaStreamId' order by ${latest.position} desc))[1]`.as('streamId'),
    createdAt: sql<string | null>`(array_agg(${latest.createdAt} order by ${latest.position} desc))[1]`.as('createdAt'),
  }).from(latest).as('chat_stored')
  const waitingRead = db.select({ id: coordinatorEvents.id, payloadVersion: sql<string>`md5(${coordinatorEvents.payload}::text)`.as('payloadVersion'), kind: coordinatorEvents.kind, tier: coordinatorEvents.tier, wakeAttempts: coordinatorEvents.wakeAttempts, wakeLeaseUntil: coordinatorEvents.wakeLeaseUntil, wakeLastError: coordinatorEvents.wakeLastError, createdAt: coordinatorEvents.createdAt }).from(coordinatorEvents)
    .where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt)))
    .orderBy(asc(coordinatorEvents.createdAt)).limit(INBOX_BATCH).as('chat_waiting')
  type WaitingRow = Pick<typeof coordinatorEvents.$inferSelect, 'id' | 'kind' | 'tier' | 'wakeAttempts' | 'wakeLastError'> & { payloadVersion: string; wakeLeaseUntil: string | null; createdAt: string }
  const [snapshot] = await db.select({ nativePending:nativePendingForChat(userId,botId), leaseHolder: sessionRead.leaseHolder, leaseUntil: sessionRead.leaseUntil, lastError: sessionRead.lastError, lastErrorAt: sessionRead.lastErrorAt, failureVersion: sessionRead.failureVersion,
    stored: { last: storedRead.last, hash: storedRead.hash, role: storedRead.role, streamId: storedRead.streamId, createdAt: storedRead.createdAt },
    waiting: sql<WaitingRow[]>`coalesce((select jsonb_agg(to_jsonb(${sql.identifier('chat_waiting')}) order by ${waitingRead.createdAt}) from ${waitingRead}), '[]'::jsonb)`,
  }).from(storedRead).leftJoin(sessionRead, sql`true`)
  const session = { nativePending:snapshot.nativePending, leaseHolder: snapshot.leaseHolder, leaseUntil: snapshot.leaseUntil, lastError: snapshot.lastError, lastErrorAt: snapshot.lastErrorAt }, stored = snapshot.stored
  const waiting = snapshot.waiting.map(event => ({ ...event, createdAt: new Date(event.createdAt), wakeLeaseUntil: event.wakeLeaseUntil ? new Date(event.wakeLeaseUntil) : null }))
  const lastMessage = stored.role ? { role: stored.role, ...(stored.streamId ? { streamId: stored.streamId } : {}), ...(stored.createdAt ? { createdAt: new Date(stored.createdAt) } : {}) } : undefined
  const now = new Date()
  return {
    version: chatProjectionHash(`${limit}|${stored.hash}|${snapshot.failureVersion ?? ''}|${waiting.map(event => `${event.id}:${event.payloadVersion}`).join(',')}`),
    cursor: stored.last,
    ...(coordinatorLeaseActive(session) && session?.leaseHolder?.startsWith('wrun_') ? { streamRunId: session.leaseHolder } : {}),
    ...coordinatorChatState(session, waiting, now, lastMessage),
    ...chatReadObservation(session, waiting, now),
  }
}

export interface BotChatSummary {
  unreadCount?: number
  /** The latest reply or message, with cited threads and tasks written as their names; null before the first. */
  line: string | null
  at: string | null
  /** The latest message's id: what 标为已读 acknowledges (POST /api/conversations/bot:<id>/read); absent before the first. */
  messageId?: string
  /** The person's own 置顶 / 通知 / 隐藏 for this chat (lib/chat-preferences.ts), when they changed one. */
  pinned?: boolean
  muted?: boolean
  hidden?: boolean
  pinOrder?: number | null
  /** What the chat's 停止 can stop (`coordinatorTurnStoppable`): a turn, or input accepted and waiting for one. */
  working: boolean
}

/** Each of the person's own bots' latest line and state, for the bot list (the Coordinator's comes with its chat). */
export async function botChats(reader: IssueReader): Promise<Record<string, BotChatSummary>> {
  return (await botChatSnapshot(reader)).items
}

/** The same summaries plus actual lease expiries that can change working
 * without another persistent write. This never renews a turn or wake lease. */
export async function botChatSnapshot(reader: IssueReader) {
  const userId = typeof reader === 'string' ? reader : reader.id
  const workspaces = await activeTaskWorkspaces(reader)
  const readableBots = workspaces.length ? await db.select({ id: bots.id }).from(bots).where(and(eq(bots.ownerId, userId), inArray(bots.workspaceId, workspaces.map(workspace => workspace.id)))) : []
  if (!readableBots.length) return { items: {} as Record<string, BotChatSummary>, expiries: [] as Date[], observedAt: Date.now() }
  const botIds = readableBots.map(bot => bot.id)
  const latest = await db.selectDistinctOn([coordinatorMessages.botId], { id: coordinatorMessages.id, botId: coordinatorMessages.botId, nativePending:nativePendingForChat(userId,sql.raw('"coordinator_messages"."botId"')), message: summaryChatMessage, createdAt: coordinatorMessages.createdAt })
    .from(coordinatorMessages).where(and(eq(coordinatorMessages.userId, userId), inArray(coordinatorMessages.botId, botIds), sql`${coordinatorMessages.message}->>'role' <> 'tool'`))
    .orderBy(coordinatorMessages.botId, desc(coordinatorMessages.position))
  const sessions = await db.select({ botId: coordinatorSessions.botId, leaseHolder: coordinatorSessions.leaseHolder, leaseUntil: coordinatorSessions.leaseUntil, lastError: coordinatorSessions.lastError }).from(coordinatorSessions).where(and(eq(coordinatorSessions.userId, userId), inArray(coordinatorSessions.botId, botIds)))
  const waiting = await db.select({ botId: coordinatorEvents.botId, kind: coordinatorEvents.kind, tier: coordinatorEvents.tier, wakeAttempts: coordinatorEvents.wakeAttempts, wakeLeaseUntil: coordinatorEvents.wakeLeaseUntil, wakeLastError: coordinatorEvents.wakeLastError })
    .from(coordinatorEvents).where(and(eq(coordinatorEvents.userId, userId), inArray(coordinatorEvents.botId, botIds), isNull(coordinatorEvents.deliveredAt)))
  const now = new Date()
  const expiries = [
    ...sessions.flatMap(session => coordinatorLeaseActive(session, now) && session.leaseUntil ? [session.leaseUntil] : []),
    ...waiting.flatMap(event => event.tier !== 'background' && event.kind !== 'matter_handoff' && event.wakeAttempts === 1 && event.wakeLeaseUntil && event.wakeLeaseUntil > now ? [event.wakeLeaseUntil] : []),
  ]
  // The spinner is what the chat's 停止 can stop, input waiting for its turn included (`coordinatorTurnStoppable`).
  const result: Record<string, BotChatSummary> = {}
  const waitingByBot = Map.groupBy(waiting, event => event.botId)
  for (const session of sessions) {
    if (!session.botId) continue
    result[session.botId] = { line: null, at: null, working: coordinatorTurnStoppable(session, waitingByBot.get(session.botId) ?? [], now) }
    waitingByBot.delete(session.botId)
  }
  for (const [botId, events] of waitingByBot) {
    if (botId) result[botId] = { line: null, at: null, working: coordinatorTurnStoppable(undefined, events, now) }
  }
  for(const row of latest)if(row.botId&&row.nativePending)result[row.botId]={line:null,at:null,working:true}
  const projected = await projectMessageDisplays(db, userId, latest)
  const lines = projected.flatMap(row => {
    if (!row.botId) return []
    const [item] = chatItems([{ position: 0, message: row.message as unknown as ModelMessage, createdAt: row.createdAt }])
    // A failed welcome is no message from the Bot: no preview line and no time to count as unread.
    if (item?.welcome) return []
    // An event's stored text is the model's (English, ids): the preview leaves it out (C1).
    return [{ botId: row.botId, messageId: row.id, text: item?.from === 'event' ? null : item?.text || null, from: item?.from, at: row.createdAt.toISOString() }]
  })
  // A reply cites threads and tasks by id; the preview names them as the chat's chips do (R-15).
  const sources = await citationNames(reader, lines.flatMap(line => line.from === 'coordinator' && line.text ? [line.text] : []))
  for (const line of lines) {
    const text = line.text && line.from === 'coordinator' ? namedCitations(line.text, sources) : line.text
    result[line.botId] = { ...(result[line.botId] ?? { working: false }), line: text || null, at: line.at, messageId: line.messageId }
  }
  // The unread counts and, in the same read, the person's own 置顶 / 通知 / 隐藏 (lib/chat-preferences.ts writes them and pushes this list).
  const { counts, preferences } = await botReadState(pool, userId, botIds)
  for (const [botId, count] of counts) {
    if (count) result[botId] = { ...(result[botId] ?? { line: null, at: null, working: false }), unreadCount: count }
  }
  for (const [botId, preference] of preferences) result[botId] = { ...(result[botId] ?? { line: null, at: null, working: false }), ...preference }
  return { items: result, expiries, observedAt: now.getTime() }
}
