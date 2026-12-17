import 'server-only'
import { createHash } from 'node:crypto'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { pool } from '../db'
import { agentRuns, devices } from '../db/schema'
import { factoryEventId } from '../factory/event-id'
import { withProjectResourceLease } from '../project-resources/store'
import { connectForCommitEffects } from '../db/commit-effects'
import { beginFactoryTransaction,commitFactoryTransaction,rollbackFactoryTransaction,forgetFactoryTransaction } from '../factory/transaction'
import { borrowTaskWorkspaceMembership } from '../task-workspace'
import { botDispatchDefaults } from '../bot-settings-store'
import { ScheduleError } from './contract'
import { lockScheduledWorkSource, scheduledWorkThread } from './factory-source'
import type { DispatchInput, DispatchResult } from './store'
import type { StandaloneAdmission } from '../threads/standalone-input'
import { enqueueThreadRun, wakeThreadRun } from '../threads/standalone'

/** A leased occurrence, the existing Factory ledger and the native queue commit together.
 * The caller handles Task-linked targets through their existing Task admission. */
export async function dispatchScheduledThread(input: DispatchInput, existing?: PoolClient): Promise<DispatchResult> {
  if (!input.leaseToken) throw new ScheduleError('scheduleReadAuthorityLost',403)
  const {ownerId:userId,workspaceId,occurrenceId,scheduleId}=input, leaseToken=input.leaseToken
  const queue = async (tx:PoolClient) => {
    const source=await lockScheduledWorkSource(tx,{ownerId:userId,workspaceId,scheduleId,occurrenceId,leaseToken})
    const {botId,environmentId,definition}=source
    if (definition.task.kind!=='dispatch_task') throw new ScheduleError('scheduleReadAuthorityLost',403)
    const thread=await scheduledWorkThread(tx,source)
    if (thread.issueId) return (await import('./factory-task-continuation')).dispatchScheduledTask(tx,source,{id:thread.id,issueId:thread.issueId},input)
    const title=definition.task.title??definition.title, key='standalone:'+factoryEventId('schedule-run',occurrenceId)
    // A retry acknowledges the committed receipt even if Bot defaults have since changed.
    const prior=(await tx.query<{id:string}>(`SELECT r.id FROM factory_tasks f JOIN factory_events e ON e."taskId"=f.id
      JOIN agent_runs r ON r.id::text=e.result->>'runId' AND r.thread_id=f.thread_id AND r."botId"=f."botId"
      WHERE f.thread_id=$1 AND f."userId"=$2 AND f."workspaceId"=$3 AND f."sourceEventId"=$4 AND f."botId"=$5
        AND f.route->>'origin'='schedule' AND e."eventId"=$6 AND r."dispatchKey"=$7`,
      [thread.id,userId,workspaceId,occurrenceId,botId,factoryEventId('thread-route',occurrenceId),key])).rows[0]
    if(prior) return {id:thread.id,threadId:thread.id,runId:prior.id,title,status:'queued',identifier:null,requestedBy:userId}

    const settings=await botDispatchDefaults(tx,botId)
    const task=definition.task, harness=task.agent??settings?.defaultAgent??undefined
    const profile=task.profileId??settings?.defaultProfileId
    if(profile&&profile!=='default')throw new ScheduleError('scheduleProfileUnavailable',409)
    const last=(await drizzle(tx).select({run:agentRuns,kind:devices.kind}).from(agentRuns)
      .innerJoin(devices,and(eq(devices.id,agentRuns.deviceId),eq(devices.ownerId,userId),eq(devices.enabled,true)))
      .where(and(eq(agentRuns.threadId,thread.id),eq(agentRuns.userId,userId),eq(agentRuns.workspaceId,workspaceId),
        eq(agentRuns.botId,botId),isNull(agentRuns.issueId),isNull(agentRuns.deletedAt)))
      .orderBy(desc(agentRuns.createdAt),desc(agentRuns.id)).limit(1).for('share'))[0]
    const previous=last?.run
    const machine=task.destination??(previous&&previous.deviceId
      ? last.kind==='local'?{kind:'device' as const,deviceId:previous.deviceId,agentId:previous.agentId}:{kind:'cloud' as const}
      : settings?.crewTarget)??{kind:'cloud' as const}
    // Existing machine policies are non-negotiable; never silently use another machine.
    if(input.run?.machineSize || input.codeReview || (machine.kind==='cloud'&&machine.provider==='cloudflare'))
      throw new ScheduleError('scheduleDispatchUnavailable',409)
    const message=input.event?task.prompt+'\n\n'+input.event:task.prompt
    const params:StandaloneAdmission={userId,workspaceId,threadId:thread.id,botId,environmentId,
      message,machine,harness,model:definition.model,schedule:{scheduleId,occurrenceId},sourceRun:previous}
    const fingerprint=createHash('sha256').update(JSON.stringify([userId,workspaceId,thread.id,botId,environmentId,occurrenceId,definition,input.event??null])).digest('hex')
    const runId=await enqueueThreadRun(tx,params,key,fingerprint,{sourceEventId:occurrenceId,origin:'schedule',outcome:task.outcome??'detect'})
    if(definition.runs?.pin) await tx.query('UPDATE agent_runs SET "conversationPinnedAt"=now() WHERE id=$1 AND "userId"=$2 AND thread_id=$3',[runId,userId,thread.id])
    return {id:thread.id,threadId:thread.id,title,status:'queued',identifier:null,requestedBy:userId,runId}
  }
  const result=await withProjectResourceLease(userId,workspaceId,async()=>{
    if(existing) return queue(existing)
    const member=borrowTaskWorkspaceMembership(userId,workspaceId)
    if(!member) throw new ScheduleError('scheduleReadAuthorityLost',403)
    const tx=await connectForCommitEffects(pool)
    try {await beginFactoryTransaction(tx);const out=await queue(tx);await commitFactoryTransaction(tx,{ownerId:userId,workspaceId,check:member.check});return out}
    catch(e){await rollbackFactoryTransaction(tx);throw e}
    finally{forgetFactoryTransaction(tx);tx.release();await member.close()}
  })
  const wake=async()=>{
    const {rows}=await pool.query<{deviceId:string|null;issueId:string|null}>(`SELECT r."issueId",CASE WHEN d.kind='local' THEN d.id END AS "deviceId"
      FROM agent_runs r JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId"
      WHERE r.id=$1 AND r.thread_id=$2 AND r."userId"=$3 AND r."workspaceId"=$4 AND r.status='queued'`,
      [result.runId,result.threadId,userId,workspaceId])
    const row=rows[0]
    if(!row)return
    if(row.issueId && !row.deviceId) {
      // The native Task queue has already published runChanged/runListChanged.
      await (await import('../run-leases')).startThreadMachine({userId,workspaceId},result.runId)
    } else await wakeThreadRun(userId,workspaceId,result.runId,row.deviceId)
  }
  if(existing) (await import('../db/commit-effects')).afterCommit(existing,'wake-thread:'+result.runId,wake)
  else await wake()
  return result
}
