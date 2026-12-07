import type { DynamicModelContext } from 'eve'
import { defineState } from 'eve/context'
import { scopeFromAuth } from './scope'
import { subscriptionCommand, subscriptionCommandModel } from './subscription-command'
import { MODEL_ROUTING_EFFORTS, type ModelRoutingEffort } from '../model-routing'
import type { DefinitionSnapshot } from '../agent-kit/definition'
import type { HostedRuntimeSnapshot } from '../subscription-model-snapshot'
import type { ScheduledRead } from '../schedules/contract'

// The turn.started hook selects the person's model and Bot capabilities.
// Eve persists these business choices before evaluating the turn's definitions.
export const turnModel = defineState<HostedRuntimeSnapshot | null>('mikka.model', () => null)
export const turnPolicy = defineState<Pick<DefinitionSnapshot, 'definition' | 'effectiveTools' | 'personalPlugins'> | null>('mikka.policy', () => null)
export const turnRequest = defineState<{
  sourceEventId?: string
  scheduledRead: ScheduledRead | null
  startIndex?: number
  planMode?: boolean
  goal?: { id: string; generation: number; objective: string }
}>('mikka.request', () => ({ scheduledRead: null }))

/** #3082: a Factory role session selects its model from the frozen role plan
 * — hosted model-gateway metering only, never the person's subscription or
 * API key — and skips Bot-runtime/policy resolution entirely. Called from the
 * turn.started hook. */
export function eveFactoryTurnStarted(factory: { model: string; effort: string | null }, startIndex?: number) {
  const effort = factory.effort && (MODEL_ROUTING_EFFORTS as readonly string[]).includes(factory.effort)
    ? factory.effort as ModelRoutingEffort : undefined
  turnModel.update(() => ({ harness: 'ai_sdk', model: factory.model, ...(effort ? { effort } : {}) }))
  turnRequest.update(() => ({ scheduledRead: null, ...(startIndex !== undefined ? { startIndex } : {}) }))
}

export async function modelForSession(ctx: DynamicModelContext) {
  // Eve evaluates authored definitions while compiling. Turn state must be
  // available then; loading model/workflow implementations belongs to a turn.
  const {evaluationForSession,evaluationModel}=await import('./evaluation-runtime')
  const command = subscriptionCommand(ctx.session.auth.current)
  if (command) return subscriptionCommandModel(command)
  const evaluation=await evaluationForSession(ctx)
  if(evaluation)return evaluationModel(evaluation)
  const scope = scopeFromAuth(ctx.session.auth.current)
  const runtime = turnModel.get()
  if (!runtime || runtime.harness !== 'ai_sdk' || !runtime.model) throw new Error('subscription_model_unavailable')
  if (turnRequest.get().goal && ctx.turn) {
    const { assertEveGoalCanExecute } = await import('./goal-store')
    await assertEveGoalCanExecute(scope, { sessionId: ctx.session.id, turnId: ctx.turn.id })
  }
  const { withModelEffort, withModelServiceTier } = await import('../model-effort')
  if (!runtime.modelSelection) {
    const [{ HostedWorkflowModel }, { eveTurnRef }] = await Promise.all([import('../abuse/workflow-model'), import('../usage-turn-ref')])
    // The receipt names the turn the saved reply carries as mikkaStreamId (lib/eve/projection.ts).
    const turnRef = ctx.turn ? eveTurnRef(ctx.session.id, ctx.turn.id) : null
    let hostedModel = withModelEffort(new HostedWorkflowModel(scope.ownerId, scope.botId, runtime.model, turnRef, runtime.pro), runtime.pro ? undefined : runtime.effort)
    // Hosted Credits speed capability is verified server-side when freezing HostedRuntimeSnapshot.
    if (runtime.serviceTier === 'fast' || runtime.serviceTier === 'ultrafast') {
      hostedModel = withModelServiceTier(hostedModel, runtime.serviceTier)
    }
    return runtime.nativeWebSearchBackend
      ? Object.assign(hostedModel, { nativeWebSearchBackend: runtime.nativeWebSearchBackend })
      : hostedModel
  }
  const [{ SubscriptionWorkflowModel }, { streamingModel }] = await Promise.all([
    import('../subscription-workflow-model'), import('./streaming-model'),
  ])
  const basePolicy = runtime.pro && runtime.modelSelection.type === 'api_key' ? { apiKeyPro: true as const } : ctx.session.parent || turnRequest.get().scheduledRead || runtime.serviceTier === 'standard'
    ? undefined
    : runtime.serviceTier === 'ultrafast'
      ? { codexServiceTier: 'ultrafast' as const, apiKeyServiceTier: 'ultrafast' as const }
      : runtime.serviceTier === 'fast'
        ? { codexServiceTier: 'priority' as const, claudeSpeed: 'fast' as const, apiKeyServiceTier: 'fast' as const }
        : { codexServiceTier: 'priority' as const }
  const daybreakPolicy = !runtime.cyberAccessProgram
    ? undefined
    : runtime.modelSelection.type === 'api_key'
      ? { apiKeyCyberAccessProgram: runtime.cyberAccessProgram }
      : runtime.modelSelection.route === 'codex_cpa'
        ? { codexCyberAccessProgram: runtime.cyberAccessProgram }
        : undefined
  const requestPolicy = basePolicy || daybreakPolicy ? { ...basePolicy, ...daybreakPolicy } : undefined
  const model = withModelEffort(streamingModel(new SubscriptionWorkflowModel(runtime.modelSelection, requestPolicy)), runtime.pro ? undefined : runtime.effort)
  return runtime.nativeWebSearchBackend && typeof model !== 'string'
    ? Object.assign(model, { nativeWebSearchBackend: runtime.nativeWebSearchBackend })
    : model
}

export async function instructionsForSession(ctx: DynamicModelContext) {
  if (subscriptionCommand(ctx.session.auth.current)) return 'Complete the host subscription operation.'
  const {evaluationForSession}=await import('./evaluation-runtime')
  const evaluation=await evaluationForSession(ctx)
  if(evaluation)return evaluation.instructions
  const scope = scopeFromAuth(ctx.session.auth.current)
  // #3082: a Factory role session's instructions come from the persisted run
  // and attempt — the admitted repository, task branch and fixed candidate —
  // never the person's product principal or chat policy.
  const { eveFactorySessionAuth, eveFactoryRoleInstructions } = await import('./factory/session')
  const factory = eveFactorySessionAuth(ctx.session.auth.current)
  if (factory) {
    const { pool } = await import('../db')
    const { rows: [run] } = await pool.query<{
      remoteUrl: string | null; branch: string | null; baseBranch: string | null; checkSha: string | null
    }>(
      `SELECT repo."remoteUrl",p.branch,p."baseBranch",a.output#>>'{check,sha}' AS "checkSha"
       FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=r."deviceId"
       LEFT JOIN run_publications p ON p."runId"=r.id
       LEFT JOIN factory_attempts a ON a.id=$2 AND a."taskId"=$3
       WHERE r.id=$1 AND r."userId"=$4`,
      [factory.runId, factory.attemptId, factory.taskId, scope.ownerId],
    )
    return eveFactoryRoleInstructions(factory.role, {
      repository: run?.remoteUrl ?? null, branch: run?.branch ?? null,
      baseBranch: run?.baseBranch ?? null, executionSha: run?.checkSha ?? null,
    })
  }
  const { scheduledRead, planMode, goal } = turnRequest.get()
  if (scheduledRead) return `This is an authorized scheduled read-only task. Use only the provided read tools. Do not request approval, create schedules or perform writes. Return the result for the original chat.\n${scheduledRead.prompt}`
  // Slack gets product policy but never private web history, memory or profile.
  const { asProductPrincipal } = await import('./product-principal')
  if (scope.surface === 'slack') {
    const { COORDINATOR_INSTRUCTIONS } = await import('../coordinator/instructions')
    const { instructionsWithWorkspace } = await import('../coordinator/context')
    const { readWorkspaceInstructionsForBot } = await import('../coordinator/workspace-instructions')
    return asProductPrincipal(scope, async () => instructionsWithWorkspace(
      COORDINATOR_INSTRUCTIONS + '\nUse only this Slack conversation. Do not access private web chat history or memories. Reply in the same thread; call no_reply when no useful response is needed.',
      await readWorkspaceInstructionsForBot(scope.ownerId, scope.botId)))
  }
  return asProductPrincipal(scope, async () => {
    const { composeEveInstructions } = await import('../coordinator/product-instructions')
    const instructions = await composeEveInstructions(scope.ownerId, scope.botId, undefined, { sessionId: ctx.session.id, turnId: ctx.turn!.id }, turnPolicy.get() ?? undefined)
    if (goal && !ctx.session.parent) return `${instructions}\n\nGoal mode is active. Work toward the person's goal below. If verified complete or genuinely blocked, call report_goal_result once with the concrete evidence or blocker. Repeat that evidence in the final reply. Otherwise use this turn to make concrete progress.\n\n${goal.objective}`
    if (!planMode) return instructions
    return instructions + '\n\nPlan Mode is active for this request. Investigate with the available read tools, ask about material uncertainties, then return a concrete plan. Do not implement it, dispatch work, or change external state.'
  })
}
