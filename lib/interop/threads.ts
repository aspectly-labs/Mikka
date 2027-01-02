import 'server-only'
import { createHash } from 'node:crypto'
import { and, asc, desc, eq, gt, inArray, or, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { isTerminalRunState } from '@mikka/protocol/run-state'
import { db, pool } from '@/lib/db'
import { agentRuns, issues, runChunks, runMessages, threads } from '@/lib/db/schema'
import { ActionFailureError } from '@/lib/action-error'
import { readRunChainCheckpoint, type RunChain } from '@/lib/threads/read'
import { readOwnedThread } from '@/lib/thread-lifecycle-owner'
import { latestThreadRunsSql } from '@/lib/threads/history-sql'
import { secretMaskerFor } from '@/lib/secrets/runtime'
import { maskDeep, maskStreamStep } from '@/lib/secrets/mask'
import { InteropError, type InteropErrorDetail } from './errors'
import {
  readAuthorizedForemanThreadTarget,
  readForemanThreadMessages,
  readForemanThreadStreamDelta,
  readForemanThreadStreamSnapshot,
  type ForemanThreadScope,
} from './foreman-thread-view'
import { publishThreadStream } from './thread-stream'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { ContinuationGrantRequired, hasExplicitContinuationGrant, type ContinuationSubject } from './continuation-grant'
import { aclParams, aclPredicate, admitPrincipal, principalOwner, principalReader, principalSender, principalSubject, requireInterop, type InteropPrincipal } from './principal'

/** The sender's own subject and, for a run or Bot, the member account behind it. */
function continuationSubjects(principal: InteropPrincipal): ContinuationSubject[] {
  const owner = principalOwner(principal), subject = principalSubject(principal)
  return [...(owner ? [{ kind: 'account' as const, id: owner }] : []), ...(subject ? [subject] : [])]
}

/** Enough of a transcript to act on; the full stream stays a human surface. */
const AGENT_TEXT_TAIL = 8_000
const MESSAGE_LIMIT = 50
const DIFF_LIMIT = 512 * 1024
const uuid = z.uuid()

export type ThreadTarget = {
  ownerId: string
  workspaceId: string
  chain: RunChain & { threadId: string }
  foremanOnly?: true
  foremanScope?: ForemanThreadScope
}

/**
 * The thread `runId` belongs to, after the principal passes the ACL on its root
 * run. A thread of another tenant, a missing one and a forbidden one are all
 * `interop_not_found`.
 */
export async function authorizedThread(
  principal: InteropPrincipal,
  runId: string,
  action: 'canReadContent' | 'canSteer',
  options?: { includeForemanOnly?: boolean },
): Promise<ThreadTarget> {
  if (!uuid.safeParse(runId).success) throw new InteropError('interop_not_found')
  await admitPrincipal(principal)
  const rows = await db.selectDistinct({ userId: agentRuns.userId }).from(agentRuns)
    .where(and(eq(agentRuns.workspaceId, principal.workspaceId),
      or(eq(agentRuns.id, runId), eq(agentRuns.threadId, runId))))
    .limit(2)
  const [run] = rows
  if (!run) {
    if (action === 'canReadContent' && options?.includeForemanOnly) {
      const foreman = await readAuthorizedForemanThreadTarget(principal, runId)
      if (foreman) return foreman
    }
    throw new InteropError('interop_not_found')
  }
  if (rows.length !== 1) throw new InteropError('interop_not_found')
  const chain = await readOwnedThread(pool, { ownerId: run.userId, workspaceId: principal.workspaceId, runId })
  if (!chain) throw new InteropError('interop_not_found')
  await requireInterop(principal, { kind: 'thread', id: chain.rootRunId }, action)
  return { ownerId: run.userId, workspaceId: principal.workspaceId, chain }
}

export interface ThreadSummary {
  runId: string
  rootRunId: string
  issueId: string | null
  status: string
  title: string | null
  ownedByOwner: boolean
  updatedAt: string
  threadId?: string
  botId?: string | null
  environmentId?: string | null
}

const threadListSql = new PgDialect().sqlToQuery(sql`WITH RECURSIVE
  ${sql.raw(latestThreadRunsSql('r."workspaceId"=$1 AND ($2::uuid IS NULL OR r."issueId"=$2)'))}
  SELECT root.id AS "rootRunId",latest.id AS "runId",root."issueId",latest.status,
    coalesce(t.title,i.title) AS title,t.id AS "threadId",t.bot_id AS "botId",t.environment_id AS "environmentId",
    root."userId" IS NOT DISTINCT FROM $3::text AS "ownedByOwner",latest."createdAt" AS "updatedAt"
  FROM latest JOIN ${agentRuns} root ON root.id=latest.root
  JOIN ${threads} t ON t.id=latest.thread_id AND t.workspace_id=$1
  LEFT JOIN ${issues} i ON i.id=root."issueId"
  WHERE root."deletedAt" IS NULL AND root.kind<>'group_review' AND ${sql.raw(aclPredicate(3, '$1', 'thread', 'root.id', 'canReadContent'))}
  ORDER BY latest."createdAt" DESC,root.id DESC LIMIT $6`).sql

/** Threads in the principal's tenant it may read: newest first, one row per thread (its latest run). */
export async function listThreads(principal: InteropPrincipal, input: { issueId?: string; limit?: number } = {}): Promise<ThreadSummary[]> {
  await admitPrincipal(principal)
  if (input.issueId !== undefined && !uuid.safeParse(input.issueId).success) throw new InteropError('interop_invalid_request')
  const limit = Math.max(1, Math.min(input.limit ?? 20, 50))
  const { rows } = await pool.query<Omit<ThreadSummary, 'updatedAt'> & { updatedAt: Date }>(
    threadListSql, [principal.workspaceId, input.issueId ?? null, ...aclParams(principal), limit])
  return rows.map(row => ({ ...row, updatedAt: row.updatedAt.toISOString() }))
}

export interface ThreadAttemptView { runId: string; attempt: number; status: string; summary: string | null; agentText: string; messages: { text: string; createdAt: string }[] }

/** Text an agent streamed, assembled from its AI SDK text deltas. */
function agentTextFromChunks(chunks: readonly Record<string, unknown>[], limit = AGENT_TEXT_TAIL): string {
  let text = ''
  for (const chunk of chunks) if (chunk.type === 'text-delta' && typeof chunk.delta === 'string') text += chunk.delta
  return text.length > limit ? text.slice(-limit) : text
}

/** The thread's attempts with what was sent to it and what its agent said, masked with the owner's Secrets. */
export async function readThreadMessages(principal: InteropPrincipal, runId: string): Promise<{ threadId?: string; rootRunId: string; latestRunId: string; attempts: ThreadAttemptView[] }> {
  const { ownerId, workspaceId, chain, foremanScope } = await authorizedThread(principal, runId, 'canReadContent', { includeForemanOnly: true })
  if (foremanScope) return readForemanThreadMessages(foremanScope)
  const runIds = chain.attempts.map(attempt => attempt.runId)
  const [{ rows: reports }, { rows: messages }, { rows: chunks }] = await Promise.all([
    pool.query<{ id: string; summary: string | null }>(`SELECT id, report->>'summary' AS summary FROM agent_runs WHERE id=ANY($1::uuid[])`, [runIds]),
    pool.query<{ runId: string; text: string; createdAt: Date }>(`SELECT "runId",text,"createdAt" FROM run_messages
      WHERE "runId"=ANY($1::uuid[]) ORDER BY "createdAt" DESC LIMIT $2`, [runIds, MESSAGE_LIMIT]),
    // The newest chunks of each attempt, bounded per run.
    pool.query<{ runId: string; chunk: Record<string, unknown> }>(`SELECT c."runId",c.chunk FROM unnest($1::uuid[]) AS r(id)
      CROSS JOIN LATERAL (SELECT "runId",chunk,seq FROM run_chunks WHERE "runId"=r.id ORDER BY seq DESC LIMIT 400) c
      ORDER BY c."runId", c.seq`, [runIds]),
  ])
  const summaries = new Map(reports.map(row => [row.id, row.summary]))
  const attempts = chain.attempts.map(attempt => ({
    runId: attempt.runId, attempt: attempt.attempt, status: attempt.status, summary: summaries.get(attempt.runId) ?? null,
    agentText: agentTextFromChunks(chunks.filter(row => row.runId === attempt.runId).map(row => row.chunk)),
    messages: messages.filter(row => row.runId === attempt.runId).reverse().map(row => ({ text: row.text, createdAt: row.createdAt.toISOString() })),
  }))
  const mask = await secretMaskerFor({ workspaceId, ownerId })
  return maskDeep({ ...threadReference(chain), rootRunId: chain.rootRunId, latestRunId: chain.latestRunId, attempts }, mask)
}

function threadReference(chain: ThreadTarget['chain']) {
  return chain.threadId === chain.rootRunId ? {} : { threadId: chain.threadId }
}

export interface ThreadMessageCursor {
  createdAt: string
  id: string
}

interface ThreadStreamAttemptDelta {
  runId: string
  attempt: number
  status: string
  summary: string | null
  nextSeq: number
  nextPending: string
  textDelta: string
  hasMore: boolean
  messages: { id: string; text: string; createdAt: string }[]
}

export interface ThreadStreamSnapshot {
  threadId?: string
  rootRunId: string
  latestRunId: string
  attempts: ThreadAttemptView[]
  seqByRun: Record<string, number>
  pendingByRun: Record<string, string>
  messageCursorByRun: Record<string, ThreadMessageCursor>
}

export interface ThreadStreamDelta {
  threadId?: string
  rootRunId: string
  latestRunId: string
  hasMore: boolean
  attempts: ThreadStreamAttemptDelta[]
}

const STREAM_CHUNK_LIMIT = 400

function textFromChunkRows(rows: readonly { chunk: Record<string, unknown> }[]): { text: string; ended: boolean } {
  let text = ''
  let ended = false
  for (const row of rows) {
    if (row.chunk.type === 'text-delta' && typeof row.chunk.delta === 'string') {
      text += row.chunk.delta
      ended = false
    } else if (row.chunk.type === 'text-end' || row.chunk.type === 'finish') {
      ended = true
    }
  }
  return { text, ended }
}

function isAfterMessageCursor(row: { createdAt: string; id: string }, cursor: ThreadMessageCursor | undefined): boolean {
  if (!cursor) return true
  if (row.createdAt !== cursor.createdAt) return row.createdAt > cursor.createdAt
  return row.id > cursor.id
}

/**
 * Reads a bounded initial SSE thread snapshot (last 400 chunks per run) along with
 * monotonic `run_chunks.seq` cursors, `maskStreamStep` holdback tails for active
 * attempts, and `(createdAt, id)` message cursors so deltas never leak split secrets
 * or saturate at `MESSAGE_LIMIT`.
 */
export async function readThreadStreamSnapshot(principal: InteropPrincipal, runId: string): Promise<ThreadStreamSnapshot> {
  const { ownerId, workspaceId, chain, foremanScope } = await authorizedThread(principal, runId, 'canReadContent', { includeForemanOnly: true })
  if (foremanScope) return readForemanThreadStreamSnapshot(foremanScope)
  const runIds = chain.attempts.map(attempt => attempt.runId)
  const [reports, messages, chunkGroups, mask] = await Promise.all([
    db.select({ id: agentRuns.id, report: agentRuns.report }).from(agentRuns).where(inArray(agentRuns.id, runIds)),
    db.select({ id: runMessages.id, runId: runMessages.runId, text: runMessages.text, createdAt: runMessages.createdAt })
      .from(runMessages).where(inArray(runMessages.runId, runIds)).orderBy(asc(runMessages.createdAt), asc(runMessages.id)),
    Promise.all(runIds.map(id =>
      db.select({ runId: runChunks.runId, seq: runChunks.seq, chunk: runChunks.chunk })
        .from(runChunks).where(eq(runChunks.runId, id)).orderBy(desc(runChunks.seq)).limit(STREAM_CHUNK_LIMIT),
    )),
    secretMaskerFor({ workspaceId, ownerId }),
  ])
  const summaries = new Map(reports.map(row => [row.id, typeof row.report?.summary === 'string' ? row.report.summary : null]))
  const chunksByRun = new Map(runIds.map((id, index) => [id, [...chunkGroups[index]!].reverse()]))
  const seqByRun: Record<string, number> = {}
  const pendingByRun: Record<string, string> = {}
  const messageCursorByRun: Record<string, ThreadMessageCursor> = {}

  const attempts: ThreadAttemptView[] = chain.attempts.map(attempt => {
    const attemptChunks = chunksByRun.get(attempt.runId) ?? []
    seqByRun[attempt.runId] = attemptChunks.at(-1)?.seq ?? 0
    const { text, ended } = textFromChunkRows(attemptChunks)
    const isFinal = isTerminalRunState(attempt.status) || ended
    const stepped = maskStreamStep(mask, '', text, isFinal)
    pendingByRun[attempt.runId] = stepped.pending
    const agentText = stepped.release.length > AGENT_TEXT_TAIL ? stepped.release.slice(-AGENT_TEXT_TAIL) : stepped.release
    const allAttemptMessages = messages.filter(row => row.runId === attempt.runId)
    const lastMessage = allAttemptMessages.at(-1)
    if (lastMessage) messageCursorByRun[attempt.runId] = { createdAt: lastMessage.createdAt.toISOString(), id: lastMessage.id }
    const attemptMessages = allAttemptMessages
      .slice(-MESSAGE_LIMIT)
      .map(row => ({ text: row.text, createdAt: row.createdAt.toISOString() }))
    return {
      runId: attempt.runId,
      attempt: attempt.attempt,
      status: attempt.status,
      summary: summaries.get(attempt.runId) ?? null,
      agentText,
      messages: attemptMessages,
    }
  })
  return {
    ...maskDeep({ ...threadReference(chain), rootRunId: chain.rootRunId, latestRunId: chain.latestRunId, attempts }, mask),
    seqByRun,
    pendingByRun,
    messageCursorByRun,
  }
}

/**
 * Reads only newly appended `run_chunks` rows past each attempt's monotonic `seq`
 * cursor (never clamped at 8 KiB) and messages past each run's `(createdAt, id)`
 * cursor, applying `maskStreamStep` with cross-chunk holdback so secrets split
 * across two chunk flushes never leak unmasked. When a burst hits `STREAM_CHUNK_LIMIT`,
 * `hasMore` stays true and `isFinal` stays false until all pages drain.
 */
export async function readThreadStreamDelta(
  principal: InteropPrincipal,
  runId: string,
  afterSeqByRun: ReadonlyMap<string, number>,
  pendingByRun: ReadonlyMap<string, string>,
  afterMessageByRun: ReadonlyMap<string, ThreadMessageCursor>,
): Promise<ThreadStreamDelta> {
  const { ownerId, workspaceId, chain, foremanScope } = await authorizedThread(principal, runId, 'canReadContent', { includeForemanOnly: true })
  if (foremanScope) {
    return readForemanThreadStreamDelta(foremanScope, afterSeqByRun, pendingByRun, afterMessageByRun)
  }
  const runIds = chain.attempts.map(attempt => attempt.runId)
  const [reports, messages, chunkGroups, mask] = await Promise.all([
    db.select({ id: agentRuns.id, report: agentRuns.report }).from(agentRuns).where(inArray(agentRuns.id, runIds)),
    db.select({ id: runMessages.id, runId: runMessages.runId, text: runMessages.text, createdAt: runMessages.createdAt })
      .from(runMessages).where(inArray(runMessages.runId, runIds)).orderBy(asc(runMessages.createdAt), asc(runMessages.id)),
    Promise.all(runIds.map(id =>
      db.select({ runId: runChunks.runId, seq: runChunks.seq, chunk: runChunks.chunk })
        .from(runChunks)
        .where(and(eq(runChunks.runId, id), gt(runChunks.seq, afterSeqByRun.get(id) ?? 0)))
        .orderBy(asc(runChunks.seq))
        .limit(STREAM_CHUNK_LIMIT),
    )),
    secretMaskerFor({ workspaceId, ownerId }),
  ])
  const summaries = new Map(reports.map(row => [row.id, typeof row.report?.summary === 'string' ? row.report.summary : null]))
  const chunksByRun = new Map(runIds.map((id, index) => [id, chunkGroups[index]!]))
  const attempts: ThreadStreamAttemptDelta[] = chain.attempts.map(attempt => {
    const afterSeq = afterSeqByRun.get(attempt.runId) ?? 0
    const freshChunks = chunksByRun.get(attempt.runId) ?? []
    const hasMore = freshChunks.length === STREAM_CHUNK_LIMIT
    const nextSeq = freshChunks.at(-1)?.seq ?? afterSeq
    const { text, ended } = textFromChunkRows(freshChunks)
    const isFinal = !hasMore && (isTerminalRunState(attempt.status) || ended)
    const stepped = maskStreamStep(mask, pendingByRun.get(attempt.runId) ?? '', text, isFinal)
    const cursor = afterMessageByRun.get(attempt.runId)
    const freshMessages = messages
      .filter(row => row.runId === attempt.runId)
      .map(row => ({ id: row.id, text: mask(row.text), createdAt: row.createdAt.toISOString() }))
      .filter(row => isAfterMessageCursor(row, cursor))
    return {
      runId: attempt.runId,
      attempt: attempt.attempt,
      status: attempt.status,
      summary: summaries.get(attempt.runId) ?? null,
      nextSeq,
      nextPending: stepped.pending,
      textDelta: stepped.release,
      hasMore,
      messages: freshMessages,
    }
  })
  return {
    ...threadReference(chain),
    rootRunId: chain.rootRunId,
    latestRunId: chain.latestRunId,
    hasMore: attempts.some(attempt => attempt.hasMore),
    attempts: attempts.map(attempt => ({
      ...attempt,
      summary: attempt.summary ? mask(attempt.summary) : null,
    })),
  }
}

/**
 * The thread's retained checkpoint patch: the changes its runs left in the
 * working tree. Refused, not partially shown, when the owner's Secret masker
 * would change any byte (the same rule as the live diff route).
 */
export async function readRunDiff(principal: InteropPrincipal, runId: string): Promise<{ threadId?: string; rootRunId: string; patch: string; truncated: boolean }> {
  const { ownerId, workspaceId, chain } = await authorizedThread(principal, runId, 'canReadContent')
  const { checkpoint } = await readRunChainCheckpoint(pool, ownerId, chain.latestRunId)
  if (!checkpoint || checkpoint.unavailableReason) throw new InteropError('interop_diff_unavailable', { detail: 'no_checkpoint' })
  const full = checkpoint.patch.toString('utf8')
  const patch = full.slice(0, DIFF_LIMIT)
  const mask = await secretMaskerFor({ workspaceId, ownerId })
  if (mask(patch) !== patch) throw new InteropError('interop_diff_unavailable', { detail: 'masked' })
  return { ...threadReference(chain), rootRunId: chain.rootRunId, patch, truncated: full.length > patch.length }
}

const SEND_FAILURES: Record<string, InteropErrorDetail> = {
  runNotActive: 'run_not_active', threadReplaced: 'thread_replaced', threadCannotContinue: 'thread_cannot_continue',
  threadDeliveryUnavailable: 'delivery_unavailable',
}

/** One logical send's fingerprint: a key reused for different words is refused. */
function sendDigest(text: string, delivery: 'queue' | 'steer' | undefined): string {
  return createHash('sha256').update(JSON.stringify([text, delivery ?? 'queue'])).digest('hex')
}

const sendResult = z.object({ runId: z.uuid(), continued: z.boolean() }).strict()

/**
 * Send to a thread as its owner's peer. A working thread gets the text as a
 * peer message or a native steer; an ended thread continues in the same thread
 * on its own machine, through the owner's ordinary admission and quota. The
 * key makes it idempotent per sender and thread: a retry returns the first
 * result and never starts a second continuation.
 */
export async function sendToThread(principal: InteropPrincipal, input: { runId: string; text: string; key: string; delivery?: 'queue' | 'steer' }): Promise<{ threadId?: string; runId: string; continued: boolean }> {
  const parsed = z.object({ runId: z.uuid(), text: z.string().trim().min(1).max(10_000), key: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
    delivery: z.enum(['queue', 'steer']).optional() }).safeParse(input)
  if (!parsed.success) throw new InteropError('interop_invalid_request', { cause: parsed.error })
  const { ownerId, workspaceId, chain } = await authorizedThread(principal, parsed.data.runId, 'canSteer')
  const sender = principalSender(principal)
  const text = sender.kind === 'account' && sender.id === ownerId ? parsed.data.text : `[From ${sender.kind} ${sender.id}]\n${parsed.data.text}`
  // Waking an ended thread spends its owner's subscription, quota and machine: a peer needs the owner's explicit grant.
  const latest = chain.attempts.find(attempt => attempt.runId === chain.latestRunId)
  const ended = !UNFINISHED_RUN_STATUSES.some(status => status === latest?.status)
  if (ended && principalOwner(principal) !== ownerId && !await hasExplicitContinuationGrant(pool, chain.rootRunId, continuationSubjects(principal)))
    throw new InteropError('interop_send_unavailable', { detail: 'continuation_requires_grant', cause: new ContinuationGrantRequired() })
  const digest = sendDigest(parsed.data.text, parsed.data.delivery)
  const receipt = [chain.rootRunId, sender.kind, sender.id, parsed.data.key]
  const { rowCount } = await pool.query(`INSERT INTO interop_thread_sends ("rootRunId","senderKind","senderId",key,"requestDigest")
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [...receipt, digest])
  if (!rowCount) {
    const { rows: [prior] } = await pool.query<{ requestDigest: string; result: unknown }>(`SELECT "requestDigest",result FROM interop_thread_sends
      WHERE "rootRunId"=$1 AND "senderKind"=$2 AND "senderId"=$3 AND key=$4`, receipt)
    if (prior && prior.requestDigest !== digest) throw new InteropError('interop_invalid_request')
    const replay = sendResult.safeParse(prior?.result)
    if (replay.success) return { ...threadReference(chain), ...replay.data }
    // An intent without an outcome is never delivered a second time.
    throw new InteropError('interop_send_unavailable', { detail: 'delivery_uncertain' })
  }
  const peerReader = !ended && principal.kind === 'account' && principal.userId !== ownerId && principal.enterprise?.kind === 'pat'
    ? principalReader(principal) : null
  const peerAdmission = peerReader ? { reader: peerReader, workspaceId } : undefined
  const { sendPeerThreadMessage } = await import('@/lib/thread-continue')
  let result: { runId: string; continued: boolean }
  try {
    result = await sendPeerThreadMessage(ownerId, chain.latestRunId, text, parsed.data.delivery === 'steer' ? 'steer' : undefined, peerAdmission)
  } catch (error) {
    if (error instanceof ActionFailureError) {
      // A refusal delivered nothing: release the key so a later retry may try again.
      await pool.query(`DELETE FROM interop_thread_sends WHERE "rootRunId"=$1 AND "senderKind"=$2 AND "senderId"=$3 AND key=$4 AND result IS NULL`, receipt)
      const detail = SEND_FAILURES[error.code]
      if (detail) throw new InteropError('interop_send_unavailable', { detail, cause: error })
      if (error.code === 'runNotFound' || (peerAdmission && error.code === 'workspaceAccessDenied'))
        throw new InteropError('interop_not_found', { cause: error })
      if (error.code === 'messageRequired' || error.code === 'validationGeneric') throw new InteropError('interop_invalid_request', { cause: error })
    }
    throw error
  }
  await pool.query(`UPDATE interop_thread_sends SET result=$5 WHERE "rootRunId"=$1 AND "senderKind"=$2 AND "senderId"=$3 AND key=$4`, [...receipt, JSON.stringify(result)])
  publishThreadStream(chain.rootRunId, { kind: 'message', runId: result.runId })
  return { ...threadReference(chain), ...result }
}
