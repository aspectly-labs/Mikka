import { modelMessage } from '@/lib/coordinator/message-safety'
import { issueVisibility } from '@/lib/issue-visibility'
import 'server-only'
import { and, desc, eq, gt, inArray, or, sql } from 'drizzle-orm'
import { chatBotId } from '@/lib/coordinator/coordinator-bot'
import type { ModelMessage } from 'ai'
import * as runs from '@/lib/agent-runs'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { peerCoordinatorMessageEvent } from '@/lib/coordinator-events'
import { coordinatorEnabled } from '@/lib/coordinator/wake'
import { db, pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { coordinatorSessionScope } from '@/lib/live/coordinator-session'
import { subscribeToCoordinatorReplies } from './reply-live'
import { waitForReply } from './reply-wait'
import { logReplyCompletion } from './reply-completion'
import { coordinatorMessages, coordinatorSessions, issues } from '@/lib/db/schema'
import { issueForUser } from '@/lib/issue-access'
import { inspectStoredIssueMetadata, readIssueMetadata } from '@/lib/issue-metadata'
import { taskAssignees, taskIdentifiers } from '@/lib/task-identifier-server'
import { tiptapToText } from '@/lib/tiptap-text'
import { coordinatorLeaseActive } from '@/lib/coordinator/lease'
import { issueAttrsContent } from '@/lib/issue-summary-columns'
import { taskReaderScope } from '@/lib/task-workspace'
import { ActionFailureError } from '@/lib/action-error'

// What the MCP tools read and write, scoped to one person. The Coordinator's
// own tools (workflows/coordinator/steps.ts) read the same tables.

/** MCP chat operations use the same verified tenant as its task tools. */
const mcpChatWorkspace = (userId: string) => {
  const workspaceId = taskReaderScope(userId).workspaceId
  if (!workspaceId) throw new ActionFailureError('workspaceAccessDenied')
  return workspaceId
}
const coordinatorChat = (userId: string) => chatBotId(userId, null, mcpChatWorkspace(userId))

async function lastPosition(userId: string, botId: string): Promise<number> {
  const [row] = await db.select({ last: sql<number>`coalesce(max(${coordinatorMessages.position}), 0)` })
    .from(coordinatorMessages).where(and(eq(coordinatorMessages.userId, userId), eq(coordinatorMessages.botId, botId)))
  return Number(row?.last ?? 0)
}

/**
 * Queues a message for the person's Coordinator and wakes it, as the chat
 * does. `after` is the conversation's last position before the reply, to pass
 * to readCoordinatorMessages.
 */
export async function sendToCoordinator(userId: string, text: string) {
  const botId = await coordinatorChat(userId)
  const after = await lastPosition(userId, botId)
  await recordCoordinatorEvent(db, peerCoordinatorMessageEvent(userId, botId, text))
  return { queued: true, coordinatorRunning: await coordinatorEnabled(userId, botId), after }
}

/** One stored message as text: what was said, and which tools the Coordinator called. */
function displayMessage(message: ModelMessage): { role: 'user' | 'assistant'; text: string; toolCalls?: string[] } | null {
  if (message.role !== 'user' && message.role !== 'assistant') return null
  const projected = modelMessage(message)
  if (typeof projected.content === 'string') return { role: message.role, text: projected.content }
  const text = projected.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
  const toolCalls = projected.content.flatMap(part => part.type === 'tool-call' ? [part.toolName] : [])
  if (!text && !toolCalls.length) return null
  return { role: message.role, text, ...(toolCalls.length ? { toolCalls } : {}) }
}

/** Whether an assistant reply is past `after`. Only the position comes back; the wait does not transfer message bodies. */
async function hasAssistantAfter(userId: string, botId: string, after: number) {
  const [row] = await db.select({ position: coordinatorMessages.position })
    .from(coordinatorMessages).where(and(eq(coordinatorMessages.userId, userId), eq(coordinatorMessages.botId, botId), gt(coordinatorMessages.position, after), sql`${coordinatorMessages.message}->>'role' = 'assistant'`))
    .limit(1)
  return Boolean(row)
}

async function messagesAfter(userId: string, botId: string, after: number, limit: number) {
  const rows = await db.select({ position: coordinatorMessages.position, message: coordinatorMessages.message, createdAt: coordinatorMessages.createdAt })
    .from(coordinatorMessages).where(and(eq(coordinatorMessages.userId, userId), eq(coordinatorMessages.botId, botId), gt(coordinatorMessages.position, after)))
    .orderBy(desc(coordinatorMessages.position)).limit(limit)
  return rows.reverse().flatMap(row => {
    const shown = displayMessage(row.message as unknown as ModelMessage)
    return shown ? [{ position: row.position, createdAt: row.createdAt.toISOString(), ...shown }] : []
  })
}

/** Whether a turn is running, and why the last one failed (cleared when a turn succeeds). */
async function turnState(userId: string, botId: string) {
  const [session] = await db.select({ leaseHolder: coordinatorSessions.leaseHolder, leaseUntil: coordinatorSessions.leaseUntil, lastError: coordinatorSessions.lastError, lastErrorAt: coordinatorSessions.lastErrorAt })
    .from(coordinatorSessions).where(and(eq(coordinatorSessions.userId, userId), eq(coordinatorSessions.botId, botId))).limit(1)
  return {
    working: coordinatorLeaseActive(session),
    error: session?.lastError ?? null, errorAt: session?.lastErrorAt ?? null,
  }
}

/**
 * The conversation after `after` (the newest `limit` messages). With
 * `waitSeconds`, waits until the Coordinator has replied after `after`, a turn
 * fails, or the time runs out.
 */
type CoordinatorReply = {
  messages: Awaited<ReturnType<typeof messagesAfter>>
  replied: boolean
  last: number
  working: boolean
  lastError: string | null
  coordinatorRunning: boolean
}

export async function readCoordinatorMessages(userId: string, input: { after?: number; limit?: number; waitSeconds?: number }, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const after = input.after ?? 0
  const limit = input.limit ?? 20
  const started = new Date()
  const deadline = started.getTime() + (input.waitSeconds ?? 0) * 1000
  const workspaceId = mcpChatWorkspace(userId)
  const botId = await chatBotId(userId, null, workspaceId)
  return waitForReply<CoordinatorReply>(async final => {
    // Neither a channel key nor the authenticated request's tenant pin proves
    // current access. Recheck the persisted Bot and Workspace on every read.
    const current = await coordinatorSessionScope(pool, workspacePool, userId, botId)
    if (!current || current.workspaceId !== workspaceId) throw new Error('workspaceAccessDenied')
    const turn = await turnState(userId, botId)
    const failed = Boolean(turn.errorAt && turn.errorAt >= started)
    if (!final && !failed && !await hasAssistantAfter(userId, botId, after)) return { done: false }
    const messages = await messagesAfter(userId, botId, after, limit)
    const replied = messages.some(message => message.role === 'assistant')
    return { done: true, value: { messages, replied, last: messages.at(-1)?.position ?? after, working: turn.working, lastError: turn.error, coordinatorRunning: await coordinatorEnabled(userId, botId) } }
  }, { deadline, signal, subscribe: async (changed, abort) => {
    const scope = await coordinatorSessionScope(pool, workspacePool, userId, botId)
    if (!scope || scope.workspaceId !== workspaceId) throw new Error('workspaceAccessDenied')
    return subscribeToCoordinatorReplies(scope, botId, changed, abort)
  },
    onComplete: completion => logReplyCompletion(botId, completion),
  })
}

export async function listIssues(userId: string, input: { status?: string }) {
  if (!taskReaderScope(userId).workspaceId) throw new ActionFailureError('workspaceAccessDenied')
  const visibility = await issueVisibility(userId, false, undefined, db, { withTeamLinks: false })
  const rows = await db.select({ id: issues.id, ownerId: issues.userId, scope: issues.scope, issuedIdentifier: issues.issuedIdentifier,
    title: issues.title, status: issues.status, priority: issues.priority, content: issueAttrsContent, updatedAt: issues.updatedAt })
    .from(issues)
    .where(and(visibility.predicate, input.status ? eq(issues.status, input.status) : undefined))
    .orderBy(desc(issues.updatedAt)).limit(100)
  const page = rows.filter(row => !readIssueMetadata(row.content).deletedAt).slice(0, 50)
  const identifiers = await taskIdentifiers(page)
  return page.map(({ content, updatedAt, ownerId: _ownerId, scope: _scope, issuedIdentifier: _issued, ...row }) => ({
    ...row, identifier: identifiers.get(row.id) ?? null, number: readIssueMetadata(content).number ?? null, updatedAt: updatedAt.toISOString(),
  }))
}

export async function getIssue(userId: string, issueId: string) {
  if (!taskReaderScope(userId).workspaceId) throw new ActionFailureError('workspaceAccessDenied')
  const issue = await issueForUser(userId, issueId)
  if (!issue) return null
  const recentRuns = await runs.visibleRunStates(userId, { issueId: issue.id, limit: 5 })
  // This contract never returns the desktop's Project, Environment or Linear fields.
  const metadata = readIssueMetadata(issue.content)
  const assignee = (await taskAssignees([{ id: issue.id, workspaceId: issue.workspaceId, assignee: metadata.assignee }])).get(issue.id)
  const identifier = issue.issuedIdentifier ?? (await taskIdentifiers([
    { id: issue.id, ownerId: issue.userId, scope: issue.scope, number: metadata.number },
  ])).get(issue.id) ?? null
  const direct = [metadata.parentId, metadata.duplicateOfId, ...metadata.blockedByIds, ...metadata.relatedIds]
    .filter((id): id is string => id !== null)
  const attrs = sql`coalesce(nullif(${issues.content}->'attrs'->'mikka', 'null'::jsonb), ${issues.content}->'attrs'->'orvilo')`
  const visibility = await issueVisibility(userId, false, issue.workspaceId!, db, { withTeamLinks: false })
  const candidates = await db.select({ id: issues.id, title: issues.title, status: issues.status, content: issueAttrsContent }).from(issues)
    .where(and(eq(issues.userId, issue.userId), visibility.predicate, or(
      inArray(issues.id, direct),
      sql`${attrs}->>'parentId' = ${issue.id}`,
      sql`${attrs}->'blockedByIds' @> ${JSON.stringify([issue.id])}::jsonb`,
    )))
  const linked = new Map(candidates.flatMap(row => {
    const { metadata: { deletedAt, parentId, blockedByIds }, complete } = inspectStoredIssueMetadata(row.content)
    // A repaired field is useful in the Task's own details, not evidence for
    // extending another Task's reverse graph from an invalid stored document.
    return deletedAt ? [] : [[row.id, { id: row.id, title: row.title, status: row.status,
      parentId: complete ? parentId : null, blockedByIds: complete ? blockedByIds : [] }] as const]
  }))
  const pick = (ids: (string | null)[]) => ids.flatMap(id => {
    const row = id ? linked.get(id) : undefined
    return row ? [{ id: row.id, title: row.title, status: row.status }] : []
  })
  return {
    id: issue.id, identifier, number: metadata.number ?? null, title: issue.title,
    status: issue.status, priority: issue.priority, body: tiptapToText(issue.content).slice(0, 8000),
    delegate: metadata.delegate, labels: metadata.labels.map(label => label.name), assignee: assignee ? { kind: assignee.kind, id: assignee.id, name: assignee.name } : null,
    dueDate: metadata.dueDate, pullRequests: metadata.pullRequests,
    relations: {
      parent: pick([metadata.parentId])[0] ?? null,
      children: pick([...linked.values()].filter(row => row.parentId === issue.id).map(row => row.id)),
      blockedBy: pick(metadata.blockedByIds), blocks: pick([...linked.values()].filter(row => row.blockedByIds.includes(issue.id)).map(row => row.id)), related: pick(metadata.relatedIds), duplicateOf: pick([metadata.duplicateOfId])[0] ?? null,
    },
    runs: recentRuns.map(run => ({ id: run.id, agent: run.agentName, status: run.status, createdAt: run.createdAt.toISOString() })),
  }
}

export async function listRuns(userId: string, input: { issueId?: string; activeOnly?: boolean }) {
  const rows = await runs.visibleRunStates(userId, input)
  return rows.map(run => ({ id: run.id, issueId: run.issueId, agent: run.agentName, status: run.status, stopReason: run.stopReason, createdAt: run.createdAt.toISOString() }))
}

export async function getRun(userId: string, runId: string) {
  const detail = await runs.readRun(userId, runId, 'latest-events')
  if (!detail) return null
  const { run } = detail
  return {
    id: run.id, issueId: run.issueId, agent: run.agentName, harness: run.harness, status: run.status,
    stopReason: run.stopReason, error: run.error, summary: (run.report as { summary?: string } | null)?.summary ?? null,
    startedAt: run.startedAt?.toISOString() ?? null, finishedAt: run.finishedAt?.toISOString() ?? null,
    recentEvents: detail.chunks.map(chunk => JSON.stringify(chunk).slice(0, 1000)),
    ...(detail.decisionWarnings?.length ? { decisionWarnings: detail.decisionWarnings } : {}),
  }
}
