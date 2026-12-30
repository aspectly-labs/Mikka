import {evaluationBindingId} from '../../../../lib/eve/evaluation-context'
import { subscriptionCommand } from '../../../../lib/eve/subscription-command'
import { defineHook } from 'eve/hooks'
import { sessions } from 'eve/server'
import { calls, deliveries, delivery, parts, session } from 'eve/events'
import { scopeFromAuth, registerSession, evePlanIssuer, eveModelIssuer } from '../../../../lib/eve/scope'
import { turnModel, turnPolicy, turnRequest, eveFactoryTurnStarted } from '../../../../lib/eve/runtime'
import { eveFactorySessionAuth, eveFactoryProjectTurn } from '../../../../lib/eve/factory/session'
import { foremanResult, matchesForemanDelivery, threadForeman } from '../../../../lib/eve/foreman/session'
import { foremanRuntime } from '../../../../lib/eve/foreman/model'
import { eveGoalAuth, matchesEveGoalDelivery, readEveGoalAuthority, readEveGoalStartingIssuer } from '../../../../lib/eve/goal-auth'

export default defineHook({events:{
  async 'session.started'(_event,ctx) {
    // Foreman sessions are bound only by the host. Registering one as a
    // public Bot session would also expose its transcript to the home chat.
    if (threadForeman(ctx.session.auth.current)) return
    if (subscriptionCommand(ctx.session.auth.current)) return
    if(evaluationBindingId(ctx.session.auth.current))return
    await registerSession(scopeFromAuth(ctx.session.auth.current),ctx.session.id)
  },
  async 'delivery.settled'(event,ctx) {
    if (ctx.session.parent || !['failed', 'ignored', 'refused'].includes(event.data.outcome)) return
    const observed = delivery(ctx.view, event.data.deliveryId)
    const foreman = threadForeman(ctx.session.auth.current)
    if (foreman) {
      // Eve also admits a retried delivery and settles it as ignored. Only
      // the original delivery can close an attempt before a turn starts.
      const original = deliveries(ctx.view).find(item => matchesForemanDelivery(foreman, item))
      if (original?.deliveryId === event.data.deliveryId && !original.turnId) {
        const { foremanHost } = await import('../../../../lib/eve/foreman/host')
        await foremanHost.finishForemanTurn(foreman, ctx.session.id, { kind: 'failed', text: '' })
      }
      return
    }
    const binding = readEveGoalStartingIssuer(observed?.principal?.issuer)
    const auth = ctx.session.auth.current
    if (!binding || auth?.authenticator !== 'mikka' || auth.principalId !== observed?.principal?.id) return
    const { blockUnstartedEveGoal } = await import('../../../../lib/eve/goal-store')
    await blockUnstartedEveGoal(scopeFromAuth(auth), ctx.session.id, binding)
  },
  async 'turn.started'(event,ctx) {
    const foreman = threadForeman(ctx.session.auth.current)
    if (foreman) {
      const observed = 'deliveryId' in event.data.cause ? delivery(ctx.view, event.data.cause.deliveryId) : undefined
      if (ctx.session.parent || observed?.turnId !== event.data.turnId || !matchesForemanDelivery(foreman, observed))
        throw new Error('threadDeliveryUnavailable')
      const { foremanHost } = await import('../../../../lib/eve/foreman/host')
      const admitted = await foremanHost.readForemanTurn(foreman, ctx.session.id)
      if (admitted.sessionId !== ctx.session.id) throw new Error('threadDeliveryUnavailable')
      if (admitted.stopRequested) {
        ctx.cancel('Stopped.')
        return
      }
      const runtime = foremanRuntime(foreman, admitted.runtime)
      turnModel.update(() => runtime)
      turnPolicy.update(() => null)
      turnRequest.update(() => ({ scheduledRead: null, startIndex: ctx.position?.line }))
      return
    }
    if (subscriptionCommand(ctx.session.auth.current)) return
    if(evaluationBindingId(ctx.session.auth.current))return
    const scope = scopeFromAuth(ctx.session.auth.current)
    // #3082: a Factory role session has no chat source event, no Bot runtime
    // subscription and no product catalogue — its model and boundaries come
    // from the frozen Factory role plan carried on its session auth.
    const factory = eveFactorySessionAuth(ctx.session.auth.current)
    if (factory) { eveFactoryTurnStarted(factory, ctx.position?.line); return }
    const goalAuthority = readEveGoalAuthority(ctx.session.auth.current)
    const previousGoal = turnRequest.get().goal
    let goal: { id: string; generation: number; objective: string } | undefined
    if (goalAuthority) {
      const nativeDelivery = 'deliveryId' in event.data.cause ? delivery(ctx.view, event.data.cause.deliveryId) : undefined
      if (!ctx.session.parent && nativeDelivery && matchesEveGoalDelivery(scope, goalAuthority, nativeDelivery, event.data)) {
        const { admitEveGoalTurn } = await import('../../../../lib/eve/goal-store')
        const bound = await admitEveGoalTurn(scope, {
          sessionId: ctx.session.id, turnId: event.data.turnId, deliveryId: nativeDelivery.deliveryId, authority: goalAuthority,
        })
        if (bound) goal = { id: bound.id, generation: bound.generation, objective: bound.objective }
      }
      if (!goal) {
        turnRequest.update(() => ({ scheduledRead: null, startIndex: ctx.position?.line }))
        ctx.cancel('Goal authority ended.')
        return
      }
    }
    const {db, pool} = await import('../../../../lib/db')
    const source = ctx.session.auth.current?.attributes.sourceEventId
    const originalSource = typeof source === 'string' ? source : ctx.session.parent
      ? (await pool.query<{source_event_id:string}>('SELECT source_event_id FROM eve_turn_sources WHERE session_id=$1 AND turn_id=$2',[ctx.session.parent.sessionId,ctx.session.parent.turn.id])).rows[0]?.source_event_id : undefined
    let expectedModelId: string | null | undefined
    let planMode = false
    if (originalSource) {
      await pool.query(`INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id) SELECT $1,$2,e.id FROM coordinator_events e WHERE e.id=$3 AND e."userId"=$4 AND e."botId"=$5 ON CONFLICT DO NOTHING`,[ctx.session.id,event.data.turnId,originalSource,scope.ownerId,scope.botId])
      const { readEveTurnSource } = await import('../../../../lib/eve/turn-source')
      const bound = await readEveTurnSource(scope, { sessionId: ctx.session.id, turnId: event.data.turnId })
      if (bound.sourceEventId !== originalSource) throw new Error('notFound')
      planMode = bound.planMode
      const expected = bound.source?.payload.expectedModelId
      if (typeof expected === 'string') expectedModelId = expected
      else if (expected === null || goal) expectedModelId = null
    } else if (scope.surface === 'web' && (goal || ctx.session.parent)) {
      const { eveGoalModelId } = await import('../../../../lib/eve/goal-store')
      const parent = ctx.session.parent
      expectedModelId = await eveGoalModelId(scope, parent
        ? { sessionId: parent.sessionId, turnId: parent.turn.id }
        : { sessionId: ctx.session.id, turnId: event.data.turnId })
    }
    const expectedIssuer = planMode && originalSource ? evePlanIssuer(originalSource)
      : typeof source === 'string' ? eveModelIssuer(expectedModelId) : undefined
    if (goal ? planMode : ctx.session.auth.current?.issuer !== expectedIssuer) throw new Error('notFound')
    if (!goal && !ctx.session.parent && (planMode || previousGoal)) {
      const { eveGoalBlocksPlan, pauseUnclaimedEveGoal } = await import('../../../../lib/eve/goal-store')
      if (planMode && await eveGoalBlocksPlan(db, scope, ctx.session.id)) {
        if (previousGoal) await pauseUnclaimedEveGoal(scope, ctx.session.id, previousGoal)
        turnRequest.update(() => ({ sourceEventId: originalSource, scheduledRead: null, startIndex: ctx.position?.line, planMode }))
        ctx.cancel('Plan is unavailable while Goal is running.')
        return
      }
      if (!planMode && previousGoal) await pauseUnclaimedEveGoal(scope, ctx.session.id, previousGoal)
    }
    const scheduled = originalSource ? await (await import('../../../../lib/eve/scheduled-read')).loadScheduledRead(scope,originalSource) : null
    turnRequest.update(() => ({ sourceEventId: originalSource, scheduledRead: scheduled, startIndex: ctx.position?.line, planMode, goal }))
    const { asProductPrincipal } = await import('../../../../lib/eve/product-principal')
    await asProductPrincipal(scope, async () => {
      const [{ botRuntime }, { agentKitEnabled, agentKitStore, agentKitDefaults }] = await Promise.all([
        import('../../../../workflows/coordinator/agent-kit-steps'), import('../../../../lib/agent-kit/service'),
      ])
      const [runtime, policy] = await Promise.all([
        botRuntime(scope.ownerId, scope.botId, expectedModelId),
        agentKitEnabled() ? (async () => {
          const { personalPlugins } = await import('../../../../lib/plugins/runtime')
          const [current, plugins] = await Promise.all([
            agentKitStore.active(scope, agentKitDefaults()), personalPlugins.snapshotForBot(scope.ownerId, scope.botId, scope.workspaceId),
          ])
          const effectiveTools = new Set<string>(current.effectiveTools)
          if (plugins.servers.length) { effectiveTools.add('list_personal_mcp_tools'); effectiveTools.add('call_personal_mcp_tool') }
          if (plugins.toolkits?.includes('googledrive')) effectiveTools.add('list_drive_files')
          return { definition: current.definition, effectiveTools: [...effectiveTools], personalPlugins: plugins }
        })() : null,
      ])
      const selected = runtime.modelSelection
      const canSearch = !scheduled && policy?.effectiveTools.includes('web_search') !== false
      let nativeSearch: typeof runtime.nativeWebSearchBackend
      if (canSearch && selected?.type === 'api_key') {
        nativeSearch = await (await import('../../../../lib/model-api-key-chat')).apiKeyNativeSearchBackend(selected)
      } else if (canSearch && selected?.type === 'subscription') {
        const { subscriptionRuntime } = await import('../../../../lib/subscription-runtime')
        nativeSearch = await subscriptionRuntime().modelSearchBackend({ ...selected, execution: 'model' }, true)
      } else if (canSearch && !selected && runtime.model) {
        const { managedSearchBackend } = await import('../../../../lib/credits-models')
        nativeSearch = await managedSearchBackend(runtime.model)
      }
      turnModel.update(() => nativeSearch ? { ...runtime, nativeWebSearchBackend: nativeSearch } : runtime)
      turnPolicy.update(() => policy)
    })
    if (!scheduled && !ctx.session.parent) {
      const { projectTurnState } = await import('../../../../lib/eve/projection')
      await projectTurnState(scope,ctx.session.id,event.data.turnId,true)
    }
  },
  async 'turn.settled'(event,ctx) {
    const foreman = threadForeman(ctx.session.auth.current)
    if (foreman) {
      if (ctx.session.parent) return
      const { foremanHost } = await import('../../../../lib/eve/foreman/host')
      const results = parts(ctx.view, { turnId: event.data.turnId }).filter(part => part.kind === 'result')
      const outcome = session(ctx.view).outcome === 'failed' ? 'failed' : event.data.outcome
      await foremanHost.finishForemanTurn(foreman, ctx.session.id, foremanResult(outcome, results.map(part => part.value)))
      return
    }
    if (subscriptionCommand(ctx.session.auth.current)) return
    if(evaluationBindingId(ctx.session.auth.current))return
    const scope = scopeFromAuth(ctx.session.auth.current)
    const [{ projectEveTurn, stoppedTurnDisplay }, { productRpc }] = await Promise.all([
      import('../../../../lib/eve/projection'), import('../../../../lib/eve/product-rpc'),
    ])
    const webChat = !ctx.session.parent && scope.surface === 'web'
    const goalAuthority = webChat ? readEveGoalAuthority(ctx.session.auth.current) : null
    let goalTurn = false
    if (webChat && (goalAuthority || turnRequest.get().goal)) {
      // Native startup can fail after admission but before the hook saves turn state.
      const [{ db }, { eveGoalTurnAuthority }] = await Promise.all([
        import('../../../../lib/db'), import('../../../../lib/eve/goal-store'),
      ])
      goalTurn = await eveGoalTurnAuthority(db, scope, { sessionId: ctx.session.id, turnId: event.data.turnId }) !== 'ordinary'
    }
    if (goalAuthority && !goalTurn) return
    // A provider error can end the session and cancel its active turn in the
    // same commit. Surface that as a failure the owner can retry.
    const outcome = webChat && event.data.outcome === 'cancelled' && session(ctx.view).outcome === 'failed'
      ? 'failed' : event.data.outcome
    const stoppedText = webChat && outcome === 'cancelled'
      ? await stoppedTurnDisplay(sessions.attach(ctx.session.id),event.data.turnId,turnRequest.get().startIndex ?? 0)
      : undefined
    // Product retry timers and task workflows belong to the Mikka app host.
    // Children retain their read authority but never publish or settle the
    // root occurrence; only root requests carry compatibility messages.
    // Factory role turns keep their structured `result` parts: the host
    // settlement turns them into the bound run's report.
    const factory = eveFactorySessionAuth(ctx.session.auth.current)
    const messages = ctx.session.parent ? undefined
      : factory ? eveFactoryProjectTurn(ctx.view, ctx.session.id, event.data.turnId)
      : projectEveTurn(ctx.view,ctx.session.id,event.data.turnId,outcome,stoppedText,webChat ? turnModel.get()?.model : undefined)
    await productRpc(scope,{
      operation:'finish',sessionId:ctx.session.id,turnId:event.data.turnId,outcome,
      ...(messages ? {messages} : {}),
    })
    if (goalTurn) {
      const { settleEveGoalTurn, pauseUnclaimedEveGoal } = await import('../../../../lib/eve/goal-store')
      const tools = calls(ctx.view, { turnId: event.data.turnId, kind: 'tool' })
      const result = tools.find(call => call.name === 'report_goal_result' && call.state === 'completed' && call.output && typeof call.output === 'object' &&
          'recorded' in call.output && call.output.recorded === true)
      const output = result?.output
      const evidence = output && typeof output === 'object' && 'evidence' in output && typeof output.evidence === 'string' ? output.evidence : null
      const reply = parts(ctx.view, { turnId: event.data.turnId }).flatMap(part =>
        part.phase === 'reply' && part.kind === 'text' && typeof part.value === 'string' ? [part.value] : []).join('\n')
      const authority = await settleEveGoalTurn(scope, {
        sessionId: ctx.session.id, turnId: event.data.turnId, outcome,
        resultCallId: evidence && reply.includes(evidence) ? result?.callId : undefined,
        allowContinuation: goalAuthority?.kind !== 'continue' || tools.length > 0,
      })
      if (!authority) return
      const queued = ctx.continue('Continue working toward the active Goal.', { auth: eveGoalAuth(scope, authority) })
      if (!queued.queued && queued.reason !== 'already-queued') {
        await pauseUnclaimedEveGoal(scope, ctx.session.id, { id: authority.goalId, generation: authority.generation })
      }
    }
  },
}})
