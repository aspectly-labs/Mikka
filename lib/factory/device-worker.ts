import 'server-only'
import type { PoolClient } from 'pg'
import { taskDestinationSchema } from '../task-destination'
import { AgentProfileError } from './agent-profile-definition'
import { agentProfileReferenceSchema } from './agent-profile-reference'
import { FactoryError } from './contract'
import type { FactoryDispatchInput } from './dispatch-schema'
import { plannedImplementer } from './profile-request'
import { assignedTaskWorker } from '../coordinator/task-worker'

/** Select the policy lock for the actual Worker. The unlocked task read is
 * only a hint. The host locks and rechecks the binding and Blueprint before
 * the queue revalidates this exact Agent, repository, model and device. */
export async function deviceWorkerAdmission(tx: PoolClient, userId: string, botId: string | null, input: FactoryDispatchInput) {
  const { binding, deviceRepoId, agentId } = input
  const { rows: [source] } = await tx.query<{ stage: string; workspaceId: string; sourceEventId: string; profile: unknown; destination: unknown }>(
    `SELECT t.stage,t."workspaceId",t."sourceEventId",
      CASE WHEN t.stage='spec' THEN e.payload->'plannerId' WHEN t.stage='execute' THEN e.payload->'profileId' END AS profile,e.payload->'taskDestination' AS destination
    FROM factory_tasks t JOIN coordinator_events e ON e.id=t."sourceEventId" AND e."userId"=t."userId"
      AND e."botId" IS NOT DISTINCT FROM t."botId" AND (e."issueId" IS NULL OR e."issueId"=t."issueId")
    WHERE t.id=$1 AND t."userId"=$2 AND t."botId" IS NOT DISTINCT FROM $3::uuid AND t."issueId"=$4
      AND t."attemptId"=$5 AND t.revision=$6 AND t.status='pending'`,
    [binding.taskId, userId, botId, binding.issueId, binding.attemptId, binding.revision])
  if (!source) return
  const assigned = source.stage === 'execute'
    ? await plannedImplementer(tx, { id: binding.taskId, sourceEventId: source.sourceEventId }) : undefined
  const explicit = agentProfileReferenceSchema.safeParse(source.profile).data
  if (source.profile != null && !explicit) throw new FactoryError('factorySourceMismatch')
  const { profileId, worker } = await assignedTaskWorker(tx, { ownerId: userId, workspaceId: source.workspaceId, botId },
    source.stage, assigned ?? explicit)
  const pin = taskDestinationSchema.safeParse(source.destination).data
  if (source.destination != null && pin?.kind !== 'device') throw new FactoryError('factorySourceMismatch')
  if (!worker) throw new AgentProfileError('workerSetupRequired')
  if (worker.machine.kind!=='device' || !worker.machine.agentId ||
      (pin?.kind==='device' && (pin.deviceId!==worker.machine.deviceId || (pin.agentId && pin.agentId!==worker.machine.agentId))))
    throw new FactoryError('factorySourceMismatch')
  // A registered checkout cannot select another device. An internal caller
  // that already has an Agent must refer to this same computer.
  const {rows:[target]}=await tx.query<{id:string}>(`SELECT a.id FROM agents a
    JOIN device_repos r ON r."deviceId"=a."deviceId" AND r."userId"=a."userId"
    WHERE a."userId"=$1 AND r.id=$2 AND a.harness=$3 AND a."deviceId"=$4 AND a.id=$5
      AND ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM agents supplied
        WHERE supplied.id=$6 AND supplied."deviceId"=a."deviceId" AND supplied."userId"=a."userId"))`,
    [userId,deviceRepoId,worker.harness,worker.machine.deviceId,worker.machine.agentId,agentId])
  if(!target) throw new AgentProfileError('agentHarnessMissing')
  return { agentId: target.id, profileId }
}
