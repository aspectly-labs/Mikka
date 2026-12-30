import 'server-only'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { recordPersonalSubmission } from '../coordinator/record-submission'
import { botChatLockSql, projectEventMessage } from '../eve/submission'
import type { ThreadForemanInput, ThreadForemanResult } from '../eve/foreman/contract'
import type { Delegation } from '../factory/foreman-decision'
import { admitForemanTurn, authorizeForemanDelegation, settleForemanTurn } from '../factory/foreman'
import { historyModelLabel } from '../history-model'
import { botChatChanged } from '../live/chats'
import { coordinatorSessionChanged } from '../live/coordinator-session'
import { credentialMasker, maskDeep } from '../secrets/mask'
import { cleanShortTitle, isCjk } from '../short-title'
import { appendHomeReply, markHomeFailure } from '../tenant-data/work-thread-state'
import type { TaskDestination } from '../task-destination'
import { createThread, ensureBotHomeThread } from './store'

type Home = Pick<ThreadForemanInput,'workspaceId'|'botId'|'ownerId'>
async function lockChat(client: PoolClient, {ownerId,botId}:Home) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[botChatLockSql(ownerId,botId)])
}
async function changed(client:PoolClient, {ownerId,botId}:Home) {
  const tx=drizzle(client)
  await botChatChanged(tx,ownerId,botId)
  await coordinatorSessionChanged(tx,ownerId,botId)
}

/** Bot and New Thread share admission. The Bot additionally owns its Home
 * transcript and the personal event that the rest of the UI observes. */
export async function admitDeviceHome(client:PoolClient, scope:Home, requestId:string, message:string, machine:TaskDestination, expectedQuestionId?:string|null) {
  const {ownerId,botId,workspaceId}=scope
  await lockChat(client,scope)
  const tx=drizzle(client)
  const home=await ensureBotHomeThread(tx,scope)
  if(!home) throw new ActionFailureError('botNotFound')
  const active=await client.query(`SELECT 1 FROM factory_thread_turns
    WHERE thread_id=$1 AND owner_id=$2 AND workspace_id=$3 AND outcome IS NULL`,[home.id,ownerId,workspaceId])
  if(active.rowCount)throw new ActionFailureError('threadCannotContinue')
  const recorded=await recordPersonalSubmission(tx,ownerId,message,{botId,submissionId:requestId,taskDestination:machine,expectedQuestionId},
    async()=>{ throw new ActionFailureError('messageRequired') })
  if(recorded.duplicate)throw new ActionFailureError('submissionConflict')
  const {eventId}=recorded
  const {attemptId}=await admitForemanTurn(client,{...scope,threadId:home.id,expectedQuestionId},eventId)
  const {rows:[event]}=await client.query(`UPDATE coordinator_events SET "deliveredAt"=clock_timestamp()
    WHERE id=$1 AND "userId"=$2 AND "botId"=$3 AND kind='user_message' AND "deliveredAt" IS NULL
    RETURNING id,kind,"runId","issueId",payload,tier,"createdAt"`,[eventId,ownerId,botId])
  if(!event)throw new ActionFailureError('submissionConflict')
  await projectEventMessage(tx,scope,event)
  await changed(client,scope)
  return {threadId:home.id,eventId,attemptId}
}

export function threadTitle(message:string) {
  return cleanShortTitle(message,isCjk(message)) ?? Array.from(message).slice(0,36).join('')
}

// The dispatch gets a real, separate work thread. A failed dispatch rolls
// both this thread and the handoff back inside the same Factory transaction.
export async function admitChildThread(client:PoolClient,scope:ThreadForemanInput,environmentId:string,message:string,authorization:Delegation) {
  const {ownerId,botId,workspaceId}=scope
  const child=await createThread(drizzle(client), {ownerId,botId,workspaceId,environmentId,title:threadTitle(message)})
  const binding={ownerId,botId,workspaceId,threadId:child.id}
  const {attemptId}=await admitForemanTurn(client,binding,randomUUID())
  const accepted=await authorizeForemanDelegation(client,binding,attemptId,authorization)
  if (accepted.stage!==authorization.stage || accepted.workerId!==authorization.workerId) throw new ActionFailureError('threadReplaced')
  await settleForemanTurn(client,binding,attemptId,'execution')
  await client.query(`UPDATE factory_attempts SET output=output||jsonb_build_object('delegatedBy',$2::text)
    WHERE id=$1`,[attemptId,scope.attemptId])
  return {...binding,attemptId}
}

export async function projectHomeResult(client:PoolClient, input:ThreadForemanInput,
  result: ThreadForemanResult, model:string|null, runId?:string, failure?:string) {
  await lockChat(client,input)
  if(result.kind==='failed'){
    await client.query(...markHomeFailure(input, failure ?? 'coordinatorUnavailable'))
  } else {
    const mikkaModel = result.kind === 'answer' || result.kind === 'question' ? historyModelLabel(model) : undefined
    const reply = maskDeep({role:'assistant',content:result.kind==='execution' ? '' : result.text,
      ...(mikkaModel ? { mikkaModel } : {}),
      ...(result.kind==='cancelled'?{mikkaStopped:true}:{}),...(runId?{mikkaFactoryRunId:runId}:{})},credentialMasker)
    await client.query(...appendHomeReply(input, randomUUID(), reply))
  }
  await changed(client,input)
}
