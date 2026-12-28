import 'server-only'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, runChunks, runMessages } from './db/schema'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { pool } from '@/lib/db'
import { schedules } from '@/lib/schedules/runtime'
import { factoryEventId } from './factory/event-id'
import { threadParentVisible } from './tenant-data/thread-bindings'
import { hashToken, SHARE_PREFIX, threadSource, withThreadSource } from './thread-lifecycle-owner'
import { rootMembersSql } from './threads/history-sql'
import type { RequestWorkspaceUser } from '@/lib/request-workspace'
import { ComputerError } from './computer/store'
import type { FactoryOutcome } from './factory/contract'
import { buildFactoryExecutionEnvelope, readAgentDefinitionFactoryOutcome, type FactoryExecutionEnvelope } from './factory/execution-envelope'
import {
  admitLocalChildThread,
  buildSpawnDispatchFingerprint,
  buildSpawnPrompt,
  hasSourceRepository,
  isMovedE2BThread,
  queueCloudThreadRun,
  sealSpawnAgentDefinition,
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

async function transcriptExcerpt(sourceRootId: string, limit = 20, cutoff?: string | null): Promise<string> {
  const { rows } = await pool.query(
    `${CHAIN_SQL} SELECT text FROM run_messages WHERE "runId" IN (SELECT id FROM chain) AND length(trim(text)) > 0 AND ($3::timestamptz IS NULL OR "createdAt" <= $3) ORDER BY "createdAt" DESC LIMIT $2`,
    [sourceRootId, limit, cutoff ?? null])
  return rows.reverse().map(row => String(row.text)).join('\n')
}

async function cloudThreadBinding(database: Pick<Pool | PoolClient, 'query'>, ownerId: string, source: Run, lock = false) {
  if (!source.workspaceId || !source.issueId || !source.deviceId || source.agentDefinition?.executor === 'eve_factory') return null
  const { rows: [binding] } = await database.query<{ botId: string; remoteUrl: string }>(`SELECT b."botId", repo."remoteUrl"
    FROM computer_run_bindings b JOIN agent_runs r ON r.id=b."runId" AND r."userId"=b."ownerId" AND r."workspaceId"=b."workspaceId"
    JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=r."deviceId"
    JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId" AND d.kind='cloud'
    WHERE b."runId"=$1 AND b."ownerId"=$2 AND b."workspaceId"=$3 AND r."issueId"=$4
      AND r."deletedAt" IS NULL AND repo."remoteUrl" IS NOT NULL${lock ? ' FOR SHARE OF b,r,repo,d' : ''}`, [source.id, ownerId, source.workspaceId, source.issueId])
  return binding ?? null
}

/** Resolve an existing dispatchKey row: replay live match, throw on mismatch, or clear soft-deleted tombstone. */
async function resolveDispatchKeyCollision(
  client: PoolClient,
  ownerId: string,
  dispatchKey: string,
  dispatchFingerprint: string | null,
): Promise<{ status: 'none' | 'cleared' } | { status: 'replayed'; run: Run }> {
  const { rows: [existing] } = await client.query(
    'SELECT * FROM agent_runs WHERE "userId"=$1 AND "dispatchKey"=$2 LIMIT 1 FOR UPDATE',
    [ownerId, dispatchKey])
  if (!existing) return { status: 'none' }
  if (!existing.deletedAt) {
    if (existing.dispatchFingerprint !== dispatchFingerprint) throw new ThreadSpawnConflictError()
    return { status: 'replayed', run: existing }
  }
  await client.query(
    `UPDATE agent_runs SET "dispatchKey"=NULL,"dispatchFingerprint"=NULL
     WHERE id=$1 AND "userId"=$2 AND "dispatchKey"=$3 AND "deletedAt" IS NOT NULL`,
    [existing.id, ownerId, dispatchKey])
  return { status: 'cleared' }
}

async function queueCloudThreadChild(client: PoolClient, ownerId: string, source: Run, input: {
  root: string; prompt: string; relation: Exclude<ThreadRelation, 'subagent'>; fromMessageId?: string | null
  dispatchKey: string | null; dispatchFingerprint: string | null; readOnly?: boolean
  allowGitHubWrite?: boolean; factoryExecution?: FactoryExecutionEnvelope
}): Promise<{ run: Run; replayed: boolean }> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${source.workspaceId}`])
  const binding = await cloudThreadBinding(client, ownerId, source, true)
  if (!binding) throw new ComputerError(409, 'Cloud thread authority unavailable')
  if (input.dispatchKey) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`cloud-thread-child:${ownerId}:${input.dispatchKey}`])
    const collision = await resolveDispatchKeyCollision(client, ownerId, input.dispatchKey, input.dispatchFingerprint)
    if (collision.status === 'replayed') return { run: collision.run, replayed: true }
  }
  const runId = await queueCloudThreadRun(client, ownerId, source, binding, input)
  const { rows: [run] } = await client.query(`UPDATE agent_runs SET kind=$2,"parentRunId"=$3,"threadRelation"=$4,"sourceMessageId"=$5,
    "dispatchKey"=$6,"dispatchFingerprint"=$7 WHERE id=$1 RETURNING *`,
  [runId, source.kind, input.root, input.relation, input.fromMessageId ?? null, input.dispatchKey, input.dispatchFingerprint])
  if (!run) throw new ComputerError(409, 'Cloud thread admission unavailable')
  return { run, replayed: false }
}

async function insertLocalSpawnChild(client: PoolClient, args: {
  userId: string; source: Run; root: string; prompt: string; relation: Exclude<ThreadRelation, 'subagent'>
  fromMessageId?: string | null; dispatchKey: string | null; dispatchFingerprint: string | null
  factoryExecution: FactoryExecutionEnvelope
}): Promise<{ run?: Run; replayed: boolean }> {
  const { userId, dispatchKey, dispatchFingerprint } = args
  if (dispatchKey) {
    const collision = await resolveDispatchKeyCollision(client, userId, dispatchKey, dispatchFingerprint)
    if (collision.status === 'replayed') return { run: collision.run, replayed: true }
  }
  const admission = await admitLocalChildThread(client, userId, args.root, args.source)
  if (!admission) return { replayed: false }
  const definition = sealSpawnAgentDefinition(admission.parent, false, args.factoryExecution)
  const insert = sql`INSERT INTO ${agentRuns} (id,thread_id,"userId","issueId","agentId","deviceId","deviceRepoId","workspaceId","botId",
      "agentDefinition",kind,"baseBranch","machineAuthority",source,status,prompt,"parentRunId","threadRelation","sourceMessageId",
      "startedAt","leaseExpiresAt",origin,"dispatchKey","dispatchFingerprint")
    SELECT ${randomUUID()},${admission.threadId},"userId","issueId","agentId","deviceId","deviceRepoId","workspaceId","botId",
      ${JSON.stringify(definition)}::jsonb,kind,"baseBranch","machineAuthority",source,'queued',${args.prompt},id,${args.relation},
      ${args.fromMessageId ?? null},now(),now()+interval '60 seconds','web',${dispatchKey},${dispatchFingerprint}
    FROM ${agentRuns} WHERE id=${args.root} AND "userId"=${userId}
    ON CONFLICT ("userId", "dispatchKey") WHERE "dispatchKey" IS NOT NULL DO NOTHING RETURNING *`
  // A competing writer can still win the key or leave a soft-deleted tombstone.
  for (let attempt = 0; attempt < 2; attempt++) {
    const { rows: [inserted] } = await drizzle(client).execute<Run>(insert)
    if (inserted) return { run: inserted, replayed: false }
    if (!dispatchKey) break
    const collision = await resolveDispatchKeyCollision(client, userId, dispatchKey, dispatchFingerprint)
    if (collision.status === 'none') break
    if (collision.status === 'replayed') return { run: collision.run, replayed: true }
  }
  return { replayed: false }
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
  const thread = await threadSource(user, runId)
  if (!thread) return null
  const { source, root } = thread
  const relation = input.relation
  const normalizedKey = input.idempotencyKey?.trim() || null
  const dispatchKey = normalizedKey ? `thread_spawn:${relation}:${normalizedKey}` : null
  const trimmedQuestion = input.question?.trim() || null
  const sourceReadOnly = Boolean(source.agentDefinition?.readOnly)
  const hasRepository = await hasSourceRepository(source.deviceRepoId, user.id)
  const factoryExecution = relation === 'side'
    ? buildFactoryExecutionEnvelope({ entrypoint: 'side_thread', requestedOutcome: input.outcome, hasQuestion: Boolean(trimmedQuestion), readOnly: sourceReadOnly, hasRepository })
    : buildFactoryExecutionEnvelope({ entrypoint: 'fork', requestedOutcome: input.outcome, parentOutcome: readAgentDefinitionFactoryOutcome(source.agentDefinition), readOnly: sourceReadOnly, hasRepository })
  const dispatchFingerprint = dispatchKey
    ? buildSpawnDispatchFingerprint({ root, sourceRunId: source.id, relation, mode: input.mode, fromMessageId: input.fromMessageId, outcome: factoryExecution.outcome, trimmedQuestion })
    : null
  let cutoff: string | null = null
  if (input.fromMessageId) {
    const { rows: [message] } = await pool.query(`${CHAIN_SQL} SELECT id,"createdAt"::text AS at FROM run_messages WHERE id=$2 AND "runId" IN (SELECT id FROM chain)`, [root, input.fromMessageId])
    if (!message) return null
    cutoff = message.at
  }
  const prompt = await buildSpawnPrompt(source, relation, input, limit => transcriptExcerpt(root, limit, cutoff))
  const cloudChild = Boolean(await cloudThreadBinding(pool, user.id, source))
  if (!cloudChild && (source.agentDefinition?.taskCompute || source.agentDefinition?.taskMachine) &&
      !('executor' in source.agentDefinition && source.agentDefinition.executor === 'eve_factory') && !isMovedE2BThread(source)) {
    throw new ComputerError(409, 'Cloud thread authority unavailable')
  }
  const write = () => withThreadSource(user, runId, async (client, locked) => {
    if (locked.root !== root || locked.source.id !== source.id || locked.issueId !== source.issueId) return null
    const child = { root, prompt, relation, fromMessageId: input.fromMessageId, dispatchKey, dispatchFingerprint, factoryExecution }
    await client.query('SAVEPOINT spawn')
    const { run, replayed } = cloudChild
      ? await queueCloudThreadChild(client, user.id, source, { ...child, readOnly: factoryExecution.readOnly, allowGitHubWrite: factoryExecution.githubWriteAllowed })
      : await insertLocalSpawnChild(client, { ...child, userId: user.id, source })
    if (!run || replayed) {
      // A competing writer can win the key after local Thread admission.
      await client.query('ROLLBACK TO SAVEPOINT spawn')
      return run ? { run, replayed } : null
    }
    if (cloudChild) {
      run.agentDefinition = sealSpawnAgentDefinition(run, true, factoryExecution)
      await client.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [run.id, JSON.stringify(run.agentDefinition)])
    }
    if (relation === 'fork' && input.mode !== 'summary') await copyForkTranscript(client, locked.runIds, run.id, cutoff)
    return { run, replayed }
  })
  const result = cloudChild
    ? await (await import('./project-resources/store')).withProjectResourceLease(user, String(source.workspaceId), write)
    : await write()
  if (!result) return null
  return wakeSpawnedChild(user.id, result.run, result.replayed, cloudChild)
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
