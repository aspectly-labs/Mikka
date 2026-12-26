import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { pool } from '@/lib/db'
import { connectForCommitEffects } from '@/lib/db/commit-effects'
import { readRunChain } from '@/lib/threads/read'
import { readOwnedThread, THREAD_RESTORE_DAYS } from '@/lib/thread-lifecycle-owner'
import { RUN_CHAIN_MAX_DEPTH, selectedChainSql, threadHistorySql } from './threads/history-sql'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { runOutsideToken } from '@/lib/tokens/scope'
import { runListChanged } from '@/lib/live/lists'
import { issueThreadsChanged, runChanged } from '@/lib/live/panels'
import type { RequestWorkspaceUser } from '@/lib/request-workspace'
import { ComputerError } from './computer/store'
import type { FactoryOutcome } from './factory/contract'
import { buildFactoryExecutionEnvelope, readAgentDefinitionFactoryOutcome, type FactoryExecutionEnvelope } from './factory/execution-envelope'
import { moveThreadRoot } from './thread-lifecycle-move'
import {
  admitLocalChildThread,
  bindSlackThreadForRoot,
  buildSpawnDispatchFingerprint,
  buildSpawnPrompt,
  createThreadAutomationForRoot,
  createThreadShareForRoot,
  hashToken,
  hasSourceRepository,
  isMovedE2BThread,
  LOCKED_FACTORY_PREDICATE,
  queueCloudThreadRun,
  retargetThreadTaskChain,
  revokeThreadSharesForRoot,
  sealSpawnAgentDefinition,
  SHARE_PREFIX,
  validatePatchThreadInput,
  wakeSpawnedChild,
} from './thread-lifecycle-helpers'

// #2936: relation edges, shares and organization metadata use execution roots.
// Resolve persisted Thread links before using those storage keys.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const SPAWN_MESSAGE_COPY_LIMIT = 500
export const SPAWN_CHUNK_COPY_LIMIT = 5_000

export class ThreadSpawnConflictError extends Error {
  readonly code = 'idempotencyKeyConflict'
  constructor() { super('idempotencyKeyConflict'); this.name = 'ThreadSpawnConflictError' }
}

type ApiUser = RequestWorkspaceUser
type Run = Record<string, any>
export type ThreadRelation = 'fork' | 'side' | 'subagent'

export function isRunId(value: unknown): value is string { return typeof value === 'string' && UUID.test(value) }

/** The run only its owner may touch, inside their token's pinned workspace and a bound Task — revoked Task access ends lifecycle writes too. */
async function ownedRun(user: ApiUser, runId: string, { includeDeleted = false } = {}): Promise<Run | null> {
  if (!isRunId(runId)) return null
  const select = (id: string) => pool.query(
    `SELECT * FROM agent_runs WHERE id=$1${includeDeleted ? '' : ` AND "deletedAt" IS NULL`}
       AND ("issueId" IS NULL OR EXISTS (SELECT 1 FROM issues i WHERE i.id=agent_runs."issueId" AND i."workspaceId"=agent_runs."workspaceId" AND i."ownershipState"='bound'))`, [id])
  let [run] = (await select(runId)).rows
  const workspaceId = user[tokenWorkspace]
  if (!run && workspaceId) {
    const chain = await readOwnedThread(pool, { ownerId: user.id, workspaceId, runId })
    if (chain?.threadId !== runId.toLowerCase()) return null
    run = (await select(chain.rootRunId)).rows[0]
  }
  if (!run || run.userId !== user.id) return null
  if (await runOutsideToken(user, run.id)) return null
  return run
}

async function rootRunId(user: ApiUser, runId: string): Promise<string | null> {
  const chain = await readRunChain(pool, user.id, runId)
  return chain ? String(chain.rootRunId) : null
}

const RUN_COPY_COLUMNS = `"userId","issueId","agentId","deviceId","deviceRepoId","workspaceId","botId","agentDefinition",kind,"baseBranch","machineAuthority",source`
const RUN_COPY_VALUES = RUN_COPY_COLUMNS.replace('"agentDefinition"', `"agentDefinition" - 'codexGoal'`)

/** Every run id of the thread rooted at $1 (the root plus all continuations). */
const CHAIN_SQL = `WITH chain AS (
  SELECT members.id FROM agent_runs root
  CROSS JOIN LATERAL (${threadHistorySql} SELECT DISTINCT id FROM history) members
  WHERE root.id=$1
)`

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

async function insertLocalSpawnChild(client: PoolClient, userId: string, args: {
  id: string; root: string; prompt: string; relation: Exclude<ThreadRelation, 'subagent'>
  fromMessageId?: string | null; dispatchKey: string | null; dispatchFingerprint: string | null
}): Promise<{ run?: Run; replayed: boolean }> {
  if (!args.dispatchKey) {
    const { rows: [inserted] } = await client.query(
      `INSERT INTO agent_runs (id,${RUN_COPY_COLUMNS},status,prompt,"parentRunId","threadRelation","sourceMessageId","startedAt","leaseExpiresAt",origin)
       SELECT $1,${RUN_COPY_VALUES},'queued',$3,$4,$5,$6,now(),now()+interval '60 seconds','web' FROM agent_runs WHERE id=$2 RETURNING *`,
      [args.id, args.root, args.prompt, args.root, args.relation, args.fromMessageId ?? null])
    return { run: inserted, replayed: false }
  }
  const insertSql = `INSERT INTO agent_runs (id,${RUN_COPY_COLUMNS},status,prompt,"parentRunId","threadRelation","sourceMessageId","startedAt","leaseExpiresAt",origin,"dispatchKey","dispatchFingerprint")
     SELECT $1,${RUN_COPY_VALUES},'queued',$3,$4,$5,$6,now(),now()+interval '60 seconds','web',$7,$8 FROM agent_runs WHERE id=$2
     ON CONFLICT ("userId", "dispatchKey") WHERE "dispatchKey" IS NOT NULL DO NOTHING
     RETURNING *`
  const insertParams = [args.id, args.root, args.prompt, args.root, args.relation, args.fromMessageId ?? null, args.dispatchKey, args.dispatchFingerprint]
  // A soft-deleted child still occupies (userId, dispatchKey). Two attempts clear the tombstone then insert or replay.
  for (let attempt = 0; attempt < 2; attempt++) {
    const { rows: [inserted] } = await client.query(insertSql, insertParams)
    if (inserted) return { run: inserted, replayed: false }
    const collision = await resolveDispatchKeyCollision(client, userId, args.dispatchKey, args.dispatchFingerprint)
    if (collision.status === 'none') break
    if (collision.status === 'replayed') return { run: collision.run, replayed: true }
  }
  return { replayed: false }
}

async function copyForkTranscript(client: PoolClient, root: string, childRunId: string, cutoff: string | null) {
  await client.query(
    `${CHAIN_SQL}, picked AS (
       SELECT "userId",text,origin,"mailboxWakeDepth","deliveredAt","createdAt" FROM run_messages
       WHERE "runId" IN (SELECT id FROM chain)
         AND length(trim(text)) > 0
         AND ($3::timestamptz IS NULL OR "createdAt" <= $3)
       ORDER BY "createdAt" DESC LIMIT $4
     )
     INSERT INTO run_messages(id,"runId","userId",text,origin,"mailboxWakeDepth","deliveredAt","createdAt")
     SELECT gen_random_uuid(),$2,"userId",text,origin,"mailboxWakeDepth","deliveredAt","createdAt"
     FROM picked ORDER BY "createdAt"`,
    [root, childRunId, cutoff, SPAWN_MESSAGE_COPY_LIMIT])
  await client.query(
    `${CHAIN_SQL}, picked AS (
       SELECT seq,chunk,"createdAt" FROM run_chunks
       WHERE "runId" IN (SELECT id FROM chain) AND ($3::timestamptz IS NULL OR "createdAt" <= $3)
       ORDER BY "createdAt" DESC,seq DESC LIMIT $4
     )
     INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt")
     SELECT gen_random_uuid(),$2,-ROW_NUMBER() OVER (ORDER BY "createdAt" DESC,seq DESC),chunk,"createdAt"
     FROM picked ORDER BY "createdAt",seq`,
    [root, childRunId, cutoff, SPAWN_CHUNK_COPY_LIMIT])
}

async function writeSpawnChild(args: {
  userId: string; source: Run; root: string; prompt: string; relation: Exclude<ThreadRelation, 'subagent'>
  mode?: 'full' | 'summary'; fromMessageId?: string | null; cutoff: string | null
  dispatchKey: string | null; dispatchFingerprint: string | null; cloudChild: boolean
  factoryExecution: FactoryExecutionEnvelope
}): Promise<{ run: Run; replayed: boolean } | null> {
  const id = randomUUID()
  let inTx = false
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    inTx = true
    const { run, replayed } = args.cloudChild
      ? await queueCloudThreadChild(client, args.userId, args.source, {
          root: args.root, prompt: args.prompt, relation: args.relation, fromMessageId: args.fromMessageId,
          dispatchKey: args.dispatchKey, dispatchFingerprint: args.dispatchFingerprint,
          readOnly: args.factoryExecution.readOnly, allowGitHubWrite: args.factoryExecution.githubWriteAllowed,
          factoryExecution: args.factoryExecution,
        })
      : await insertLocalSpawnChild(client, args.userId, {
          id, root: args.root, prompt: args.prompt, relation: args.relation,
          fromMessageId: args.fromMessageId, dispatchKey: args.dispatchKey, dispatchFingerprint: args.dispatchFingerprint,
        })
    if (!run) {
      await client.query('ROLLBACK')
      inTx = false
      return null
    }
    if (!replayed && !args.cloudChild && run.workspaceId) {
      await admitLocalChildThread(client, args.userId, run, () => new ThreadSpawnConflictError())
    }
    if (!replayed) {
      await sealSpawnAgentDefinition(client, run, args.cloudChild, args.factoryExecution, async (runId, def) => {
        await client.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [runId, JSON.stringify(def)])
      })
    }
    if (!replayed && args.relation === 'fork' && args.mode !== 'summary') {
      await copyForkTranscript(client, args.root, run.id, args.cutoff)
    }
    await client.query('COMMIT')
    inTx = false
    return { run, replayed }
  } catch (error) {
    // boundary-fallback: preserve primary spawn error if PostgreSQL connection already closed before ROLLBACK
    if (inTx) await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** Spawn a child thread off a run (`fork` or `side`). */
export async function spawnThread(user: ApiUser, runId: string, input: {
  relation: Exclude<ThreadRelation, 'subagent'>, mode?: 'full' | 'summary', fromMessageId?: string | null, idempotencyKey?: string | null, question?: string | null, outcome?: FactoryOutcome,
}): Promise<Run | null> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const root = await rootRunId(user, source.id)
  if (!root) return null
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
      source.agentDefinition?.executor !== 'eve_factory' && !isMovedE2BThread(source)) {
    throw new ComputerError(409, 'Cloud thread authority unavailable')
  }
  const write = () => writeSpawnChild({
    userId: user.id, source, root, prompt, relation, mode: input.mode, fromMessageId: input.fromMessageId,
    cutoff, dispatchKey, dispatchFingerprint, cloudChild, factoryExecution,
  })
  const result = cloudChild
    ? await (await import('./project-resources/store')).withProjectResourceLease(user.id, String(source.workspaceId), write)
    : await write()
  if (!result) return null
  return wakeSpawnedChild(user.id, result.run, result.replayed, cloudChild)
}

/** The direct children of a thread (forks, side threads, subagents). */
export async function listThreadChildren(user: ApiUser, runId: string): Promise<Run[] | null> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const root = await rootRunId(user, source.id)
  if (!root) return null
  const { rows } = await pool.query(
    `SELECT id,"threadRelation",kind,status,outcome,title,"sourceMessageId","createdAt","finishedAt" FROM agent_runs WHERE "parentRunId"=$1 AND "deletedAt" IS NULL ORDER BY "createdAt"`, [root])
  return rows
}

/** A read-only share link for the thread's transcript; revoking ends it. */
export async function createThreadShare(user: ApiUser, runId: string): Promise<{ shareId: string; token: string } | null> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const root = await rootRunId(user, source.id)
  return root ? createThreadShareForRoot(user.id, root) : null
}

export async function revokeThreadShares(user: ApiUser, runId: string): Promise<number | null> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const root = await rootRunId(user, source.id)
  return root ? revokeThreadSharesForRoot(user.id, root) : null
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

/** PATCH: retarget the thread's task, tags, and/or folder (on the root the lists read). */
export async function patchThread(user: ApiUser, runId: string, input: { taskId?: string | null, tags?: string[], folder?: string | null }): Promise<Run | null | 'forbidden'> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const chain = await readRunChain(pool, user.id, source.id)
  if (!chain) return null
  const root = String(chain.rootRunId)
  const chainIds = chain.attempts.map(attempt => String(attempt.runId))
  const { rows: [rootRow] } = await pool.query<{ id: string; issueId: string | null; workspaceId: string | null; threadRelation: string | null; kind: string; lockedFactoryRun: boolean }>(
    `SELECT r.id,r."issueId",r."workspaceId",r."threadRelation",r.kind,EXISTS (
       SELECT 1 FROM factory_attempts a LEFT JOIN factory_tasks t ON t.id=a."taskId"
       WHERE a."runId"=ANY($3::uuid[]) AND ${LOCKED_FACTORY_PREDICATE}
     ) AS "lockedFactoryRun" FROM agent_runs r WHERE r.id=$1 AND r."userId"=$2 AND r."deletedAt" IS NULL`,
    [root, user.id, chainIds])
  if (!rootRow) return null
  const validated = await validatePatchThreadInput(user.id, rootRow, input, isRunId)
  if (!validated.ok) return validated.result
  if (input.taskId === undefined && input.tags === undefined && input.folder === undefined) return source
  const previousIssueId = rootRow.issueId ?? null
  if (input.taskId !== undefined) {
    const moved = await retargetThreadTaskChain({ root, taskId: input.taskId, userId: user.id, workspaceId: rootRow.workspaceId, previousIssueId })
    if (!moved) return null
  }
  if (input.tags !== undefined)
    await pool.query(`UPDATE agent_runs SET tags=$2::jsonb WHERE id=$1 AND "userId"=$3`, [root, JSON.stringify(input.tags), user.id])
  if (input.folder !== undefined)
    await pool.query(`UPDATE agent_runs SET folder=$2 WHERE id=$1 AND "userId"=$3`, [root, validated.normalizedFolder ?? null, user.id])
  await runListChanged(pool, root); await runChanged(pool, root)
  if (input.taskId !== undefined && previousIssueId && previousIssueId !== input.taskId)
    await issueThreadsChanged(pool, previousIssueId)
  const { rows: [run] } = await pool.query(`SELECT * FROM agent_runs WHERE id=$1`, [root])
  return run ?? null
}

/** Soft-delete: gone from every list until restored or the recovery period ends. */
export async function deleteThread(user: ApiUser, runId: string): Promise<boolean | null> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const client = await pool.connect()
  let removed: { root: string; depthExceeded: boolean; deleted: boolean } | undefined
  try {
    await client.query('BEGIN')
    if (source.issueId) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['task-thread', user.id, source.issueId])])
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['dispatch-issue', user.id, source.issueId])])
    }
    const { rows: [current] } = await client.query<{ workspaceId: string | null; issueId: string | null }>(
      'SELECT "workspaceId","issueId" FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "deletedAt" IS NULL', [source.id, user.id])
    if (current?.workspaceId === source.workspaceId && current.issueId === source.issueId) {
      const { rows: [row] } = await client.query<{ root: string; depthExceeded: boolean; deleted: boolean }>(
        `WITH RECURSIVE ${selectedChainSql()}, target AS (
           SELECT s.root, EXISTS (SELECT 1 FROM selected WHERE "depthExceeded") AS "depthExceeded"
           FROM selected s JOIN start ON start."workspaceId"=$4 AND start."issueId" IS NOT DISTINCT FROM $5::uuid
           WHERE s.id=$1
         ), tombstones AS (
           UPDATE agent_runs SET "deletedAt"=now(),"deletedBy"=$2,"dispatchKey"=NULL,"dispatchFingerprint"=NULL
           WHERE id IN (SELECT id FROM selected) AND EXISTS (SELECT 1 FROM target WHERE NOT "depthExceeded")
             AND "userId"=$2 AND "workspaceId"=$4 AND "issueId" IS NOT DISTINCT FROM $5::uuid AND "deletedAt" IS NULL
           RETURNING id
         ) SELECT root::text,"depthExceeded",EXISTS(SELECT 1 FROM tombstones) AS deleted FROM target`,
        [source.id, user.id, RUN_CHAIN_MAX_DEPTH, source.workspaceId, source.issueId])
      removed = row
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
  if (!removed) return null
  if (removed.depthExceeded) throw new Error('runChainDepthExceeded')
  await runListChanged(pool, removed.root); await runChanged(pool, removed.root)
  return removed.deleted
}

export async function restoreThread(user: ApiUser, runId: string): Promise<boolean | null> {
  const source = await ownedRun(user, runId, { includeDeleted: true })
  if (!source) return null
  const chain = await readRunChain(pool, user.id, source.id)
  if (!chain) return null
  const { rowCount } = await pool.query(
    `UPDATE agent_runs SET "deletedAt"=NULL,"deletedBy"=NULL
     WHERE id=ANY($1::uuid[]) AND "userId"=$2 AND "workspaceId"=$3
       AND "deletedAt" > now()-make_interval(days => $4)`,
    [chain.attempts.map(attempt => attempt.runId), user.id, source.workspaceId, THREAD_RESTORE_DAYS])
  await runListChanged(pool, chain.rootRunId); await runChanged(pool, chain.rootRunId)
  return Boolean(rowCount)
}

/** Bind a Slack thread (slack_thread_bots row) to this thread so its replies route here. */
export async function bindSlackThread(user: ApiUser, runId: string, input: { linkId: string, channelId: string, threadTs: string }): Promise<boolean | null> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const root = await rootRunId(user, source.id)
  if (!root || !isRunId(input.linkId) || !input.channelId || !input.threadTs) return null
  return bindSlackThreadForRoot(user.id, root, input)
}

/** Thread → automation: a schedule that dispatches every run into this thread (eachRun: existing_thread). */
export async function threadToAutomation(user: ApiUser, runId: string, definition: Record<string, unknown>, idempotencyKey?: string | null): Promise<Record<string, unknown> | null | 'forbidden'> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const root = await rootRunId(user, source.id)
  if (!root) return null
  return createThreadAutomationForRoot(user.id, root, source, definition, idempotencyKey)
}

/** Move the thread between the cloud and one of the owner's devices. */
export async function moveThread(user: ApiUser, runId: string, target: { deviceId: string | 'cloud' }): Promise<boolean | null> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const root = await rootRunId(user, source.id)
  if (!root) return null
  return moveThreadRoot(user.id, source, root, target, isRunId)
}
