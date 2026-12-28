import 'server-only'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool } from '@/lib/db'
import { agentRuns } from './db/schema'
import { admitWorkThread } from './threads/store'
import { runListChanged } from '@/lib/live/lists'
import { runChanged } from '@/lib/live/panels'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { schedules } from '@/lib/schedules/runtime'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from './computer/store'
import { taskProviderUnavailableMessage } from './cloud-computer/task-provider-admission'
import { workerDefinitionDigest } from './agent-kit/worker-digest'
import { factoryEventId } from './factory/event-id'
import type { FactoryExecutionEnvelope } from './factory/execution-envelope'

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

export async function admitLocalChildThread(client: PoolClient, userId: string, root: string, source: Run) {
  const tx = drizzle(client)
  const { rows: [parent] } = await tx.execute<Run>(sql`
    SELECT "userId","workspaceId","issueId","botId","deviceId","agentDefinition" - 'codexGoal' AS "agentDefinition"
    FROM ${agentRuns} WHERE id=${root} AND "userId"=${userId} AND "workspaceId"=${source.workspaceId}
      AND "issueId" IS NOT DISTINCT FROM ${source.issueId}::uuid FOR SHARE`)
  if (!parent) return null
  const threadId = await admitWorkThread(tx, {
    ownerId: userId, workspaceId: parent.workspaceId, issueId: parent.issueId, botId: parent.botId,
    environmentId: parent.agentDefinition?.projectExecution?.environment?.id ?? null,
  })
  return { parent, threadId }
}

export function sealSpawnAgentDefinition(run: Run, cloudChild: boolean, factoryExecution: FactoryExecutionEnvelope) {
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
  return baseDefinition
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
