import 'server-only'

import { createHash } from 'node:crypto'
import { createThread } from './threads/store'
import { WorkspaceError } from './workspace-error'
import { compactTaskTitle } from './short-title'
import { and, eq, sql } from 'drizzle-orm'
import { agentHistoryTranscript, type AgentHistoryTranscript } from '@mikka/protocol/bridge'
import { db } from '@/lib/db'
import { agentRuns, agents, runChunks, runMessages } from '@/lib/db/schema'
import { backlogTaskDraft } from '@/lib/task-create-form'
import { createIssueForUserInTransaction } from '@/lib/issue-create'
import { userActor } from '@/lib/activity-actor'
import { secretMaskerFor } from '@/lib/secrets/runtime'
import { postgresText } from '@/lib/postgres-text'

const PROVIDER_NAMES = {
  claude_code: 'Claude Code',
  codex: 'Codex',
} as const

function stableUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
function date(value: string | null, fallback: Date): Date {
  if (!value) return fallback
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? fallback : parsed
}
function safeTitle(value: string | null, fallback: string): string {
  const title = (value ?? fallback).replace(/\s+/g, ' ').trim()
  return (title || fallback).slice(0, 200)
}

export function parseAgentHistoryImport(body: unknown): AgentHistoryTranscript | null {
  const parsed = agentHistoryTranscript.safeParse(body)
  if (!parsed.success || parsed.data.messages.length === 0) return null
  const characters = parsed.data.messages.reduce((total, message) => total + message.text.length, 0)
  return characters <= 500_000 ? parsed.data : null
}

/**
 * Imports one already-parsed local CLI session as a completed Mikka thread.
 * The desktop main is the only expected caller path; the transcript contains no
 * filesystem path beyond the project the session names. `dispatchKey` makes a
 * repeated import of the same source id idempotent for this owner.
 */
export async function importAgentHistoryForUser(userId: string, workspaceId: string, transcript: AgentHistoryTranscript) {
  const mask = await secretMaskerFor({ workspaceId, ownerId: userId })
  transcript = {
    ...transcript,
    sessionId: postgresText(transcript.sessionId),
    title: transcript.title ? postgresText(mask(transcript.title)) : null,
    projectPath: transcript.projectPath ? postgresText(mask(transcript.projectPath)) : null,
    messages: transcript.messages.map(message => ({
      ...message,
      text: postgresText(mask(message.text)),
      toolName: message.toolName ? postgresText(message.toolName) : message.toolName,
      toolCallId: message.toolCallId ? postgresText(message.toolCallId) : message.toolCallId,
    })),
  }
  const dispatchKey = `agent-history:${transcript.provider}:${transcript.sourceId}`
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([userId, dispatchKey])}, 0))`)
    const [existing] = await tx.select({ id: agentRuns.id, issueId: agentRuns.issueId, workspaceId: agentRuns.workspaceId }).from(agentRuns)
      .where(and(eq(agentRuns.userId, userId), eq(agentRuns.dispatchKey, dispatchKey))).limit(1)
    if (existing && existing.workspaceId !== workspaceId) throw new WorkspaceError('workspaceAccessDenied')
    if (existing) return { runId: existing.id, issueId: existing.issueId, reused: true }

    const providerName = PROVIDER_NAMES[transcript.provider]
    const firstUser = transcript.messages.find(message => message.role === 'user')?.text ?? providerName
    const title = safeTitle(transcript.title, `${providerName} history`)
    const description = [
      `Imported ${providerName} session ${transcript.sessionId}.`,
      transcript.projectPath ? `Project: ${transcript.projectPath}` : null,
      transcript.truncated ? 'The source transcript was truncated before import.' : null,
      '',
      firstUser,
    ].filter(line => line !== null).join('\n')
    const issue = await createIssueForUserInTransaction(tx, userId, backlogTaskDraft(title, description, 'done'), userActor(userId), { workspaceId })
    if (!issue) throw new Error('issue_create_failed')

    let agentId: string | null = null
    for (let attempt = 0; attempt < 5 && !agentId; attempt++) {
      const candidate = stableUuid(`agent-history-agent:${userId}:${transcript.provider}:${attempt}`)
      await tx.insert(agents).values({
        id: candidate, userId, harness: transcript.provider,
        name: `Imported ${providerName}${attempt ? ` ${attempt + 1}` : ''}`,
        description: `Read-only ${providerName} history imports`,
      }).onConflictDoNothing()
      const [owned] = await tx.select({ id: agents.id }).from(agents)
        .where(and(eq(agents.id, candidate), eq(agents.userId, userId)))
      agentId = owned?.id ?? null
    }
    if (!agentId) throw new Error('agent_create_failed')

    const runId = crypto.randomUUID()
    const createdAt = date(transcript.createdAt, new Date())
    const updatedAt = date(transcript.updatedAt, createdAt)
    const lastAssistant = [...transcript.messages].reverse().find(message => message.role === 'assistant')?.text ?? null
    const thread = await createThread(tx, {
      id: runId, ownerId: userId, workspaceId, issueId: issue.id, title: compactTaskTitle({ title }),
      createdAt, updatedAt: updatedAt < createdAt ? createdAt : updatedAt,
    })
    await tx.insert(agentRuns).values({
      id: runId,
      threadId: thread.id,
      userId,
      workspaceId,
      issueId: issue.id,
      agentId,
      status: 'succeeded',
      origin: 'web',
      prompt: firstUser,
      dispatchKey,
      dispatchFingerprint: createHash('sha256').update(JSON.stringify([transcript.sessionId, transcript.messages.length])).digest('hex'),
      sessionId: transcript.sessionId,
      title: thread.title,
      titleSource: 'generated',
      outcome: 'done',
      report: {
        summary: lastAssistant?.slice(0, 500) ?? null,
        imported: { provider: transcript.provider, sessionId: transcript.sessionId, truncated: transcript.truncated },
      },
      lastReply: lastAssistant?.slice(0, 240) ?? null,
      lastReplyAt: updatedAt,
      startedAt: createdAt,
      finishedAt: updatedAt,
      createdAt,
      updatedAt,
    })

    const chunks: { id: string; runId: string; seq: number; chunk: Record<string, unknown>; createdAt: Date }[] = []
    const toolOutputs = new Map<string, { text: string; error: boolean }>()
    for (const message of transcript.messages) {
      if (message.role === 'tool' && message.toolOutput && message.toolCallId && !toolOutputs.has(message.toolCallId)) toolOutputs.set(message.toolCallId, { text: message.text, error: message.toolError === true })
    }
    let textPart = 0
    let toolPart = 0
    let seq = 0
    for (const message of transcript.messages) {
      if (message.role === 'assistant') {
        textPart += 1
        chunks.push({ id: crypto.randomUUID(), runId, seq: seq++, chunk: { type: 'text-delta', id: `imported-text-${textPart}`, delta: message.text }, createdAt: date(message.at, createdAt) })
      } else if (message.role === 'tool' && !message.toolOutput) {
        toolPart += 1
        const toolCallId = `imported-tool-${toolPart}`
        const output = message.toolCallId ? toolOutputs.get(message.toolCallId) : undefined
        chunks.push({ id: crypto.randomUUID(), runId, seq: seq++, chunk: { type: 'tool-input-available', toolCallId, toolName: message.toolName ?? 'imported_tool', input: { imported: message.text } }, createdAt: date(message.at, createdAt) })
        chunks.push({
          id: crypto.randomUUID(),
          runId,
          seq: seq++,
          chunk: output?.error
            ? { type: 'tool-output-error', toolCallId, errorText: output.text }
            : { type: 'tool-output-available', toolCallId, output: output?.text ?? '' },
          createdAt: date(message.at, createdAt),
        })
      }
    }
    if (chunks.length) await tx.insert(runChunks).values(chunks)

    const people = transcript.messages.filter(message => message.role === 'user').map(message => ({
      id: crypto.randomUUID(),
      runId,
      userId,
      text: message.text,
      origin: 'owner',
      deliveredAt: date(message.at, createdAt),
      createdAt: date(message.at, createdAt),
    }))
    if (people.length) await tx.insert(runMessages).values(people)

    return { runId, issueId: issue.id, reused: false }
  })
}
