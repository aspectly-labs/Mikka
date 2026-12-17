import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import { and, eq, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db, pool } from '@/lib/db'
import { agentRuns, runMessages } from '@/lib/db/schema'
import { ActionFailureError } from '@/lib/action-error'
import { isRunChainRootSql, readRunChainCheckpoint, type RunChain } from '@/lib/run-chain'
import { readOwnedThread } from '@/lib/thread-lifecycle-owner'
import { threadHistorySql } from '@/lib/threads/history-sql'
import { readThreadMetadataByRunIds } from '@/lib/threads/runtime-wiring'
import { secretMaskerFor } from '@/lib/secrets/runtime'
import { maskDeep } from '@/lib/secrets/mask'
import { activeWorkspaceShareIssuer } from '@/lib/task-workspace'
import { runChanged } from '@/lib/live/panels'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { personalMessagePacket } from '@/lib/personal-agent-message'
import { withResourceAccess } from '@/lib/resource-access/store'
import { namedThreadAccess, namedThreadPermissions } from '@/lib/resource-access/thread-collaboration'
import { executableThreadMessageSql } from '@/lib/threads/collaboration-note'
import { InteropError, type InteropErrorDetail } from './errors'
import { admitPrincipal, principalOwner, principalReader, principalSender, requireInterop, type InteropPrincipal } from './principal'

/** Enough of a transcript to act on; the full stream stays a human surface. */
const AGENT_TEXT_TAIL = 8_000
const MESSAGE_LIMIT = 50
const DIFF_LIMIT = 512 * 1024
const uuid = z.uuid()

export type ThreadTarget = { ownerId: string; workspaceId: string; chain: RunChain & { threadId: string } }

/** Resolve within the caller's verified tenant; callers still check access to its content. */
async function threadTarget(principal: InteropPrincipal, runId: string): Promise<ThreadTarget> {
  if (!uuid.safeParse(runId).success) throw new InteropError('interop_not_found')
  await admitPrincipal(principal)
  const rows = await db.selectDistinct({ userId: agentRuns.userId }).from(agentRuns)
    .where(and(eq(agentRuns.workspaceId, principal.workspaceId),
      or(eq(agentRuns.id, runId), eq(agentRuns.threadId, runId))))
    .limit(2)
  const [run] = rows
  if (!run || rows.length !== 1) throw new InteropError('interop_not_found')
  const chain = await readOwnedThread(pool, { ownerId: run.userId, workspaceId: principal.workspaceId, runId })
  if (!chain) throw new InteropError('interop_not_found')
  return { ownerId: run.userId, workspaceId: principal.workspaceId, chain }
}

export async function authorizedThread(principal: InteropPrincipal, runId: string, action: 'canReadContent' | 'canSteer', ownerOnly = false): Promise<ThreadTarget> {
  const target = await threadTarget(principal, runId)
  if (ownerOnly && principalOwner(principal) !== target.ownerId) throw new InteropError('interop_not_found')
  await requireInterop(principal, { kind: 'thread', id: target.chain.rootRunId }, action)
  return target
}

function namedScope(target: ThreadTarget, actorId: string) {
  return { rootRunId: target.chain.rootRunId, ownerId: target.ownerId, workspaceId: target.workspaceId, actorId }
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

/** Own Threads in this Workspace, newest first. A named share is resolved by its exact Thread reference. */
export async function listThreads(principal: InteropPrincipal, input: { issueId?: string; limit?: number } = {}): Promise<ThreadSummary[]> {
  await admitPrincipal(principal)
  if (input.issueId !== undefined && !uuid.safeParse(input.issueId).success) throw new InteropError('interop_invalid_request')
  const limit = Math.max(1, Math.min(input.limit ?? 20, 50))
  const owner = principalOwner(principal)
  if (!owner) return []
  // A root run is one that continues nothing; its thread ACL decides the whole chain.
  const { rows } = await pool.query<{ rootRunId: string; runId: string; boundRunId: string | null; issueId: string | null; status: string; title: string | null; ownerId: string; updatedAt: Date }>(
    `SELECT root.id AS "rootRunId", latest.id AS "runId", latest."boundRunId", root."issueId", latest.status, i.title, root."userId" AS "ownerId", latest."createdAt" AS "updatedAt"
     FROM agent_runs root
     LEFT JOIN issues i ON i.id=root."issueId"
     CROSS JOIN LATERAL (
       ${threadHistorySql}
       SELECT id,status,"createdAt",
         (SELECT min(id::text)::uuid FROM history WHERE thread_id IS NOT NULL) AS "boundRunId"
       FROM history WHERE (SELECT count(DISTINCT thread_id) FROM history)<=1
       ORDER BY "createdAt" DESC, id DESC LIMIT 1
     ) latest
     WHERE root."workspaceId"=$1 AND ${isRunChainRootSql('root')} AND root.kind<>'group_review'
       AND ($2::uuid IS NULL OR root."issueId"=$2)
       AND root."userId"=$3
       AND mikka_resource_acl_allowed('account',$3,$1,'thread',root.id,'canReadContent')
     ORDER BY latest."createdAt" DESC, root.id DESC LIMIT $4`,
    [principal.workspaceId, input.issueId ?? null, owner, limit])
  const metadataByRun = await readThreadMetadataByRunIds(db, principal.workspaceId, rows.flatMap(row => row.boundRunId ? [row.boundRunId] : []))
  return rows.map(row => {
    const meta = row.boundRunId ? metadataByRun.get(row.boundRunId) : null
    return {
      runId: row.runId,
      rootRunId: row.rootRunId,
      issueId: row.issueId,
      status: row.status,
      title: meta?.title ?? row.title,
      ownedByOwner: row.ownerId === owner,
      updatedAt: row.updatedAt.toISOString(),
      ...(meta ? { threadId: meta.threadId, botId: meta.botId, environmentId: meta.environmentId } : {}),
    }
  })
}

export interface ThreadAttemptView { runId: string; attempt: number; status: string; summary: string | null; agentText: string; messages: { id: string; origin: string; text: string; createdAt: string }[] }

/** Text an agent streamed, assembled from its AI SDK text deltas. */
export function agentTextFromChunks(chunks: readonly Record<string, unknown>[], limit = AGENT_TEXT_TAIL): string {
  let text = ''
  for (const chunk of chunks) if (chunk.type === 'text-delta' && typeof chunk.delta === 'string') text += chunk.delta
  return text.length > limit ? text.slice(-limit) : text
}

/** The thread's attempts with what was sent to it and what its agent said, masked with the owner's Secrets. */
export async function readThreadMessages(principal: InteropPrincipal, runId: string): Promise<{ threadId?: string; rootRunId: string; latestRunId: string; attempts: ThreadAttemptView[]; canComment?: boolean }> {
  const target = await threadTarget(principal, runId)
  const { ownerId, workspaceId, chain } = target
  let canComment: boolean | undefined
  if (principalOwner(principal) === ownerId) await requireInterop(principal, { kind: 'thread', id: chain.rootRunId }, 'canReadContent')
  else {
    if (principal.kind !== 'account' || !await activeWorkspaceShareIssuer(ownerId, workspaceId)) throw new InteropError('interop_not_found')
    const access = await namedThreadPermissions(db, namedScope(target, principal.userId))
    if (!access.canRead) throw new InteropError('interop_not_found')
    canComment = access.canComment
  }
  const runIds = chain.attempts.map(attempt => attempt.runId)
  const [{ rows: reports }, { rows: messages }, { rows: chunks }] = await Promise.all([
    pool.query<{ id: string; summary: string | null }>(`SELECT id, report->>'summary' AS summary FROM agent_runs WHERE id=ANY($1::uuid[])`, [runIds]),
    pool.query<{ id: string; runId: string; origin: string; collaborationNote: boolean; text: string; createdAt: Date }>(
      `SELECT id,"runId",origin,"collaborationNote",text,"createdAt" FROM run_messages
      WHERE "runId"=ANY($1::uuid[]) AND ($3::boolean OR ${executableThreadMessageSql()}) ORDER BY "createdAt" DESC LIMIT $2`, [runIds, MESSAGE_LIMIT, principal.kind === 'account']),
    // The newest chunks of each attempt, bounded per run.
    pool.query<{ runId: string; chunk: Record<string, unknown> }>(`SELECT c."runId",c.chunk FROM unnest($1::uuid[]) AS r(id)
      CROSS JOIN LATERAL (SELECT "runId",chunk,seq FROM run_chunks WHERE "runId"=r.id ORDER BY seq DESC LIMIT 400) c
      ORDER BY c."runId", c.seq`, [runIds]),
  ])
  const summaries = new Map(reports.map(row => [row.id, row.summary]))
  const attempts = chain.attempts.map(attempt => ({
    runId: attempt.runId, attempt: attempt.attempt, status: attempt.status, summary: summaries.get(attempt.runId) ?? null,
    agentText: agentTextFromChunks(chunks.filter(row => row.runId === attempt.runId).map(row => row.chunk)),
    messages: messages.filter(row => row.runId === attempt.runId).reverse().map(row => ({
      id: row.id, origin: row.collaborationNote ? 'collaborator' : row.origin,
      text: row.collaborationNote ? collaborationText(row.text) : row.text, createdAt: row.createdAt.toISOString(),
    })),
  }))
  const mask = await secretMaskerFor({ workspaceId, ownerId })
  return maskDeep({ ...threadReference(chain), rootRunId: chain.rootRunId, latestRunId: chain.latestRunId, attempts, ...(canComment === undefined ? {} : { canComment }) }, mask)
}

/** The note flag is host-written, so normal messages that resemble envelopes remain literal. */
function collaborationText(raw: string): string {
  const packet = JSON.parse(raw) as { untrustedData?: { body?: unknown } }
  return typeof packet.untrustedData?.body === 'string' ? packet.untrustedData.body : ''
}

function threadReference(chain: ThreadTarget['chain']) {
  return chain.threadId === chain.rootRunId ? {} : { threadId: chain.threadId }
}

/**
 * The thread's retained checkpoint patch: the changes its runs left in the
 * working tree. Refused, not partially shown, when the owner's Secret masker
 * would change any byte (the same rule as the live diff route).
 */
export async function readRunDiff(principal: InteropPrincipal, runId: string): Promise<{ threadId?: string; rootRunId: string; patch: string; truncated: boolean }> {
  const { ownerId, workspaceId, chain } = await authorizedThread(principal, runId, 'canReadContent', true)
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

/** A named reader may leave a note only with commenter access. Its write and
 * receipt share the existing resource revocation lease and never wake a worker. */
async function sendNamedThreadNote(principal: Extract<InteropPrincipal, { kind: 'account' }>, target: ThreadTarget, input: { text: string; key: string }) {
  if (splitChatFiles(input.text).files.length) throw new InteropError('interop_invalid_request')
  const reader = principalReader(principal)!
  const { chain, workspaceId, ownerId } = target
  if (!await activeWorkspaceShareIssuer(ownerId, workspaceId)) throw new InteropError('interop_not_found')
  try {
    return await withResourceAccess(reader, { kind: 'thread', id: chain.rootRunId, workspaceId }, 'canComment', async (_policy, tx) => {
      if (!await namedThreadAccess(tx, namedScope(target, principal.userId), 'canComment')) throw new InteropError('interop_not_found')
      const digest = sendDigest(input.text, undefined)
      const result = { runId: chain.latestRunId, continued: false }
      const { rows: [run] } = await tx.execute(sql`SELECT 1 FROM agent_runs WHERE id=${result.runId}::uuid
        AND "workspaceId"=${workspaceId}::uuid AND "userId"=${ownerId} AND "deletedAt" IS NULL FOR SHARE`)
      if (!run) throw new InteropError('interop_not_found')
      const receipt = sql`"rootRunId"=${chain.rootRunId}::uuid AND "senderKind"='account' AND "senderId"=${principal.userId} AND key=${input.key}`
      const { rowCount } = await tx.execute(sql`INSERT INTO interop_thread_sends ("rootRunId","senderKind","senderId",key,"requestDigest",result)
        VALUES (${chain.rootRunId}::uuid,'account',${principal.userId},${input.key},${digest},${JSON.stringify(result)}::jsonb) ON CONFLICT DO NOTHING`)
      if (!rowCount) {
        const { rows: [prior] } = await tx.execute<{ requestDigest: string; result: unknown }>(sql`SELECT "requestDigest",result FROM interop_thread_sends WHERE ${receipt}`)
        if (prior && prior.requestDigest !== digest) throw new InteropError('interop_invalid_request')
        const replay = sendResult.safeParse(prior?.result)
        if (!replay.success) throw new InteropError('interop_send_unavailable', { detail: 'delivery_uncertain' })
        return { ...threadReference(chain), ...replay.data }
      }
      const id = randomUUID()
      const text = personalMessagePacket({ messageId: id, senderId: principal.userId, origin: 'peer_agent',
        taskId: null, runId: result.runId, deliveryState: 'delivered', sourceSessionId: null, replyToSessionId: null,
        sentAt: null, receivedAt: null, pendingCount: null }, input.text)
      await tx.insert(runMessages).values({ id, runId: result.runId, userId: ownerId, text, origin: 'peer', collaborationNote: true, deliveredAt: new Date() })
      await runChanged(tx, result.runId)
      return { ...threadReference(chain), ...result }
    })
  } catch (error) {
    if (error instanceof ActionFailureError && ['issueNotFound', 'workspaceAccessDenied'].includes(error.code))
      throw new InteropError('interop_not_found', { cause: error })
    throw error
  }
}

/**
 * Queue peer text to an active Thread owned by the sender. Native steer is an
 * explicit control; an informational send never resumes a finished Thread.
 * The receipt makes delivery idempotent per sender and Thread.
 */
export async function sendToThread(principal: InteropPrincipal, input: { runId: string; text: string; key: string; delivery?: 'queue' | 'steer' }, { notesOnly = false } = {}): Promise<{ threadId?: string; runId: string; continued: boolean }> {
  const parsed = z.object({ runId: z.uuid(), text: z.string().trim().min(1).max(10_000), key: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
    delivery: z.enum(['queue', 'steer']).optional() }).safeParse(input)
  if (!parsed.success) throw new InteropError('interop_invalid_request', { cause: parsed.error })
  const target = await threadTarget(principal, parsed.data.runId)
  const { ownerId, chain } = target
  if (principalOwner(principal) !== ownerId) {
    if (principal.kind !== 'account' || parsed.data.delivery === 'steer') throw new InteropError('interop_not_found')
    return sendNamedThreadNote(principal, target, parsed.data)
  }
  if (notesOnly) throw new InteropError('interop_not_found')
  await requireInterop(principal, { kind: 'thread', id: chain.rootRunId }, parsed.data.delivery === 'steer' ? 'canSteer' : 'canReadContent')
  const sender = principalSender(principal)
  const text = sender.kind === 'account' && sender.id === ownerId ? parsed.data.text : `[From ${sender.kind} ${sender.id}]\n${parsed.data.text}`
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
  const { sendPeerThreadMessage } = await import('@/lib/thread-continue')
  let result: { runId: string; continued: boolean }
  try {
    result = await sendPeerThreadMessage(ownerId, chain.latestRunId, text, parsed.data.delivery === 'steer' ? 'steer' : undefined)
  } catch (error) {
    if (error instanceof ActionFailureError) {
      // A refusal delivered nothing: release the key so a later retry may try again.
      await pool.query(`DELETE FROM interop_thread_sends WHERE "rootRunId"=$1 AND "senderKind"=$2 AND "senderId"=$3 AND key=$4 AND result IS NULL`, receipt)
      const detail = SEND_FAILURES[error.code]
      if (detail) throw new InteropError('interop_send_unavailable', { detail, cause: error })
      if (error.code === 'runNotFound' || error.code === 'workspaceAccessDenied')
        throw new InteropError('interop_not_found', { cause: error })
      if (error.code === 'messageRequired' || error.code === 'validationGeneric') throw new InteropError('interop_invalid_request', { cause: error })
    }
    throw error
  }
  await pool.query(`UPDATE interop_thread_sends SET result=$5 WHERE "rootRunId"=$1 AND "senderKind"=$2 AND "senderId"=$3 AND key=$4`, [...receipt, JSON.stringify(result)])
  return { ...threadReference(chain), ...result }
}
