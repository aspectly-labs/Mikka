import 'server-only'
import { eq, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, issues, threads } from './db/schema'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { admitWorkThread, attachRunToThread } from './threads/store'
import { connectForCommitEffects } from '@/lib/db/commit-effects'
import { readRunChain, RUN_CHAIN_MAX_DEPTH, selectedChainSql } from '@/lib/run-chain'
import { readOwnedThread, THREAD_RESTORE_DAYS } from '@/lib/thread-lifecycle-owner'
import { threadHistorySql } from './threads/history-sql'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { runOutsideToken } from '@/lib/tokens/scope'
import { runListChanged } from '@/lib/live/lists'
import { issueThreadsChanged, runChanged } from '@/lib/live/panels'
import { isThreadRun } from '@/lib/issue-threads'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { rebindExecutionDevice, ExecutionIdentityError } from '@/lib/execution-identity'
import { schedules } from '@/lib/schedules/runtime'
import type { RequestWorkspaceUser } from '@/lib/request-workspace'
import type { Pool, PoolClient } from 'pg'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from './computer/store'
import { taskProviderUnavailableMessage } from './cloud-computer/task-provider-admission'
import { workerDefinitionDigest } from './agent-kit/worker-digest'
import type { FactoryOutcome } from './factory/contract'
import { factoryEventId } from './factory/event-id'
import { buildFactoryExecutionEnvelope, readAgentDefinitionFactoryOutcome, type FactoryExecutionEnvelope } from './factory/execution-envelope'

// #2936: relation edges, shares and organization metadata use execution roots.
// Resolve persisted Thread links before using those storage keys.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHARE_PREFIX = 'mkt_'
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
export const SPAWN_MESSAGE_COPY_LIMIT = 500
export const SPAWN_CHUNK_COPY_LIMIT = 5_000

export class ThreadSpawnConflictError extends Error {
  readonly code = 'idempotencyKeyConflict'
  constructor() { super('idempotencyKeyConflict'); this.name = 'ThreadSpawnConflictError' }
}

type ApiUser = RequestWorkspaceUser
type Run = Record<string, any>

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

export type ThreadRelation = 'fork' | 'side' | 'subagent'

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

function isMovedE2BThread(run: Run) {
  const definition = run.agentDefinition
  if (definition?.taskCompute?.provider !== 'e2b' || definition.taskMachine) return false
  const runtime = run.agentDefinition?.executionIdentity?.billingAccount?.runtime
  return runtime?.kind === 'local_device' && runtime.resourceId === run.deviceId && runtime.ownerId === run.userId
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
    const { rows: [existing] } = await client.query(
      'SELECT * FROM agent_runs WHERE "userId"=$1 AND "dispatchKey"=$2 LIMIT 1 FOR UPDATE',
      [ownerId, input.dispatchKey])
    if (existing) {
      if (!existing.deletedAt) {
        if (existing.dispatchFingerprint !== input.dispatchFingerprint) throw new ThreadSpawnConflictError()
        return { run: existing, replayed: true }
      }
      await client.query(
        `UPDATE agent_runs SET "dispatchKey"=NULL,"dispatchFingerprint"=NULL
         WHERE id=$1 AND "userId"=$2 AND "dispatchKey"=$3 AND "deletedAt" IS NOT NULL`,
        [existing.id, ownerId, input.dispatchKey])
    }
  }
  const [{ ensureRecordedBotHarnessRuntime }, { threadRunModel }, { queueCloudRun }] = await Promise.all([
    import('./computer/bot-runtime-records'), import('./computer/run-model'), import('./computer/queue-run'),
  ])
  const actor = { userId: ownerId, workspaceId: String(source.workspaceId) }
  const model = threadRunModel(source.agentDefinition)
  const harness = source.agentDefinition?.harness
  if (!model || (harness !== 'codex' && harness !== 'claude_code')) throw new ComputerError(409, 'Cloud thread model unavailable')
  const runtime = await ensureRecordedBotHarnessRuntime(client, actor, binding.botId, harness, { freshTask: true })
  if (!runtime) throw new ComputerError(409, 'Cloud thread runtime unavailable')
  const repo = await ensureDeviceRepository(ownerId, runtime.deviceId, binding.remoteUrl, client)
  const { runId } = await queueCloudRun(pool, actor, {
    ...model,
    botId: binding.botId, issueId: source.issueId, agentId: runtime.agentId, deviceRepoId: repo.id,
    title: '', body: '', forkPrompt: input.prompt, readOnly: Boolean(input.readOnly || source.agentDefinition?.readOnly),
    allowGitHubWrite: input.allowGitHubWrite, factoryExecution: input.factoryExecution,
    withoutBot: source.botId === null, threadRunId: source.id, spawnThread: true, origin: 'web',
  }, client)
  const { rows: [run] } = await client.query(`UPDATE agent_runs SET kind=$2,"parentRunId"=$3,"threadRelation"=$4,"sourceMessageId"=$5,
    "dispatchKey"=$6,"dispatchFingerprint"=$7 WHERE id=$1 RETURNING *`,
  [runId, source.kind, input.root, input.relation, input.fromMessageId ?? null, input.dispatchKey, input.dispatchFingerprint])
  if (!run) throw new ComputerError(409, 'Cloud thread admission unavailable')
  return { run, replayed: false }
}

/** Spawn a child thread off a run. `fork` seeds the prompt with the transcript
 * (full) or a condensed excerpt (summary); `side` anchors to one message and
 * keeps the excerpt small. The run insert and bounded history copy commit in
 * one transaction so workers never claim a half-copied thread. */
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
  // Standalone no-repo cloud runs still carry a non-null deviceRepoId whose
  // device_repos."remoteUrl" is NULL; check remoteUrl explicitly so standalone
  // threads cannot escalate to GitHub-write outcomes.
  const hasRepository = Boolean(
    source.deviceRepoId
    && (await pool.query(
      'SELECT 1 FROM device_repos WHERE id=$1 AND "userId"=$2 AND "remoteUrl" IS NOT NULL LIMIT 1',
      [source.deviceRepoId, user.id],
    )).rows.length > 0,
  )
  const factoryExecution = relation === 'side'
    ? buildFactoryExecutionEnvelope({
        entrypoint: 'side_thread',
        requestedOutcome: input.outcome,
        hasQuestion: Boolean(trimmedQuestion),
        readOnly: sourceReadOnly,
        hasRepository,
      })
    : buildFactoryExecutionEnvelope({
        entrypoint: 'fork',
        requestedOutcome: input.outcome,
        parentOutcome: readAgentDefinitionFactoryOutcome(source.agentDefinition),
        readOnly: sourceReadOnly,
        hasRepository,
      })
  const dispatchFingerprint = dispatchKey
    ? createHash('sha256').update(JSON.stringify({ root, sourceRunId: source.id, relation, mode: relation === 'fork' ? (input.mode ?? 'full') : null, fromMessageId: input.fromMessageId ?? null, outcome: factoryExecution.outcome, ...(trimmedQuestion ? { question: trimmedQuestion } : {}) })).digest('hex')
    : null
  // `fromMessageId` is the branch point: nothing after it joins the copy or the prompt.
  let cutoff: string | null = null
  if (input.fromMessageId) {
    const { rows: [message] } = await pool.query(`${CHAIN_SQL} SELECT id,"createdAt"::text AS at FROM run_messages WHERE id=$2 AND "runId" IN (SELECT id FROM chain)`, [root, input.fromMessageId])
    if (!message) return null
    cutoff = message.at
  }
  // A full replay also carries the person's follow-up inputs, not just the first prompt.
  const replay = relation === 'fork' && input.mode !== 'summary' ? (await transcriptExcerpt(root, 50, cutoff)).slice(0, 8000) : ''
  const sideQuestion = relation === 'side' ? input.question?.trim() : ''
  const prompt = relation === 'fork' && input.mode !== 'summary'
    ? `${source.prompt}${replay ? `\n\n${replay}` : ''}`
    : sideQuestion
      ? `Side question on "${source.title ?? 'untitled thread'}" (do not alter the main thread's task state; answer concisely):\n\nQuestion: ${sideQuestion}\n\nRecent context:\n${(await transcriptExcerpt(root, 8, cutoff)).slice(0, 6000)}`
      : `Thread forked from "${source.title ?? 'untitled thread'}"${relation === 'side' && input.fromMessageId ? ' at a message' : ''}:\n\n${(await transcriptExcerpt(root, relation === 'side' ? 5 : 20, cutoff)).slice(0, 6000)}`
  const cloudChild = Boolean(await cloudThreadBinding(pool, user.id, source))
  if (!cloudChild && (source.agentDefinition?.taskCompute || source.agentDefinition?.taskMachine) &&
      source.agentDefinition?.executor !== 'eve_factory' && !isMovedE2BThread(source))
    throw new ComputerError(409, 'Cloud thread authority unavailable')

  const writeChild = async (): Promise<{ run: Run; replayed: boolean } | null> => {
    const id = randomUUID()
    let run: Run | undefined
    let replayed = false
    let inTx = false
    const client = await connectForCommitEffects(pool)
    try {
      await client.query('BEGIN')
      inTx = true
      if (cloudChild) {
        ({ run, replayed } = await queueCloudThreadChild(client, user.id, source, { root, prompt, relation, fromMessageId: input.fromMessageId, dispatchKey, dispatchFingerprint, readOnly: factoryExecution.readOnly, allowGitHubWrite: factoryExecution.githubWriteAllowed, factoryExecution }))
      } else if (dispatchKey) {
        const insertSql = `INSERT INTO agent_runs (id,${RUN_COPY_COLUMNS},status,prompt,"parentRunId","threadRelation","sourceMessageId","startedAt","leaseExpiresAt",origin,"dispatchKey","dispatchFingerprint")
           SELECT $1,${RUN_COPY_VALUES},'queued',$3,$4,$5,$6,now(),now()+interval '60 seconds','web',$7,$8 FROM agent_runs WHERE id=$2
           ON CONFLICT ("userId", "dispatchKey") WHERE "dispatchKey" IS NOT NULL DO NOTHING
           RETURNING *`
        const insertParams = [id, root, prompt, root, relation, input.fromMessageId ?? null, dispatchKey, dispatchFingerprint]
        // A soft-deleted child still occupies (userId, dispatchKey). Two attempts
        // are enough: free the tombstone, then insert (or replay a concurrent live row).
        for (let attempt = 0; attempt < 2 && !run; attempt++) {
          const { rows: [inserted] } = await client.query(insertSql, insertParams)
          if (inserted) {
            run = inserted
            break
          }
          const { rows: [existing] } = await client.query(
            `SELECT * FROM agent_runs WHERE "userId"=$1 AND "dispatchKey"=$2 LIMIT 1 FOR UPDATE`,
            [user.id, dispatchKey])
          if (!existing) break
          if (!existing.deletedAt) {
            if (existing.dispatchFingerprint !== dispatchFingerprint) {
              throw new ThreadSpawnConflictError()
            }
            run = existing
            replayed = true
            break
          }
          await client.query(
            `UPDATE agent_runs SET "dispatchKey"=NULL,"dispatchFingerprint"=NULL
             WHERE id=$1 AND "userId"=$2 AND "dispatchKey"=$3 AND "deletedAt" IS NOT NULL`,
            [existing.id, user.id, dispatchKey])
        }
      } else {
        const { rows: [inserted] } = await client.query(
          `INSERT INTO agent_runs (id,${RUN_COPY_COLUMNS},status,prompt,"parentRunId","threadRelation","sourceMessageId","startedAt","leaseExpiresAt",origin)
           SELECT $1,${RUN_COPY_VALUES},'queued',$3,$4,$5,$6,now(),now()+interval '60 seconds','web' FROM agent_runs WHERE id=$2 RETURNING *`,
          [id, root, prompt, root, relation, input.fromMessageId ?? null])
        run = inserted
      }
      if (!run) {
        await client.query('ROLLBACK')
        inTx = false
        return null
      }
      // Allocate only for the winner of the dispatch key, inside the copy transaction.
      if (!replayed && !cloudChild && run.workspaceId) {
        const child = run
        await withDatabaseClient(client, async () => {
          const threadId = await admitWorkThread(db, {
            ownerId: user.id, workspaceId: child.workspaceId, issueId: child.issueId, botId: child.botId,
            environmentId: child.agentDefinition?.projectExecution?.environment?.id ?? null,
          })
          if (!threadId) return
          const attached = await attachRunToThread(db, { runId: child.id, workspaceId: child.workspaceId, threadId })
          if (!attached) throw new ThreadSpawnConflictError()
          child.thread_id = threadId
        })
      }
      // Stamp the unified Warp Factory execution envelope and seal GitHub writes
      // (`readOnly: true` / stripped `repositoryAdmission`) whenever forbidden.
      if (!replayed) {
        const baseDefinition = run.agentDefinition && typeof run.agentDefinition === 'object' && !Array.isArray(run.agentDefinition)
          ? { ...run.agentDefinition }
          : {}
        // A terminal cloud thread can be explicitly moved to a local device.
        // Its old provider remains historical evidence. The new local child has no cloud SKU.
        const movedE2B = !cloudChild && isMovedE2BThread(run)
        if (movedE2B) {
          delete baseDefinition.taskCompute
        }
        baseDefinition.factoryExecution = factoryExecution
        if (factoryExecution.readOnly) {
          baseDefinition.readOnly = true
        }
        if (!factoryExecution.githubWriteAllowed) {
          delete baseDefinition.repositoryAdmission
        }
        if ((typeof baseDefinition.definitionDigest === 'string' || movedE2B)
          && typeof baseDefinition.harness === 'string'
          && typeof baseDefinition.instructions === 'string') {
          baseDefinition.definitionDigest = workerDefinitionDigest(baseDefinition)
        }
        if (movedE2B) {
          await client.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [run.id, JSON.stringify(baseDefinition)])
        } else {
          const childId = run.id
          await withDatabaseClient(client, () => db.update(agentRuns).set({ agentDefinition: baseDefinition }).where(eq(agentRuns.id, childId)))
        }
        run.agentDefinition = baseDefinition
      }
      // A full fork replays the bounded newest transcript up to `fromMessageId`
      // (or all of it) inside the same transaction so workers never claim a
      // half-copied run.
      if (!replayed && relation === 'fork' && input.mode !== 'summary') {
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
          [root, run.id, cutoff, SPAWN_MESSAGE_COPY_LIMIT])
        // The agent's own answers and tool calls live in the chunk stream; copy it
        // too. Negative seqs keep history ordered without colliding with the
        // sequence numbers the child's own writer assigns (onConflictDoNothing
        // would silently drop new replies at copied seqs). `cutoff` bounds history
        // at the selected message.
        await client.query(
          `${CHAIN_SQL}, picked AS (
             SELECT seq,chunk,"createdAt" FROM run_chunks
             WHERE "runId" IN (SELECT id FROM chain) AND ($3::timestamptz IS NULL OR "createdAt" <= $3)
             ORDER BY "createdAt" DESC,seq DESC LIMIT $4
           )
           INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt")
           SELECT gen_random_uuid(),$2,-ROW_NUMBER() OVER (ORDER BY "createdAt" DESC,seq DESC),chunk,"createdAt"
           FROM picked ORDER BY "createdAt",seq`,
          [root, run.id, cutoff, SPAWN_CHUNK_COPY_LIMIT])
      }
      await client.query('COMMIT')
      inTx = false
      return { run, replayed }
    } catch (error) {
      if (inTx) await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }
  // Project resources must stay admitted through the child and transcript commit.
  const result = cloudChild
    ? await (await import('./project-resources/store')).withProjectResourceLease(user.id, String(source.workspaceId), writeChild)
    : await writeChild()
  if (!result) return null
  const { run, replayed } = result
  if (replayed) {
    const provider = run.agentDefinition?.taskCompute?.provider
    if (provider && run.status === 'failed' && run.error === taskProviderUnavailableMessage(provider))
      throw new ComputerError(503, run.error)
    if (run.status === 'failed' && run.error === TaskWorkspaceArchiveUnavailable.code) throw new TaskWorkspaceArchiveUnavailable()
    return run
  }
  // Wake the child's execution: a device run pings its device; a cloud run gets a machine claim.
  if (run.workspaceId && (cloudChild || !run.deviceId)) {
    const { startThreadMachine } = await import('@/lib/run-leases')
    const started = await startThreadMachine({ userId: user.id, workspaceId: String(run.workspaceId) }, String(run.id))
    if (started?.state === 'unavailable' && started.reason === 'provider_unavailable') {
      throw new ComputerError(503, taskProviderUnavailableMessage(started.provider))
    }
    if (started?.state === 'unavailable' && started.reason === 'archive_unavailable') throw new TaskWorkspaceArchiveUnavailable()
    if (started?.state === 'unavailable' && started.reason === 'startup_failed') throw new ComputerError(503, 'Cloud computer task unavailable')
    if (started?.state === 'unavailable' && started.reason === 'billing_refused')
      throw new ComputerError(started.code === 'points_exhausted' ? 402 : 409, started.code)
  } else if (run.deviceId) notifyDeviceWork(String(run.deviceId))
  await runListChanged(pool, String(run.id)); await runChanged(pool, String(run.id))
  return run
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
  if (!root) return null
  const token = `${SHARE_PREFIX}${randomBytes(24).toString('base64url')}`
  const shareId = randomUUID()
  await pool.query(`INSERT INTO run_thread_shares(id,"runId","tokenHash","createdBy") VALUES($1,$2,$3,$4)`, [shareId, root, hashToken(token), user.id])
  return { shareId, token }
}

export async function revokeThreadShares(user: ApiUser, runId: string): Promise<number | null> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const root = await rootRunId(user, source.id)
  if (!root) return null
  const { rowCount } = await pool.query(`UPDATE run_thread_shares SET "revokedAt"=now() WHERE "runId"=$1 AND "createdBy"=$2 AND "revokedAt" IS NULL`, [root, user.id])
  return rowCount ?? 0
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

const QUESTION_ORIGIN_SQL = `(CASE WHEN r."questionContinuation"->>'originRunId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN (r."questionContinuation"->>'originRunId')::uuid END)`
const LOCKED_FACTORY_PREDICATE = `(a.stage IN ('review','verify','monitor') OR (t."attemptId"=a.id AND (a.status IN ('pending','running','waiting') OR t.status IN ('pending','running','waiting'))))`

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
  const previousIssueId = rootRow.issueId ?? null
  if (input.taskId !== undefined) {
    // Subagents, independent checks, and active Factory attempts belong to their dispatching run/stage and cannot be retargeted independently.
    if (rootRow.threadRelation === 'subagent' || !isThreadRun({ kind: rootRow.kind }) || rootRow.lockedFactoryRun) return null
    if (input.taskId !== null && !isRunId(input.taskId)) return null
    // Both ends of a move must still be steerable, including an unlink.
    for (const id of new Set([previousIssueId, input.taskId])) {
      if (!id) continue
      if (!rootRow.workspaceId) return 'forbidden'
      const access = new PgDialect().sqlToQuery(sql`SELECT id FROM ${issues}
        WHERE id=${id} AND "workspaceId"=${rootRow.workspaceId} AND "ownershipState"='bound'
          AND coalesce(content #>> '{attrs,mikka,deletedAt}', content #>> '{attrs,orvilo,deletedAt}') IS NULL
          AND mikka_resource_acl_allowed('account',${user.id},"workspaceId",'task',id,'canSteer')`)
      const { rows: [issue] } = await pool.query(access.sql, access.params)
      if (!issue) return 'forbidden'
    }
  }
  if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.length > 20 || input.tags.some(tag => typeof tag !== 'string' || tag.length > 60))) return null
  let normalizedFolder: string | null | undefined
  if (input.folder !== undefined) {
    if (input.folder === null) normalizedFolder = null
    else if (typeof input.folder === 'string') {
      const cleaned = input.folder.normalize('NFC').replace(/\s+/g, ' ').trim()
      if ([...cleaned].length > 60) return null
      normalizedFolder = cleaned || null
    } else return null
  }
  if (input.taskId === undefined && input.tags === undefined && input.folder === undefined) return source
  // Task retarget discovers the scoped chain inside the mutation statement so
  // concurrent retries/continuations/question-resumes move with the root
  // instead of splitting. Re-check Factory lock atomically and keep the root
  // thread's ACL ancestry synchronized in the same statement.
  if (input.taskId !== undefined) {
    const moveQuery = new PgDialect().sqlToQuery(sql`WITH RECURSIVE chain AS (
         SELECT id FROM ${agentRuns}
         WHERE id=$1 AND "userId"=$3 AND "workspaceId" IS NOT DISTINCT FROM $4::uuid
           AND "issueId" IS NOT DISTINCT FROM $6::uuid AND "deletedAt" IS NULL
         UNION
         SELECT r.id FROM ${agentRuns} r JOIN chain
           ON r."continuesRunId"=chain.id OR r."retryOf"=chain.id OR ${sql.raw(QUESTION_ORIGIN_SQL)}=chain.id
         WHERE r."userId"=$3 AND r."workspaceId" IS NOT DISTINCT FROM $4::uuid
           AND r."issueId" IS NOT DISTINCT FROM $6::uuid AND r."deletedAt" IS NULL
       ), eligible AS (
         SELECT id FROM chain
         WHERE NOT EXISTS (
           SELECT 1 FROM factory_attempts a LEFT JOIN factory_tasks t ON t.id=a."taskId"
           WHERE a."runId" IN (SELECT id FROM chain) AND ${sql.raw(LOCKED_FACTORY_PREDICATE)}
         )
       ), moved AS (
         UPDATE ${agentRuns} SET "issueId"=$2
         WHERE id IN (SELECT id FROM eligible) AND "userId"=$3 AND "workspaceId" IS NOT DISTINCT FROM $4::uuid
         RETURNING id, thread_id
       ), synced_thread AS (
         UPDATE ${threads} SET issue_id=$2, updated_at=now()
         WHERE workspace_id=$4 AND owner_id=$3 AND id IN (SELECT thread_id FROM moved)
       ), synced_policy AS (
         UPDATE resource_access_policies SET "parentKind"=$5,"parentId"=$2::uuid
         WHERE kind='thread' AND id=$1 AND "workspaceId" IS NOT DISTINCT FROM $4::uuid
           AND ("parentKind" IS NULL OR "parentKind"='task')
           AND EXISTS (SELECT 1 FROM moved WHERE id=$1)
         RETURNING id
       )
       SELECT EXISTS (SELECT 1 FROM moved WHERE id=$1) AS moved`)
    const { rows: [move] } = await pool.query<{ moved: boolean }>(moveQuery.sql,
      [root, input.taskId, user.id, rootRow.workspaceId, input.taskId ? 'task' : null, previousIssueId])
    if (!move?.moved) return null
  }
  if (input.tags !== undefined)
    await pool.query(`UPDATE agent_runs SET tags=$2::jsonb WHERE id=$1 AND "userId"=$3`, [root, JSON.stringify(input.tags), user.id])
  if (input.folder !== undefined)
    await pool.query(`UPDATE agent_runs SET folder=$2 WHERE id=$1 AND "userId"=$3`, [root, normalizedFolder ?? null, user.id])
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
  // Deleting marks the whole chain, so no continuation stays dispatchable.
  // Drop the dispatch key so an idempotent retry can mint a new live child
  // instead of replaying this tombstone (unique index is live+deleted).
  // Dispatch and question admission hold these locks across their writes; taking
  // them before the chain read makes a committed in-flight continuation visible
  // to this statement instead of letting it survive as a live row. Lock order is
  // the dispatch wrapper's task-thread order, then the admission issue order.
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
  const { rowCount } = await pool.query(
    `UPDATE slack_thread_bots SET "boundRunId"=$4 WHERE "linkId"=$1 AND "channelId"=$2 AND "threadTs"=$3 AND "ownerId"=$5`,
    [input.linkId, input.channelId, input.threadTs, root, user.id])
  return Boolean(rowCount)
}

/** Thread → automation: a schedule that dispatches every run into this thread (eachRun: existing_thread). */
export async function threadToAutomation(
  user: ApiUser,
  runId: string,
  definition: Record<string, unknown>,
  idempotencyKey?: string | null,
): Promise<Record<string, unknown> | null | 'forbidden'> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const root = await rootRunId(user, source.id)
  if (!root) return null
  const normalizedKey = idempotencyKey?.trim() || null
  const requestId = normalizedKey
    ? factoryEventId('thread-automation', `${user.id}:${root}:${normalizedKey}`)
    : randomUUID()
  const store = schedules()
  const result = await store.command({ ownerId: user.id, workspaceId: source.workspaceId ?? null, botId: source.botId ?? null, direct: true },
    { action: 'create', requestId, definition })
  const schedule = (result as { schedule?: { id: string }; replayed?: boolean })?.schedule
  if (!schedule) return 'forbidden'
  if (!(result as { replayed?: boolean }).replayed) {
    await pool.query(`UPDATE user_schedules SET source_run_id=$1 WHERE id=$2 AND source_run_id IS NULL`, [root, schedule.id])
  }
  return result as Record<string, unknown>
}

/** Move the thread between the cloud and one of the owner's devices. */
export async function moveThread(user: ApiUser, runId: string, target: { deviceId: string | 'cloud' }): Promise<boolean | null> {
  const source = await ownedRun(user, runId)
  if (!source) return null
  const root = await rootRunId(user, source.id)
  if (!root) return null
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Lock the chain's claimable rows first so a device claim in flight
    // serializes with the move: the claim's own FOR UPDATE re-reads the run
    // under the same lock and finds the device (or this finds its new status).
    await client.query(
      `${CHAIN_SQL} SELECT 1 FROM agent_runs WHERE id IN (SELECT id FROM chain) AND status='queued' FOR UPDATE`, [root])
    // A live worker's completion credential is bound to its device; moving while
    // it runs rejects the completion. Re-targeting pending or parked work is the
    // use case, so only an awake machine with an active run blocks the move.
    const { rows: [busy] } = await client.query(
      `${CHAIN_SQL} SELECT 1 FROM agent_runs r LEFT JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId"
       WHERE r.id IN (SELECT id FROM chain) AND r.status IN ('queued','preparing','running','waiting_input','finishing')
       AND COALESCE(m.state,'running') IN ('online','running','starting','restore')
       AND (m."runId" IS NOT NULL OR r.status <> 'queued') LIMIT 1`, [root])
    if (busy) { await client.query('ROLLBACK'); return null }
    // The destination only claims a repository bound on itself, and cloud
    // provisioning requires one — rebind the thread's repo onto the target.
    const { rows: [repo] } = await client.query(
      `SELECT repo."remoteUrl" FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId" WHERE r.id=$1 AND repo."userId"=$2`, [root, user.id])
    if (!repo?.remoteUrl) { await client.query('ROLLBACK'); return null }
    // A queued run executes under a claim: on cloud it needs a provisioned thread
    // machine a retarget cannot synthesize, and moved onto a device it cannot
    // shed a cloud binding. Terminal work moves; queued local work moves between
    // devices only.
    const { rows: [queued] } = await client.query(
      `${CHAIN_SQL} SELECT (SELECT 1 FROM agent_runs q JOIN computer_run_bindings b ON b."runId"=q.id AND b."ownerId"=q."userId" WHERE q.id IN (SELECT id FROM chain) AND q.status='queued') AS "cloudBound"
       FROM agent_runs WHERE id IN (SELECT id FROM chain) AND status='queued' LIMIT 1`, [root])
    if (queued && (target.deviceId === 'cloud' || queued.cloudBound)) { await client.query('ROLLBACK'); return null }
    let deviceId: string
    let deviceAgentId: string | null = null
    let cloudRuntime: { workspaceId: string; agentId: string } | null = null
    if (target.deviceId === 'cloud') {
      // The next continuation resolves its model and runtime on the Bot's cloud
      // Agent: a thread with no Bot cannot run there, and a Bot with no cloud
      // runtime in the chain's harness could never dispatch the reply.
      if (!source.botId) { await client.query('ROLLBACK'); return null }
      const { rows: [runtime] } = await client.query<{ workspaceId: string; agentId: string; deviceId: string }>(
        `${CHAIN_SQL} SELECT b."workspaceId", r."agentId", d.id AS "deviceId" FROM agent_runs s
           JOIN agents sa ON sa.id=s."agentId"
           JOIN bots b ON b.id=s."botId" AND b."ownerId"=s."userId" AND b."archivedAt" IS NULL
           JOIN bot_cloud_runtimes r ON r."botId"=b.id AND r."ownerId"=b."ownerId" AND r."workspaceId"=b."workspaceId"
             AND r.harness=coalesce(s."agentDefinition"->>'harness', sa."harness")
           JOIN agents a ON a.id=r."agentId" AND a."userId"=b."ownerId" AND a.harness=r.harness
           JOIN devices d ON d.id=a."deviceId" AND d."ownerId"=b."ownerId" AND d.kind='cloud' AND d.enabled=true AND d."removedAt" IS NULL
         WHERE s.id IN (SELECT id FROM chain) ORDER BY s."createdAt" DESC LIMIT 1`, [root])
      if (!runtime) { await client.query('ROLLBACK'); return null }
      cloudRuntime = runtime
      deviceId = runtime.deviceId
    } else {
      if (!isRunId(target.deviceId)) { await client.query('ROLLBACK'); return null }
      const { rows: [device] } = await client.query(`SELECT id FROM devices WHERE id=$1 AND "ownerId"=$2`, [target.deviceId, user.id])
      if (!device) { await client.query('ROLLBACK'); return null }
      deviceId = target.deviceId
      // The next local continuation resolves the Agent the newest run names —
      // a cloud move may have repointed it — so it must live on the target, or
      // another of the chain's Agents there takes over below.
      if (!queued) {
        const { rows: [agent] } = await client.query<{ id: string }>(
          `${CHAIN_SQL} SELECT a.id FROM agents a
           WHERE a."userId"=$2 AND a."deviceId"=$3
             AND a.harness=(SELECT coalesce(s."agentDefinition"->>'harness', sa."harness")
                 FROM agent_runs s JOIN agents sa ON sa.id=s."agentId"
                 WHERE s.id IN (SELECT id FROM chain) ORDER BY s."createdAt" DESC LIMIT 1)
           ORDER BY (SELECT MAX(r."createdAt") FROM agent_runs r WHERE r."agentId"=a.id AND r.id IN (SELECT id FROM chain)) DESC NULLS LAST
           LIMIT 1`, [root, user.id, deviceId])
        if (!agent) { await client.query('ROLLBACK'); return null }
        deviceAgentId = agent.id
      }
    }
    const targetRepo = await ensureDeviceRepository(user.id, deviceId, repo.remoteUrl, client)
    // A queued run froze its execution identity on the source device; the claim
    // re-validates it, so rebind each chain row to the target.
    const { rows: chainRuns } = await client.query(
      `${CHAIN_SQL} SELECT id,"userId","botId","deviceId","agentDefinition" FROM agent_runs WHERE id IN (SELECT id FROM chain)`, [root])
    for (const row of chainRuns) {
      let rebound
      try { rebound = await rebindExecutionDevice(client, row, deviceId) } catch (error) {
        // A grant that cannot travel (no E2B key, revoked share) refuses the move.
        if (error instanceof ExecutionIdentityError) { await client.query('ROLLBACK'); return null }
        throw error
      }
      if (rebound) await client.query(`UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1`, [row.id, JSON.stringify(rebound)])
    }
    // Execution moves with the thread: every run in the chain, not just the root.
    await client.query(
      `${CHAIN_SQL} UPDATE agent_runs SET "deviceId"=$2,"deviceRepoId"=$3,"machineAuthority"=$4 WHERE id IN (SELECT id FROM chain)`,
      [root, deviceId, targetRepo.id, target.deviceId === 'cloud'])
    if (target.deviceId === 'cloud' && cloudRuntime) {
      // `latestTaskRun` derives the continuation's cloud path from the newest
      // run's binding, and chooses the model on the run's Agent — repoint both
      // at the Bot's cloud runtime so the reply resolves the cloud Agent's
      // subscription, not the retired device's.
      await client.query(
        `${CHAIN_SQL} UPDATE agent_runs SET "agentId"=$2
         WHERE id=(SELECT r.id FROM agent_runs r WHERE r.id IN (SELECT id FROM chain) ORDER BY r."createdAt" DESC LIMIT 1)`,
        [root, cloudRuntime.agentId])
      await client.query(
        `${CHAIN_SQL} INSERT INTO computer_run_bindings ("runId","workspaceId","ownerId","botId")
         SELECT id,$2,$3,"botId" FROM agent_runs
         WHERE id=(SELECT r.id FROM agent_runs r WHERE r.id IN (SELECT id FROM chain) ORDER BY r."createdAt" DESC LIMIT 1) AND "botId" IS NOT NULL
         ON CONFLICT DO NOTHING`, [root, cloudRuntime.workspaceId, user.id])
    } else if (target.deviceId !== 'cloud') {
      // Moving back to a device retires the binding that steered continuations
      // onto the cloud path.
      await client.query(
        `${CHAIN_SQL} DELETE FROM computer_run_bindings WHERE "runId" IN (SELECT id FROM chain) AND "ownerId"=$2`, [root, user.id])
      if (deviceAgentId) {
        // A cloud move repointed the newest run to the cloud Agent; point the
        // next continuation at the Agent living on the target device.
        await client.query(
          `${CHAIN_SQL} UPDATE agent_runs SET "agentId"=$2
           WHERE id=(SELECT r.id FROM agent_runs r WHERE r.id IN (SELECT id FROM chain) ORDER BY r."createdAt" DESC LIMIT 1)`,
          [root, deviceAgentId])
      }
    }
    await client.query('COMMIT')
    if (target.deviceId !== 'cloud') notifyDeviceWork(deviceId)
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
  await runListChanged(pool, root); await runChanged(pool, root)
  return true
}
