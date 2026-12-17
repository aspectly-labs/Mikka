import 'server-only'
import type { PoolClient } from 'pg'
import { pool } from '../db'
import type { WorkerDefinitionSnapshot } from '../agent-kit/worker'
import { threadRunModel } from '../computer/run-model'
import { queueFactoryRun } from '../agent-runs'
import { queueCloudRun } from '../computer/queue-run'
import { factoryEventId } from '../factory/event-id'
import { insertFactoryRoute } from '../factory/initial-route'
import { createFactoryDispatch, type FactoryQueue } from '../factory/dispatch'
import { factoryRuntimeForBot } from '../factory/runtime'
import { lockFactoryHostDispatch } from '../factory/task-dispatch'
import { routeSchema } from '../factory/contract'
import { withRequestedEffort } from '../task-run-settings'
import { ScheduleError } from './contract'
import type { DispatchInput } from './store'
import type { lockScheduledWorkSource } from './factory-source'

/** Existing issue-owned work keeps its original Factory, the chosen Thread and
 * its inherited steering permissions. An occurrence is never a human reply. */
export async function dispatchScheduledTask(tx: PoolClient, source: Awaited<ReturnType<typeof lockScheduledWorkSource>>,
  thread: {id:string; issueId:string}, input: DispatchInput) {
  const {userId, workspaceId, botId, environmentId, sourceEventId, scheduleId, definition}=source
  const task=definition.task
  if(task.kind!=='dispatch_task') throw new ScheduleError('scheduleReadAuthorityLost',403)
  const issueId=thread.issueId, title=task.title??definition.title
  await lockFactoryHostDispatch(tx,userId,issueId)
  const prior=(await tx.query<{runId:string}>(`SELECT r.id AS "runId" FROM factory_tasks f JOIN factory_events e
    ON e."taskId"=f.id AND e."eventId"=$5 JOIN agent_runs r ON r.id::text=e.result->>'runId' AND r."userId"=f."userId"
    AND r."workspaceId"=f."workspaceId" AND r."issueId"=f."issueId" AND r."botId"=f."botId"
    WHERE f."userId"=$1 AND f."issueId"=$2 AND f."sourceEventId"=$3 AND r.thread_id=$4 AND f.route->>'origin'='schedule'`,
    [userId,issueId,sourceEventId,thread.id,factoryEventId('scheduled-task-route',sourceEventId)])).rows[0]
  const result=(runId:string)=>({id:issueId,threadId:thread.id,runId,title,status:'queued',identifier:null,requestedBy:userId})
  if(prior)return result(prior.runId)
  const {rows:[last]}=await tx.query<{id:string;agentId:string;deviceId:string;deviceRepoId:string;kind:string;status:string;
     definition:WorkerDefinitionSnapshot;scopeVersion:number;runtimeBotId:string|null}>(`SELECT r.id,r."agentId",r."deviceId",r."deviceRepoId",d.kind,r.status,
      r."agentDefinition" AS definition,i."scopeVersion",b."botId" AS "runtimeBotId"
    FROM agent_runs r JOIN issues i ON i.id=r."issueId" AND i."ownershipState"='bound' AND i."workspaceId"=r."workspaceId"
    JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId" AND d.enabled
    LEFT JOIN computer_run_bindings b ON b."runId"=r.id AND b."workspaceId"=r."workspaceId" AND b."ownerId"=r."userId"
    WHERE r."userId"=$1 AND r."workspaceId"=$2 AND r."botId"=$3 AND r.thread_id=$4 AND r."issueId"=$5 AND r."deletedAt" IS NULL
    ORDER BY r."createdAt" DESC,r.id DESC LIMIT 1 FOR SHARE OF r,d`,[userId,workspaceId,botId,thread.id,issueId])
  if(!last || !last.definition?.projectExecution || last.definition.projectExecution.environment?.id!==environmentId)
    throw new ScheduleError('scheduleStandingTaskNotStarted',503)
  if(!['succeeded','completed','failed','stopped','cancelled'].includes(last.status) || (await tx.query(`SELECT 1 FROM factory_tasks
    WHERE "userId"=$1 AND "issueId"=$2 AND "botId"=$3 AND status NOT IN ('passed','cancelled','revoked') LIMIT 1`,[userId,issueId,botId])).rowCount)
    throw new ScheduleError('scheduleThreadBusy',409)
  const model=threadRunModel(last.definition)
  if(!model || (definition.model && definition.model.id!==model.model) || (task.agent && task.agent!==last.definition.harness) ||
     (task.profileId && task.profileId!==last.definition.agentProfile?.profileId) ||
     (definition.machineSize && last.definition.taskMachine?.size!==definition.machineSize) ||
     (task.destination && (task.destination.kind==='device' ? last.kind!=='local' || task.destination.deviceId!==last.deviceId ||
       !!(task.destination.agentId && task.destination.agentId!==last.agentId) : last.kind!=='cloud' ||
       !!(task.destination.provider && last.definition.taskCompute?.provider!==task.destination.provider))))
    throw new ScheduleError('scheduleDispatchUnavailable',409)
  if(model.modelDispatch) model.modelDispatch=withRequestedEffort(model.modelDispatch,{model:definition.model},model.model)
  const origin='schedule', originRef={kind:'schedule' as const,scheduleId,occurrenceId:sourceEventId}, runtime=factoryRuntimeForBot(botId)
  const route={...routeSchema.parse({issueId,sourceEventId,eventId:factoryEventId('scheduled-task-route',sourceEventId),
    rationale:'Authorized occurrence continuing its existing Task and Thread.'}),origin,scheduleId,threadId:thread.id,outcome:task.outcome??'detect'}
  const factory=await insertFactoryRoute(tx,{userId,workspaceId,botId,issueId,scopeVersion:last.scopeVersion},route)
  const note=input.event?task.prompt+'\n\n'+input.event:task.prompt
  const queue:FactoryQueue=async(client,owner,request,selectedBot,ctx)=>{
    const context={...ctx,repositoryThread:{threadId:thread.id,environmentId}}
    if(last.kind==='local')return queueFactoryRun(client,owner,request,selectedBot,context,undefined,{...model,origin,originRef,threadRunId:last.id,pinnedDeviceId:last.deviceId})
    if(last.runtimeBotId!==botId)throw new ScheduleError('scheduleDispatchUnavailable',409)
    return queueCloudRun(pool,{userId,workspaceId},{botId,issueId,agentId:last.agentId,deviceRepoId:last.deviceRepoId,title,body:note,...model,origin,originRef,
      threadRunId:last.id,sourceEventId,idempotencyKey:'factory:'+ctx.attemptId},client,context)
  }
  const pushed=await createFactoryDispatch(pool,runtime.store,queue)(userId,{binding:{taskId:factory.id,issueId,attemptId:factory.attemptId,candidateId:null,revision:1},
    agentId:last.agentId,deviceRepoId:last.deviceRepoId,note},tx)
  const accepted=await tx.query(`UPDATE agent_runs SET "continuesRunId"=$2,"conversationPinnedAt"=CASE WHEN $8 THEN now() ELSE "conversationPinnedAt" END
    WHERE id=$1 AND "userId"=$3 AND "workspaceId"=$4 AND thread_id=$5 AND "issueId"=$6 AND "botId"=$7 AND origin='schedule'`,
    [pushed.runId,last.id,userId,workspaceId,thread.id,issueId,botId,Boolean(definition.runs?.pin)])
  if(accepted.rowCount!==1)throw new ScheduleError('scheduleThreadUnavailable',403)
  await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)',[factory.id,route.eventId,route,{runId:pushed.runId}])
  return result(pushed.runId)
}
