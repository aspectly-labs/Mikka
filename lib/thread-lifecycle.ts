import 'server-only'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, agents, coordinatorEvents, deviceRepos, devices, factoryAttempts, factoryTasks, runChunks, runMessages } from './db/schema'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool, withDatabaseClient } from '@/lib/db'
import { schedules } from '@/lib/schedules/runtime'
import { factoryEventId } from './factory/event-id'
import { threadParentVisible } from './tenant-data/thread-bindings'
import { hashToken, SHARE_PREFIX, threadSource, withThreadSource } from './thread-lifecycle-owner'
import { rootMembersSql } from './threads/history-sql'
import type { RequestWorkspaceUser } from '@/lib/request-workspace'
import { ComputerError } from './computer/store'
import type { FactoryOutcome } from './factory/contract'
import { buildFactoryExecutionEnvelope, readAgentDefinitionFactoryOutcome } from './factory/execution-envelope'
import {
  buildSpawnDispatchFingerprint,
  buildSpawnPrompt,
  queueThreadSibling,
  wakeSpawnedChild,
} from './thread-lifecycle-helpers'

// #2936: relation edges, shares and organization metadata use execution roots.
// Resolve persisted Thread links before using those storage keys.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SPAWN_MESSAGE_COPY_LIMIT = 500
const SPAWN_CHUNK_COPY_LIMIT = 5_000

export class ThreadSpawnConflictError extends Error {
  readonly code = 'idempotencyKeyConflict'
  constructor() { super('idempotencyKeyConflict'); this.name = 'ThreadSpawnConflictError' }
}

type ApiUser = RequestWorkspaceUser
type Run = Record<string, any>
export type ThreadRelation = 'fork' | 'side' | 'subagent'

function isRunId(value: unknown): value is string { return typeof value === 'string' && UUID.test(value) }

/** Every run id of the thread rooted at $1 (the root plus all continuations). */
const CHAIN_SQL = `WITH chain AS (${rootMembersSql} WHERE root.id=$1)`

async function transcriptExcerpt(client: PoolClient, runIds: string[], limit: number, cutoff: string | null) {
  const { rows } = await drizzle(client).execute<{ text: string }>(sql`
    SELECT text FROM ${runMessages} WHERE "runId"=ANY(${sql.param(runIds)}::uuid[]) AND length(trim(text)) > 0
      AND (${cutoff}::timestamptz IS NULL OR "createdAt" <= ${cutoff}::timestamptz) ORDER BY "createdAt" DESC LIMIT ${limit}`)
  return rows.reverse().map(row => row.text).join('\n')
}

/** The selected attempt owns the prompt and frozen model. Only the latest
 * attempt owns the current device, repository, Agent and cloud binding. */
async function spawnSource(client: PoolClient, ownerId: string, selected: string, latest: string) {
  const { rows: [source] } = await drizzle(client).execute<Run>(sql`SELECT s.id,s."userId",s."workspaceId",s."issueId",s."botId",
    s.prompt,s.title,s.kind,s.source,s."baseBranch",s."agentDefinition",
    p."deviceId",p."deviceRepoId",p."machineAuthority",
    EXISTS (SELECT 1 FROM ${factoryAttempts} a JOIN ${factoryTasks} t ON t.id=a."taskId"
      JOIN ${coordinatorEvents} e ON e.id=t."sourceEventId" AND e."userId"=t."userId" AND e."botId" IS NOT DISTINCT FROM t."botId"
      WHERE a."runId"=p.id AND t."userId"=p."userId" AND t."workspaceId"=p."workspaceId" AND t."issueId"=p."issueId"
        AND e.kind='user_message' AND e."deliveredAt" IS NOT NULL
        AND e.payload->'taskDestination' @> jsonb_build_object('kind','device','deviceId',p."deviceId")) AS "devicePinned",
    (SELECT a.id FROM ${agents} a JOIN ${agents} sa ON sa.id=s."agentId" AND sa."userId"=s."userId"
      WHERE a.id=p."agentId" AND a."userId"=p."userId"
        AND a.harness=coalesce(s."agentDefinition"->>'harness',sa.harness) FOR SHARE) AS "localAgentId",
    (SELECT d.kind FROM ${devices} d WHERE d.id=p."deviceId" AND d."ownerId"=p."userId" FOR SHARE) AS "deviceKind",
    (SELECT repo."remoteUrl" FROM ${deviceRepos} repo WHERE repo.id=p."deviceRepoId"
      AND repo."userId"=p."userId" AND repo."deviceId"=p."deviceId" FOR SHARE) AS "remoteUrl",
    (SELECT b."botId" FROM computer_run_bindings b WHERE b."runId"=p.id AND b."ownerId"=p."userId"
      AND b."workspaceId"=p."workspaceId" AND (p."botId" IS NULL OR p."botId"=b."botId") FOR SHARE) AS "boundBotId"
    FROM ${agentRuns} s JOIN ${agentRuns} p ON p.id=${latest} AND p."userId"=s."userId"
    WHERE s.id=${selected} AND s."userId"=${ownerId}`)
  return source
}

/** The dispatch key lock covers lookup, tombstone release and both admission paths. */
async function replaySpawn(client: PoolClient, ownerId: string, dispatchKey: string, dispatchFingerprint: string | null) {
  const { rows: [existing] } = await drizzle(client).execute<Run>(sql`SELECT * FROM ${agentRuns}
    WHERE "userId"=${ownerId} AND "dispatchKey"=${dispatchKey} FOR UPDATE`)
  if (!existing) return null
  if (!existing.deletedAt) {
    if (existing.dispatchFingerprint !== dispatchFingerprint) throw new ThreadSpawnConflictError()
    return existing
  }
  await client.query(
    `UPDATE agent_runs SET "dispatchKey"=NULL,"dispatchFingerprint"=NULL
     WHERE id=$1 AND "userId"=$2 AND "dispatchKey"=$3 AND "deletedAt" IS NOT NULL`,
    [existing.id, ownerId, dispatchKey])
  return null
}

async function copyForkTranscript(client: PoolClient, runIds: string[], childRunId: string, cutoff: string | null) {
  const tx = drizzle(client)
  const selected = sql`"runId"=ANY(${sql.param(runIds)}::uuid[])
    AND (${cutoff}::timestamptz IS NULL OR "createdAt"<=${cutoff}::timestamptz)`
  await tx.execute(sql`WITH picked AS (
      SELECT "userId",text,origin,"mailboxWakeDepth","deliveredAt","createdAt" FROM ${runMessages}
      WHERE ${selected} AND length(trim(text))>0 ORDER BY "createdAt" DESC LIMIT ${SPAWN_MESSAGE_COPY_LIMIT}
    )
    INSERT INTO ${runMessages}(id,"runId","userId",text,origin,"mailboxWakeDepth","deliveredAt","createdAt")
    SELECT gen_random_uuid(),${childRunId},"userId",text,origin,"mailboxWakeDepth","deliveredAt","createdAt"
    FROM picked ORDER BY "createdAt"`)
  await tx.execute(sql`WITH picked AS (
      SELECT seq,chunk,"createdAt" FROM ${runChunks} WHERE ${selected}
      ORDER BY "createdAt" DESC,seq DESC LIMIT ${SPAWN_CHUNK_COPY_LIMIT}
    )
    INSERT INTO ${runChunks}(id,"runId",seq,chunk,"createdAt")
    SELECT gen_random_uuid(),${childRunId},-ROW_NUMBER() OVER (ORDER BY "createdAt" DESC,seq DESC),chunk,"createdAt"
    FROM picked ORDER BY "createdAt",seq`)
}

/** Spawn a child thread off a run (`fork` or `side`). */
export async function spawnThread(user: ApiUser, runId: string, input: {
  relation: Exclude<ThreadRelation, 'subagent'>, mode?: 'full' | 'summary', fromMessageId?: string | null, idempotencyKey?: string | null, question?: string | null, outcome?: FactoryOutcome,
}): Promise<Run | null> {
  const relation = input.relation
  const normalizedKey = input.idempotencyKey?.trim() || null
  const dispatchKey = normalizedKey ? `thread_spawn:${relation}:${normalizedKey}` : null
  const trimmedQuestion = input.question?.trim() || null
  const result = await withThreadSource(user, runId, async (client, locked) => {
    const { root, runIds } = locked
    const source = await spawnSource(client, user.id, locked.source.id, locked.latest)
    if (!source) return null
    let cutoff: string | null = null
    let selection: string | undefined
    if (input.fromMessageId) {
      const { rows: [message] } = await drizzle(client).execute<{ at: string; text: string }>(sql`SELECT "createdAt"::text AS at, text
        FROM ${runMessages} WHERE id=${input.fromMessageId} AND "runId"=ANY(${sql.param(runIds)}::uuid[])`)
      if (!message) return null
      cutoff = message.at
      selection = message.text
    }
    if (trimmedQuestion) {
      const { rows: [thread] } = await client.query(`SELECT bot_id,environment_id FROM threads
        WHERE id=$1 AND owner_id=$2 AND workspace_id=$3 AND bot_id=$4 AND archived_at IS NULL`,
      [locked.threadId, user.id, locked.workspaceId, source.botId])
      if (!thread?.bot_id) throw new ComputerError(409, 'Select a Bot to start a conversation')
      // A selected message is the exact quote, even when later messages have
      // the same timestamp. An unanchored question uses recent context only.
      const raw = selection ?? ((await transcriptExcerpt(client, runIds, 5, null)) || source.prompt)
      const { maskFactoryNote } = await import('./factory/note-mask')
      const { runSecretMasker } = await import('./secrets/runtime')
      const quote = maskFactoryNote(raw, await withDatabaseClient(client, () => runSecretMasker(source.id)))
      const reference = { threadId: locked.threadId, quote: selection == null ? quote.slice(-6000) : quote.slice(0,6000) }
      return { route: 'conversation' as const, reference, owner: { ownerId: user.id, workspaceId: locked.workspaceId },
        input: { expectedOwnerId: user.id, expectedWorkspaceId: locked.workspaceId, botId: thread.bot_id,
          environmentId: thread.environment_id, message: trimmedQuestion,
          requestId: dispatchKey ? factoryEventId('side-question', JSON.stringify([user.id, locked.threadId, source.id, input.fromMessageId, dispatchKey])) : randomUUID() } }
    }
    const readOnly = Boolean(source.agentDefinition?.readOnly || source.agentDefinition?.factoryExecution?.readOnly)
    const hasRepository = Boolean(source.remoteUrl)
    const factoryExecution = relation === 'side'
      ? buildFactoryExecutionEnvelope({ entrypoint: 'side_thread', readOnly: true, hasQuestion: false, hasRepository })
      : buildFactoryExecutionEnvelope({ entrypoint: 'fork', requestedOutcome: input.outcome, parentOutcome: readAgentDefinitionFactoryOutcome(source.agentDefinition), readOnly, hasRepository })
    const dispatchFingerprint = dispatchKey
      ? buildSpawnDispatchFingerprint({ root, sourceRunId: source.id, relation, mode: input.mode, fromMessageId: input.fromMessageId, outcome: factoryExecution.outcome })
      : null
    if (dispatchKey) {
      const run = await replaySpawn(client, user.id, dispatchKey, dispatchFingerprint)
      if (run) return { run, route: 'replay' as const }
    }
    if (!source.issueId || (relation === 'side' && !input.fromMessageId))
      throw new ComputerError(409, 'Start a new conversation with a specific request')
    const prompt = await buildSpawnPrompt(source, relation, input, limit => transcriptExcerpt(client, runIds, limit, cutoff))
    const child = { root, prompt, relation, fromMessageId: input.fromMessageId, dispatchKey, dispatchFingerprint, factoryExecution }
    const route = source.deviceKind === 'cloud' ? 'cloud' : 'local'
    const run = await withDatabaseClient(client, () => queueThreadSibling(client, source, child))
    if (relation === 'fork' && input.mode !== 'summary') await copyForkTranscript(client, runIds, run.id, cutoff)
    return { run, route } as const
  }, { dispatchKey })
  if (!result) return null
  if (result.route === 'conversation') {
    const { startFactoryThread } = await import('./threads/foreman-intake')
    return startFactoryThread(result.owner, result.input, result.reference)
  }
  return wakeSpawnedChild(user.id, result.run, result.route)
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
