import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import { createRequire } from 'node:module'
import type { DynamicModelContext } from 'eve'
import { emptySessionView, foldEvents } from 'eve/events'
import { DEFAULT_AGENT_DEFINITION } from '../agent-kit/builtin'
import type { HostedRuntimeSnapshot } from '../subscription-model-snapshot'
import { HostedWorkflowModel } from '../abuse/workflow-model'
import { WORKFLOW_SERIALIZE } from '@workflow/serde'
import { eveEventAuth, scopeAuth, type EveScope } from './scope'
import { eveEventSubscriptionsEnabled } from './subscription-release'

test('only preview enables Eve subscriptions by default and an explicit setting takes precedence', () => {
  assert.equal(eveEventSubscriptionsEnabled({ MIKKA_DEPLOYMENT_STAGE: 'preview' }), true)
  assert.equal(eveEventSubscriptionsEnabled({ MIKKA_DEPLOYMENT_STAGE: 'preview', MIKKA_EVE_EVENT_SUBSCRIPTIONS: '0' }), false)
  assert.equal(eveEventSubscriptionsEnabled({ MIKKA_DEPLOYMENT_STAGE: 'production' }), false)
  assert.equal(eveEventSubscriptionsEnabled({ MIKKA_DEPLOYMENT_STAGE: 'production', MIKKA_EVE_EVENT_SUBSCRIPTIONS: '1' }), true)
  assert.equal(eveEventSubscriptionsEnabled({}), false)
})

const scope: EveScope = {
  ownerId: 'fixture-owner', botId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002', surface: 'web',
}
const serverId = '00000000-0000-4000-8000-000000000003'
const selection = { type: 'subscription' as const, bindingId: serverId, ownerId: scope.ownerId, consumerId: scope.botId,
  workspaceId: scope.workspaceId, connectionId: serverId, connectionRevision: 7, modelId: 'fixture-model', route: 'codex_cpa' as const }
let runtime: HostedRuntimeSnapshot = { harness: 'ai_sdk', model: 'fixture-model' }
let definition = { ...DEFAULT_AGENT_DEFINITION, instructions: 'Bot guidance', tools: ['web_search'] as typeof DEFAULT_AGENT_DEFINITION.tools }
let modelReads = 0, policyReads = 0, pluginReads = 0, sourceReads = 0, scheduleReads = 0
let scheduled = false
let planSource = false
let selectedId: string | undefined
let evaluation: { instructions: string } | null = null
const instructionCalls: unknown[] = [], rpcCalls: unknown[] = [], modelCalls: unknown[] = []
let principal: EveScope | null = null
const plugins = () => ({ servers: [{ id: serverId, name: 'Fixture MCP', revision: 1 }], skills: [], toolkits: [] })

mock.module(new URL('./product-rpc.ts', import.meta.url).href, { namedExports: {
  productRpc: async (currentScope: EveScope, operation: unknown) => {
    rpcCalls.push({ scope: currentScope, operation })
    return { instructions: 'factory host instructions' }
  },
} })
mock.module(new URL('./product-principal.ts', import.meta.url).href, { namedExports: {
  async asProductPrincipal(value: EveScope, work: () => Promise<unknown>) {
    principal = value
    try { return await work() } finally { principal = null }
  },
} })
mock.module(new URL('../../workflows/coordinator/agent-kit-steps.ts', import.meta.url).href, { namedExports: {
  async botRuntime(ownerId: string, botId: string, expectedId?: string) {
    assert.equal(expectedId, selectedId)
    assert.equal(ownerId, scope.ownerId)
    assert.equal(botId, scope.botId)
    assert.deepEqual(principal, scope)
    modelReads++
    return runtime
  },
  async beginAgentExecution() { throw new Error('Definitions cannot allocate an action execution') },
} })
mock.module(new URL('../agent-kit/service.ts', import.meta.url).href, { namedExports: {
  agentKitEnabled: () => true,
  agentKitDefaults: () => DEFAULT_AGENT_DEFINITION,
  agentKitStore: { async active(value: EveScope) {
    assert.deepEqual(value, scope)
    policyReads++
    return { definition, effectiveTools: [...definition.tools] }
  } },
} })
let searchBackend: 'openai' | undefined
let goalTurnPersisted = false
let goalExecutionClosed = false
let planBlockedByGoal = false
const settledGoals: unknown[] = []
const pausedGoals: unknown[] = []
mock.module(new URL('./goal-store.ts', import.meta.url).href, { namedExports: {
  async eveGoalModelId(currentScope: EveScope, binding: { sessionId: string; turnId: string }) {
    assert.deepEqual(currentScope, scope)
    assert.deepEqual(binding, { sessionId: 'fixture-parent', turnId: 'goal-continuation' })
    return serverId
  },
  async eveGoalBlocksPlan(_db: unknown, currentScope: EveScope, sessionId: string) {
    assert.deepEqual(currentScope, scope)
    assert.equal(sessionId, 'fixture-session')
    return planBlockedByGoal
  },
  async pauseUnclaimedEveGoal(currentScope: EveScope, sessionId: string, goal: unknown) {
    assert.deepEqual(currentScope, scope)
    assert.equal(sessionId, 'fixture-session')
    pausedGoals.push(goal)
  },
  async assertEveGoalCanExecute(currentScope: EveScope, binding: { sessionId: string; turnId: string }) {
    assert.deepEqual(currentScope, scope)
    assert.deepEqual(binding, { sessionId: 'fixture-session', turnId: 'turn_1' })
    if (goalExecutionClosed) throw new Error('agentExecutionClosed')
  },
  async eveGoalTurnAuthority(_db: unknown, currentScope: EveScope, binding: { sessionId: string; turnId: string }) {
    assert.deepEqual(currentScope, scope)
    assert.deepEqual(binding, { sessionId: 'fixture-session', turnId: 'turn_1' })
    return goalTurnPersisted ? 'active' : 'ordinary'
  },
  async settleEveGoalTurn(currentScope: EveScope, input: unknown) {
    assert.deepEqual(currentScope, scope)
    settledGoals.push(input)
    return null
  },
} })
mock.module(new URL('../model-api-key-chat.ts', import.meta.url).href, { namedExports: {
  apiKeyNativeSearchBackend: async () => searchBackend,
} })
mock.module(new URL('../subscription-runtime.ts', import.meta.url).href, { namedExports: {
  subscriptionRuntime: () => ({ modelSearchBackend: async () => undefined }),
} })
mock.module(new URL('../plugins/runtime.ts', import.meta.url).href, { namedExports: {
  personalPlugins: {
    async snapshotForBot() { pluginReads++; return plugins() },
    async mcpConnection() { return { transport: 'http', name: 'Fixture MCP', url: 'https://fixture.invalid/mcp', headers: {} } },
  },
} })
mock.module(new URL('../coordinator/product-instructions.ts', import.meta.url).href, { namedExports: {
  async composeEveInstructions(...args: unknown[]) {
    assert.deepEqual(principal, scope)
    instructionCalls.push(args)
    return 'current local instructions ' + instructionCalls.length
  },
} })
mock.module(new URL('../coordinator/instructions.ts', import.meta.url).href, { namedExports: { COORDINATOR_INSTRUCTIONS: 'Host policy' } })
mock.module(new URL('../coordinator/workspace-instructions.ts', import.meta.url).href, { namedExports: {
  async readWorkspaceInstructionsForBot(ownerId: string, botId: string) {
    assert.deepEqual(principal, { ...scope, surface: 'slack' })
    assert.equal(ownerId, scope.ownerId)
    assert.equal(botId, scope.botId)
    return 'Use the workspace handoff format.'
  },
} })
mock.module(new URL('../db/index.ts', import.meta.url).href, { namedExports: { db: {}, pool: {
  async query(sql: string, values: unknown[]) {
    sourceReads++
    if (sql.startsWith('SELECT source_event_id')) return { rows: values[1] === 'goal-continuation' ? [] : [{ source_event_id: 'fixture-parent-source' }] }
    if (sql.includes('FROM eve_turn_sources')) {
      const id = values[0] === 'fixture-child' ? 'fixture-parent-source' : 'fixture-source'
      return { rows: [{ id, source_event_id: id, payload: planSource && values[1] === 'plan-turn' ? { planMode: true } : { expectedModelId: selectedId } }] }
    }
    assert.match(sql, /^INSERT INTO eve_turn_sources/)
    return { rows: [] }
  },
} } })
mock.module(new URL('./scheduled-read.ts', import.meta.url).href, { namedExports: {
  async loadScheduledRead() {
    scheduleReads++
    return scheduled ? { occurrenceId: 'fixture-occurrence', leaseToken: 'fixture-lease', allowedActions: [], prompt: 'read only' } : null
  },
} })
mock.module(new URL('./projection.ts', import.meta.url).href, { namedExports: {
  async projectTurnState() {},
  projectEveTurn: (await import('./projection')).projectEveTurn,
  stoppedTurnDisplay: async (reader: { id: string }, turnId: string, startIndex: number) => {
    assert.equal(reader.id, 'fixture-session')
    assert.equal(turnId, 'turn_1')
    assert.equal(startIndex, 7)
    return 'Interrupted words.'
  },
} })
mock.module(new URL('./evaluation-runtime.ts', import.meta.url).href, { namedExports: {
  evaluationForSession: async () => evaluation,
  evaluationModel: () => ({ modelId: 'evaluation-model' }),
} })
mock.module(new URL('../subscription-workflow-model.ts', import.meta.url).href, { namedExports: { SubscriptionWorkflowModel: class {
  modelId: string
  provider = 'fixture.subscription'
  supportedUrls = {}
  constructor(selection: { modelId: string }, requestPolicy?: unknown) { this.modelId = selection.modelId; modelCalls.push({ selection, requestPolicy }) }
} } })

const { ContextContainer, contextStorage } = await import(new URL('./context/container.js', import.meta.resolve('eve')).href)
const { modelForSession, instructionsForSession, turnModel, turnPolicy, turnRequest } = await import('./runtime')
const { eveGoalAuth } = await import('./goal-auth')
const eveRequire = createRequire(new URL('../../apps/eve/package.json', import.meta.url))
mock.module(eveRequire.resolve('eve/hooks'), { namedExports: { defineHook: (value: unknown) => value } })
mock.module(eveRequire.resolve('eve/connections'), { namedExports: { defineDynamic: (value: unknown) => value, defineMcpClientConnection: (value: unknown) => value } })
mock.module(eveRequire.resolve('eve/skills'), { namedExports: { defineDynamic: (value: unknown) => value, defineSkill: (value: unknown) => value } })
const { default: productHook } = await import('@mikka/eve/agent/hooks/product')
const { default: connections } = await import('@mikka/eve/agent/connections/personal')
const { default: skills } = await import('@mikka/eve/agent/skills/assigned')
const started = (productHook as unknown as { events: { 'turn.started': (event: { data: { turnId: string } }, ctx: DynamicModelContext) => Promise<void> } }).events['turn.started']
const readConnections = connections as unknown as (ctx: DynamicModelContext) => Promise<unknown>
const readSkills = skills as unknown as (ctx: DynamicModelContext) => Promise<unknown>

function context({ turnId = 'turn_1', parent = false, parentTurnId = 'parent-turn', evaluated = false, surface = 'web' as EveScope['surface'] } = {}): DynamicModelContext {
  const auth = parent ? scopeAuth({ ...scope, surface }) : eveEventAuth({ ...scope, surface }, 'fixture-source', turnId === 'plan-turn', selectedId)
  const current = evaluated ? { ...auth, attributes: { ...auth.attributes, evaluationBindingId: 'fixture-evaluation' } } : auth
  return {
    session: { id: parent ? 'fixture-child' : 'fixture-session', auth: { current }, ...parent ? { parent: { sessionId: 'fixture-parent', turn: { id: parentTurnId } } } : {} },
    turn: { id: turnId }, position: { line: 7, index: 0 }, view: emptySessionView(),
  } as unknown as DynamicModelContext
}

beforeEach(() => {
  modelReads = policyReads = pluginReads = sourceReads = scheduleReads = 0
  scheduled = false
  planSource = false
  selectedId = undefined
  evaluation = null
  goalTurnPersisted = false
  goalExecutionClosed = false
  planBlockedByGoal = false
  settledGoals.length = pausedGoals.length = 0
  runtime = { harness: 'ai_sdk', model: 'fixture-model' }
  definition = { ...DEFAULT_AGENT_DEFINITION, instructions: 'Bot guidance', tools: ['web_search'] }
  instructionCalls.length = rpcCalls.length = modelCalls.length = 0
})

test('messages for different Bot accounts cannot share a turn or impersonate the admitted source', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    selectedId = serverId
    const accepted = context()
    const issuer = accepted.session.auth.current?.issuer
    assert.ok(issuer && !issuer.includes(serverId))
    assert.equal(context().session.auth.current?.issuer, issuer)
    await started({ data: { turnId: 'turn_1' } }, accepted)
    selectedId = '00000000-0000-4000-8000-000000000004'
    assert.notEqual(context().session.auth.current?.issuer, issuer)
    await assert.rejects(started({ data: { turnId: 'turn_1' } }, accepted), /notFound/)
    assert.equal(modelReads, 1)
  })
})

test('a private Factory session cannot fall through to a Bot model or its chat tools', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    const ctx = context({ surface: 'factory' })
    await assert.rejects(started({ data: { turnId: 'turn_1' } }, ctx), /authRequired/)
    await assert.rejects(instructionsForSession(ctx), /authRequired/)
    assert.equal(modelReads, 0)
    assert.equal(policyReads, 0)
    assert.equal(rpcCalls.length, 0)
  })
})

const projectedAssistant = { role: 'assistant', content: [], mikkaStreamId: 'eve:fixture-session:turn_1' }

test('the native settlement hook stores the root web reply with its admitted model and keeps interrupted text on Stop', async () => {
  const settled = productHook.events['turn.settled']!
  await contextStorage.run(new ContextContainer(), async () => {
    const ctx = context()
    runtime = { ...runtime, modelSelection: selection }
    await started({ data: { turnId: 'turn_1' } }, ctx)
    runtime = { harness: 'ai_sdk', model: 'different-default' }
    for (const outcome of ['completed', 'cancelled'] as const) {
      const view = foldEvents(emptySessionView(), [{
        type: 'content.completed', scope: { turnId: 'turn_1' }, data: { partId: 'p', kind: 'text', phase: 'reply', value: 'Answer.' },
        meta: { position: { line: 8, index: 0 }, at: '2026-11-11T00:00:01Z', endOfLine: true },
      }])
      await settled({data:{turnId:'turn_1',outcome}} as never, { ...ctx, view } as never)
    }
    await settled({data:{turnId:'turn_1',outcome:'cancelled'}} as never, context({evaluated:true}) as never)
    assert.deepEqual(rpcCalls, ['completed','cancelled'].map(outcome=>({
      scope, operation:{operation:'finish', sessionId:'fixture-session', turnId:'turn_1', outcome, messages:[{
        ...projectedAssistant, content: [{ type: 'text', text: 'Answer.' }], mikkaModel: 'fixture-model',
        ...(outcome==='cancelled'?{mikkaStopped:true,mikkaDisplay:{version:1,kind:'reply',text:'Interrupted words.'}}:{}),
      }]},
    })))
  })
})

test('a session-ending provider error is projected as a failed turn instead of an owner stop', async () => {
  const stopped = productHook.events['turn.settled']!
  const view = foldEvents(emptySessionView(), [{
    type: 'session.ended',
    data: { outcome: 'failed', cause: { turnId: 'turn_1' }, error: { code: 'MODEL_CALL_FAILED', message: 'Fixture provider failed' } },
    meta: { position: { line: 0, index: 0 }, at: '2026-11-11T00:00:01Z', endOfLine: true },
  }])
  await contextStorage.run(new ContextContainer(), async () => {
    const ctx = { ...context(), view }
    await started({ data: { turnId: 'turn_1' } }, ctx)
    await stopped({ data: { turnId: 'turn_1', outcome: 'cancelled' } } as never, ctx as never)
    assert.deepEqual(rpcCalls, [{ scope, operation: {
      operation: 'finish', sessionId: 'fixture-session', turnId: 'turn_1', outcome: 'failed', messages: [{ ...projectedAssistant, mikkaFailure: 'turn_failed' }],
    } }])
  })
})

test('Goal settlement uses its persisted turn after native initialization fails before setting turn state', async () => {
  const settled = productHook.events['turn.settled']!
  const base = context()
  const current = eveGoalAuth(scope, { kind: 'resume', goalId: serverId, generation: 2, operationId: scope.botId })
  const ctx = { ...base, session: { ...base.session, auth: { ...base.session.auth, current } } }
  const event = { data: { turnId: 'turn_1', outcome: 'failed' } }
  await contextStorage.run(new ContextContainer(), async () => {
    await settled(event as never, ctx as never)
    assert.deepEqual(rpcCalls, [], 'an unadmitted turn cannot publish a Goal failure')
    goalTurnPersisted = true
    await settled(event as never, ctx as never)
    assert.deepEqual(rpcCalls, [{ scope, operation: {
      operation: 'finish', sessionId: 'fixture-session', turnId: 'turn_1', outcome: 'failed', messages: [{ ...projectedAssistant, mikkaFailure: 'turn_failed' }],
    } }])
    assert.deepEqual(settledGoals, [{
      sessionId: 'fixture-session', turnId: 'turn_1', outcome: 'failed', resultCallId: undefined, allowContinuation: true,
    }])
  })
})

test('personal MCP rechecks the active Goal before a transport request after Pause', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    const base = context()
    const ctx = { ...base, session: { ...base.session, turn: { id: 'turn_1' } } } as DynamicModelContext
    await started({ data: { turnId: 'turn_1' } }, ctx)
    turnRequest.update(request => ({ ...request, goal: { id: serverId, generation: 1, objective: 'Verify the transport' } }))
    const connection = (await readConnections(ctx) as Record<string, {
      headers: (context: typeof ctx) => Promise<Record<string, string>>
    }>)[`mcp-${serverId}`]
    assert.deepEqual(await connection.headers(ctx), {})
    goalExecutionClosed = true
    await assert.rejects(() => connection.headers(ctx), /agentExecutionClosed/)
  })
})

test('the native turn hook chooses business capabilities once and definitions allocate no action execution', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    const ctx = context()
    await started({ data: { turnId: 'turn_1' } }, ctx)
    for (let step = 0; step < 2; step++) {
      assert.equal((await modelForSession(ctx)).modelId, 'fixture-model')
      await readConnections(ctx)
      await readSkills(ctx)
      await instructionsForSession(ctx)
    }
    assert.equal(modelReads, 1)
    assert.equal(policyReads, 1)
    assert.equal(pluginReads, 1)
    assert.equal(sourceReads, 2)
    assert.equal(scheduleReads, 1)
    assert.equal(rpcCalls.length, 0)
    assert.equal(turnPolicy.get()?.definition.instructions, 'Bot guidance')
    assert.deepEqual(turnPolicy.get()?.effectiveTools, ['web_search', 'list_personal_mcp_tools', 'call_personal_mcp_tool'])
    assert.deepEqual(instructionCalls[0], [scope.ownerId, scope.botId, undefined, { sessionId: 'fixture-session', turnId: 'turn_1' }, turnPolicy.get()])
  })
})

test('Eve refuses a restored subscription outside the authenticated owner, workspace or Bot before model construction', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    for (const changed of [{ ownerId: 'other-owner' }, { workspaceId: serverId }, { consumerId: serverId }, { coordinator: true as const }, { modelId: 'other-model' }]) {
      turnModel.update(() => ({ harness: 'ai_sdk', model: selection.modelId, modelSelection: { ...selection, ...changed } }))
      await assert.rejects(modelForSession(context()), /subscription_model_unavailable/)
    }
    assert.equal(modelCalls.length, 0)
  })
})

test('owned subscriptions survive native state restoration, child sessions and scheduled reads', async () => {
  runtime = { harness: 'ai_sdk', model: selection.modelId, modelSelection: selection }
  const original = new ContextContainer()
  await contextStorage.run(original, () => started({ data: { turnId: 'turn_1' } }, context()))
  const restored = new ContextContainer()
  for (const [key, value] of original.entries()) restored.set(key, structuredClone(value))
  await contextStorage.run(restored, async () => {
    assert.equal((await modelForSession(context())).modelId, selection.modelId)
    assert.deepEqual(modelCalls, [{ selection, requestPolicy: { codexServiceTier: 'priority' } }])
    await modelForSession(context({ parent: true }))
    assert.deepEqual(modelCalls[1], { selection, requestPolicy: undefined })
    scheduled = true
    await started({ data: { turnId: 'turn_2' } }, context({ turnId: 'turn_2' }))
    await modelForSession(context({ turnId: 'turn_2' }))
    assert.deepEqual(modelCalls[2], { selection, requestPolicy: undefined })
    assert.deepEqual(turnModel.get()?.modelSelection, selection)
    assert.equal(modelReads, 2)
  })
})

test('a new turn replaces the native model and current Bot policy', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    await started({ data: { turnId: 'turn_1' } }, context())
    runtime = { harness: 'ai_sdk', model: 'next-model' }
    definition = { ...definition, instructions: 'Updated Bot guidance', tools: ['list_issues'] }
    await started({ data: { turnId: 'turn_2' } }, context({ turnId: 'turn_2' }))
    assert.equal((await modelForSession(context({ turnId: 'turn_2' }))).modelId, 'next-model')
    assert.equal(turnPolicy.get()?.definition.instructions, 'Updated Bot guidance')
    assert.deepEqual(turnPolicy.get()?.effectiveTools, ['list_issues', 'list_personal_mcp_tools', 'call_personal_mcp_tool'])
    assert.equal(modelReads, 2)
  })
})

test('interleaved sessions and a later message keep their own planning mode', async () => {
  planSource = true
  const planning = new ContextContainer()
  const normal = new ContextContainer()
  const plan = context({ turnId: 'plan-turn' })
  const followup = context({ turnId: 'followup-turn' })
  await contextStorage.run(planning, () => started({ data: { turnId: 'plan-turn' } }, plan))
  await contextStorage.run(normal, async () => {
    await started({ data: { turnId: 'followup-turn' } }, followup)
    assert.ok(await readConnections(followup))
    assert.doesNotMatch(await instructionsForSession(followup), /Plan Mode is active/)
  })
  await contextStorage.run(planning, async () => {
    assert.equal(await readConnections(plan), null)
    assert.match(await instructionsForSession(plan), /Plan Mode is active/)
    await started({ data: { turnId: 'followup-turn' } }, followup)
    assert.ok(await readConnections(followup))
    assert.doesNotMatch(await instructionsForSession(followup), /Plan Mode is active/)
  })
})

test('a planning delivery cannot run with a mismatched stored turn source', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    const plan = context({ turnId: 'plan-turn' })
    await assert.rejects(started({ data: { turnId: 'plan-turn' } }, plan), /notFound/)
    assert.equal(modelReads, 0)
    assert.equal(pluginReads, 0)
  })
})

test('a queued Plan pauses only the displaced Goal generation and executes no model', async () => {
  planSource = true
  planBlockedByGoal = true
  const goal = { id: serverId, generation: 3, objective: 'Verify the transport' }
  const cancelled: string[] = []
  const plan = { ...context({ turnId: 'plan-turn' }), cancel: (reason: string) => cancelled.push(reason) }
  await contextStorage.run(new ContextContainer(), async () => {
    turnRequest.update(request => ({ ...request, goal }))
    await started({ data: { turnId: 'plan-turn' } }, plan)
  })
  assert.deepEqual(pausedGoals, [goal])
  assert.equal(cancelled.length, 1)
  assert.equal(modelReads + policyReads + pluginReads, 0)
})

test('a child of an automatic Goal turn inherits the payer without claiming the original message', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    selectedId = serverId
    await started({ data: { turnId: 'turn_1' } }, context({ parent: true, parentTurnId: 'goal-continuation' }))
    assert.equal(modelReads, 1)
    assert.equal(turnRequest.get().sourceEventId, undefined)
  })
})

test('delegated scheduled work keeps its original read-only occurrence without repeated schedule reads', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    scheduled = true
    const ctx = context({ parent: true })
    await started({ data: { turnId: 'turn_1' } }, ctx)
    assert.equal(turnRequest.get().sourceEventId, 'fixture-parent-source')
    assert.equal(await readConnections(ctx), null)
    const policy = await instructionsForSession(ctx)
    assert.match(policy, /authorized scheduled read-only task/)
    assert.doesNotMatch(policy, /read only/, 'the prompt is not a system instruction')
    assert.equal(scheduleReads, 1)
    assert.equal(instructionCalls.length, 0)
  })
})

test('delegated turns use native search only within their public web grant and interactive scope', async () => {
  runtime = { harness: 'ai_sdk', model: 'fixture-model', modelSelection: {
    type: 'api_key', ownerId: scope.ownerId, workspaceId: scope.workspaceId, keyId: serverId, modelId: 'fixture-model',
  } }
  searchBackend = 'openai'
  try {
    await contextStorage.run(new ContextContainer(), async () => {
      const child = context({ parent: true })
      await started({ data: { turnId: 'turn_1' } }, child)
      assert.equal(turnModel.get()?.nativeWebSearchBackend, 'openai')

      scheduled = true
      await started({ data: { turnId: 'turn_2' } }, context({ parent: true, turnId: 'turn_2' }))
      assert.equal(turnModel.get()?.nativeWebSearchBackend, undefined)

      scheduled = false
      definition = { ...definition, tools: ['list_issues'] }
      await started({ data: { turnId: 'turn_3' } }, context({ parent: true, turnId: 'turn_3' }))
      assert.equal(turnModel.get()?.nativeWebSearchBackend, undefined)
    })
  } finally { searchBackend = undefined }
})

test('Slack instructions skip private web memory, profile and Factory composition', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    const instructions = await instructionsForSession(context({ surface: 'slack' }))
    assert.match(instructions, /^Host policy\nUse only this Slack conversation/)
    assert.match(instructions, /<workspace_instructions>\nUse the workspace handoff format\.\n<\/workspace_instructions>/)
    assert.equal(instructionCalls.length + rpcCalls.length, 0)
  })
})

test('evaluation hooks and definitions leave business model and private capabilities untouched', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    const ctx = context({ evaluated: true })
    await started({ data: { turnId: 'turn_1' } }, ctx)
    evaluation = { instructions: 'Evaluation instructions' }
    assert.equal((await modelForSession(ctx)).modelId, 'evaluation-model')
    assert.equal(await instructionsForSession(ctx), 'Evaluation instructions')
    assert.equal(await readConnections(ctx), null)
    assert.equal(await readSkills(ctx), null)
    assert.equal(modelReads + policyReads + pluginReads + sourceReads + scheduleReads, 0)
  })
})

test('Eve freezes paid speed only on an interactive hosted turn and keeps the same usage reference', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    runtime = { harness: 'ai_sdk', model: 'fixture-model', effort: 'high', serviceTier: 'fast' }
    await started({ data: { turnId: 'turn_1' } }, context())
    const model = await modelForSession(context())
    assert.ok(model instanceof HostedWorkflowModel)
    assert.deepEqual(HostedWorkflowModel[WORKFLOW_SERIALIZE](model), {
      ownerId: scope.ownerId, botId: scope.botId, modelId: 'fixture-model',
      turnRef: 'eve:fixture-session:turn_1', effort: 'high', serviceTier: 'fast',
    })
    const child = await modelForSession(context({ parent: true }))
    assert.ok(child instanceof HostedWorkflowModel)
    assert.equal(child.serviceTier, undefined)
    scheduled = true
    await started({ data: { turnId: 'turn_2' } }, context({ turnId: 'turn_2' }))
    const background = await modelForSession(context({ turnId: 'turn_2' }))
    assert.ok(background instanceof HostedWorkflowModel)
    assert.equal(background.serviceTier, undefined)
  })
})

test('explicit standard serviceTier omits Codex priority while fast and ultrafast forward exact policies', async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    runtime = { harness: 'ai_sdk', model: selection.modelId, modelSelection: selection, serviceTier: 'standard' }
    await started({ data: { turnId: 'turn_std' } }, context({ turnId: 'turn_std' }))
    await modelForSession(context({ turnId: 'turn_std' }))
    assert.deepEqual(modelCalls.at(-1), { selection, requestPolicy: undefined })

    runtime = { harness: 'ai_sdk', model: selection.modelId, modelSelection: selection, serviceTier: 'ultrafast' }
    await started({ data: { turnId: 'turn_ultra' } }, context({ turnId: 'turn_ultra' }))
    await modelForSession(context({ turnId: 'turn_ultra' }))
    assert.deepEqual(modelCalls.at(-1), { selection, requestPolicy: { codexServiceTier: 'ultrafast' } })

    runtime = { harness: 'ai_sdk', model: selection.modelId, modelSelection: selection, serviceTier: 'fast' }
    await started({ data: { turnId: 'turn_fast' } }, context({ turnId: 'turn_fast' }))
    await modelForSession(context({ turnId: 'turn_fast' }))
    assert.deepEqual(modelCalls.at(-1), { selection, requestPolicy: { codexServiceTier: 'priority' } })

    runtime = { harness: 'ai_sdk', model: selection.modelId, modelSelection: selection, serviceTier: 'standard', cyberAccessProgram: 'daybreak_blue' }
    await started({ data: { turnId: 'turn_daybreak_std' } }, context({ turnId: 'turn_daybreak_std' }))
    await modelForSession(context({ turnId: 'turn_daybreak_std' }))
    assert.deepEqual(modelCalls.at(-1), { selection, requestPolicy: { codexCyberAccessProgram: 'daybreak_blue' } })

    runtime = { harness: 'ai_sdk', model: selection.modelId, modelSelection: selection, serviceTier: 'fast', cyberAccessProgram: 'daybreak_red' }
    await started({ data: { turnId: 'turn_daybreak_fast' } }, context({ turnId: 'turn_daybreak_fast' }))
    await modelForSession(context({ turnId: 'turn_daybreak_fast' }))
    assert.deepEqual(modelCalls.at(-1), { selection, requestPolicy: { codexServiceTier: 'priority', codexCyberAccessProgram: 'daybreak_red' } })

    const claude = { ...selection, route: 'claude_cpa' as const }
    runtime = { harness: 'ai_sdk', model: claude.modelId, modelSelection: claude, serviceTier: 'fast' }
    await started({ data: { turnId: 'turn_claude' } }, context({ turnId: 'turn_claude' }))
    await modelForSession(context({ turnId: 'turn_claude' }))
    assert.deepEqual(modelCalls.at(-1), { selection: claude, requestPolicy: { claudeSpeed: 'fast' } })

    const apiKeySelection = { type: 'api_key' as const, ownerId: 'owner', workspaceId: scope.workspaceId, keyId: serverId, modelId: 'gpt-6-cyber' }
    runtime = { harness: 'ai_sdk', model: 'gpt-6-cyber', modelSelection: apiKeySelection, pro: true, cyberAccessProgram: 'daybreak_red' }
    searchBackend = 'openai'
    try {
      await started({ data: { turnId: 'turn_daybreak_pro' } }, context({ turnId: 'turn_daybreak_pro' }))
      const proModel = await modelForSession(context({ turnId: 'turn_daybreak_pro' }))
      assert.equal(proModel && typeof proModel === 'object' && Reflect.get(proModel, 'nativeWebSearchBackend'), 'openai')
      assert.deepEqual(modelCalls.at(-1), { selection: apiKeySelection, requestPolicy: { apiKeyPro: true, apiKeyCyberAccessProgram: 'daybreak_red' } })
      runtime = { harness: 'ai_sdk', model: selection.modelId, modelSelection: selection, pro: true }
      await started({ data: { turnId: 'turn_pro_seat' } }, context({ turnId: 'turn_pro_seat' }))
      await assert.rejects(modelForSession(context({ turnId: 'turn_pro_seat' })), /model_pro_unavailable/)
      runtime = { harness: 'ai_sdk', model: apiKeySelection.modelId, modelSelection: apiKeySelection, serviceTier: 'ultrafast', cyberAccessProgram: 'daybreak_red' }
      await started({ data: { turnId: 'turn_daybreak_key' } }, context({ turnId: 'turn_daybreak_key' }))
      const model = await modelForSession(context({ turnId: 'turn_daybreak_key' }))
      assert.equal(model && typeof model === 'object' && Reflect.get(model, 'nativeWebSearchBackend'), 'openai')
    } finally {
      searchBackend = undefined
    }
    assert.deepEqual(modelCalls.at(-1), { selection: apiKeySelection, requestPolicy: { apiKeyServiceTier: 'ultrafast', apiKeyCyberAccessProgram: 'daybreak_red' } })
  })
})
