import 'server-only'
import type { PoolClient } from 'pg'
import { isDeepStrictEqual } from 'node:util'
import { AgentProfileError, type AgentProfileScope } from './agent-profile-definition'
import { DEFAULT_WORKER_ROUTING, savedWorkerRouting, type WorkerRouting } from './worker-contract'
import { CORE_FACTORY_BLUEPRINT, flattenBlueprintStages } from './blueprint-spec'
import type { FactoryStage } from './contract'
import { sameModelSource, type OrderHarness } from '../model-order-plan'
import type { TaskRunSettings } from '../task-run-settings-schema'

type Db = Pick<PoolClient, 'query'>
type Row = {id:string;version:number;routing:unknown}
export type WorkerPreference = {version:number;routing:WorkerRouting}
export type WorkerChoice = { workerId:string; harness:OrderHarness; source:NonNullable<WorkerRouting['source']>; model:NonNullable<TaskRunSettings['model']> }

export async function workerPreferences(db:Db, scope:AgentProfileScope, id?:string) {
  const result=await db.query<Row>(`SELECT worker_id AS id,version,routing FROM factory_worker_routes
    WHERE owner_id=$1 AND workspace_id=$2 AND ($3::text IS NULL OR worker_id=$3)`, [scope.ownerId,scope.workspaceId,id??null])
  return new Map(result.rows.map(row=>[row.id,{version:row.version,routing:savedWorkerRouting.parse(row.routing)}]))
}

export async function saveWorkerRoute(tx:PoolClient, scope:AgentProfileScope, id:string, input:WorkerRouting, expected?:number) {
  const routing=savedWorkerRouting.parse(input)
  const {harness,model,effort,source}=routing
  if(harness!=='inherit'){
    const { orderCandidates }=await import('../model-order-candidates')
    const choices=await orderCandidates(tx,scope,{includeSubscriptionCapabilities:true})
    if (!source || !choices.some(option=>option.harness===harness && option.model===model && sameModelSource(option.source,source) &&
        (!effort || option.capabilities?.efforts.includes(effort)))) throw new AgentProfileError('agentProfileModelUnavailable')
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
  return stage==='execute' && profileId && profileId!=='default' ? profileId : slot.stage.workerId
}

/** The slot belongs to the active Blueprint. Only its implementer can be
 * replaced by an explicitly assigned custom Worker. Never infer a Worker
 * from a harness name, a previously finished stage, or a partial selection. */
export async function workerChoice(db:Db, scope:AgentProfileScope, stage:string, profileId?:string|null):Promise<WorkerChoice|undefined> {
  const id=stageWorkerId(stage,profileId)
  if(!id)return
  const routing=(await workerPreferences(db,scope,id)).get(id)?.routing
  if (!routing || routing.harness==='inherit') return
  if (!routing.model || !routing.source || routing.harness==='eve_factory') throw new AgentProfileError('agentProfileModelUnavailable')
  return {workerId:id,harness:routing.harness,source:routing.source,model:{id:routing.model,...(routing.effort?{effort:routing.effort}:{})}}
}
