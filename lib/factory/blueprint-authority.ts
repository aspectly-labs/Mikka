import { lockedWorkerRuns, type GrantUse, type WorkerBinding } from '../tenant-data/blueprint-grants'
import 'server-only'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { blueprintDigest, CORE_FACTORY_BLUEPRINT, flattenBlueprintStages, type FactoryBlueprint } from './blueprint-spec'
import { FactoryError, type FactoryOutcome, type FactoryStage } from './contract'
import { evaluateBlueprintNextStage } from './blueprint-engine'

const dispatchable = z.enum(['spec','execute','review'])
const receiptSchema = z.object({
  digest: z.string(),
  transitionIds: z.array(z.string()),
  // A retry resumes its authorized stage. It does not traverse an edge again.
  resumedVia: z.string().optional(),
})
export type BlueprintGrant = {
  taskId:string; attemptId:string; stage:z.infer<typeof dispatchable>; workerId:string; digest:string
}

const definitionDigest = blueprintDigest(CORE_FACTORY_BLUEPRINT)

// The graph selects both the arriving edge and the stage's Worker. A task
// status, a run kind or a model selection alone never grants permission.
export function blueprintWorker(stage:unknown, receipt:unknown, definition:FactoryBlueprint=CORE_FACTORY_BLUEPRINT) {
  const parsed=dispatchable.safeParse(stage)
  const path=receiptSchema.safeParse(receipt)
  if (!parsed.success || !path.success || path.data.digest !==
      (definition===CORE_FACTORY_BLUEPRINT ? definitionDigest : blueprintDigest(definition)))
    throw new FactoryError('factoryTransition')
  const current=flattenBlueprintStages(definition).find(entry=>entry.ownedInternalStages.includes(parsed.data))
  const via=path.data.transitionIds.at(-1) ?? path.data.resumedVia
  const source=definition.stages.find(node=>node.to.some((_,index)=>node.id+':'+index===via))
  const edge=source?.to.find((_,index)=>source.id+':'+index===via)
  if (!current?.stage.workerId || !via || !edge || edge.to!==current.stage.id ||
      (path.data.transitionIds.length>0 && path.data.resumedVia))
    throw new FactoryError('factoryTransition')
  return {stage:parsed.data,workerId:current.stage.workerId,digest:path.data.digest,via}
}

export function resumeWorker(stage:unknown, receipt:unknown) {
  const decision=blueprintWorker(stage, receipt)
  return { digest:decision.digest, transitionIds:[], resumedVia:decision.via }
}

/** Acceptance closes a handoff. A merged repository also passes the publication gate.
 * Record that exit here while custody and evidence are locked, never during a GET. */
export function completedPath(receipt: unknown, stage: FactoryStage, outcome: FactoryOutcome, acceptedDelivery: boolean) {
  const path = receiptSchema.safeParse(receipt)
  if (!path.success || path.data.digest !== definitionDigest) throw new FactoryError('factoryTransition')
  return {...path.data, transitionIds:[...path.data.transitionIds, ...completionEdges(CORE_FACTORY_BLUEPRINT, stage, outcome, acceptedDelivery)]}
}

function completionEdges(definition: FactoryBlueprint, stage: FactoryStage, outcome: FactoryOutcome, acceptedDelivery: boolean) {
  const exit = evaluateBlueprintNextStage(definition, {currentInternalStage:stage,outcome,acceptedDelivery})
  if (exit.nextInternalStage || exit.matchedTransition.to !== 'completed' || !exit.transitionIds.length)
    throw new FactoryError('factoryTransition')
  return exit.transitionIds
}

// The completed receipt includes both arrival and exit. A new owner's turn
// can reference the original Worker only after verifying the entire exit.
// The completed attempt itself can never be dispatched again.
export function answeredWorker(receipt: z.infer<typeof receiptSchema>, definition: FactoryBlueprint) {
  const exit = completionEdges(definition, 'execute', 'answer', false)
  const end = receipt.transitionIds.length - exit.length
  if (end < 0 || exit.some((id, index) => receipt.transitionIds[end + index] !== id))
    throw new FactoryError('factoryTransition')
  return blueprintWorker('execute', { ...receipt, transitionIds:receipt.transitionIds.slice(0,end) }, definition)
}

// Dispatch holds the task lock. Read the authorized attempt itself before
// calling an adapter, reserving a machine or constructing an agent run.
export async function requirePendingBlueprintWorker(tx:PoolClient, task:{id:string;attemptId:string;stage:string;sourceEventId:string}) {
  const {rows:[attempt]}=await tx.query<{blueprint:unknown}>(`SELECT a.output->'blueprint' AS blueprint
    FROM factory_attempts a WHERE a.id=$1 AND a."taskId"=$2 AND a.stage=$3 AND a.status='pending'
      AND a."runId" IS NULL AND a.output->>'requestEpoch'=$4 FOR UPDATE`,
  [task.attemptId,task.id,task.stage,task.sourceEventId])
  return blueprintWorker(task.stage,attempt?.blueprint)
}

// Revalidate against the same worker binding at queue, claim and machine startup.
export function authorizeBlueprintWorker(tx: Pick<PoolClient,'query'>, input: WorkerBinding) {
  return currentGrant(tx, input, 'launch')
}

// A quota pause cannot launch work. Only the retry transaction may transfer
// its existing grant to an admitted successor on the original machine.
export function authorizeQuotaRecovery(tx: Pick<PoolClient,'query'>, input: WorkerBinding) {
  return currentGrant(tx, input, 'quota')
}

// This validates the failed source only. A recovery worker needs its own
// normal launch grant after the transaction adopts the replacement run.
export function authorizeProviderRecovery(tx: Pick<PoolClient,'query'>, input: WorkerBinding) {
  return currentGrant(tx, input, 'provider')
}

async function currentGrant(tx: Pick<PoolClient,'query'>, input: WorkerBinding, use: GrantUse): Promise<BlueprintGrant | null> {
  const rows = await lockedWorkerRuns(tx, input, use)
  const current=rows[0]
  if(rows.length!==1 || !current)return null
  try {
    const {stage,workerId,digest}=blueprintWorker(current.stage,current.blueprint)
    const profile=stage==='execute' ? current.profileId : null
    if (profile && profile!=='default' && !z.uuid().safeParse(profile).success) return null
    return {taskId:current.taskId,attemptId:current.attemptId,stage,workerId:profile && profile!=='default'?profile:workerId,digest}
  } catch(error) {
    if(error instanceof FactoryError)return null
    throw error
  }
}
