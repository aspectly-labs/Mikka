import 'server-only'
import type { PoolClient } from 'pg'
import { taskDestinationSchema } from '../task-destination'
import { AgentProfileError } from './agent-profile-definition'
import { agentProfileReferenceSchema } from './agent-profile-reference'
import { FactoryError } from './contract'
import type { FactoryDispatchInput } from './dispatch-schema'
import { assignedTaskWorker } from '../coordinator/task-worker'

/** Select the policy lock for the actual Worker. The unlocked task read is
 * only a hint. The host locks and rechecks the binding and Blueprint before
 * the queue revalidates this exact Agent, repository, model and device. */
export async function deviceWorkerAdmission(tx: PoolClient, userId: string, botId: string | null, input: FactoryDispatchInput) {
  const { binding, deviceRepoId, agentId } = input
  const { rows: [source] } = await tx.query<{ stage: string; workspaceId: string; profile: unknown; destination: unknown }>(
    `SELECT t.stage,t."workspaceId",e.payload->'profileId' AS profile,e.payload->'taskDestination' AS destination
    FROM factory_tasks t JOIN coordinator_events e ON e.id=t."sourceEventId" AND e."userId"=t."userId"
      AND e."botId" IS NOT DISTINCT FROM t."botId" AND (e."issueId" IS NULL OR e."issueId"=t."issueId")
    WHERE t.id=$1 AND t."userId"=$2 AND t."botId" IS NOT DISTINCT FROM $3::uuid AND t."issueId"=$4
      AND t."attemptId"=$5 AND t.revision=$6 AND t.status='pending'`,
    [binding.taskId, userId, botId, binding.issueId, binding.attemptId, binding.revision])
  if (!source) return
  const explicit = agentProfileReferenceSchema.safeParse(source.profile).data
  if (source.profile != null && !explicit) throw new FactoryError('factorySourceMismatch')
  const { profileId, worker } = await assignedTaskWorker(tx, { ownerId: userId, workspaceId: source.workspaceId, botId },
    source.stage, explicit ?? input.profileId)
  const pin = taskDestinationSchema.safeParse(source.destination).data
  if (source.destination != null && pin?.kind !== 'device') throw new FactoryError('factorySourceMismatch')
  if (!worker) {
    if (pin?.kind === 'device' && pin.agentId && pin.agentId !== agentId) throw new FactoryError('factorySourceMismatch')
    return { agentId, profileId }
  }
  // The tool identifies the computer by one of its registered Agents. It
  // cannot move the work to another device or override the stage harness.
  const { rows: [target] } = await tx.query<{ id: string; deviceId: string }>(
    `SELECT a.id,a."deviceId" FROM agents supplied
    JOIN device_repos r ON r.id=$3 AND r."userId"=supplied."userId" AND r."deviceId"=supplied."deviceId"
    JOIN agents a ON a."userId"=r."userId" AND a."deviceId"=r."deviceId" AND a.harness=$4
    WHERE supplied.id=$1 AND supplied."userId"=$2 ORDER BY a."createdAt",a.id LIMIT 1`,
    [agentId, userId, deviceRepoId, worker.harness])
  if (!target) throw new AgentProfileError('agentProfileModelUnavailable')
  if (pin?.kind === 'device' && (pin.deviceId !== target.deviceId || (pin.agentId && pin.agentId !== target.id)))
    throw new FactoryError('factorySourceMismatch')
  return { agentId: target.id, profileId }
}
