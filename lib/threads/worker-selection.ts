import 'server-only'
import type { PoolClient } from 'pg'
import { pool } from '../db'
import { readOwnedBotSettings } from '../bot-settings-store'
import { AgentProfileError } from '../factory/agent-profile-definition'
import { resolveAgentProfileDispatch } from '../factory/agent-profile'
import { resolveModelDispatch } from '../model-dispatch'
import { ActionFailureError } from '../action-error'
import type { StandaloneAdmission } from './standalone-input'

// A Foreman turn authorizes a fresh Worker. Tool answers and retries
// retain their frozen lease and never call the preference resolver.
export async function selectThreadWorker(client:PoolClient,input:StandaloneAdmission) {
  const { userId:ownerId, workspaceId, botId, machine }=input
  const scope={ownerId,workspaceId,botId}
  const assigned=await readOwnedBotSettings(client,scope,botId)
  if(!assigned)throw new ActionFailureError('threadCannotContinue')
  const local=machine.kind==='device'
  try {
    const selection=await resolveAgentProfileDispatch(pool,scope,{
      issueId:null,stage:'execute',profileId:assigned.defaultProfileId??undefined,
      defaultHarness:assigned.defaultAgent??undefined,
      location:local?'local':'cloud',withoutCloud:local,deviceId:local?machine.deviceId:undefined,
      cloudPurpose:input.repositoryKey||input.sourceRun?.agentDefinition?.projectExecution?.repositoryKey?'task':'desktop',
    },{transaction:client, resolve:(db,owner,ask,location,id,options)=>
      resolveModelDispatch(db,owner,ask,location,id,{...options,skipCatalogueRefresh:true,probeQuota:false})})
    const {target}=selection
    if (target.kind==='none' || (local ? target.kind!=='device'||target.deviceId!==machine.deviceId : target.kind!=='cloud'))
      throw new ActionFailureError('threadModelUnavailable')
    return selection
  } catch (error) {
    if(error instanceof AgentProfileError)throw new ActionFailureError('threadModelUnavailable',undefined,undefined,{cause:error})
    throw error
  }
}
