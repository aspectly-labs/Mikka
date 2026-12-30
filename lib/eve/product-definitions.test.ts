import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { z } from 'zod'
import { scopeAuth, type EveScope } from './scope'
import type { DynamicModelContext } from 'eve'
import type { HostedRuntimeSnapshot } from '../hosted-model-selection'
import { productCatalogueOperation, type ProductCatalogueOperation } from './catalogue-operation'
import { DEFAULT_AGENT_DEFINITION } from '../agent-kit/builtin'
import { WRITE_PLANNING_MODEL } from '../operations/write-planning-model'
import type { ScheduledRead } from '../schedules/contract'

const scope: EveScope = {
  ownerId: 'fixture-owner', botId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002', surface: 'web',
}
const binding = { sessionId: 'fixture-session', turnId: 'turn_1', executionId: 'fixture-execution' }
const tokenWorkspace = Symbol('fixture-workspace')
const runtime = { harness: 'ai_sdk' as const, model: 'frozen-model' }
const byokRuntime: HostedRuntimeSnapshot = { ...runtime, modelSelection: {
  type: 'api_key', modelId: runtime.model, ownerId: scope.ownerId, consumerId: scope.botId, workspaceId: scope.workspaceId,
  keyId: '00000000-0000-4000-8000-000000000003',
} }
const policy = { definition: DEFAULT_AGENT_DEFINITION, effectiveTools: ['list_issues', 'inspect_computer'] }
const catalogueInput: ProductCatalogueOperation = {
  operation: 'catalogue', version: 1, sessionId: binding.sessionId, turnId: binding.turnId,
  policy: { effectiveTools: policy.effectiveTools, mailboxTools: [] },
  runtime: { ...runtime, managed: true },
}
const execution = { id: binding.executionId, snapshot: { runtime } }
const reservations: unknown[] = [], reads: unknown[] = [], principals: unknown[] = [], toolOptions: unknown[] = [], allocationQueries: string[] = []
let executionClosed = false, toolsEnabled = true, writesEnabled = false, definitions = 0, fetches = 0
let source: { source_event_id: string; id: string; payload: Record<string, unknown> } | undefined
let lease: ScheduledRead | 'denied' | null = null
let preparationEnabled = true, agentKitEnabled = true, settled = false
let sourceReads = 0, leaseChecks = 0
let latestRuntime: HostedRuntimeSnapshot = runtime

mock.module(new URL('../acting-user.ts', import.meta.url).href, { namedExports: {
  async actAs(principal: unknown, work: () => Promise<unknown>) { principals.push(principal); return work() },
} })
mock.module(new URL('../tokens/principal.ts', import.meta.url).href, { namedExports: { tokenWorkspace } })
mock.module(new URL('../../workflows/coordinator/agent-kit-steps.ts', import.meta.url).href, { namedExports: {
  async beginAgentExecution(...args: unknown[]) {
    reservations.push(args)
    return preparationEnabled ? { ...execution, snapshot: { runtime: args[3] ?? latestRuntime } } : null
  },
  async botRuntime() { return latestRuntime },
} })
mock.module(new URL('../agent-kit/service.ts', import.meta.url).href, { namedExports: {
  agentKitEnabled: () => agentKitEnabled,
  agentScope: async (ownerId: string, botId: string) => ({ ownerId, botId, workspaceId: scope.workspaceId }),
  agentKitStore: { async readExecution(...args: unknown[]) {
    reads.push(args)
    if (executionClosed) throw new Error('agentExecutionClosed')
    return execution
  } },
} })
mock.module(new URL('../db/index.ts', import.meta.url).href, { namedExports: { pool: {
  async query(sql: string, values: unknown[]) {
    sourceReads++
    assert.match(sql, /FROM eve_turn_sources/)
    assert.deepEqual(values, [binding.sessionId, binding.turnId, scope.ownerId, scope.botId])
    return { rows: source ? [source] : [] }
  },
} } })
mock.module(new URL('../db/direct-session.ts', import.meta.url).href, { namedExports: {
  async withDirectSession(_database: unknown, work: (client: { query(sql: string, values: unknown[]): Promise<unknown> }) => Promise<unknown>) {
    return work({ async query(sql, values) {
      allocationQueries.push(sql)
      if (sql.includes('pg_advisory_lock')) {
        assert.deepEqual(values, [`eve-settlement:${binding.sessionId}:${binding.turnId}`])
        return { rows: [], rowCount: 1 }
      }
      assert.match(sql, /FROM eve_turn_settlements/)
      assert.deepEqual(values, [binding.sessionId, binding.turnId])
      return { rows: settled ? [{}] : [], rowCount: settled ? 1 : 0 }
    } })
  },
} })
mock.module(new URL('./retry-source.ts', import.meta.url).href, { namedExports: {
  async eveOriginalRequestSource(actual: EveScope, id: string) { assert.deepEqual(actual, scope); return { id, payload: {} } },
  async eveTaskRequestSource(actual: EveScope, id: string) { assert.deepEqual(actual, scope); return id },
} })
mock.module(new URL('./scheduled-read.ts', import.meta.url).href, { namedExports: {
  async loadScheduledRead(actual: EveScope, sourceEventId: string) {
    leaseChecks++
    assert.deepEqual(actual, scope)
    assert.equal(sourceEventId, source?.source_event_id)
    if (lease === 'denied') throw new Error('scheduleReadAuthorityLost')
    return lease
  },
} })
mock.module(new URL('../personal-mailbox-capability.ts', import.meta.url).href, { namedExports: { snapshotMailboxTools: () => [] } })
mock.module(new URL('../../workflows/coordinator/steps.ts', import.meta.url).href, { namedExports: {
  isCoordinatorChat: async () => false, computerToolsEnabled: async () => toolsEnabled,
  personalWriteToolsEnabled: async () => writesEnabled,
} })
mock.module(new URL('../../workflows/coordinator/tools.ts', import.meta.url).href, { namedExports: {
  readCoordinatorSwitches: () => ({}), coordinatorWriteCatalogue: [],
  coordinatorTools(ownerId: string, botId: string, scheduled: unknown, options: { computerEnabled: boolean }) {
    definitions++
    toolOptions.push(options)
    assert.equal(ownerId, scope.ownerId); assert.equal(botId, scope.botId)
    if (lease) assert.deepEqual(scheduled, { scheduledRead: { botId, occurrence: lease } })
    const inputSchema = z.object({ id: z.string() })
    return { list_issues: { description: 'Read an issue', inputSchema },
      load_skill: { inputSchema }, call_personal_mcp_tool: { inputSchema }, start_web_subagent: { inputSchema },
      ...(options.computerEnabled ? { inspect_computer: { inputSchema } } : {}) }
  },
} })
const eveRequire = createRequire(new URL('../../apps/eve/package.json', import.meta.url))
mock.module(eveRequire.resolve('eve/tools'), { namedExports: { defineDynamic: (definition: unknown) => definition } })
mock.module(new URL('./evaluation-runtime.ts', import.meta.url).href, { namedExports: {
  evaluationForSession: async () => null, evaluationNativeTools: () => ({}), evaluationModel: () => null,
} })
mock.module(new URL('./product-tool.ts', import.meta.url).href, { namedExports: {
  createProductTool: (actual: EveScope, current: { sessionId: string; turnId: string; runtime: HostedRuntimeSnapshot }, definition: { name: string }) => {
    assert.deepEqual(actual, scope)
    assert.deepEqual(current, { sessionId: binding.sessionId, turnId: binding.turnId, runtime: turnModel.get() })
    return { name: definition.name, binding: current }
  },
} })

const { productContext, productTools, readProductCatalogue } = await import('./product-definitions')
const { beginProductAction } = await import('./product-execution')
const { turnModel, turnPolicy, turnRequest } = await import('./runtime')
const { ContextContainer, contextStorage } = await import(new URL('./context/container.js', import.meta.resolve('eve')).href)
const { default: nativeProductTools } = await import('@mikka/eve/agent/tools/product')
const context = { session: { id: binding.sessionId, auth: { current: scopeAuth(scope) } }, turn: { id: binding.turnId } } as unknown as DynamicModelContext

beforeEach(t => {
  reservations.length = reads.length = principals.length = toolOptions.length = allocationQueries.length = 0
  executionClosed = false
  lease = null
  writesEnabled = settled = false
  toolsEnabled = preparationEnabled = agentKitEnabled = true
  latestRuntime = runtime
  source = undefined
  definitions = fetches = sourceReads = leaseChecks = 0
  const testMock = 'mock' in t ? t.mock : mock
  testMock.property(process, 'env', {
    ...process.env,
    MIKKA_EDITION: 'community',
    MIKKA_API_INGRESS: '',
    MIKKA_EVE_HOST: 'local',
    MIKKA_APP_ORIGIN: 'https://mikka-installation.example.invalid',
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  })
  testMock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    fetches++
    const request = new Request(url, options)
    assert.equal(request.url, 'https://mikka-installation.example.invalid/mikka/api/internal/eve/tools')
    assert.match(request.headers.get('authorization') ?? '', /^Bearer mev_/)
    const operation = productCatalogueOperation.parse(await request.json())
    assert.equal(operation.runtime.model, turnModel.get()?.model)
    assert.equal(operation.runtime.managed, turnModel.get()?.modelSelection === undefined)
    assert.equal(operation.turnId, binding.turnId)
    return Response.json(await readProductCatalogue(scope, operation))
  })
})

test('native discovery reads business capabilities without allocating or reading action executions', async () => {
  const evaluate = nativeProductTools as unknown as (ctx: unknown) => Promise<Record<string, { name: string }>>
  await contextStorage.run(new ContextContainer(), async () => {
    turnModel.update(() => runtime)
    turnPolicy.update(() => policy)
    turnRequest.update(() => ({ sourceEventId: 'fixture-source', scheduledRead: null }))
    assert.deepEqual(Object.keys(await evaluate(context)), ['list_issues', 'inspect_computer'])
    toolsEnabled = false
    assert.deepEqual(Object.keys(await evaluate(context)), ['list_issues'])
    assert.equal(reservations.length, 0)
    assert.equal(reads.length, 0)
    assert.equal(sourceReads, 2)
    assert.equal(leaseChecks, 0)
    assert.equal(definitions, 2)
    assert.equal(fetches, 2)
  })
})

test('native catalogue preserves schemas and supplies the stored turn’s scheduled occurrence to business tools', async () => {
  source = { source_event_id: 'fixture-source', id: 'fixture-source', payload: { source: 'schedule_due' } }
  lease = { occurrenceId: 'fixture-occurrence', leaseToken: 'fixture-lease', allowedActions: ['list_issues'], prompt: 'Read only' }
  const { entries } = await readProductCatalogue(scope, catalogueInput)
  assert.deepEqual(entries.map(entry => entry.name), ['list_issues'])
  assert.equal(entries[0].inputSchema.type, 'object')
  assert.deepEqual(entries[0].inputSchema.required, ['id'])
  assert.equal(entries[0].needsApprovalReview, false)
  assert.equal((toolOptions[0] as { readOnly: boolean }).readOnly, true)
  assert.deepEqual((toolOptions[0] as { readToolIds: string[] }).readToolIds, ['list_issues'])
  assert.deepEqual(principals, [{ id: scope.ownerId, [tokenWorkspace]: scope.workspaceId }])
  assert.equal(sourceReads, 1)
  assert.equal(leaseChecks, 1)
  assert.equal(reservations.length + reads.length, 0)
})

test('the versioned catalogue resolves turn source and fails if its scheduled authority is lost', async () => {
  source = { source_event_id: 'fixture-source', id: 'fixture-source', payload: {} }
  lease = 'denied'
  await assert.rejects(readProductCatalogue(scope, catalogueInput), /scheduleReadAuthorityLost/)
  assert.equal(definitions, 0)
  lease = null
  const result = await readProductCatalogue(scope, catalogueInput)
  assert.equal(result.version, 1)
  assert.deepEqual(result.entries.map(entry => entry.name), ['list_issues', 'inspect_computer'])
  assert.equal(sourceReads, 2)
  assert.equal(leaseChecks, 2)
  assert.equal(reservations.length, 0)
})

test('catalogue write planning requires a managed turn even with the same planning model', async () => {
  writesEnabled = true
  for (const managed of [true, false]) {
    await readProductCatalogue(scope, { ...catalogueInput, runtime: { ...runtime, model: WRITE_PLANNING_MODEL, managed } })
    assert.equal((toolOptions.at(-1) as { writeEnabled: boolean }).writeEnabled, managed)
  }
})

test('planning restricts both discovery and tool execution from the stored turn source', async () => {
  source = { source_event_id: 'fixture-source', id: 'fixture-source', payload: { planMode: true } }
  const catalogue = await readProductCatalogue(scope, catalogueInput)
  assert.deepEqual(catalogue.entries.map(entry => entry.name), ['list_issues'])
  const planning = await productContext(scope, binding)
  assert.deepEqual(Object.keys(await productTools(scope, planning)), ['list_issues'])
  for (const options of toolOptions as { readOnly: boolean; writeEnabled: boolean; mailboxEnabled: boolean }[]) {
    assert.equal(options.readOnly, true)
    assert.equal(options.writeEnabled, false)
    assert.equal(options.mailboxEnabled, false)
  }

  source = { ...source, payload: { text: '/plan part of an older message' } }
  assert.deepEqual(Object.keys(await productTools(scope, await productContext(scope, binding))), ['list_issues', 'inspect_computer'])
})

test('the first action allocates its existing business execution and binds the current running key', async () => {
  const action = { sessionId: binding.sessionId, turnId: binding.turnId }
  assert.equal(await beginProductAction(scope, action), binding.executionId)
  assert.deepEqual(reservations, [[scope.ownerId, scope.botId, `${binding.sessionId}:${binding.turnId}:0`, undefined]])
  assert.equal(reads.length, 0)
  assert.equal(allocationQueries.length, 2)
  assert.equal(await beginProductAction(scope, action), binding.executionId)
  assert.equal(reservations.length, 2)
  await assert.rejects(productContext(scope, action), /agentExecutionClosed/)
})

test('a mid-turn model change leaves the Eve action allocation and metered Web Search on the actual turn model', async () => {
  const evaluate = nativeProductTools as unknown as (ctx: unknown) => Promise<Record<string, { binding: { sessionId: string; turnId: string; runtime: HostedRuntimeSnapshot } }>>
  await contextStorage.run(new ContextContainer(), async () => {
    turnModel.update(() => byokRuntime)
    turnPolicy.update(() => policy)
    latestRuntime = { harness: 'ai_sdk', model: 'switched-managed-model' }
    const action = (await evaluate(context)).list_issues.binding
    await beginProductAction(scope, action, action.runtime)
    assert.equal((reservations[0] as unknown[])[3], byokRuntime)
    assert.equal(action.runtime.model, 'frozen-model')
  })
  const saved = { ...execution, snapshot: { ...execution.snapshot, runtime: latestRuntime } }
  const route = byokRuntime.modelSelection?.type === 'api_key' ? byokRuntime.modelSelection : undefined
  const current = await productContext(scope, binding)
  await productTools(scope, { ...current, execution: saved as never }, route)
  assert.deepEqual((toolOptions.at(-1) as { webSearchRuntime: HostedRuntimeSnapshot }).webSearchRuntime, byokRuntime)
  const scheduled = { occurrenceId: 'scheduled', leaseToken: 'lease', allowedActions: ['web_search'], prompt: 'Read only' }
  const savedByok = { ...saved, snapshot: { runtime: byokRuntime } } as never
  await productTools(scope, { ...current, execution: savedByok }, null)
  assert.deepEqual((toolOptions.at(-1) as { webSearchRuntime: HostedRuntimeSnapshot }).webSearchRuntime, { harness: 'ai_sdk', model: null })
  for (const legacyExecution of [null, saved as never, savedByok]) {
    await productTools(scope, { ...current, execution: legacyExecution })
    assert.equal((toolOptions.at(-1) as { webSearchRuntime: null }).webSearchRuntime, null)
    await productTools(scope, { ...current, execution: legacyExecution, scheduledRead: scheduled })
    assert.deepEqual((toolOptions.at(-1) as { webSearchRuntime: HostedRuntimeSnapshot }).webSearchRuntime, { harness: 'ai_sdk', model: null })
  }
})

test('existing action bindings retain current execution and scheduled authority', async () => {
  source = { source_event_id: 'fixture-source', id: 'fixture-source', payload: {} }
  await productContext(scope, binding)
  assert.equal(reservations.length, 0)
  assert.equal(reads.length, 1)
  assert.equal(leaseChecks, 1)
  lease = 'denied'
  await assert.rejects(productContext(scope, binding), /scheduleReadAuthorityLost/)
})

test('a delayed first action cannot allocate an execution after the turn has settled', async () => {
  settled = true
  await assert.rejects(beginProductAction(scope, { sessionId: binding.sessionId, turnId: binding.turnId }), /agentExecutionClosed/)
  assert.equal(reservations.length + reads.length, 0)
  assert.equal(allocationQueries.length, 2)
})

test('AgentKit-off discovery and actions keep their existing execution-free behavior', async () => {
  agentKitEnabled = false
  writesEnabled = true
  await contextStorage.run(new ContextContainer(), async () => {
    turnModel.update(() => runtime)
    turnPolicy.update(() => null)
    const evaluate = nativeProductTools as unknown as (ctx: unknown) => Promise<Record<string, unknown>>
    assert.deepEqual(Object.keys(await evaluate(context)), ['list_issues', 'inspect_computer'])
    assert.equal((toolOptions[0] as { writeEnabled: boolean }).writeEnabled, false)
  })
  assert.equal(await beginProductAction(scope, binding), undefined)
  const result = await productContext(scope, { sessionId: binding.sessionId, turnId: binding.turnId })
  assert.equal(result.execution, null)
  assert.equal(reservations.length + reads.length, 0)
})
