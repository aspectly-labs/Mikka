import 'server-only'
import { and, asc, eq } from 'drizzle-orm'
import { db, pool } from '@/lib/db'
import { factoryAttempts, factoryThreadTurns } from '@/lib/db/schema'
import { maskDeep, maskStreamStep } from '@/lib/secrets/mask'
import { secretMaskerFor } from '@/lib/secrets/runtime'
import { readAuthorizedThreadScopeRow } from '@/lib/tenant-data/thread-context'
import type { RunChain } from '@/lib/threads/read'
import { InteropError } from './errors'
import type { InteropPrincipal } from './principal'
import type { ThreadAttemptView, ThreadMessageCursor, ThreadStreamDelta, ThreadStreamSnapshot } from './threads'

const AGENT_TEXT_TAIL = 8_000

type ForemanOutcome = typeof factoryThreadTurns.$inferSelect.outcome

type ForemanTurnRow = {
  attemptId: string
  message: string
  outcome: ForemanOutcome
  response: string | null
  stopRequestedAt: Date | null
  createdAt: Date
  finishedAt: Date | null
  output: Record<string, unknown> | null
}

function mapForemanOutcomeToStatus(outcome: ForemanOutcome): string {
  switch (outcome) {
    case 'answer': return 'succeeded'
    case 'question': return 'stopped'
    case 'cancelled': return 'cancelled'
    case 'failed': return 'failed'
    case 'execution':
    case null:
    default:
      return 'running'
  }
}

function foremanTurnRawText(row: Pick<ForemanTurnRow, 'response' | 'output'>): string {
  if (typeof row.response === 'string' && row.response.length > 0) return row.response
  const stream = row.output?.foremanStream
  if (stream && typeof stream === 'object' && typeof (stream as { text?: unknown }).text === 'string') {
    return (stream as { text: string }).text
  }
  return ''
}

function isAfterMessageCursor(row: { createdAt: string; id: string }, cursor: ThreadMessageCursor | undefined): boolean {
  if (!cursor) return true
  if (row.createdAt !== cursor.createdAt) return row.createdAt > cursor.createdAt
  return row.id > cursor.id
}

async function readForemanTurns(
  ownerId: string,
  workspaceId: string,
  threadId: string,
): Promise<ForemanTurnRow[]> {
  return db
    .select({
      attemptId: factoryThreadTurns.attemptId,
      message: factoryThreadTurns.message,
      outcome: factoryThreadTurns.outcome,
      response: factoryThreadTurns.response,
      stopRequestedAt: factoryThreadTurns.stopRequestedAt,
      createdAt: factoryThreadTurns.createdAt,
      finishedAt: factoryThreadTurns.finishedAt,
      output: factoryAttempts.output,
    })
    .from(factoryThreadTurns)
    .leftJoin(factoryAttempts, eq(factoryAttempts.id, factoryThreadTurns.attemptId))
    .where(and(
      eq(factoryThreadTurns.threadId, threadId),
      eq(factoryThreadTurns.ownerId, ownerId),
      eq(factoryThreadTurns.workspaceId, workspaceId),
    ))
    .orderBy(asc(factoryThreadTurns.createdAt), asc(factoryThreadTurns.attemptId))
}

/**
 * Resolves a Foreman-only Blueprint `work` thread (before any `agent_runs` row exists)
 * through the unified `readAuthorizedThreadScopeRow` authorization boundary.
 */
export async function readAuthorizedForemanThreadTarget(
  principal: InteropPrincipal,
  threadId: string,
): Promise<{ ownerId: string; workspaceId: string; chain: RunChain & { threadId: string }; foremanOnly: true } | null> {
  if (principal.kind !== 'account') return null
  const scope = await readAuthorizedThreadScopeRow(
    pool,
    { ownerId: principal.userId, workspaceId: principal.workspaceId },
    threadId,
  )
  if (!scope || scope.kind !== 'work') return null
  const turns = await readForemanTurns(scope.ownerId, scope.workspaceId, scope.threadId)
  if (!turns.length) return null
  const first = turns[0]!
  const latest = turns.at(-1)!
  return {
    ownerId: scope.ownerId,
    workspaceId: scope.workspaceId,
    foremanOnly: true,
    chain: {
      threadId: scope.threadId,
      rootRunId: first.attemptId,
      latestRunId: latest.attemptId,
      attempts: turns.map((turn, index) => ({
        runId: turn.attemptId,
        attempt: index + 1,
        status: mapForemanOutcomeToStatus(turn.outcome),
        stopRequestedAt: turn.stopRequestedAt,
        createdAt: turn.createdAt,
        finishedAt: turn.finishedAt,
      })),
    },
  }
}

function requireForemanTurns(turns: ForemanTurnRow[]): { first: ForemanTurnRow; latest: ForemanTurnRow } {
  const first = turns[0]
  const latest = turns.at(-1)
  if (!first || !latest) throw new InteropError('interop_not_found')
  return { first, latest }
}

export async function readForemanThreadMessages(
  ownerId: string,
  workspaceId: string,
  threadId: string,
): Promise<{ threadId: string; rootRunId: string; latestRunId: string; attempts: ThreadAttemptView[] }> {
  const [turns, mask] = await Promise.all([
    readForemanTurns(ownerId, workspaceId, threadId),
    secretMaskerFor({ workspaceId, ownerId }),
  ])
  const { first, latest } = requireForemanTurns(turns)
  const attempts: ThreadAttemptView[] = turns.map((turn, index) => {
    const raw = foremanTurnRawText(turn)
    return {
      runId: turn.attemptId,
      attempt: index + 1,
      status: mapForemanOutcomeToStatus(turn.outcome),
      summary: null,
      agentText: raw.length > AGENT_TEXT_TAIL ? raw.slice(-AGENT_TEXT_TAIL) : raw,
      messages: [{ text: turn.message, createdAt: turn.createdAt.toISOString() }],
    }
  })
  return maskDeep({ threadId, rootRunId: first.attemptId, latestRunId: latest.attemptId, attempts }, mask)
}

export async function readForemanThreadStreamSnapshot(
  ownerId: string,
  workspaceId: string,
  threadId: string,
): Promise<ThreadStreamSnapshot> {
  const [turns, mask] = await Promise.all([
    readForemanTurns(ownerId, workspaceId, threadId),
    secretMaskerFor({ workspaceId, ownerId }),
  ])
  const { first, latest } = requireForemanTurns(turns)
  const seqByRun: Record<string, number> = {}
  const pendingByRun: Record<string, string> = {}
  const messageCursorByRun: Record<string, ThreadMessageCursor> = {}

  const attempts: ThreadAttemptView[] = turns.map((turn, index) => {
    const raw = foremanTurnRawText(turn)
    const isFinal = turn.outcome !== null
    const stepped = maskStreamStep(mask, '', raw, isFinal)
    seqByRun[turn.attemptId] = raw.length
    pendingByRun[turn.attemptId] = stepped.pending
    const createdAt = turn.createdAt.toISOString()
    messageCursorByRun[turn.attemptId] = { createdAt, id: turn.attemptId }
    const agentText = stepped.release.length > AGENT_TEXT_TAIL ? stepped.release.slice(-AGENT_TEXT_TAIL) : stepped.release
    return {
      runId: turn.attemptId,
      attempt: index + 1,
      status: mapForemanOutcomeToStatus(turn.outcome),
      summary: null,
      agentText,
      messages: [{ text: turn.message, createdAt }],
    }
  })
  return {
    ...maskDeep({ threadId, rootRunId: first.attemptId, latestRunId: latest.attemptId, attempts }, mask),
    seqByRun,
    pendingByRun,
    messageCursorByRun,
  }
}

export async function readForemanThreadStreamDelta(
  ownerId: string,
  workspaceId: string,
  threadId: string,
  afterSeqByRun: ReadonlyMap<string, number>,
  pendingByRun: ReadonlyMap<string, string>,
  afterMessageByRun: ReadonlyMap<string, ThreadMessageCursor>,
): Promise<ThreadStreamDelta> {
  const [turns, mask] = await Promise.all([
    readForemanTurns(ownerId, workspaceId, threadId),
    secretMaskerFor({ workspaceId, ownerId }),
  ])
  const { first, latest } = requireForemanTurns(turns)
  const attempts = turns.map((turn, index) => {
    const raw = foremanTurnRawText(turn)
    const prevOffset = afterSeqByRun.get(turn.attemptId) ?? 0
    const freshSlice = raw.length > prevOffset ? raw.slice(prevOffset) : ''
    const nextSeq = Math.max(prevOffset, raw.length)
    const isFinal = turn.outcome !== null
    const stepped = maskStreamStep(mask, pendingByRun.get(turn.attemptId) ?? '', freshSlice, isFinal)
    const createdAt = turn.createdAt.toISOString()
    const messageRow = { id: turn.attemptId, text: mask(turn.message), createdAt }
    const freshMessages = isAfterMessageCursor(messageRow, afterMessageByRun.get(turn.attemptId)) ? [messageRow] : []
    return {
      runId: turn.attemptId,
      attempt: index + 1,
      status: mapForemanOutcomeToStatus(turn.outcome),
      summary: null,
      nextSeq,
      nextPending: stepped.pending,
      textDelta: stepped.release,
      hasMore: false,
      messages: freshMessages,
    }
  })
  return {
    threadId,
    rootRunId: first.attemptId,
    latestRunId: latest.attemptId,
    hasMore: false,
    attempts,
  }
}
