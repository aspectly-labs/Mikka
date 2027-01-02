import 'server-only'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns } from './db/schema'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool } from '@/lib/db'
import { schedules } from '@/lib/schedules/runtime'
import { factoryEventId } from './factory/event-id'
import { threadParentVisible } from './tenant-data/thread-bindings'
import { hashToken, SHARE_PREFIX, threadSource, withThreadSource } from './thread-lifecycle-owner'
import { rootMembersSql } from './threads/history-sql'
import {
  readThreadScope,
  readThreadTranscript,
  type AuthorizedThreadScope,
  type ThreadTimelineAnchor,
  type ThreadTimelineEntry,
  type ThreadTranscriptSnapshot,
} from './threads/thread-context'
import type { RequestWorkspaceUser } from '@/lib/request-workspace'
import { ActionFailureError } from './action-error'

// #2936: relation edges, shares and organization metadata use execution roots.
// Resolve persisted Thread links before using those storage keys.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type ApiUser = RequestWorkspaceUser
type Run = Record<string, any>

function isRunId(value: unknown): value is string { return typeof value === 'string' && UUID.test(value) }

/** Every run id of the thread rooted at $1 (the root plus all continuations). */
const CHAIN_SQL = `WITH chain AS (${rootMembersSql} WHERE root.id=$1)`

function findQuotedEntry(
  entries: readonly ThreadTimelineEntry[],
  sourceRunId: string,
): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry.source === 'worker_message' && entry.role === 'user' && entry.text.trim().length > 0) return entry.text
  }
  const prompt = entries.find(entry => entry.source === 'worker_prompt' && entry.runId === sourceRunId)
  return prompt ? prompt.text : null
}

async function selectSideQuestionQuote(
  client: PoolClient,
  scope: AuthorizedThreadScope,
  sourceRunId: string,
  messageId: string | null,
): Promise<string | null> {
  const actor = { ownerId: scope.ownerId, workspaceId: scope.workspaceId }
  if (messageId) {
    const anchor: ThreadTimelineAnchor = { kind: 'worker_message', messageId }
    const transcript: ThreadTranscriptSnapshot | null = await readThreadTranscript(client, actor, scope.threadId, {
      anchor,
      maxEntries: 1,
      maxChars: 64_000,
    })
    const selected = transcript?.entries.find(entry => entry.source === 'worker_message' && entry.messageId === messageId)
    return selected ? selected.text : null
  }
  const transcript = await readThreadTranscript(client, actor, scope.threadId, { maxEntries: 100, maxChars: 64_000 })
  if (!transcript) return null
  const found = findQuotedEntry(transcript.entries, sourceRunId)
  if (found !== null) return found
  const anchored = await readThreadTranscript(client, actor, scope.threadId, {
    anchor: { kind: 'worker_run', runId: sourceRunId },
    maxEntries: 100,
    maxChars: 64_000,
  })
  return anchored?.entries.find(entry => entry.source === 'worker_prompt' && entry.runId === sourceRunId)?.text ?? ''
}

/** A side question starts a private Foreman turn. Only the reference comes from the source thread. */
export async function askSideQuestion(user: ApiUser, runId: string, input: {
  question: string; messageId?: string | null; idempotencyKey?: string
}) {
  const source = await withThreadSource(user, runId, async (client, locked) => {
    const { threadId, workspaceId, source } = locked
    const actor = { ownerId: user.id, workspaceId }
    const scope = await readThreadScope(client, actor, threadId)
    if (!scope || scope.botId !== source.botId) throw new ActionFailureError('botEnvironmentUnavailable')
    const messageId = input.messageId?.toLowerCase() ?? null
    const quote = await selectSideQuestionQuote(client, scope, source.id, messageId)
    if (quote === null) return null
    return {
      owner: actor,
      input: { expectedOwnerId: user.id, expectedWorkspaceId: workspaceId, botId: scope.botId,
        environmentId: scope.environmentId, message: input.question,
        requestId: input.idempotencyKey ? factoryEventId('side-question', JSON.stringify([user.id, workspaceId, input.idempotencyKey])) : randomUUID() },
      reference: { threadId, sourceRunId: source.id, messageId, quote },
    }
  }, 'question')
  if (!source) return null
  const { startFactoryThread } = await import('./threads/foreman-intake')
  const { threadId, duplicate } = await startFactoryThread(source.owner, source.input, { reference: source.reference })
  return { threadId, duplicate }
}

/** The direct children of a thread (forks, side threads, subagents). */
export async function listThreadChildren(user: ApiUser, runId: string): Promise<Run[] | null> {
  const thread = await threadSource(user, runId)
  if (!thread?.source.workspaceId) return null
  const { root } = thread
  const { rows } = await drizzle(pool).execute<Run>(sql`
    SELECT c.id, c."threadRelation", c.kind, latest.status, latest.outcome,
           coalesce(latest.title, c.title) AS title, c."sourceMessageId", c."createdAt", latest."finishedAt"
    FROM ${agentRuns} c
    CROSS JOIN LATERAL (
      SELECT r.status, r.outcome, r.title, r."finishedAt"
      FROM ${agentRuns} r
      WHERE r.id = c.id
         OR (c.thread_id IS NOT NULL AND r.thread_id = c.thread_id
             AND r."userId" = c."userId"
             AND r."workspaceId" IS NOT DISTINCT FROM c."workspaceId"
             AND r."issueId" IS NOT DISTINCT FROM c."issueId"
             AND r."deletedAt" IS NULL AND r.kind <> 'group_chat')
      ORDER BY (r.id = c.id), r."createdAt" DESC, r.id DESC LIMIT 1
    ) latest
    WHERE c."parentRunId" = ${root} AND c."userId" = ${user.id} AND c."deletedAt" IS NULL
      AND c."workspaceId"=${thread.source.workspaceId} AND ${threadParentVisible(user.id, thread.source.workspaceId, sql`c."issueId"`)}
    ORDER BY c."createdAt", c.id`)
  return rows
}

/** Anyone holding a live token reads a small transcript projection — nothing to reply to. */
export async function sharedThread(token: string): Promise<Run | null> {
  if (typeof token !== 'string' || !token.startsWith(SHARE_PREFIX)) return null
  const { rows: [run] } = await pool.query(
    `SELECT r.id,r.title,r.status,r.outcome,r."lastReply",r."lastReplyAt",r."createdAt",r."updatedAt" FROM run_thread_shares s
     JOIN agent_runs r ON r.id=s."runId" WHERE s."tokenHash"=$1 AND s."revokedAt" IS NULL AND r."deletedAt" IS NULL`, [hashToken(token)])
  if (!run) return null
  const { rows: messages } = await pool.query(
    `${CHAIN_SQL} SELECT id,text,origin,"createdAt" FROM run_messages WHERE "runId" IN (SELECT id FROM chain) AND length(trim(text)) > 0 ORDER BY "createdAt" LIMIT 200`, [run.id])
  return { ...run, messages }
}

/** Bind a Slack thread (slack_thread_bots row) to this thread so its replies route here. */
export async function bindSlackThread(user: ApiUser, runId: string, input: { linkId: string, channelId: string, threadTs: string }): Promise<boolean | null> {
  if (!isRunId(input.linkId) || !input.channelId || !input.threadTs) return null
  return withThreadSource(user, runId, async (client, { root }) => {
    const { rowCount } = await client.query(`UPDATE slack_thread_bots SET "boundRunId"=$4
      WHERE "linkId"=$1 AND "channelId"=$2 AND "threadTs"=$3 AND "ownerId"=$5`,
    [input.linkId, input.channelId, input.threadTs, root, user.id])
    return Boolean(rowCount)
  })
}

/** The request key belongs to this root. A replay must never replace a later source choice. */
export function threadToAutomation(user: ApiUser, runId: string, definition: Record<string, unknown>, idempotencyKey?: string | null) {
  return withThreadSource(user, runId, async (client, { root, source, workspaceId }) => {
    const key = idempotencyKey?.trim()
    const requestId = key ? factoryEventId('thread-automation', `${user.id}:${root}:${key}`) : randomUUID()
    const result = await schedules().command({ ownerId: user.id, workspaceId, botId: source.botId, direct: true },
      { action: 'create', requestId, definition }, client)
    if (!('schedule' in result) || !result.schedule) return 'forbidden' as const
    if (!('replayed' in result && result.replayed)) {
      await client.query('UPDATE user_schedules SET source_run_id=$1 WHERE id=$2 AND source_run_id IS NULL', [root, result.schedule.id])
    }
    return result
  })
}
