import { subscriptionModelId } from '../hosted-model-selection'
import { intersectRunPolicy } from '../run-assignment-policy'
import type { ProjectExecutionSnapshot } from '../project-resources/contracts'
import type { ExecutionIdentity } from '../execution-identity'
import type { RunTraceContext } from '@mikka/protocol/trace-context'
import type { AgentProfileSelection } from '../factory/agent-profile'
import { workerDefinitionDigest } from './worker-digest'
import { z } from 'zod'
import type { Harness } from '@mikka/protocol/harness'
import { digest, type DefinitionSnapshot } from './definition'
import { snapshotMailboxTools, workerMailboxScope, type WorkerMailboxScope, type WorkerMailboxGrant } from '../personal-mailbox-capability'
import type { RepositoryAdmission } from '../repository-admission'
import { mcpAuthoritySchema, type McpAuthority } from '../plugins/contracts'
import { entryKey, type OrderEntry, type RunLocation } from '../model-order-plan'
import { runPolicySchema, type RunPolicy } from '@mikka/protocol/agent-policy'
import type { FrozenModelRoutingSnapshot } from '../model-routing'

/** Host-recorded model choice, distinct from the CLI's explicit model argument. */
export interface WorkerModelDispatch {
  mode: 'preference' | 'picked'
  location?: RunLocation
  entry?: OrderEntry
  /** Host-validated difficulty choice, frozen with the actual model. */
  routing?: FrozenModelRoutingSnapshot
  /** The model was not named: the task followed the dispatching chat's own
   * (decision 2026-11-15-1630). Still pinned like a pick, never swapped silently. */
  followed?: true
  /** Task or workspace reasoning effort verified against this model’s capabilities. */
  effort?: import('../model-routing').ModelRoutingEffort
  /** Responses Pro selected for this run. */
  pro?: true
  serviceTier?: import('../model-routing').ModelSpeedMode
  /** Server-verified Daybreak program (`access_programs.cyber`) frozen on this exact route (#3315). */
  cyberAccessProgram?: import('../model-capabilities').CyberAccessProgram
}

/** Freeze the options authorized for this exact route by the dispatcher. */
export function workerModelDispatchFromTarget(
  target: {
    entry: OrderEntry
    pro?: true
    effort?: import('../model-routing').ModelRoutingEffort
    serviceTier?: import('../model-routing').ModelSpeedMode
    cyberAccessProgram?: import('../model-capabilities').CyberAccessProgram
  },
  options: {
    mode: WorkerModelDispatch['mode']
    location?: WorkerModelDispatch['location']
    followed?: WorkerModelDispatch['followed']
  },
): WorkerModelDispatch {
  return {
    mode: options.mode,
    ...(options.location ? { location: options.location } : {}),
    entry: target.entry,
    ...(options.followed ? { followed: options.followed } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
    ...(target.pro ? { pro: true } : {}),
    ...(target.serviceTier ? { serviceTier: target.serviceTier } : {}),
    ...(target.cyberAccessProgram ? { cyberAccessProgram: target.cyberAccessProgram } : {}),
  }
}

export interface WorkerDefinitionSnapshot {
  /** Unified Warp Factory execution envelope enforcing outcome, stage skipping, and GitHub write sealing. */
  factoryExecution?: import('../factory/execution-envelope').FactoryExecutionEnvelope
  /** Correlates a complete host-frozen review request. It grants no authority;
   * claim resolves the immutable accepted batch for this exact queued Run. */
  workspaceReview?: { batchId: string; fingerprint: string; sourceRunId: string }
  /** Correlation only; excluded from the frozen execution/authority digest. */
  traceContext?: RunTraceContext
  /** Trusted dispatch identity; absent on historical runs, never inferred retroactively. */
  executionIdentity?: ExecutionIdentity
  /** An explicitly sponsored coding task. Old and ordinary cloud runs keep the owner's E2B account. */
  taskMachine?: import('../cloud-computer/sponsored-task').SponsoredTaskPlacement
  taskCompute?: import('../cloud-computer/machine-pricing').MachineSku & { requireVerifiedHardware?: true }
  /** Project/Repository/Environment configuration frozen at admission; never backfilled on old runs. */
  projectExecution?: ProjectExecutionSnapshot
  /** Optional control directive for a continuation run's followUp (compact, allowed slash command, or literal client_composed, #3333). */
  followUpControl?: import('@mikka/protocol/device').RunAssignment['followUpControl']
  /** Host-admitted Goal generation for this exact run. */
  codexGoal?: import('@mikka/protocol/run').CodexGoalBinding
  codexGoalClearedAt?: string
  /** Optional preferred cloud machine size chosen for this thread's next run via /machine (#3333). */
  preferredMachineSize?: import('../cloud-computer/machine-pricing').MachineSize
  /** Copied only from the host's authorized parent execution; legacy workers gain nothing. */
  customMcp?: McpAuthority
  schemaVersion: 1
  kind: 'worker'
  harness: Harness
  instructions: string
  definitionDigest: string
  promptDigest: string
  /** Pinned subscription or API key provenance, or CLI default selection; none is a model execution receipt. */
  modelSource: 'native-default' | 'subscription' | 'api_key' | 'credits'
  cliModelSelection?: 'auto' | 'explicit'
  model?: string
  /** Absent on historical runs: a model argument alone never grants automatic switching. */
  modelDispatch?: WorkerModelDispatch
  /** Authorized role and definition frozen at admission, independent of its physical runner. */
  agentProfile?: AgentProfileSelection
  /** Verified prior started run whose native session keeps this role after a profile edit. */
  profileOriginRunId?: string
  /** Host-frozen source policy: a model continuation never gains the next worker's broader permissions. */
  policyCeiling?: RunPolicy
  pinnedDeviceId?: string
  /** Host-selected automatic Cloud placement may recover on an authorized local device. Absent means no grant. */
  allowLocalRecovery?: true
  subscription?: { bindingId: string; modelId: string; route: string }
  /** The person's API key the run uses, by id only; the key is authorized at claim (`validateRunApiKey`). Never with `subscription`. */
  apiKey?: { keyId: string; model: string }
  /** Paid by Mikka 额度 through the Mikka model gateway (decision 2026-11-15-2000): a catalogue model. Never with `subscription` or `apiKey`. */
  credits?: { model: string }
  parent: { executionId: string; revisionId: string; revision: number; definitionDigest: string } | null
  /** Explicit parent-selected tools, frozen only for newly authorized runs. */
  mailbox?: WorkerMailboxGrant
  /** Server-owned authority accepted with this local task, preserved by retries. */
  repositoryAdmission?: RepositoryAdmission
  /** A run that changes nothing (investigation, review): read-only worktree and no task branch. */
  readOnly?: true
  /** Durable parent/child provenance recorded at delegation admission (#3089); grants nothing by itself. */
  delegation?: { parentRunId: string }
}

export function workerSubscriptionSnapshot(binding: { id: string; modelId: string; route: string }) {
  return { bindingId: z.uuid().parse(binding.id), modelId: subscriptionModelId.parse(binding.modelId), route: binding.route }
}

/** Captured atomically with dispatch, not retroactively inferred from a renamed Agent. */
export function freezeWorkerDefinition(input: { harness: Harness; instructions: string; prompt: string; parent: DefinitionSnapshot | null; executionId: string | null; model?: string; modelDispatch?: WorkerModelDispatch; agentProfile?: AgentProfileSelection; policyCeiling?: RunPolicy; pinnedDeviceId?: string; allowLocalRecovery?: true; subscription?: { id: string; modelId: string; route: string; connectionId?: string } | null; apiKey?: { keyId: string; model: string } | null; credits?: { model: string } | null; mailboxEnabled?: boolean; mailboxScope?: WorkerMailboxScope; readOnly?: boolean }): WorkerDefinitionSnapshot {
  if (Boolean(input.parent) !== Boolean(input.executionId)) throw new Error('agentWorkerParentIncomplete')
  if ([input.subscription, input.apiKey, input.credits].filter(Boolean).length > 1) throw new Error('agentWorkerCredentialConflict')
  if (input.credits && input.harness !== 'codex' && input.harness !== 'claude_code') throw new Error('agentWorkerApiKeyMismatch')
  if (input.apiKey && input.harness !== 'codex' && input.harness !== 'claude_code') throw new Error('agentWorkerApiKeyMismatch')
  const apiKey = input.apiKey ? { keyId: z.uuid().parse(input.apiKey.keyId), model: z.string().trim().min(1).max(128).parse(input.apiKey.model) } : undefined
  const subscription = input.subscription ? workerSubscriptionSnapshot(input.subscription) : undefined
  if (subscription && subscription.route !== (input.harness === 'codex' ? 'codex_cli' : input.harness === 'claude_code' ? 'claude_code_cli' : null)) throw new Error('agentWorkerSubscriptionMismatch')
  if (subscription && input.model && input.model !== subscription.modelId) throw new Error('agentWorkerSubscriptionMismatch')
  // Explicit dispatches already carry the provider model from their exact
  // binding. A subscription alone preserves the existing CLI auto selection.
  const credits = input.credits ? { model: z.string().trim().min(3).max(128).regex(/^[a-z0-9][a-z0-9.-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/).parse(input.credits.model) } : undefined
  if (credits && input.model && input.model !== credits.model) throw new Error('agentWorkerApiKeyMismatch')
  const model = apiKey?.model ?? credits?.model ?? input.model
  const modelDispatch = credentialDispatch(input.modelDispatch, input.harness, model,
    input.subscription?.connectionId, apiKey, credits)
  const agentProfile = input.agentProfile ? structuredClone(input.agentProfile) : undefined
  const policyCeiling = input.policyCeiling ? runPolicySchema.parse(input.policyCeiling) : undefined
  const customMcp = input.parent?.personalPlugins?.mcpAuthority?.servers.length
    ? mcpAuthoritySchema.parse(structuredClone(input.parent.personalPlugins.mcpAuthority)) : undefined
  const tools = input.mailboxEnabled ? snapshotMailboxTools(input.parent) : []
  const mailbox = tools.length && input.mailboxScope && ['claude_code', 'codex'].includes(input.harness)
    ? { version: 2 as const, tools, scope: workerMailboxScope.parse(input.mailboxScope) } : undefined
  return {
    ...(model ? {model:z.string().trim().min(1).max(128).parse(model)} : {}),
    ...(modelDispatch ? { modelDispatch } : {}),
    ...(agentProfile ? { agentProfile } : {}),
    ...(policyCeiling ? { policyCeiling } : {}),
    ...(input.pinnedDeviceId ? {pinnedDeviceId:z.uuid().parse(input.pinnedDeviceId)} : {}),
    ...(input.allowLocalRecovery === true ? { allowLocalRecovery: true as const } : {}),
    cliModelSelection: model ? 'explicit' : 'auto',
    schemaVersion: 1, kind: 'worker', harness: input.harness, instructions: input.instructions,
    definitionDigest: workerDefinitionDigest({ harness: input.harness, instructions: input.instructions, model, modelDispatch, agentProfile, policyCeiling, pinnedDeviceId: input.pinnedDeviceId, allowLocalRecovery: input.allowLocalRecovery, subscription, apiKey, ...(credits ? { credits } : {}), mailbox, customMcp, readOnly: input.readOnly }),
    promptDigest: digest(input.prompt), modelSource: subscription ? 'subscription' : apiKey ? 'api_key' : credits ? 'credits' : 'native-default', ...(subscription ? { subscription } : {}), ...(apiKey ? { apiKey } : {}), ...(credits ? { credits } : {}),
    parent: input.parent && input.executionId ? { executionId: input.executionId,revisionId: input.parent.revisionId,revision: input.parent.revision,definitionDigest: input.parent.definitionDigest } : null,
    ...(mailbox ? { mailbox } : {}),
    ...(customMcp ? { customMcp } : {}),
    ...(input.readOnly ? { readOnly: true as const } : {}),
  }
}

/**
 * Preserve the source's standing permissions. The replacement run supplies the
 * admitted model, credential and placement, never a replacement task brief.
 */
export function providerContinuationDefinition(
  source: WorkerDefinitionSnapshot, admitted: WorkerDefinitionSnapshot, prompt: string, policyCeiling?: RunPolicy,
): WorkerDefinitionSnapshot {
  const { apiKey: _key, subscription: _subscription, executionIdentity: _identity, repositoryAdmission: _admission,
    allowLocalRecovery: _local, profileOriginRunId: _profileOrigin, taskCompute: _compute, taskMachine: _placement,
    modelDispatch: previous, ...standing } = structuredClone(source)
  const route = admitted.modelDispatch
  if (!route?.entry) throw new Error('agentWorkerDispatchRequired')
  const modelDispatch = workerModelDispatchFromTarget({ ...route, entry: route.entry }, {
    mode: 'preference', location: previous?.location, followed: previous?.followed,
  })
  if (route.routing) modelDispatch.routing = structuredClone(route.routing)
  const definition: WorkerDefinitionSnapshot = {
    ...standing, harness: admitted.harness, model: admitted.model, modelSource: admitted.modelSource,
    cliModelSelection: 'explicit', promptDigest: digest(prompt), modelDispatch,
    ...(admitted.apiKey ? { apiKey: admitted.apiKey } : {}),
    ...(admitted.subscription ? { subscription: admitted.subscription } : {}),
    ...(admitted.repositoryAdmission ? { repositoryAdmission: admitted.repositoryAdmission } : {}),
    ...(admitted.taskCompute ? { taskCompute: admitted.taskCompute } : {}),
    ...(admitted.taskMachine ? { taskMachine: admitted.taskMachine } : {}),
    ...(source.allowLocalRecovery && admitted.allowLocalRecovery ? { allowLocalRecovery: true } : {}),
  }
  if (definition.agentProfile) definition.agentProfile.targetEntry = structuredClone(route.entry)
  if (policyCeiling) definition.policyCeiling = intersectRunPolicy(policyCeiling, source.policyCeiling)
  definition.definitionDigest = workerDefinitionDigest(definition)
  return definition
}

/** A transport retry changes its task brief, never its standing definition or parent identity. */
export function retryWorkerDefinition(snapshot: WorkerDefinitionSnapshot | null | undefined, prompt: string): WorkerDefinitionSnapshot | null {
  return snapshot ? { ...structuredClone(snapshot),promptDigest:digest(prompt) } : null
}

/** Switch only the credential and its route. A new source grants neither
 * the previous native session's Profile exception nor its paid options. */
export function quotaWorkerDefinition(snapshot: WorkerDefinitionSnapshot, prompt: string, target: { keyId: string; model: string } | { credits: string }): WorkerDefinitionSnapshot {
  const { subscription: _binding, apiKey: _key, credits: _credits, profileOriginRunId: _origin, modelDispatch: previous, ...standing } = structuredClone(snapshot)
  const { harness, agentProfile } = standing
  if (harness !== 'codex' && harness !== 'claude_code') throw new Error('agentWorkerApiKeyMismatch')
  const model = 'credits' in target ? target.credits : z.string().trim().min(1).max(128).parse(target.model)
  const key = 'keyId' in target ? { keyId: z.uuid().parse(target.keyId), model } : undefined
  const entry: OrderEntry = key ? apiKeyEntry(harness, key) : { id: `credits:${harness}:${model}`, harness, model, source: { kind: 'credits' } }
  if (key && previous?.routing && previous.routing.model !== key.model) throw new Error('agentWorkerApiKeyMismatch')
  // The owner selected a concrete account. The compatible-key offer already
  // checked the same model's effort. Paid routing options never carry over.
  const effort = key && snapshot.model === model ? previous?.effort : undefined
  const modelDispatch = workerModelDispatchFromTarget({ entry, effort }, { mode: 'picked', location: previous?.location })
  if (agentProfile) agentProfile.targetEntry = entry
  const definition: WorkerDefinitionSnapshot = {
    ...standing, model, cliModelSelection: 'explicit', promptDigest: digest(prompt),
    ...(key ? { modelSource: 'api_key', apiKey: key } : { modelSource: 'credits', credits: { model } }),
    ...(modelDispatch ? { modelDispatch } : {}),
  }
  definition.definitionDigest = workerDefinitionDigest(definition)
  return definition
}

/** A queue caller can supply a validated binding without an ordered model
 * preference. Persist its exact source for the next Blueprint stage. */
function credentialDispatch(dispatch: WorkerModelDispatch | undefined, harness: Harness, model?: string,
  connectionId?: string, key?: WorkerDefinitionSnapshot['apiKey'], credits?: WorkerDefinitionSnapshot['credits']): WorkerModelDispatch | undefined {
  if (!model || (harness !== 'codex' && harness !== 'claude_code')) return structuredClone(dispatch)
  if (key && dispatch?.routing && dispatch.routing.model !== model) throw new Error('agentWorkerApiKeyMismatch')
  let entry: OrderEntry
  if (key) entry = apiKeyEntry(harness, key)
  else if (credits) entry = { id: `credits:${harness}:${model}`, harness, model, source: { kind: 'credits' } }
  else if (connectionId) entry = {
    id: `subscription:${connectionId}:${model}`, harness, model, source: { kind: 'subscription', connectionId },
  }
  else return structuredClone(dispatch)
  if (!dispatch?.entry) return { mode: 'picked', entry }
  if (entryKey(dispatch.entry) !== entryKey(entry)) {
    throw new Error(connectionId ? 'agentWorkerSubscriptionMismatch' : 'agentWorkerApiKeyMismatch')
  }
  return structuredClone(dispatch)
}

function apiKeyEntry(harness: OrderEntry['harness'], key: { keyId: string; model: string }): OrderEntry {
  return { id: `api_key:${harness}:${key.model}:${key.keyId}`, harness, model: key.model, source: { kind: 'api_key', keyId: key.keyId } }
}

/** Match a claimed run's subscription without following a later Agent edit. */
export function workerSubscriptionMatches(snapshot: WorkerDefinitionSnapshot | null | undefined, binding: { id:string; modelId:string; route:string }): boolean {
  if (snapshot?.kind !== 'worker' || snapshot.schemaVersion !== 1 || snapshot.modelSource !== 'subscription' || snapshot.apiKey || snapshot.credits) return false
  const harness = snapshot.harness
  const route=harness==='codex'?'codex_cli':harness==='claude_code'?'claude_code_cli':null
  if (!route || binding.route!==route) return false
  const pinned=snapshot.subscription
  return Boolean(pinned && pinned.bindingId===binding.id && pinned.modelId===binding.modelId && pinned.route===binding.route)
}
