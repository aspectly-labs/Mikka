import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool } from '@/lib/db'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from './computer/store'
import { taskProviderUnavailableMessage } from './cloud-computer/task-provider-admission'
import { linkQueuedSibling } from './tenant-data/work-thread-state'
import type { FactoryQueue } from './factory/dispatch'
import type { RunModel } from './computer/run-model'
import type { FactoryExecutionEnvelope } from './factory/execution-envelope'

type Run = Record<string, any>

function isMovedE2BThread(run: Run) {
  const definition = run.agentDefinition
  if (definition?.taskCompute?.provider !== 'e2b' || definition.taskMachine) return false
  const runtime = run.agentDefinition?.executionIdentity?.billingAccount?.runtime
  return runtime?.kind === 'local_device' && runtime.resourceId === run.deviceId && runtime.ownerId === run.userId
}

export function buildSpawnDispatchFingerprint(args: {
  root: string
  sourceRunId: string
  relation: 'fork' | 'side'
  mode?: 'full' | 'summary'
  fromMessageId?: string | null
  outcome: string
}): string {
  return createHash('sha256').update(JSON.stringify({
    root: args.root,
    sourceRunId: args.sourceRunId,
    relation: args.relation,
    mode: args.relation === 'fork' ? (args.mode ?? 'full') : null,
    fromMessageId: args.fromMessageId ?? null,
    outcome: args.outcome,
  })).digest('hex')
}

export async function buildSpawnPrompt(
  source: Run,
  relation: 'fork' | 'side',
  input: { mode?: 'full' | 'summary'; fromMessageId?: string | null },
  excerpt: (limit: number) => Promise<string>,
): Promise<string> {
  if (relation === 'fork' && input.mode !== 'summary') {
    const replay = (await excerpt(50)).slice(0, 8000)
    return `${source.prompt}${replay ? `\n\n${replay}` : ''}`
  }
  return `Thread forked from "${source.title ?? 'untitled thread'}"${relation === 'side' && input.fromMessageId ? ' at a message' : ''}:\n\n${(await excerpt(relation === 'side' ? 5 : 20)).slice(0, 6000)}`
}

type Sibling = {
  root: string; prompt: string; relation: 'fork' | 'side'; fromMessageId?: string | null
  dispatchKey: string | null; dispatchFingerprint: string | null; factoryExecution: FactoryExecutionEnvelope
}
type Placement = { agentId: string; deviceRepoId: string; queue: FactoryQueue }

async function cloudPlacement(client: PoolClient, source: Run, input: Sibling, model: RunModel): Promise<Placement> {
  const { userId, workspaceId, boundBotId, remoteUrl, issueId } = source
  const harness = source.agentDefinition?.harness
  if (!boundBotId || !remoteUrl || source.agentDefinition?.executor === 'eve_factory')
    throw new ComputerError(409, 'Cloud thread authority unavailable')
  if (harness !== 'codex' && harness !== 'claude_code') throw new ComputerError(409, 'Cloud thread model unavailable')
  const { ensureRecordedBotHarnessRuntime } = await import('./computer/bot-runtime-records')
  const actor = { userId, workspaceId }
  const runtime = await ensureRecordedBotHarnessRuntime(client, actor, boundBotId, harness, { freshTask: true })
  if (!runtime) throw new ComputerError(409, 'Cloud thread runtime unavailable')
  const repo = await ensureDeviceRepository(userId, runtime.deviceId, remoteUrl, client)
  return { agentId: runtime.agentId, deviceRepoId: repo.id,
    queue: async (tx, _owner, request, _bot, context) => (await import('./computer/queue-run')).queueCloudRun(pool, actor, {
      ...model, ...request, botId: boundBotId, issueId, title: '', body: '', forkPrompt: input.prompt,
      readOnly: context.readOnly, allowGitHubWrite: context.allowGitHubWrite, factoryExecution: context.factoryExecution,
      sourceEventId: context.sourceEventId, withoutBot: source.botId === null,
      threadRunId: source.id, spawnThread: true, origin: 'web',
    }, tx, context) }
}

function localPlacement(source: Run, input: Sibling, model: RunModel): Placement {
  const definition = source.agentDefinition
  if (source.boundBotId || source.deviceKind !== 'local' ||
      ((definition.taskCompute || definition.taskMachine) && !isMovedE2BThread(source)))
    throw new ComputerError(409, 'Cloud thread authority unavailable')
  if (!source.localAgentId || !source.deviceRepoId || !source.remoteUrl || definition.executor === 'eve_factory')
    throw new ComputerError(409, 'Local thread runtime unavailable')
  return { agentId: source.localAgentId, deviceRepoId: source.deviceRepoId,
    queue: async (tx, owner, request, bot, context) => (await import('./agent-runs')).queueFactoryRun(
      tx, owner, request, bot, context, undefined, {
        ...model, threadRunId: source.id, origin: 'web', pinnedDeviceId: source.deviceId,
        sibling: { parentRunId: input.root, prompt: input.prompt },
      }) }
}

/** The caller owns the parent and request locks. Admit a separate task, then
 * link the actual queued worker to that parent in the same transaction. */
export async function queueThreadSibling(client: PoolClient, source: Run, input: Sibling) {
  const { userId, workspaceId, issueId, botId } = source
  const { threadRunModel } = await import('./computer/run-model')
  const model = threadRunModel(source.agentDefinition)
  const cloud = source.deviceKind === 'cloud'
  if (!model) throw new ComputerError(409, cloud ? 'Cloud thread model unavailable' : 'Local thread model unavailable')
  const placement = cloud ? await cloudPlacement(client, source, input, model) : localPlacement(source, input, model)
  const sourceEventId = randomUUID()
  await client.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload,tier,"deliveredAt")
    VALUES ($1,$2,$3,$4,'user_message',$5,$6,'background',now())`, [sourceEventId, userId, botId, issueId,
    `thread-branch:${sourceEventId}`, { source: 'thread_branch', text: source.title || 'Branch the selected task',
      // Preserve an explicit device pin as the new task's own destination.
      ...(!cloud && source.devicePinned ? { taskDestination: { kind: 'device', deviceId: source.deviceId } } : {}),
      parentRunId: input.root, sourceRunId: source.id, sourceMessageId: input.fromMessageId ?? null,
      relation: input.relation, factoryExecution: input.factoryExecution }])
  const { queueFactoryTask } = await import('./factory/task-dispatch')
  const { runId } = await queueFactoryTask(pool, userId, {
    ...placement, issueId, botId, sourceEventId, key: `thread-branch:${sourceEventId}`, independent: true,
    selection: { sourceRunId: source.id, model, fingerprint: input.dispatchFingerprint },
  }, { client })
  const { rows: [run] } = await client.query<Run>(...linkQueuedSibling({ ownerId: userId, workspaceId, issueId }, runId, input))
  if (!run) throw new ComputerError(409, 'Thread admission unavailable')
  return run
}

export async function wakeSpawnedChild(
  userId: string,
  run: Run,
  route: 'replay' | 'cloud' | 'local',
): Promise<Run> {
  if (route === 'replay') {
    const provider = run.agentDefinition?.taskCompute?.provider
    if (provider && run.status === 'failed' && run.error === taskProviderUnavailableMessage(provider)) {
      throw new ComputerError(503, run.error)
    }
    if (run.status === 'failed' && run.error === TaskWorkspaceArchiveUnavailable.code) throw new TaskWorkspaceArchiveUnavailable()
    return run
  }
  // Wake the child's execution: a device run pings its device; a cloud run gets a machine claim.
  if (run.workspaceId && (route === 'cloud' || !run.deviceId)) {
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
  // Both admission writers register their own list and panel invalidations
  // on the transaction that persisted the child.
  return run
}
