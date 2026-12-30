import 'server-only'
import type { BlueprintGrant } from './blueprint-authority'
import { isDeepStrictEqual } from 'node:util'
import { CodedError, type CodedErrorOptions } from '@mikka/protocol/coded-error'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool, PoolClient } from 'pg'
import { agentRuns } from '@/lib/db/schema'
import { credentialStates, orderCandidates, selectedOrderCandidates } from '@/lib/model-order'
import { sameModelSource, type OrderEntry } from '@/lib/model-order-plan'
import { threadModelKey } from '@/lib/thread-model-choice'
import { executionIdentityForRun, ExecutionIdentityError } from '@/lib/execution-identity'
import { assertProfileTarget, assertProfileSelection, BUILTIN_AGENT_PROFILE_ID, isBuiltinAgentProfileSelection, type AgentProfileSelection } from './agent-profile'
import { profileFixedModel } from './agent-profile-definition'

import { watchdogProfileAdmission, watchdogProfileClaimContext, type ProfileFactoryContext } from './profile-watchdog'

// Match the fixed-Profile target fence. Inherited/default roles still need the
// complete preference catalogue; a frozen custom source cannot choose another.
function profileQuotaCandidates(pool: Pool, scope: { ownerId: string; workspaceId: string }, selection: AgentProfileSelection) {
  return selection.profileId !== BUILTIN_AGENT_PROFILE_ID && (selection.source === 'explicit' || selection.source === 'decision') && profileFixedModel(selection) !== undefined
    ? selectedOrderCandidates(pool, scope, selection.targetEntry) : orderCandidates(pool, scope)
}

export type AgentProfileAdmissionDetail =
  | 'scope_unavailable' | 'snapshot_invalid' | 'target_mismatch' | 'credential_mismatch' | 'binding_unavailable'
  | 'watchdog_receipt' | 'watchdog_target' | 'continuation_mismatch' | 'current_profile' | 'question_receipt' | 'question_origin'
export class AgentProfileAdmissionError extends CodedError<'agentProfileUnavailable', AgentProfileAdmissionDetail> {
  constructor(options?: CodedErrorOptions<AgentProfileAdmissionDetail>) {
    super('agentProfileUnavailable', options)
    this.name = 'AgentProfileAdmissionError'
    // Keep the existing public contract; the closed detail and original cause
    // are available to structured diagnostics without exposing private input.
    this.message = 'agentProfileUnavailable'
  }
}

/** Runtime startup can outlive the queue's quota snapshot. Refresh only this
 * queued run's frozen subscription before taking claim/source locks. This is
 * not admission: the original locked checks still decide, even after failure.
 * Existing native-session grants and API-key runs need no new usage probe. */
export async function refreshCloudRunProfileClaim(pool: Pool, actor: { userId: string; workspaceId: string }, runId: string, deviceId: string, subscriptionBindingId: string | null): Promise<void> {
  if (!subscriptionBindingId) return
  const { rows: [run] } = await pool.query<typeof agentRuns.$inferSelect>(
    `SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "deviceId"=$3 AND status='queued' AND "stopRequestedAt" IS NULL
      AND "agentDefinition"->'executionIdentity'->>'workspaceId'=$4`, [runId, actor.userId, deviceId, actor.workspaceId])
  const definition = run?.agentDefinition, selection = definition?.agentProfile, entry = selection?.targetEntry
  if (!run || !definition || !selection || !entry || entry.source.kind !== 'subscription' || definition.profileOriginRunId || run.questionContinuation) return
  if (selection.scope.ownerId !== actor.userId || selection.scope.workspaceId !== actor.workspaceId || entry.harness !== definition.harness || entry.model !== definition.model || definition.apiKey || definition.subscription?.bindingId !== subscriptionBindingId) return
  try { await executionIdentityForRun(pool, runId, actor.userId) }
  catch (error) { if (error instanceof ExecutionIdentityError) return; throw error }
  const bound = await pool.query('SELECT 1 FROM byos_bindings WHERE id=$1 AND "connectionId"=$2 AND "modelId"=$3 AND "workspaceId"=$4',
    [subscriptionBindingId, entry.source.connectionId, entry.model, actor.workspaceId])
  if (!bound.rowCount) return
  const scope = { ownerId: actor.userId, workspaceId: actor.workspaceId }
  const candidates = await profileQuotaCandidates(pool, scope, selection)
  await credentialStates(pool, scope, [entry], candidates, undefined, { probe: 'always' })
}

/** Runtime/publication preparation can outlive a quota observation. Refresh
 * only the already selected binding before the admission transaction. This is
 * not admission: the existing transaction still checks current authority and
 * decides whether an established native session keeps its frozen role. */
export async function refreshProfileQuota(pool: Pool, input: {
  ownerId: string; workspaceId: string; agentId: string; model?: string
  subscriptionBindingId?: string | null; selection?: AgentProfileSelection
}): Promise<void> {
  const selection = input.selection, entry = selection?.targetEntry
  if (!selection || selection.scope?.ownerId !== input.ownerId || selection.scope?.workspaceId !== input.workspaceId ||
    !entry || entry.source?.kind !== 'subscription' || entry.model !== input.model || !input.subscriptionBindingId) return
  const { nativeRunBinding } = await import('@/lib/computer/native-run-binding')
  const binding = await nativeRunBinding(pool, input.ownerId, input.agentId, entry.harness, input.workspaceId, input.subscriptionBindingId)
  if (!binding || binding.connectionId !== entry.source.connectionId || binding.modelId !== entry.model) return
  const scope = { ownerId: input.ownerId, workspaceId: input.workspaceId }
  await credentialStates(pool, scope, [entry], await profileQuotaCandidates(pool, scope, selection))
}

type ProfileBinding = {
  ownerId: string; workspaceId: string; harness: string
  selection?: AgentProfileSelection; model?: string; apiKeyId?: string; subscriptionBindingId?: string
  entry?: OrderEntry
}

async function assertProfileBinding(query:Pool | PoolClient, input:ProfileBinding) {
  if (input.selection || input.entry) {
    if (input.selection && (input.selection.profileId === BUILTIN_AGENT_PROFILE_ID || input.selection.source === 'default') && (!isBuiltinAgentProfileSelection(input.selection) || input.selection.scope.ownerId !== input.ownerId || input.selection.scope.workspaceId !== input.workspaceId)) throw new AgentProfileAdmissionError({ detail: 'snapshot_invalid' })
    const entry = input.selection?.targetEntry ?? input.entry!
    if (input.entry && !sameModelSource(input.entry.source, entry.source))
      throw new AgentProfileAdmissionError({ detail: 'credential_mismatch' })
    if (entry.harness !== input.harness || entry.model !== input.model) throw new AgentProfileAdmissionError({ detail: 'target_mismatch' })
    if (entry.source.kind === 'api_key') {
      if (input.apiKeyId !== entry.source.keyId || input.subscriptionBindingId) throw new AgentProfileAdmissionError({ detail: 'credential_mismatch' })
    } else if (entry.source.kind === 'credits') {
      // Mikka 额度 carries neither a key nor a subscription binding.
      if (input.apiKeyId || input.subscriptionBindingId) throw new AgentProfileAdmissionError({ detail: 'credential_mismatch' })
    } else {
      if (!input.subscriptionBindingId || input.apiKeyId) throw new AgentProfileAdmissionError({ detail: 'credential_mismatch' })
      const bound = await query.query('SELECT 1 FROM byos_bindings WHERE id=$1 AND "connectionId"=$2 AND "modelId"=$3 AND "workspaceId"=$4',
        [input.subscriptionBindingId, entry.source.connectionId, input.model, input.workspaceId])
      if (!bound.rowCount) throw new AgentProfileAdmissionError({ detail: 'binding_unavailable' })
    }
  }
}

/** A host-supplied source is an exception only for the exact frozen role of an
 * already-started, owned native session. A JSON flag can never grant it. */
export async function admitProfileSelection(query: Pool | PoolClient, input: ProfileBinding & {
  issueId: string; sourceRunId?: string
  factoryContext?: ProfileFactoryContext; threadSubmissionId?: string
}): Promise<string | undefined> {
  await assertProfileBinding(query,input)
  if (input.selection && input.sourceRunId && input.factoryContext) {
    const watchdog = await watchdogProfileAdmission(query, { ...input, sourceRunId: input.sourceRunId }, input.factoryContext)
    if (watchdog === 'invalid' || (watchdog === 'none' && input.factoryContext.runId)) throw new AgentProfileAdmissionError({ detail: 'watchdog_receipt' })
    if (watchdog === 'started' || watchdog === 'unstarted') {
      try {
        // A started task keeps its exact role, while B's live source is checked
        // again. An unstarted selection must still match the editable head.
        await (watchdog === 'started' ? assertProfileTarget : assertProfileSelection)(query,
          { ownerId: input.ownerId, workspaceId: input.workspaceId }, input.selection!)
      } catch (error) { throw new AgentProfileAdmissionError({ detail: 'watchdog_target', cause: error }) }
      return undefined // A different executor receives no native-origin grant.
    }
  }
  if (input.sourceRunId) {
    const [source] = await drizzle(query).select({
      agentDefinition: agentRuns.agentDefinition, threadRelation: agentRuns.threadRelation,
      startedAt: agentRuns.startedAt, sessionId: agentRuns.sessionId, status: agentRuns.status,
      stopReason: agentRuns.stopReason, stopRequestedAt: agentRuns.stopRequestedAt,
    }).from(agentRuns).where(and(
      eq(agentRuns.id, input.sourceRunId), eq(agentRuns.userId, input.ownerId), eq(agentRuns.issueId, input.issueId),
      sql`${agentRuns.agentDefinition}->'executionIdentity'->>'workspaceId'=${input.workspaceId}`,
    )).for('share')
    const previous = source?.agentDefinition
    if (!previous) throw new AgentProfileAdmissionError({ detail: 'continuation_mismatch' })
    const prior = previous.agentProfile
    const entry = input.selection?.targetEntry ?? input.entry
    const original = prior?.targetEntry ?? previous.modelDispatch?.entry
    const sameAccount = original && entry ? sameModelSource(original.source, entry.source) :
      previous.subscription?.bindingId === input.subscriptionBindingId && previous.apiKey?.keyId === input.apiKeyId &&
      !!previous.credits === (entry?.source.kind === 'credits')
    const same = prior && input.selection && isDeepStrictEqual(prior, input.selection) &&
      previous.harness === input.harness && previous.model === input.model &&
      previous.subscription?.bindingId === input.subscriptionBindingId && previous.apiKey?.keyId === input.apiKeyId
    if (same && source.startedAt && source.sessionId) return input.sourceRunId
    const builtin = prior && input.selection && isBuiltinAgentProfileSelection(input.selection) && isBuiltinAgentProfileSelection(prior)
    // Built-in Workers and unclaimed retries have the same account boundary
    // as custom Workers. Only a pending human choice grants a change.
    if (!sameAccount || (prior && !same && !builtin)) {
      if (!entry || (prior && !isDeepStrictEqual({ ...prior, targetEntry: entry }, input.selection)))
        throw new AgentProfileAdmissionError({ detail: 'continuation_mismatch' })
      const unclaimedStartup = sameAccount && source.status === 'failed' && source.stopReason === 'device_lost' &&
        !source.startedAt && !source.sessionId && !source.stopRequestedAt
      const eventId = input.factoryContext?.sourceEventId ?? (source.threadRelation === 'fork' ? input.threadSubmissionId : undefined)
      const fresh = unclaimedStartup || (eventId && !profileFixedModel(prior) && entry.source.kind !== 'credits' &&
        previous.harness === input.harness && (!original || original.harness === input.harness) &&
        (await query.query(`SELECT 1 FROM coordinator_events
          WHERE id=$1 AND "userId"=$2 AND "issueId"=$3 AND kind='user_message'
            AND payload->>'source'='thread_continuation' AND payload->>'previousRunId'=$4
            AND payload#>>'{threadSubmission,mode}'='continuation' AND payload#>>'{threadSubmission,modelActor}'='human'
            AND payload#>>'{threadSubmission,modelKey}'=$5 AND payload#>'{threadSubmission,result}' IS NULL FOR SHARE`,
        [eventId, input.ownerId, input.issueId, input.sourceRunId, threadModelKey({ model: entry.model, source: entry.source })])).rowCount)
      if (!fresh) throw new AgentProfileAdmissionError({ detail: 'continuation_mismatch' })
    }
  }
  if (!input.selection) return undefined
  try { await assertProfileSelection(query, { ownerId: input.ownerId, workspaceId: input.workspaceId }, input.selection) }
  catch (error) { throw new AgentProfileAdmissionError({ detail: 'current_profile', cause: error }) }
  return undefined
}

/** Queued new selections must still be current at the first claim. A resumed
 * native session keeps its admitted role; resource revocation is independently
 * checked by the existing execution-identity and credential gates. Reuse only
 * the run locked in this transaction. Other admission reads stay fresh. */
export async function assertLockedRunProfileClaim(query: PoolClient, run: typeof agentRuns.$inferSelect, grant?:BlueprintGrant) {
  const definition = run.agentDefinition
  if (!definition?.agentProfile) return
  const workspaceId = definition.executionIdentity?.workspaceId
  if (!workspaceId || run.workspaceId !== workspaceId) throw new AgentProfileAdmissionError({ detail: 'scope_unavailable' })
  if (!run.issueId) {
    // A thread's admitted execution is independently scoped to its active
    // Factory attempt. It need not own a repository issue.
    const selection = definition.agentProfile
    if (!run.threadId || !run.botId || definition.executionIdentity?.botId !== run.botId ||
        definition.factoryExecution?.entrypoint !== 'thread' || grant?.stage !== 'execute' ||
        (selection.profileId !== BUILTIN_AGENT_PROFILE_ID && grant.workerId !== selection.profileId))
      throw new AgentProfileAdmissionError({ detail: 'scope_unavailable' })
    const owner = {ownerId:run.userId,workspaceId}
    await assertProfileBinding(query,{...owner,selection,harness:definition.harness,model:definition.model,
      apiKeyId:definition.apiKey?.keyId,subscriptionBindingId:definition.subscription?.bindingId})
    await assertThreadSelection(query, run, owner, selection)
    return
  }
  if ((definition.agentProfile.profileId === BUILTIN_AGENT_PROFILE_ID || definition.agentProfile.source === 'default') && (!isBuiltinAgentProfileSelection(definition.agentProfile) || definition.agentProfile.scope.ownerId !== run.userId || definition.agentProfile.scope.workspaceId !== workspaceId)) throw new AgentProfileAdmissionError({ detail: 'snapshot_invalid' })
  const profile = {
    ownerId: run.userId, workspaceId, issueId: run.issueId, harness: definition.harness, model: definition.model,
    apiKeyId: definition.apiKey?.keyId, subscriptionBindingId: definition.subscription?.bindingId, selection: definition.agentProfile,
  }
  if (run.questionContinuation && (run.kind === 'implement' || run.kind === 'plan')) {
    const stage = run.kind === 'plan' ? 'spec' : 'execute'
    const { rows: [task] } = await query.query(`SELECT t.* FROM factory_tasks t
      JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id AND a."runId"=$1
      JOIN factory_questions q ON q."taskId"=t.id AND q."continuationRunId"=a."runId" AND q."userId"=t."userId" AND q."issueId"=t."issueId"
      WHERE t."userId"=$2 AND t."issueId"=$3 AND t.stage=$4 AND a.stage=$4 AND q.stage=$4 AND t.status='running' AND a.status='running'
        AND q.status='resuming' AND (q."expiresAt" IS NULL OR q."expiresAt">clock_timestamp()) FOR SHARE OF t,a,q`, [run.id,run.userId,run.issueId,stage])
    const readers = await import('./questions/execution-continuation')
    const edge = task ? await (run.kind === 'plan' ? readers.questionPlanContinuation : readers.questionExecutionContinuation)(query,task,task.attemptId) : null
    if (!edge || run.stopRequestedAt || run.status !== 'queued') throw new AgentProfileAdmissionError({ detail: 'question_receipt' })
    const source = await admitProfileSelection(query, { ...profile, sourceRunId: edge.questionOriginRunId })
    if (source !== edge.questionOriginRunId) throw new AgentProfileAdmissionError({ detail: 'question_origin' })
    return
  }
  // Provider recovery gets a fresh native session, with the old role and a
  // newly authorized model. Only its committed host receipt grants this path.
  const { rows: [providerSource] } = run.retryOf
    ? await query.query<typeof agentRuns.$inferSelect>('SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "issueId"=$3 FOR SHARE', [run.retryOf, run.userId, run.issueId])
    : await query.query<typeof agentRuns.$inferSelect>(`SELECT * FROM agent_runs WHERE "userId"=$1 AND "issueId"=$2
        AND "stopReason"='provider_failure' AND report->'modelFallback'->>'retryRunId'=$3 ORDER BY "createdAt" DESC LIMIT 1 FOR SHARE`, [run.userId, run.issueId, run.id])
  const watchdog = await watchdogProfileClaimContext(query, { id: run.id, userId: run.userId, issueId: run.issueId })
  if (watchdog) {
    if (!run.retryOf) throw new AgentProfileAdmissionError({ detail: 'watchdog_receipt' })
    await admitProfileSelection(query, { ...profile, sourceRunId: run.retryOf, factoryContext: watchdog })
    return
  }
  // Independent Factory checks deliberately clear retryOf and native SID.
  // Their exact current task/candidate/stage event is the recovery authority.
  if (providerSource?.agentDefinition?.agentProfile) {
    const { providerContinuationLaunchMatches } = await import('@/lib/run-provider-fallback')
    if (await providerContinuationLaunchMatches(query, providerSource, run)) return
  }
  await admitProfileSelection(query, { ...profile, sourceRunId: definition.profileOriginRunId })
}

// A native follow-up retains its admitted role only if the immediate source
// really ran on this thread. The credential must still be available.
async function assertThreadSelection(query:PoolClient,run:typeof agentRuns.$inferSelect,owner:{ownerId:string; workspaceId:string},selection:AgentProfileSelection) {
  const previous = run.continuesRunId ?? run.retryOf
  let resumed=false
  if (previous && run.threadId && run.botId) {
    const [prior]=await drizzle(query).select({definition:agentRuns.agentDefinition,started:agentRuns.startedAt,session:agentRuns.sessionId})
      .from(agentRuns).where(and(eq(agentRuns.id,previous),eq(agentRuns.userId,owner.ownerId),
        eq(agentRuns.workspaceId,owner.workspaceId),eq(agentRuns.threadId,run.threadId),eq(agentRuns.botId,run.botId),
        sql`${agentRuns.issueId} IS NULL AND ${agentRuns.deletedAt} IS NULL`)).for('share')
    resumed=!!prior?.started && !!prior.session && isDeepStrictEqual(prior.definition?.agentProfile,selection)
  }
  try { await (resumed ? assertProfileTarget : assertProfileSelection)(query,owner,selection) }
  catch (cause) { throw new AgentProfileAdmissionError({detail:'current_profile',cause}) }
}
