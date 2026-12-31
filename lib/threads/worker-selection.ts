import 'server-only'
import type { PoolClient } from 'pg'
import { pool } from '../db'
import { readOwnedBotSettings } from '../bot-settings-store'
import { assertProfileSelection, profileFixedModel, resolveAgentProfileDispatch,
  type AgentProfileDispatchResult } from '../factory/agent-profile'
import { registerFactoryProfile } from '../factory/transaction'
import { bindAgentToConnection, resolveModelDispatch } from '../model-dispatch'
import { threadModelKey, type ThreadModelChoice } from '../thread-model-choice'
import { sameModelSource } from '../model-order-plan'
import { ActionFailureError } from '../action-error'
import type { StandaloneAdmission } from './standalone-input'

// A standalone thread selects its Worker once, on the first delegation.
export async function selectThreadWorker(client:PoolClient,input:StandaloneAdmission,stage:'execute') {
  if (input.sourceRun) throw new ActionFailureError('threadCannotContinue')
  const { userId:ownerId, workspaceId, botId, machine }=input
  const scope={ownerId,workspaceId,botId}
  const assigned=await readOwnedBotSettings(client,scope,botId)
  if(!assigned)throw new ActionFailureError('threadCannotContinue')
  const local=machine.kind==='device'
  const selection=await resolveAgentProfileDispatch(pool,scope,{
    issueId:null,stage,profileId:assigned.defaultProfileId??undefined,
    defaultHarness:assigned.defaultAgent??undefined,
    requestedModel:input.requestedModel,
    directOverride:input.directOverride,
    location:local?'local':'cloud',withoutCloud:local,deviceId:local?machine.deviceId:undefined,agentId:local?machine.agentId:undefined,
    cloudPurpose:input.repositoryKey?'task':'desktop',
  },{transaction:client, resolve:(db,owner,ask,location,id,options)=>
    resolveModelDispatch(db,owner,ask,location,id,{...options,skipCatalogueRefresh:true,probeQuota:false})})
  const {target}=selection
  if (target.kind==='none' && (target.reason==='noDevice' || target.reason==='pickedNoDevice'))
    throw new ActionFailureError('executionPlaceInvalid')
  if (target.kind==='none' && target.reason==='namedDevice') throw new ActionFailureError('agentHarnessMissing')
  if (target.kind==='none' || (local ? target.kind!=='device'||target.deviceId!==machine.deviceId : target.kind!=='cloud'))
    throw new ActionFailureError('threadModelUnavailable')
  return selection
}

/** Only the owner can change this turn's account. The Worker, harness,
 * machine, permissions and workspace still belong to the previous run. */
export async function selectThreadAccount(client: PoolClient, input: StandaloneAdmission,
  choice: ThreadModelChoice): Promise<AgentProfileDispatchResult> {
  const { userId: ownerId, workspaceId, botId, machine, sourceRun } = input
  const previous = sourceRun?.agentDefinition
  const harness = previous?.harness
  const profile = previous?.agentProfile
  if (!sourceRun || !previous || !profile?.targetEntry || profile.targetEntry.harness !== harness ||
      (harness !== 'codex' && harness !== 'claude_code') ||
      profileFixedModel(profile) || sourceRun.questionContinuation?.requireSessionResume)
    throw new ActionFailureError('threadCannotContinue')
  const scope = { ownerId, workspaceId, botId }
  const local = machine.kind === 'device'
  const { model, effort, source } = choice
  const target = await resolveModelDispatch(pool, scope, { harness, model }, local ? 'local' : 'cloud',
    local ? machine.deviceId : undefined, {
      harness, agentId: sourceRun.agentId, bindSubscription: false, skipCatalogueRefresh: true, probeQuota: false,
      exactEntry: { harness, model, source, id: threadModelKey(choice) },
      requestedModel: { id: model, effort }, frozenEffort: profile.effort,
      cloudPurpose: previous.projectExecution?.repositoryKey ? 'task' : 'desktop',
    })
  if (target.kind === 'none' || target.model !== model || target.entry.harness !== harness ||
      !sameModelSource(target.entry.source, source) || (effort && (target.pro || (profile.effort ?? target.effort) !== effort)) ||
      (local ? target.kind !== 'device' || target.deviceId !== machine.deviceId || target.agentId !== sourceRun.agentId
        : target.kind !== 'cloud')) throw new ActionFailureError('threadModelUnavailable')
  const agentProfile = { ...profile, targetEntry: target.entry }
  await assertProfileSelection(client, scope, agentProfile)
  registerFactoryProfile(client, scope, agentProfile)
  if (target.kind === 'device' && source.kind === 'subscription')
    target.subscriptionBindingId = await bindAgentToConnection(client, scope, target.agentId, harness, source.connectionId, model)
  return { target, agentProfile, selectionMode: 'picked' }
}
