import 'server-only'
import { and, eq } from 'drizzle-orm'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool } from '@/lib/db'
import { agents } from '@/lib/db/schema'
import { workerModelDispatchFromTarget, type WorkerModelDispatch } from '@/lib/agent-kit/worker'
import type { AgentExecution } from '@/lib/agent-kit/store'
import type { RunModel } from '@/lib/computer/run-model'
import { issueForUser } from '@/lib/issue-access'
import type { RunOrigin, RunOriginRef } from '@/lib/run-origin'
import { safeErrorSummary } from '@/lib/primitives/cleanup'

export type LocalDispatchInput = {
  issueId: string
  agentId: string
  repo: string
  note?: string
  requestKey?: string
  /** Required (lib/computer/run-model.ts): a new run's from 优先使用的模型, a thread's next run its own; never left to the CLI. */
  model: string
  /** The host's original selection policy, never inferred from the required model argument. */
  modelDispatch?: WorkerModelDispatch
  agentProfile?: RunModel['agentProfile']
  policyCeiling?: RunModel['policyCeiling']
  /** The run this one continues, named when the model is missing. */
  threadRunId?: string
  refreshTaskEnvironment?: true
  pinnedDeviceId?: string
  readOnly?: boolean
  /** The API key the 优先使用的模型 entry names; the run uses it only when it may (lib/run-credential-source.ts). */
  apiKeyId?: string
  /** Exact server-selected identity; reauthorized for this owner, Agent and workspace at queue time. */
  subscriptionBindingId?: string
}

/** What the host already decided for a Factory run: its model and credential (lib/computer/run-model.ts), the computer it is pinned to, read-only. */
export type FactoryRunSelection = {
  threadRunId?: string
  model?: string
  subscriptionBindingId?: string
  apiKeyId?: string
  modelDispatch?: WorkerModelDispatch
  agentProfile?: RunModel['agentProfile']
  policyCeiling?: RunModel['policyCeiling']
  pinnedDeviceId?: string
  readOnly?: boolean
  execution?: AgentExecution
  /** Entry provenance the host already knows; not part of any dispatch digest. */
  origin?: RunOrigin
  originRef?: RunOriginRef | null
}

/** Use the Worker's exact selection or the recorded source of a retry. */
export async function factoryRunModel(
  userId: string,
  botId: string | null,
  agentId: string,
  chosen: Omit<FactoryRunSelection, 'execution' | 'pinnedDeviceId' | 'readOnly'>,
  source: Parameters<typeof import('@/lib/computer/run-model').threadRunModel>[0],
  profileId?: string,
  stage: string = 'execute',
  issueId?: string,
  transaction?: import('pg').PoolClient,
) {
  const { threadRunModel } = await import('@/lib/computer/run-model')
  if (profileId && chosen.model && chosen.agentProfile?.profileId !== profileId) throw new ActionFailureError('runInvalid')
  if (chosen.model?.trim()) {
    return {
      model: chosen.model,
      ...(chosen.subscriptionBindingId ? { subscriptionBindingId: chosen.subscriptionBindingId } : {}),
      ...(chosen.apiKeyId ? { apiKeyId: chosen.apiKeyId } : {}),
      ...(chosen.modelDispatch ? { modelDispatch: chosen.modelDispatch } : {}),
      ...(chosen.agentProfile ? { agentProfile: chosen.agentProfile } : {}),
      ...(chosen.policyCeiling ? { policyCeiling: chosen.policyCeiling } : {}),
    }
  }
  const kept = threadRunModel(source)
  if (kept) {
    if (profileId && kept.agentProfile?.profileId !== profileId) throw new ActionFailureError('runInvalid')
    return kept
  }
  const [agent] = await db.select({ id: agents.id, deviceId: agents.deviceId, harness: agents.harness }).from(agents).where(and(eq(agents.id, agentId), eq(agents.userId, userId))).limit(1)
  if (!agent?.deviceId || (agent.harness !== 'codex' && agent.harness !== 'claude_code')) throw new ActionFailureError('runModelMissing')
  const task = issueId ? await issueForUser(userId, issueId) : null
  const workspaceId = task?.workspaceId
  if (!workspaceId || task?.ownershipState !== 'bound') throw new ActionFailureError('runModelMissing')
  if (botId) {
    let botWorkspaceId: string | null = null
    try {
      botWorkspaceId = await (await import('@/lib/execution-settings')).executionWorkspace(userId, botId)
    } catch (error) {
      console.warn('[agent-runs-dispatch] Bot execution workspace lookup failed; failing closed', {
        botId,
        ...safeErrorSummary(error),
      })
    }
    if (botWorkspaceId !== workspaceId) throw new ActionFailureError('runInvalid', { reason: 'botUnavailable' })
  }
  const { target, agentProfile, selectionMode } = await (await import('@/lib/factory/agent-profile')).resolveAgentProfileDispatch(pool,
    { ownerId: userId, workspaceId, botId }, { issueId: issueId!, stage, profileId, agentId: agent.id, deviceId: agent.deviceId, location: 'local', asked: { harness: agent.harness } }, { transaction })
  if (target.kind !== 'device' || target.agentId !== agent.id) throw new ActionFailureError('runModelMissing')
  return {
    model: target.model,
    agentProfile,
    modelDispatch: workerModelDispatchFromTarget(target, { mode: selectionMode ?? 'preference', location: 'local' }),
    ...(target.subscriptionBindingId ? { subscriptionBindingId: target.subscriptionBindingId } : {}),
    ...(target.entry.source.kind === 'api_key' ? { apiKeyId: target.entry.source.keyId } : {}),
    ...(chosen.policyCeiling ? { policyCeiling: chosen.policyCeiling } : {}),
  }
}
