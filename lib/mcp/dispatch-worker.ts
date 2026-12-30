import 'server-only'
import { and, eq, isNull } from 'drizzle-orm'
import { ActionFailureError } from '../action-error'
import { workerModelDispatchFromTarget } from '../agent-kit/worker'
import { chatBotId } from '../coordinator/coordinator-bot'
import { initialTaskWorker } from '../coordinator/task-worker'
import { db, pool } from '../db'
import { agents, devices } from '../db/schema'
import { plannedImplementer } from '../factory/profile-request'
import { AgentProfileError, resolveAgentProfileDispatch } from '../factory/agent-profile'
import { agentProfileReferenceSchema } from '../factory/agent-profile-reference'
import { blueprintWorker } from '../factory/blueprint-authority'
import { FactoryError } from '../factory/contract'
import type { TaskThreadRun } from '../thread-dispatch'
import { taskDestinationSchema } from '../task-destination'
import { pendingComputerDispatch } from '../tenant-data/computer-task'

// MCP identifies a computer. Only the assigned Worker selects the Agent there.
export async function mcpWorker(ownerId: string, workspaceId: string,
  input: { issueId: string; agentId: string; repo: string }, previous: TaskThreadRun | null) {
  if (previous) {
    if (!previous.runModel) throw new ActionFailureError('threadModelUnavailable')
    return { botId: await chatBotId(ownerId, previous.botId, workspaceId), selection: {
      ...previous.runModel, agentId: previous.agentId, repo: previous.remoteUrl ?? input.repo,
      threadRunId: previous.id, readOnly: previous.readOnly,
    } }
  }
  const { issueId, agentId } = input
  const [agent] = await db.select({ deviceId: devices.id, harness: agents.harness }).from(agents)
    .innerJoin(devices, eq(devices.id, agents.deviceId)).where(and(eq(agents.id, agentId), eq(agents.userId, ownerId),
      eq(devices.ownerId, ownerId), eq(devices.kind, 'local'), eq(devices.enabled, true), isNull(devices.removedAt))).limit(1)
  if (!agent || (agent.harness !== 'codex' && agent.harness !== 'claude_code')) throw new ActionFailureError('agentNoDevice')
  const pending = await pendingComputerDispatch(pool, { ownerId, workspaceId }, issueId)
  if (!pending) throw new FactoryError('factoryNotFound')
  const stage = pending.active ? blueprintWorker(pending.stage, pending.blueprint).stage : undefined
  if (stage === 'review') throw new FactoryError('factoryTransition')
  const source = pending.payload
  if ((pending.active || source) && (!pending.ready || !pending.botId || !source ||
      Object.hasOwn(source, 'schedule') || Object.hasOwn(source, 'taskCommand')))
    throw new FactoryError('factorySourceMismatch')
  const pin = taskDestinationSchema.safeParse(source?.taskDestination).data
  if (source && Object.hasOwn(source, 'taskDestination') && (pin?.kind !== 'device' || pin.deviceId !== agent.deviceId))
    throw new ActionFailureError('runInvalid', { reason: 'taskDestinationMismatch' })
  const selected = (field: 'profileId' | 'plannerId') => {
    if (!source || !Object.hasOwn(source, field)) return
    const id = agentProfileReferenceSchema.safeParse(source[field]).data
    if (!id) throw new FactoryError('factorySourceMismatch')
    return id
  }
  const assigned = stage === 'execute' && pending.taskId && pending.sourceEventId
    ? await plannedImplementer(pool, { id: pending.taskId, sourceEventId: pending.sourceEventId }) : undefined
  const botId = await chatBotId(ownerId, pending.active ? pending.botId : null, workspaceId)
  if (source && pending.botId !== botId) throw new FactoryError('factorySourceMismatch')
  const scope = { ownerId, workspaceId, botId }
  const worker = await initialTaskWorker(pool, scope, {
    issueId, needsSpec: stage === 'spec', profileId: assigned ?? selected('profileId'),
    plannerId: assigned ? undefined : selected('plannerId'),
  })
  if (stage ? worker.stage !== stage : worker.needsSpec) throw new FactoryError('factoryStale')
  if (!worker.machine || !worker.asked) throw new AgentProfileError('workerSetupRequired')
  if (worker.machine.kind !== 'device' || worker.machine.deviceId !== agent.deviceId)
    throw new AgentProfileError('agentProfilePinConflict')
  const { target, agentProfile, selectionMode } = await resolveAgentProfileDispatch(pool, scope, {
    issueId, stage: worker.stage, profileId: worker.profileId,
    location: 'local', deviceId: agent.deviceId, agentId: worker.machine.agentId,
    asked: worker.asked, requestedModel: worker.model,
  })
  if (target.kind !== 'device' || target.deviceId !== agent.deviceId || target.agentId !== worker.machine.agentId)
    throw new ActionFailureError('runModelMissing')
  if (pin?.kind === 'device' && pin.agentId && target.agentId !== pin.agentId)
    throw new ActionFailureError('runInvalid', { reason: 'taskDestinationMismatch' })
  return { botId, pending, selection: {
    agentId: target.agentId, pinnedDeviceId: agent.deviceId, needsSpec: worker.needsSpec, model: target.model, agentProfile,
    modelDispatch: workerModelDispatchFromTarget(target, { mode: selectionMode ?? 'preference', location: 'local' }),
    ...(target.subscriptionBindingId ? { subscriptionBindingId: target.subscriptionBindingId } : {}),
    ...(target.entry.source.kind === 'api_key' ? { apiKeyId: target.entry.source.keyId } : {}),
  } }
}
