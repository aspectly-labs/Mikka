import 'server-only'
import { and, asc, eq, isNull } from 'drizzle-orm'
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
const SETTLED_SEQ_OFFSET = 1_000_000_000

type ForemanOutcome = typeof factoryThreadTurns.$inferSelect.outcome

export type ForemanThreadScope = {
  ownerId: string
  workspaceId: string
  threadId: string
  botId: string
  environmentId: string | null
}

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

function foremanStreamText(row: Pick<ForemanTurnRow, 'output'>): string {
  const stream = row.output?.foremanStream
  if (stream && typeof stream === 'object' && typeof (stream as { text?: unknown }).text === 'string') {
    return (stream as { text: string }).text
  }
  return ''
}

function foremanTurnRawText(row: Pick<ForemanTurnRow, 'response' | 'output'>): string {
  if (typeof row.response === 'string' && row.response.length > 0) return row.response
  return foremanStreamText(row)
}

function foremanSettledMarker(settled: string): number {
  return SETTLED_SEQ_OFFSET + settled.length
}

function foremanTurnDeltaSlice(
  row: Pick<ForemanTurnRow, 'response' | 'output'>,
  prevOffset: number,
): { slice: string; nextSeq: number } {
  const streamed = foremanStreamText(row)
  const settled = typeof row.response === 'string' && row.response.length > 0 ? row.response : null
  if (!settled) {
    const slice = streamed.length > prevOffset ? streamed.slice(prevOffset) : ''
    return { slice, nextSeq: Math.max(prevOffset, streamed.length) }
  }
  const marker = foremanSettledMarker(settled)
  if (prevOffset >= SETTLED_SEQ_OFFSET) return { slice: '', nextSeq: prevOffset }
  if (prevOffset === 0) return { slice: settled, nextSeq: marker }
  if (streamed.length >= prevOffset && settled.startsWith(streamed.slice(0, prevOffset))) {
    return { slice: settled.slice(prevOffset), nextSeq: marker }
  }
  return { slice: `\n${settled}`, nextSeq: marker }
}

function isAfterMessageCursor(row: { createdAt: string; id: string }, cursor: ThreadMessageCursor | undefined): boolean {
  if (!cursor) return true
  if (row.createdAt !== cursor.createdAt) return row.createdAt > cursor.createdAt
  return row.id > cursor.id
}

async function readForemanTurns(scope: ForemanThreadScope): Promise<ForemanTurnRow[]> {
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
      eq(factoryThreadTurns.threadId, scope.threadId),
      eq(factoryThreadTurns.ownerId, scope.ownerId),
      eq(factoryThreadTurns.workspaceId, scope.workspaceId),
      eq(factoryThreadTurns.botId, scope.botId),
      scope.environmentId === null
        ? isNull(factoryThreadTurns.environmentId)
        : eq(factoryThreadTurns.environmentId, scope.environmentId),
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
): Promise<{
  ownerId: string
  workspaceId: string
  chain: RunChain & { threadId: string }
  foremanOnly: true
  foremanScope: ForemanThreadScope
} | null> {
  if (principal.kind !== 'account') return null
  const scope = await readAuthorizedThreadScopeRow(
    pool,
    { ownerId: principal.userId, workspaceId: principal.workspaceId },
    threadId,
  )
  if (!scope || scope.kind !== 'work') return null
  const foremanScope: ForemanThreadScope = {
    ownerId: scope.ownerId,
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    botId: scope.botId,
    environmentId: scope.environmentId,
  }
  const turns = await readForemanTurns(foremanScope)
  if (!turns.length) return null
  const first = turns[0]!
  const latest = turns.at(-1)!
  return {
    ownerId: scope.ownerId,
    workspaceId: scope.workspaceId,
    foremanOnly: true,
    foremanScope,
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
  scope: ForemanThreadScope,
): Promise<{ threadId: string; rootRunId: string; latestRunId: string; attempts: ThreadAttemptView[] }> {
  const [turns, mask] = await Promise.all([
    readForemanTurns(scope),
    secretMaskerFor({ workspaceId: scope.workspaceId, ownerId: scope.ownerId }),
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
  return maskDeep({ threadId: scope.threadId, rootRunId: first.attemptId, latestRunId: latest.attemptId, attempts }, mask)
}

export async function readForemanThreadStreamSnapshot(
  scope: ForemanThreadScope,
): Promise<ThreadStreamSnapshot> {
  const [turns, mask] = await Promise.all([
    readForemanTurns(scope),
    secretMaskerFor({ workspaceId: scope.workspaceId, ownerId: scope.ownerId }),
  ])
  const { first, latest } = requireForemanTurns(turns)
  const seqByRun: Record<string, number> = {}
  const pendingByRun: Record<string, string> = {}
  const messageCursorByRun: Record<string, ThreadMessageCursor> = {}

  const attempts: ThreadAttemptView[] = turns.map((turn, index) => {
    const streamed = foremanStreamText(turn)
    const settled = typeof turn.response === 'string' && turn.response.length > 0 ? turn.response : null
    const raw = settled ?? streamed
    const isFinal = turn.outcome !== null
    const stepped = maskStreamStep(mask, '', raw, isFinal)
    seqByRun[turn.attemptId] = settled ? foremanSettledMarker(settled) : raw.length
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
    ...maskDeep({ threadId: scope.threadId, rootRunId: first.attemptId, latestRunId: latest.attemptId, attempts }, mask),
    seqByRun,
    pendingByRun,
    messageCursorByRun,
  }
}

export async function readForemanThreadStreamDelta(
  scope: ForemanThreadScope,
  afterSeqByRun: ReadonlyMap<string, number>,
  pendingByRun: ReadonlyMap<string, string>,
  afterMessageByRun: ReadonlyMap<string, ThreadMessageCursor>,
): Promise<ThreadStreamDelta> {
  const [turns, mask] = await Promise.all([
    readForemanTurns(scope),
    secretMaskerFor({ workspaceId: scope.workspaceId, ownerId: scope.ownerId }),
  ])
  const { first, latest } = requireForemanTurns(turns)
  const attempts = turns.map((turn, index) => {
    const prevOffset = afterSeqByRun.get(turn.attemptId) ?? 0
    const { slice: freshSlice, nextSeq } = foremanTurnDeltaSlice(turn, prevOffset)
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
    threadId: scope.threadId,
    rootRunId: first.attemptId,
    latestRunId: latest.attemptId,
    hasMore: false,
    attempts,
  }
}
