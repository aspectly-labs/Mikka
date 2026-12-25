import 'server-only'
import { eq, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { agentRuns, issues, threads } from './db/schema'
import { admitWorkThread, attachRunToThread } from './threads/store'
import { runListChanged } from '@/lib/live/lists'
import { runChanged } from '@/lib/live/panels'
import { isThreadRun } from '@/lib/issue-threads'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { schedules } from '@/lib/schedules/runtime'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from './computer/store'
import { taskProviderUnavailableMessage } from './cloud-computer/task-provider-admission'
import { workerDefinitionDigest } from './agent-kit/worker-digest'
import { factoryEventId } from './factory/event-id'
import type { FactoryExecutionEnvelope } from './factory/execution-envelope'

export const SHARE_PREFIX = 'mkt_'
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

const QUESTION_ORIGIN_SQL = `(CASE WHEN r."questionContinuation"->>'originRunId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN (r."questionContinuation"->>'originRunId')::uuid END)`
export const LOCKED_FACTORY_PREDICATE = `(a.stage IN ('review','verify','monitor') OR (t."attemptId"=a.id AND (a.status IN ('pending','running','waiting') OR t.status IN ('pending','running','waiting'))))`

type Run = Record<string, any>

export function isMovedE2BThread(run: Run) {
  const definition = run.agentDefinition
  if (definition?.taskCompute?.provider !== 'e2b' || definition.taskMachine) return false
  const runtime = run.agentDefinition?.executionIdentity?.billingAccount?.runtime
  return runtime?.kind === 'local_device' && runtime.resourceId === run.deviceId && runtime.ownerId === run.userId
}

export async function hasSourceRepository(deviceRepoId: unknown, userId: string): Promise<boolean> {
  if (!deviceRepoId) return false
  const { rows } = await pool.query(
    'SELECT 1 FROM device_repos WHERE id=$1 AND "userId"=$2 AND "remoteUrl" IS NOT NULL LIMIT 1',
    [deviceRepoId, userId],
  )
  return rows.length > 0
}

export function buildSpawnDispatchFingerprint(args: {
  root: string
  sourceRunId: string
  relation: 'fork' | 'side'
  mode?: 'full' | 'summary'
  fromMessageId?: string | null
  outcome: string
  trimmedQuestion: string | null
}): string {
  return createHash('sha256').update(JSON.stringify({
    root: args.root,
    sourceRunId: args.sourceRunId,
    relation: args.relation,
    mode: args.relation === 'fork' ? (args.mode ?? 'full') : null,
    fromMessageId: args.fromMessageId ?? null,
    outcome: args.outcome,
    ...(args.trimmedQuestion ? { question: args.trimmedQuestion } : {}),
  })).digest('hex')
}

export async function buildSpawnPrompt(
  source: Run,
  relation: 'fork' | 'side',
  input: { mode?: 'full' | 'summary'; fromMessageId?: string | null; question?: string | null },
  excerpt: (limit: number) => Promise<string>,
): Promise<string> {
  if (relation === 'fork' && input.mode !== 'summary') {
    const replay = (await excerpt(50)).slice(0, 8000)
    return `${source.prompt}${replay ? `\n\n${replay}` : ''}`
  }
  const sideQuestion = relation === 'side' ? input.question?.trim() : ''
  if (sideQuestion) {
    return `Side question on "${source.title ?? 'untitled thread'}" (do not alter the main thread's task state; answer concisely):\n\nQuestion: ${sideQuestion}\n\nRecent context:\n${(await excerpt(8)).slice(0, 6000)}`
  }
  return `Thread forked from "${source.title ?? 'untitled thread'}"${relation === 'side' && input.fromMessageId ? ' at a message' : ''}:\n\n${(await excerpt(relation === 'side' ? 5 : 20)).slice(0, 6000)}`
}

export async function queueCloudThreadRun(
  client: PoolClient,
  ownerId: string,
  source: Run,
  binding: { botId: string; remoteUrl: string },
  input: {
    prompt: string
    readOnly?: boolean
    allowGitHubWrite?: boolean
    factoryExecution?: FactoryExecutionEnvelope
  },
): Promise<string> {
  const [{ ensureRecordedBotHarnessRuntime }, { threadRunModel }, { queueCloudRun }] = await Promise.all([
    import('./computer/bot-runtime-records'),
    import('./computer/run-model'),
    import('./computer/queue-run'),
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
    botId: binding.botId,
    issueId: source.issueId,
    agentId: runtime.agentId,
    deviceRepoId: repo.id,
    title: '',
    body: '',
    forkPrompt: input.prompt,
    readOnly: Boolean(input.readOnly || source.agentDefinition?.readOnly),
    allowGitHubWrite: input.allowGitHubWrite,
    factoryExecution: input.factoryExecution,
    withoutBot: source.botId === null,
    threadRunId: source.id,
    spawnThread: true,
    origin: 'web',
  }, client)
  return runId
}

export async function admitLocalChildThread(
  client: PoolClient,
  userId: string,
  child: Run,
  onConflict: () => Error,
): Promise<void> {
  await withDatabaseClient(client, async () => {
    const threadId = await admitWorkThread(db, {
      ownerId: userId,
      workspaceId: child.workspaceId,
      issueId: child.issueId,
      botId: child.botId,
      environmentId: child.agentDefinition?.projectExecution?.environment?.id ?? null,
    })
    if (!threadId) return
    const attached = await attachRunToThread(db, { runId: child.id, workspaceId: child.workspaceId, threadId })
    if (!attached) throw onConflict()
    child.thread_id = threadId
  })
}

export async function sealSpawnAgentDefinition(
  client: PoolClient,
  run: Run,
  cloudChild: boolean,
  factoryExecution: FactoryExecutionEnvelope,
  saveMovedE2BDefinition: (runId: string, definition: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  const baseDefinition = run.agentDefinition && typeof run.agentDefinition === 'object' && !Array.isArray(run.agentDefinition)
    ? { ...run.agentDefinition }
    : {}
  // A terminal cloud thread can be explicitly moved to a local device.
  // Its old provider remains historical evidence. The new local child has no cloud SKU.
  const movedE2B = !cloudChild && isMovedE2BThread(run)
  if (movedE2B) delete baseDefinition.taskCompute
  baseDefinition.factoryExecution = factoryExecution
  if (factoryExecution.readOnly) baseDefinition.readOnly = true
  if (!factoryExecution.githubWriteAllowed) delete baseDefinition.repositoryAdmission
  if ((typeof baseDefinition.definitionDigest === 'string' || movedE2B)
    && typeof baseDefinition.harness === 'string'
    && typeof baseDefinition.instructions === 'string') {
    baseDefinition.definitionDigest = workerDefinitionDigest(baseDefinition)
  }
  if (movedE2B) {
    await saveMovedE2BDefinition(run.id, baseDefinition)
  } else {
    const childId = run.id
    await withDatabaseClient(client, () => db.update(agentRuns).set({ agentDefinition: baseDefinition }).where(eq(agentRuns.id, childId)))
  }
  run.agentDefinition = baseDefinition
}

export async function wakeSpawnedChild(
  userId: string,
  run: Run,
  replayed: boolean,
  cloudChild: boolean,
): Promise<Run> {
  if (replayed) {
    const provider = run.agentDefinition?.taskCompute?.provider
    if (provider && run.status === 'failed' && run.error === taskProviderUnavailableMessage(provider)) {
      throw new ComputerError(503, run.error)
    }
    if (run.status === 'failed' && run.error === TaskWorkspaceArchiveUnavailable.code) throw new TaskWorkspaceArchiveUnavailable()
    return run
  }
  // Wake the child's execution: a device run pings its device; a cloud run gets a machine claim.
  if (run.workspaceId && (cloudChild || !run.deviceId)) {
    const { startThreadMachine } = await import('@/lib/run-leases')
    const started = await startThreadMachine({ userId, workspaceId: String(run.workspaceId) }, String(run.id))
    if (started?.state === 'unavailable' && started.reason === 'provider_unavailable') {
      throw new ComputerError(503, taskProviderUnavailableMessage(started.provider))
    }
    if (started?.state === 'unavailable' && started.reason === 'archive_unavailable') throw new TaskWorkspaceArchiveUnavailable()
    if (started?.state === 'unavailable' && started.reason === 'startup_failed') throw new ComputerError(503, 'Cloud computer task unavailable')
    if (started?.state === 'unavailable' && started.reason === 'billing_refused') {
      throw new ComputerError(started.code === 'points_exhausted' ? 402 : 409, started.code)
    }
  } else if (run.deviceId) {
    notifyDeviceWork(String(run.deviceId))
  }
  await runListChanged(pool, String(run.id))
  await runChanged(pool, String(run.id))
  return run
}

export async function validatePatchThreadInput(
  userId: string,
  rootRow: { issueId: string | null; workspaceId: string | null; threadRelation: string | null; kind: string; lockedFactoryRun: boolean },
  input: { taskId?: string | null; tags?: string[]; folder?: string | null },
  isValidId: (value: unknown) => value is string,
): Promise<{ ok: true; normalizedFolder: string | null | undefined } | { ok: false; result: null | 'forbidden' }> {
  const previousIssueId = rootRow.issueId ?? null
  if (input.taskId !== undefined) {
    // Subagents, independent checks, and active Factory attempts belong to their dispatching run/stage and cannot be retargeted independently.
    if (rootRow.threadRelation === 'subagent' || !isThreadRun({ kind: rootRow.kind }) || rootRow.lockedFactoryRun) return { ok: false, result: null }
    if (input.taskId !== null && !isValidId(input.taskId)) return { ok: false, result: null }
    // Both ends of a move must still be steerable, including an unlink.
    for (const id of new Set([previousIssueId, input.taskId])) {
      if (!id) continue
      if (!rootRow.workspaceId) return { ok: false, result: 'forbidden' }
      const access = new PgDialect().sqlToQuery(sql`SELECT id FROM ${issues}
        WHERE id=${id} AND "workspaceId"=${rootRow.workspaceId} AND "ownershipState"='bound'
          AND coalesce(content #>> '{attrs,mikka,deletedAt}', content #>> '{attrs,orvilo,deletedAt}') IS NULL
          AND mikka_resource_acl_allowed('account',${userId},"workspaceId",'task',id,'canSteer')`)
      const { rows: [issue] } = await pool.query(access.sql, access.params)
      if (!issue) return { ok: false, result: 'forbidden' }
    }
  }
  if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.length > 20 || input.tags.some(tag => typeof tag !== 'string' || tag.length > 60))) {
    return { ok: false, result: null }
  }
  let normalizedFolder: string | null | undefined
  if (input.folder !== undefined) {
    if (input.folder === null) normalizedFolder = null
    else if (typeof input.folder === 'string') {
      const cleaned = input.folder.normalize('NFC').replace(/\s+/g, ' ').trim()
      if ([...cleaned].length > 60) return { ok: false, result: null }
      normalizedFolder = cleaned || null
    } else return { ok: false, result: null }
  }
  return { ok: true, normalizedFolder }
}

export async function retargetThreadTaskChain(args: {
  root: string
  taskId: string | null
  userId: string
  workspaceId: string | null
  previousIssueId: string | null
}): Promise<boolean> {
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
  const { rows: [move] } = await pool.query<{ moved: boolean }>(moveQuery.sql, [
    args.root,
    args.taskId,
    args.userId,
    args.workspaceId,
    args.taskId ? 'task' : null,
    args.previousIssueId,
  ])
  return Boolean(move?.moved)
}

export async function createThreadShareForRoot(userId: string, root: string): Promise<{ shareId: string; token: string }> {
  const token = `${SHARE_PREFIX}${randomBytes(24).toString('base64url')}`
  const shareId = randomUUID()
  await pool.query(`INSERT INTO run_thread_shares(id,"runId","tokenHash","createdBy") VALUES($1,$2,$3,$4)`, [shareId, root, hashToken(token), userId])
  return { shareId, token }
}

export async function revokeThreadSharesForRoot(userId: string, root: string): Promise<number> {
  const { rowCount } = await pool.query(`UPDATE run_thread_shares SET "revokedAt"=now() WHERE "runId"=$1 AND "createdBy"=$2 AND "revokedAt" IS NULL`, [root, userId])
  return rowCount ?? 0
}

export async function bindSlackThreadForRoot(userId: string, root: string, input: { linkId: string; channelId: string; threadTs: string }): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE slack_thread_bots SET "boundRunId"=$4 WHERE "linkId"=$1 AND "channelId"=$2 AND "threadTs"=$3 AND "ownerId"=$5`,
    [input.linkId, input.channelId, input.threadTs, root, userId],
  )
  return Boolean(rowCount)
}

export async function createThreadAutomationForRoot(
  userId: string,
  root: string,
  source: Run,
  definition: Record<string, unknown>,
  idempotencyKey?: string | null,
): Promise<Record<string, unknown> | 'forbidden'> {
  const normalizedKey = idempotencyKey?.trim() || null
  const requestId = normalizedKey
    ? factoryEventId('thread-automation', `${userId}:${root}:${normalizedKey}`)
    : randomUUID()
  const store = schedules()
  const result = await store.command(
    { ownerId: userId, workspaceId: source.workspaceId ?? null, botId: source.botId ?? null, direct: true },
    { action: 'create', requestId, definition },
  )
  const schedule = (result as { schedule?: { id: string }; replayed?: boolean })?.schedule
  if (!schedule) return 'forbidden'
  if (!(result as { replayed?: boolean }).replayed) {
    await pool.query(`UPDATE user_schedules SET source_run_id=$1 WHERE id=$2 AND source_run_id IS NULL`, [root, schedule.id])
  }
  return result as Record<string, unknown>
}
