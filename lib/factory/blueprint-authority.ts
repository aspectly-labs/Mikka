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
  const exit = evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {currentInternalStage:stage,outcome,acceptedDelivery})
  if (exit.nextInternalStage || exit.matchedTransition.to !== 'completed') throw new FactoryError('factoryTransition')
  return {...path.data, transitionIds:[...path.data.transitionIds,...exit.transitionIds]}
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

// Revalidate at claim and immediately before a machine starts. No database
// lookup by thread title, latest run, or inferred worker is sufficient.
export async function authorizeBlueprintWorker(tx:Pick<PoolClient,'query'>, input:{
  userId:string;workspaceId:string;runId:string;deviceId?:string
}):Promise<BlueprintGrant|null> {
  const {rows}=await tx.query<{taskId:string;attemptId:string;stage:string;blueprint:unknown;profileId:string|null}>(`
    SELECT t.id AS "taskId",a.id AS "attemptId",t.stage,a.output->'blueprint' AS blueprint,
      r."agentDefinition"#>>'{agentProfile,profileId}' AS "profileId"
    FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id AND a.id=t."attemptId"
      AND a.stage=t.stage AND a."candidateId" IS NOT DISTINCT FROM t."candidateId"
    JOIN agent_runs r ON r.id=a."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
      AND r."issueId" IS NOT DISTINCT FROM t."issueId"
      AND (r."botId" IS NOT DISTINCT FROM t."botId" OR (t."issueId" IS NOT NULL AND t."botId" IS NOT NULL
        AND EXISTS (SELECT 1 FROM computer_run_bindings cb JOIN bots rb ON rb.id=cb."botId"
          AND rb."ownerId"=cb."ownerId" AND rb."workspaceId"=cb."workspaceId" AND rb."archivedAt" IS NULL
          WHERE cb."runId"=r.id AND cb."botId"=r."botId" AND cb."workspaceId"=t."workspaceId" AND cb."ownerId"=t."userId")))
    WHERE r.id=$1 AND t."userId"=$2 AND t."workspaceId"=$3 AND ($4::uuid IS NULL OR r."deviceId"=$4)
      AND r."deletedAt" IS NULL AND r."stopRequestedAt" IS NULL AND r."threadReplacedBy" IS NULL
      AND ((a.stage='execute' AND r.kind IN ('implement','fix')) OR (a.stage='spec' AND r.kind='plan')
        OR (a.stage='review' AND r.kind='acceptance'))
      AND r."finishedAt" IS NULL AND r."conversationArchivedAt" IS NULL
      AND (t."botId" IS NULL OR EXISTS (SELECT 1 FROM bots b WHERE b.id=t."botId"
        AND b."workspaceId"=t."workspaceId" AND b."ownerId"=t."userId" AND b."archivedAt" IS NULL))
      AND ((t."issueId" IS NOT NULL AND t.status='running' AND a.status='running'
        AND a.output->>'requestEpoch'=t."sourceEventId"::text AND (t."threadId" IS NULL OR t."threadId"=r.thread_id))
        OR (t."issueId" IS NULL AND t."threadId"=r.thread_id AND t.reason='direct_turn'
          AND t.status IN ('pending','running') AND a.status IN ('pending','running')
          AND EXISTS (SELECT 1 FROM threads th WHERE th.id=t."threadId" AND th.owner_id=t."userId"
            AND th.workspace_id=t."workspaceId" AND th.bot_id=t."botId" AND th.kind='work' AND th.archived_at IS NULL)
          AND EXISTS (SELECT 1 FROM factory_attempts prior WHERE prior."taskId"=t.id
            AND prior.id::text=a.output->>'foremanEventId' AND prior.position<a.position
            AND prior.stage='clarify' AND prior.status='passed' AND prior.output->>'foremanOutcome'='execution'
            AND prior.output->'delegation'->>'stage'=a.stage
            AND prior.output->'delegation'->>'digest'=a.output->'blueprint'->>'digest')))
      FOR UPDATE OF t,a`,[input.runId,input.userId,input.workspaceId,input.deviceId??null])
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
