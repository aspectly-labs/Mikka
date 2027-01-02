import 'server-only'
import type { PoolClient } from 'pg'
import { isDeepStrictEqual } from 'node:util'
import { AgentProfileError, type AgentProfileScope } from './agent-profile-definition'
import { DEFAULT_WORKER_ROUTING, savedWorkerRouting, type WorkerRouting } from './worker-contract'
import { CORE_FACTORY_BLUEPRINT, flattenBlueprintStages } from './blueprint-spec'
import type { FactoryStage } from './contract'
import { deviceModel, sameModelSource, type OrderHarness } from '../model-order-plan'
import type { TaskDestination } from '../task-destination'
import type { TaskRunSettings } from '../task-run-settings-schema'

type Db = Pick<PoolClient, 'query'>
type Row = {id:string;version:number;routing:unknown}
export type WorkerPreference = {version:number;routing:WorkerRouting}
export type WorkerChoice =
  | { workerId: string; machine: TaskDestination; harness: OrderHarness; source: NonNullable<WorkerRouting['source']>; model: NonNullable<TaskRunSettings['model']> }
  | { workerId: string; machine: Extract<TaskDestination, { kind: 'device' }>; harness: 'cursor'; source: { kind: 'local_cli' }; model: NonNullable<TaskRunSettings['model']> }

export async function workerPreferences(db:Db, scope:AgentProfileScope, id?:string) {
  const result=await db.query<Row>(`SELECT worker_id AS id,version,routing FROM factory_worker_routes
    WHERE owner_id=$1 AND workspace_id=$2 AND ($3::text IS NULL OR worker_id=$3)`, [scope.ownerId,scope.workspaceId,id??null])
  // A partial assignment is unusable. The owner can still open the editor
  // and replace it at the recorded version, without a guessed destination.
  return new Map(result.rows.map(row=>{
    const parsed=savedWorkerRouting.safeParse(row.routing)
    return [row.id,{version:row.version,routing:parsed.success ? parsed.data : DEFAULT_WORKER_ROUTING}]
  }))
}

export async function saveWorkerRoute(tx:PoolClient, scope:AgentProfileScope, id:string, input:WorkerRouting, expected?:number) {
  const routing=savedWorkerRouting.parse(input)
  const {harness,model,effort,source}=routing
  if (harness !== 'inherit' && source?.kind === 'local_cli') {
    const { readLocalCliModels } = await import('../local-cli-models')
    const offers = await readLocalCliModels(tx, scope.ownerId, harness, routing.agentId!, routing.deviceId)
    if (!offers.length) throw new AgentProfileError('agentHarnessMissing')
    const selected = offers.find(option => option.model === model)
    if (!selected || (effort ? !selected.efforts.includes(effort) : selected.efforts.length))
      throw new AgentProfileError('agentProfileModelUnavailable')
  } else if(harness!=='inherit'){
    const { orderCandidates }=await import('../model-order-candidates')
    const choices=await orderCandidates(tx,scope,{includeSubscriptionCapabilities:true})
    const selected=choices.find(option=>option.harness===harness && option.model===model && source && sameModelSource(option.source,source))
    const efforts=selected?.capabilities?.efforts
    if (!selected || (effort ? !efforts?.includes(effort) : efforts?.length)) throw new AgentProfileError('agentProfileModelUnavailable')
    if (routing.place === 'device') {
      const {poolDevices}=await import('../model-order')
      const device=(await poolDevices(tx,scope.ownerId)).find(item=>item.id===routing.deviceId)
      if (!device || !deviceModel(device,{id,model:selected.model,harness:selected.harness,source:selected.source}))
        throw new AgentProfileError('agentHarnessMissing')
      const allowed=await tx.query(`SELECT 1 FROM agents a JOIN devices d ON d.id=a."deviceId" AND d."ownerId"=a."userId"
        WHERE a.id=$1 AND a."userId"=$2 AND d.id=$3 AND a.harness=$4 AND d.kind='local' AND d.enabled
          AND d."removedAt" IS NULL FOR SHARE OF a,d`,[routing.agentId,scope.ownerId,routing.deviceId,harness])
      if(!allowed.rowCount) throw new AgentProfileError('agentHarnessMissing')
    } else {
      const { workerCloudAvailable }=await import('../model-order')
      if (!await workerCloudAvailable(tx,scope,selected)) throw new AgentProfileError('agentHarnessMissing')
    }
  }
  // Version 1 represents the unmodified built-in. The conditional update
  // also handles a concurrent first save. Custom Workers use the profile lock.
  const {rows:[row]}=await tx.query<Row>(`INSERT INTO factory_worker_routes (owner_id,workspace_id,worker_id,version,routing)
    SELECT $1,$2,$3,2,$4 WHERE $5::int IS NULL OR $5=1 OR EXISTS (
      SELECT 1 FROM factory_worker_routes WHERE owner_id=$1 AND workspace_id=$2 AND worker_id=$3 AND version=$5)
    ON CONFLICT (owner_id,workspace_id,worker_id) DO UPDATE SET version=factory_worker_routes.version+1,routing=excluded.routing
      WHERE $5 IS NULL OR factory_worker_routes.version=$5 RETURNING version`,
  [scope.ownerId,scope.workspaceId,id,JSON.stringify(routing),expected??null])
  if (!row) throw new AgentProfileError('agentProfileVersionConflict')
  return {version:row.version,routing}
}

export async function checkReplayRouting(tx:PoolClient,scope:AgentProfileScope,id:string,routing:WorkerRouting) {
  const saved=(await workerPreferences(tx,scope,id)).get(id)?.routing??DEFAULT_WORKER_ROUTING
  if (!isDeepStrictEqual(saved,routing)) throw new AgentProfileError('agentProfileRequestConflict')
}

export function stageWorkerId(stage:string, profileId?:string|null) {
  const slot=flattenBlueprintStages(CORE_FACTORY_BLUEPRINT).find(entry=>entry.ownedInternalStages.includes(stage as FactoryStage))
  if(!slot?.stage.workerId || !['spec','execute','review'].includes(stage)) return null
  return profileId && profileId !== 'default' ? profileId : slot.stage.workerId
}

/** Planner, implementer and reviewer assignments are independent. Each
 * stage uses its assigned custom Worker or falls back to the Blueprint built-in. */
export async function workerChoice(db:Db, scope:AgentProfileScope, stage:string, profileId?:string|null):Promise<WorkerChoice|undefined> {
  const id=stageWorkerId(stage,profileId)
  if(!id)return
  const routing=(await workerPreferences(db,scope,id)).get(id)?.routing
  if (!routing || routing.harness==='inherit') throw new AgentProfileError('workerSetupRequired')
  if (!routing.model || !routing.source) throw new AgentProfileError('agentProfileModelUnavailable')
  const model = { id: routing.model, ...(routing.effort ? { effort: routing.effort } : {}) }
  if (routing.harness === 'cursor') {
    if (routing.place !== 'device' || routing.source.kind !== 'local_cli') throw new AgentProfileError('agentProfileModelUnavailable')
    return { workerId: id, machine: { kind: 'device', deviceId: routing.deviceId!, agentId: routing.agentId! }, harness: 'cursor', source: routing.source, model }
  }
  const machine: TaskDestination = routing.place === 'device'
    ? { kind: 'device', deviceId: routing.deviceId!, agentId: routing.agentId! } : { kind: 'cloud' }
  return { workerId: id, machine, harness: routing.harness, source: routing.source, model }
}
