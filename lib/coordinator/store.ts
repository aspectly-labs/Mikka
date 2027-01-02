import { z } from 'zod'
import { conversationUsage, type ConversationUsage } from './context-usage'
import { readRunFailure, type RunFailure } from '@mikka/protocol/run-failure'
import { sourcedEventMessage } from './message-safety'
import { visibleRuns } from '@/lib/agent-runs'
import { threadNamePrompt } from '@/lib/run-bot-name'
import { credentialMasker, maskDeep } from '@/lib/secrets/mask'
import { toolCitations } from './tool-detail'
import { issuesForUser } from '@/lib/issues-for-user'
import { issueVisibility, type IssueReader } from '@/lib/issue-visibility'
import 'server-only'
import { taskReviewSummaries } from '../coding-workspace/task-review/summaries'
import { COORDINATOR_WELCOME_MARK } from '@/lib/agent-welcome'
import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import type { ModelMessage } from 'ai'
import { db, pool } from '@/lib/db'
import { agentRuns, coordinatorEvents, coordinatorMessages, coordinatorSessions, issues, runChunks } from '@/lib/db/schema'
import { chatItems, eventPrompt, type ChatItem } from '@/lib/coordinator/context'
import { citedIds, type CitationSource } from '@/lib/coordinator/citations'
import { readIssueMetadata } from '@/lib/issue-metadata'
import { issueAttrsContent, issueLatestRun } from '@/lib/issue-summary-columns'
import { threadGroup, type ThreadOutcome } from '@/lib/thread-groups'
import { taskIdentifiers } from '@/lib/task-identifier-server'
import { artifactSummaries, type ArtifactSummary } from '@/lib/artifacts/store'
import { runSummaryText } from '@/lib/issue-run-conversation'
import { threadName } from '@/lib/issue-threads'
import { SUBAGENT_FACTS_SQL, subagentFacts } from '@/lib/subagent-run-read'
import { coordinatorChatState } from './chat-state'
import { compactChatMessage } from './chat-projection'
import { projectMessageDisplays } from './display-projection'
import { coordinatorLeaseActive } from './lease'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { ActionFailureError } from '@/lib/action-error'
import type { TaskReviewSummary } from '../coding-workspace/task-review/projection'
import { taskReviewSourceHint } from '../coding-workspace/task-review/summary-selection'
import { nativePendingForChat } from '../eve/pending'
import type { ThreadFactoryFlow } from '@/lib/factory/thread-turn'
import { chatReader, eventsOf, INBOX_BATCH, messagesOf, sessionOf } from './triage-store'
import {
  botChatFactoryFlow,
  botHomeThreadSubquery,
  botQuestionId,
  chatWindowProof,
  chatSnapshotVersion,
  storedChatDigest,
  latestBotTurnSubquery,
  verifiedBotHomeAttemptSubquery,
} from './chat-version-store'

export { editMemory, sendRetryOf } from './triage-store'
export { chatVersion, chatVersionState } from './chat-version-store'

// Product history projection, triage, personal memory and retry bookkeeping.
// eve owns conversation execution, queueing, cancellation and live streams.

export interface ChatView {
  /** Conditional REST reads include a validator for this exact message snapshot. */
  version?: string
  /** Active authorized `threads.id` (`kind = 'bot_home'`) for this Bot, when present. */
  homeThreadId?: string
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
  /** Warp Factory flow projection for the chat's latest turn. */
  factoryFlow?: ThreadFactoryFlow
  expectedQuestionId: string | null
  /** The issues and runs the replies cite, by id, that this person can see. */
  sources: Record<string, CitationSource>
  /** The artifacts shown as cards, by id. */
  artifacts: Record<string, ArtifactSummary>
  continuation?: { after: number; prefix: string; cursor: number }
  historyBefore?: number
  /**
   * How full this conversation is, in the same estimate the fold uses
   * (lib/coordinator/context-usage.ts). An estimate from stored text, never a
   * provider count; it shows how near the next fold is, not a share of a
   * window Mikka does not store.
   */
  context?: ConversationUsage
}

/** Keep marker IDs stable while the existing visibility gate reads execution data.
 * Historical teammate links still go through the bare, shared projection. */
async function citationTargets(reader: IssueReader, ids: string[], workspaceIds: readonly string[]) {
  const workspaceId = typeof reader === 'string' ? undefined : reader[tokenWorkspace]
  const targets = new Map(ids.filter(id => z.uuid().safeParse(id).success).map(id => [id, id]))
  if (workspaceId && targets.size) {
    const { directoryCitationTargets } = await import('../conversation-directory')
    const references = await directoryCitationTargets(pool, reader, workspaceIds, [...targets.keys()])
    for (const { reference, runId } of references) targets.set(reference, runId)
  }
  return targets
}

/** Looks up the issues and runs cited in `texts`, and the `threads` dispatched, keeping only what `userId` may see. */
export async function citationSources(reader: IssueReader, texts: readonly string[], threads: readonly string[] = [],
  options: { includeReview?: false } = {}): Promise<Record<string, CitationSource>> {
  const userId = typeof reader === 'string' ? reader : reader.id
  const cited = citedIds(texts)
  const issueIds = cited.issueIds
  const markers = [...new Set([...cited.runIds, ...threads])]
  const sources: Record<string, CitationSource> = {}
  if (!issueIds.length && !markers.length) return sources
  // These bounded, database-only reads preserve the complete principal. If a
  // review needs external I/O, run them again before projecting any payload.
  const readRows = async () => {
    const visibility = issueIds.length || (typeof reader !== 'string' && reader[tokenWorkspace])
      ? await issueVisibility(reader) : null
    const targets = await citationTargets(reader, markers, visibility?.workspaceIds ?? [])
    const runIds = [...new Set(targets.values())]
    const issueRows = issueIds.length ? await db.select({ id: issues.id, ownerId: issues.userId, scope: issues.scope, title: issues.title, status: issues.status, priority: issues.priority, content: issueAttrsContent, run: issueLatestRun, codingReview: taskReviewSourceHint, issuedIdentifier: issues.issuedIdentifier })
      .from(issues)
      .where(and(inArray(issues.id, issueIds), visibility!.predicate)) : []
    const runs = runIds.length ? await visibleRuns(reader, { runIds, limit: runIds.length, brief: true }) : []
    const runIssueIds = [...new Set(runs.flatMap(row => row.issueId ? [row.issueId] : []))]
    const tasks = await issuesForUser(reader, runIssueIds, false, db, { projection: 'citation' })
    return { issueRows, runs, tasks, targets }
  }
  let current = await readRows()
  const reviewIds = options.includeReview === false ? [] : [...new Set([
    ...current.issueRows.filter(row => row.codingReview).map(row => row.id),
    ...[...current.tasks.values()].filter(task => task.codingReview).map(task => task.id),
  ])]
  const reviews = reviewIds.length ? await taskReviewSummaries(reader, reviewIds) : new Map<string, TaskReviewSummary>()
  if (reviewIds.length) current = await readRows()
  const { issueRows, runs, tasks, targets } = current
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
      // A teammate's bare projection supplies only the public harness name.
      title: titles.get(row.id) ?? null,
      name: titles.get(row.id) || threadName(prompts.get(row.id) ?? '', issue && row.agentId ? '' : row.agentName), summary: runSummaryText(row), steps: steps.get(row.id) ?? 0,
      createdAt: row.createdAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null,
      ...(facts.has(row.id) ? { subagent: facts.get(row.id)! } : {}) }
  }
  return sources
}

const CHAT_FIRST_PAGE = 50
const CHAT_WINDOW = 200
type ChatWindow = { after?: number; through?: number; enabled?: boolean; versionLimit?: number }

/** The latest of the conversation for the chat, oldest first. */
export function chatView(userId: string, limit = CHAT_WINDOW, botId: string, window: ChatWindow = {}): Promise<ChatView> {
  return readChatWindow(userId, limit, botId, window)
}

type ChatUpdate = ChatView | (ChatView & { after: number; baseCursor: number })

async function readChatWindow(userId: string, limit: number, botId: string, window: ChatWindow, prior?: ChatView['continuation']): Promise<ChatUpdate> {
  const replayAfter = prior?.after ?? window.after
  const reader = await chatReader(userId, botId)
  const workspaceId = reader[tokenWorkspace]
  const enabled = window.enabled ?? true
  const sessionRead = db.select({ leaseHolder: coordinatorSessions.leaseHolder, leaseUntil: coordinatorSessions.leaseUntil, lastError: coordinatorSessions.lastError, lastErrorAt: coordinatorSessions.lastErrorAt, lastFailure: coordinatorSessions.lastFailure,
    // Read alongside the session so the context figure measures the same fold boundary the prompt uses.
    summary: coordinatorSessions.summary, summaryThrough: coordinatorSessions.summaryThrough,
    failureVersion: (window.versionLimit ? sql<string>`md5(coalesce(${coordinatorSessions.lastFailure}::text, ''))` : sql<string>`null`).as('failureVersion') })
    .from(coordinatorSessions).where(sessionOf(userId, botId)).limit(1).as('chat_session')
  // Compact parts: the chat never shows reasoning text or whole tool inputs and outputs (chat-projection.ts).
  const messagesRead = db.select({
    id: coordinatorMessages.id,
    position: coordinatorMessages.position,
    message: compactChatMessage.as('message'),
    createdAt: coordinatorMessages.createdAt,
    attemptId: verifiedBotHomeAttemptSubquery(userId, workspaceId, botId).as('attemptId'),
  }).from(coordinatorMessages).where(and(messagesOf(userId, botId), replayAfter === undefined ? undefined : gt(coordinatorMessages.position, replayAfter), window.through === undefined ? undefined : sql`${coordinatorMessages.position} <= ${window.through}`))
    .orderBy(desc(coordinatorMessages.position)).limit(limit + 1).as('chat_messages')
  type MessageRow = { id: string; position: number; message: Record<string, unknown>; createdAt: string; attemptId?: string | null }
  const storedRead = db.select({ rows: sql<MessageRow[]>`coalesce(jsonb_agg(to_jsonb(${sql.identifier('chat_messages')}) order by ${messagesRead.position} desc), '[]'::jsonb)`.as('rows') })
    .from(messagesRead).as('chat_stored')
  const waitingRead = db.select({ id: coordinatorEvents.id,
    payloadVersion: (window.versionLimit ? sql<string>`md5(${coordinatorEvents.payload}::text)` : sql<string>`null`).as('payloadVersion'),
    kind: coordinatorEvents.kind, tier: coordinatorEvents.tier, wakeAttempts: coordinatorEvents.wakeAttempts,
    wakeLeaseUntil: coordinatorEvents.wakeLeaseUntil, wakeLastError: coordinatorEvents.wakeLastError, issueId: coordinatorEvents.issueId,
    runId: coordinatorEvents.runId, payload: coordinatorEvents.payload, createdAt: coordinatorEvents.createdAt }).from(coordinatorEvents)
    .where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt), window.through === undefined ? undefined : sql`false`))
    .orderBy(asc(coordinatorEvents.createdAt)).limit(INBOX_BATCH).as('chat_waiting')
  type WaitingRow = Pick<typeof coordinatorEvents.$inferSelect, 'id' | 'kind' | 'tier' | 'wakeAttempts' | 'wakeLastError' | 'issueId' | 'runId' | 'payload'> & { payloadVersion: string; wakeLeaseUntil: string | null; createdAt: string }
  // Claiming an inbox atomically changes all three tables. A session read from
  // before that commit with messages/inbox from after it invents a failed turn.
  // One bounded statement keeps their snapshot together without a held lock.
  const [snapshot] = await db.select({ nativePending: nativePendingForChat(userId, botId), leaseHolder: sessionRead.leaseHolder, leaseUntil: sessionRead.leaseUntil, lastError: sessionRead.lastError, lastErrorAt: sessionRead.lastErrorAt, lastFailure: sessionRead.lastFailure,
    summary: sessionRead.summary, summaryThrough: sessionRead.summaryThrough, rows: storedRead.rows,
    storedDigest: storedChatDigest(userId, botId, CHAT_WINDOW, window.through),
    priorDigest: prior ? storedChatDigest(userId, botId, CHAT_WINDOW, prior.cursor) : sql<null>`null`,
    versionDigest: window.versionLimit && (window.versionLimit !== CHAT_WINDOW || window.through !== undefined)
      ? storedChatDigest(userId, botId, window.versionLimit) : sql<null>`null`,
    failureVersion: sessionRead.failureVersion,
    waiting: sql<WaitingRow[]>`coalesce((select jsonb_agg(to_jsonb(${sql.identifier('chat_waiting')}) order by ${waitingRead.createdAt}) from ${waitingRead}), '[]'::jsonb)`,
    latestTurn: window.through === undefined ? latestBotTurnSubquery(userId, botId) : sql<null>`null`,
    homeThreadId: botHomeThreadSubquery(userId, workspaceId, botId),
  }).from(storedRead).leftJoin(sessionRead, sql`true`)
  // The prefix, replay and version must describe this one statement. A gap
  // filled behind the replay boundary or an overlong tail requires a new page.
  if (prior && (snapshot.rows.length > limit || (snapshot.rows[0]?.position ?? 0) < prior.cursor
    || !snapshot.priorDigest || prior.prefix !== chatWindowProof(userId, botId, prior.after, prior.cursor, snapshot.priorDigest))) {
    return chatView(userId, CHAT_FIRST_PAGE, botId, window)
  }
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
    position: last + index + 1, createdAt: event.createdAt, message: maskDeep(sourcedEventMessage(event, eventPrompt(event)), credentialMasker), pending: true as const,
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
  const state = coordinatorChatState(snapshot, waiting, now, lastMessage)
  const sessionMeta = { lastErrorAt: snapshot.lastErrorAt, failureCategory: readRunFailure(snapshot.lastFailure)?.category ?? null }
  const factoryFlow = window.through === undefined
    ? botChatFactoryFlow({
      enabled, state, session: sessionMeta, waiting, now, lastMessage,
      latestTurn: snapshot.latestTurn, pendingAt: pending.at(-1)?.createdAt,
    })
    : undefined
  const expectedQuestionId = botQuestionId(snapshot.latestTurn)
  const homeThreadId = snapshot.homeThreadId ?? undefined
  const chat: ChatView = {
    ...(homeThreadId ? { homeThreadId } : {}),
    expectedQuestionId,
    ...(window.versionLimit ? { version: chatSnapshotVersion(window.versionLimit, snapshot.versionDigest ?? snapshot.storedDigest, snapshot.failureVersion, waiting, expectedQuestionId, factoryFlow, homeThreadId) } : {}),
    items,
    cursor: last,
    persistedStreamIds: [...new Set(rows.flatMap(({ message }) => message.role === 'assistant' && typeof message.mikkaStreamId === 'string' ? [message.mikkaStreamId] : []))],
    ...(coordinatorLeaseActive(snapshot) && snapshot.leaseHolder?.startsWith('wrun_') ? { streamRunId: snapshot.leaseHolder } : {}),
    ...state,
    working: enabled && state.working,
    ...(factoryFlow ? { factoryFlow } : {}),
    sources: await citationSources(reader, sourceTexts, sourceThreads),
    artifacts: await artifactSummaries(reader, items.flatMap(item => [...item.artifacts, ...(item.quote ? [item.quote.artifactId] : [])])),
    continuation: { after, prefix: chatWindowProof(userId, botId, after, last, snapshot.storedDigest), cursor: last },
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
  return prior ? { ...chat, after: prior.after, baseCursor: prior.cursor } : chat
}

/** Replay the last rendered item too, so tool results and multi-step replies merge exactly as a full read. */
export async function chatUpdate(
  userId: string,
  botId: string,
  continuation?: ChatView['continuation'],
  options: { enabled?: boolean; versionLimit?: number } = {},
): Promise<ChatUpdate> {
  if (continuation && continuation.after <= continuation.cursor) {
    return readChatWindow(userId, CHAT_WINDOW, botId, options, continuation)
  }
  return chatView(userId, CHAT_FIRST_PAGE, botId, options)
}
