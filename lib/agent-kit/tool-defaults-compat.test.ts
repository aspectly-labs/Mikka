import assert from 'node:assert/strict'
import { afterEach, before, mock, test } from 'node:test'
import { asSchema, type ToolSet } from 'ai'
import { z } from 'zod'
import { DEFAULT_AGENT_DEFINITION, builtinAgentDefinition, platformEffectiveTools } from './builtin'
import { COMPUTER_TOOL_IDS, FACTORY_TOOL_IDS } from './registry'
import { makeSnapshot, parseDefinition, exportDefinition, importDefinition, digest } from './definition'
import { AgentKitStore, type AgentExecution } from './store'
import { skillEvaluationCommandSchema } from '../self-improvement/schema'
import { overrideDeploymentSwitch } from '../deployment-switches'
/** The person's Coordinator: an ordinary bot row, marked as the Coordinator. */
const COORDINATOR_BOT = '00000000-0000-4000-8000-0000000c0de1'

const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports })
const calls: {name: string; args: unknown[]}[] = []
const capture = (name: string) => async (...args: unknown[]) => { calls.push({name, args}); return {status: 'synthetic-only'} }
const forbidden = () => { throw Error('No DB, provider or device in catalogue tests') }
stub('../db/index.ts', {db: {select: forbidden}, pool: {connect: forbidden}})
stub('../workspace-db.ts', {workspaceDb: {select: forbidden}})
stub('../../workflows/coordinator/steps.ts', {recordProjectDecisionStep: capture('project-decision'), composioAction: capture('read'), accountWrite: capture('write'), wakeComputerBot: capture('wake'), dispatchRun: capture('ordinary-dispatch'), dispatchFactoryTask: capture('factory-dispatch'), listFactoryRequestsScoped: capture('factory-read-scoped'), githubMcp: capture('github'), findRepository: capture('find-repository'), readFactoryTask: capture('factory-read-scoped-id')})
const readPersonalSkill = capture('read-personal-skill')
stub('../../workflows/coordinator/agent-kit-steps.ts', { beforeAgentTool: async () => {}, afterAgentTool: async () => {}, loadAgentSkill: async () => ({ error: 'notAssigned' }), readPersonalSkill })
let registry: typeof import('../../workflows/coordinator/tools')
let service: typeof import('./service')
let factoryRegistry: typeof import('../../workflows/coordinator/factory-tools')
before(async () => { registry = await import('../../workflows/coordinator/tools'); service = await import('./service'); factoryRegistry = await import('../../workflows/coordinator/factory-tools') })

test('a new builtin execution retains every existing core tool from the real integration factories', () => {
  const previous = registry.coordinatorTools('synthetic-owner', COORDINATOR_BOT, undefined, { coordinator: true })
  assert.ok(previous.read_gmail_message, 'the existing host exposes Gmail full reads')
  const execution: AgentExecution = { id: '10000000-0000-4000-8000-000000000001', status: 'running', snapshot: makeSnapshot('10000000-0000-4000-8000-000000000002', 1, DEFAULT_AGENT_DEFINITION, 'host', { harness: 'ai_sdk', model: 'existing' }) }
  const versioned = registry.coordinatorTools('synthetic-owner', COORDINATOR_BOT, undefined, { coordinator: true,  execution })
  assert.deepEqual(Object.keys(versioned).sort(), [...Object.keys(previous), 'load_skill', 'read_personal_skill'].sort())
})

test('native Bot policy exposes configured write and mailbox schemas without allocating an execution', async () => {
  const definition = parseDefinition({ ...DEFAULT_AGENT_DEFINITION, tools: ['web_search', 'send_slack_message', 'mailbox_inbox'] })
  const submitted: unknown[] = []
  const tools = registry.coordinatorTools(owner, bot, undefined, {
    policy: { definition, effectiveTools: definition.tools }, runtime: { harness: 'ai_sdk', model: 'openai/gpt-6-luna' },
    writeEnabled: true, mailboxEnabled: true, mailboxTools: ['mailbox_inbox'],
    writeTools: { catalog: registry.coordinatorWriteCatalogue, submit: async call => { submitted.push(call) } },
  })
  assert.deepEqual(Object.keys(tools).sort(), ['mailbox_inbox', 'send_slack_message', 'web_search'])
  assert.equal(tools.read_gmail_message, undefined)
  await invoke(tools, 'send_slack_message', { channel: 'C12345678', text: 'Fixture message' })
  assert.deepEqual(submitted, [{ action: 'send_slack_message', input: { channel: 'C12345678', text: 'Fixture message' }, toolCallId: 'synthetic-call' }])
})

test('native scheduled discovery narrows Bot policy to the occurrence read tools', () => {
  const definition = parseDefinition({ ...DEFAULT_AGENT_DEFINITION, tools: ['web_search', 'read_gmail_message', 'send_email'] })
  const tools = registry.coordinatorTools(owner, bot, undefined, {
    policy: { definition, effectiveTools: definition.tools }, readOnly: true, readToolIds: ['web_search'],
  })
  assert.deepEqual(Object.keys(tools), ['web_search'])
})


test('read_personal_skill is offered to a versioned round and calls its own step', async () => {
  // ALE-75: "read_personal_skill 注册且可调用". Registered means it reaches the
  // tool set a versioned execution is given; callable means its execute routes
  // to the step that reads personal_skills — not to loadAgentSkill, which reads
  // the agent-kit definition and would answer skillNotAssigned for every
  // personally installed skill.
  const run = execution()
  const tools = registry.coordinatorTools(owner, bot, scope, { coordinator: true, execution: run })
  assert.ok(tools.read_personal_skill, 'the tool is in the versioned catalogue')
  const skillId = '10000000-0000-4000-8000-000000000010'
  await invoke(tools, 'read_personal_skill', { skillId })
  const recorded = calls.filter(call => call.name === 'read-personal-skill')
  assert.equal(recorded.length, 1, 'the tool routed to its own step exactly once')
  assert.deepEqual(recorded[0].args, [owner, bot, run.id, skillId, scope])
})

const owner = 'synthetic-owner', bot = '10000000-0000-4000-8000-000000000003'
const scope = {holder: 'synthetic-holder', turnId: 'synthetic-turn', callId: 'synthetic-call'}
const execution = (definition = DEFAULT_AGENT_DEFINITION): AgentExecution => ({id: bot, status: 'running', snapshot: makeSnapshot(bot, 1, definition, 'host', {harness: 'ai_sdk', model: 'existing'})})
const invoke = (tools: ToolSet, name: string, input: unknown) => (tools[name].execute as unknown as (input: unknown, options: {toolCallId: string; messages: []}) => Promise<unknown>)(input, {toolCallId: 'synthetic-call', messages: []})
afterEach(() => overrideDeploymentSwitch('issueTools', undefined))
const factoryGateKeys = ['MIKKA_FACTORY_ROUTING_ENABLED', 'MIKKA_FACTORY_LIFECYCLE_ENABLED'] as const
const scopedRoutingFactoryTools = ['list_factory_requests', 'intake_factory_request', 'stop_factory_task', 'get_factory_task', 'resolve_factory_task'] as const
const scopedLifecycleFactoryTools = ['dispatch_factory_task', 'recover_factory_check', 'list_factory_questions', 'answer_factory_context', 'escalate_factory_question'] as const
const knownFactoryTools = new Set<string>([...FACTORY_TOOL_IDS, ...scopedRoutingFactoryTools, ...scopedLifecycleFactoryTools])

test('all exposed tool schemas have object roots and skill evaluation retains strict command validation', async () => {
  const previous = factoryGateKeys.map(key => process.env[key])
  try {
    for (const key of factoryGateKeys) process.env[key] = '1'
    const run = execution()
    run.snapshot.runtime = { harness: 'ai_sdk', model: 'openai/gpt-6-luna' }
    const tools = registry.createCoordinatorRegistry(owner, COORDINATOR_BOT, scope, { coordinator: true,  execution: run, computerEnabled: true, mailboxEnabled: true, writeEnabled: true })
    assert.equal(tools.skill_evaluation, undefined, 'owner-level evaluations are not Bot capabilities')
    assert.ok(tools.append_notion_paragraph)
    for (const [name, tool] of Object.entries(tools)) assert.equal((await asSchema(tool.inputSchema).jsonSchema).type, 'object', name)
    const schema = asSchema(factoryRegistry.factoryCoordinatorTools(owner, scope).skill_evaluation.inputSchema)
    assert.deepEqual(await schema.jsonSchema, { ...await asSchema(skillEvaluationCommandSchema).jsonSchema, type: 'object' })
    const commands = [
      { action: 'freeze_benchmark', sourceRunId: bot },
      { action: 'dispatch_training', instanceId: bot },
      { action: 'begin_evaluation', instanceId: bot, proposalId: bot, candidateVersionId: bot },
      { action: 'dispatch_evaluation', evaluationId: bot },
      { action: 'compare_evaluation', evaluationId: bot },
    ]
    for (const command of commands) {
      assert.deepEqual(await schema.validate!(command), { success: true, value: command })
      for (const invalid of [{ action: command.action }, { ...command, unauthorized: true }, { ...command, [Object.keys(command)[1]]: 'invalid-uuid' }]) {
        assert.equal((await schema.validate!(invalid)).success, false)
      }
    }
    assert.equal((await schema.validate!({ action: 'unknown' })).success, false)
    assert.equal((await schema.validate!(null)).success, false)
  } finally {
    factoryGateKeys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i] })
  }
})

test('all four existing flag combinations preserve the actual pre-kit catalogue for newly initialized definitions', () => {
  const keys = ['MIKKA_CLOUD_COMPUTER_TASKS', 'MIKKA_BYOS_ENABLED'] as const
  const saved = keys.map(key => process.env[key])
  try {
    for (const [computer, byos] of [['0','0'], ['0','1'], ['1','0'], ['1','1']]) {
      process.env.MIKKA_CLOUD_COMPUTER_TASKS = computer
      process.env.MIKKA_BYOS_ENABLED = byos
      const computerEnabled = computer === '1' && byos === '1'
      const defaults = service.agentKitDefaults()
      const previous = registry.coordinatorTools(owner, bot, undefined, {computerEnabled})
      const versioned = registry.coordinatorTools(owner, bot, undefined, {computerEnabled, execution: execution(defaults)})
      assert.deepEqual(Object.keys(versioned).sort(), [...Object.keys(previous), 'load_skill', 'read_personal_skill'].sort())
      for (const name of COMPUTER_TOOL_IDS) assert.equal(defaults.tools.includes(name), computerEnabled)
    }
    assert.equal(DEFAULT_AGENT_DEFINITION.tools.some(name => (COMPUTER_TOOL_IDS as readonly string[]).includes(name)), false)
  } finally {
    keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i] })
  }
})

test('Gmail reads retain the real input schema, host owner and native scope; account writes go through the host write step', async () => {
  calls.length = 0
  const tools = registry.coordinatorTools(owner, bot, scope, {execution: execution()})
  const checked = await asSchema(tools.read_gmail_message.inputSchema).validate!({message_id: 'message-1', ownerId: 'forged'})
  assert.equal(checked.success, true)
  if (!checked.success) throw Error('fixture validation failed')
  assert.deepEqual(checked.value, {message_id: 'message-1'})
  await invoke(tools, 'read_gmail_message', checked.value)
  await invoke(tools, 'send_email', {to: 'synthetic@example.invalid', subject: 'fixture', body: 'fixture'})
  assert.deepEqual(calls, [
    {name: 'read', args: [owner, 'read_gmail_message', {message_id: 'message-1'}, scope, undefined, bot]},
    {name: 'write', args: [owner, 'send_email', {to: 'synthetic@example.invalid', subject: 'fixture', body: 'fixture'}, scope, undefined, bot]},
  ])
  assert.equal((await asSchema(tools.read_gmail_message.inputSchema).validate!({message_id: ''})).success, false)
})

test('explicit model account selection travels with the host owner and scope', async () => {
  calls.length = 0
  const tools = registry.coordinatorTools(owner, bot, scope, { execution: execution() })
  await invoke(tools, 'read_gmail_message', { message_id: 'message-1', account_id: 'chosen-account' })
  assert.deepEqual(calls, [{ name: 'read', args: [owner, 'read_gmail_message', { message_id: 'message-1' }, scope, 'chosen-account', bot] }])
})

test('conditional computer defaults keep the named Bot boundary and disabled capabilities fail closed', async () => {
  calls.length = 0
  const run = execution(builtinAgentDefinition({computerEnabled: true}))
  const tools = registry.coordinatorTools(owner, bot, scope, {execution: run, computerEnabled: true})
  assert.deepEqual(await invoke(tools, 'wake_bot_computer', {botId: '10000000-0000-4000-8000-000000000099'}), {error: 'botMismatch'})
  assert.equal(calls.length, 0)
  await invoke(tools, 'wake_bot_computer', {})
  assert.deepEqual(calls, [{name: 'wake', args: [owner, {botId: bot}, scope]}])
  assert.throws(() => registry.coordinatorTools(owner, bot, undefined, {execution: run, computerEnabled: false}), /agentToolUnavailable/)
})

test('existing custom and legacy execution snapshots never acquire new capabilities from the host defaults', () => {
  const saved = factoryGateKeys.map(key => process.env[key])
  try {
  process.env.MIKKA_FACTORY_ROUTING_ENABLED = '1'
  process.env.MIKKA_FACTORY_LIFECYCLE_ENABLED = '1'
  for (const definition of [
    parseDefinition({...DEFAULT_AGENT_DEFINITION, tools: ['web_search'], instructions: 'Keep my selected profile'}),
    parseDefinition({...DEFAULT_AGENT_DEFINITION, tools: DEFAULT_AGENT_DEFINITION.tools.filter(name => name !== 'read_gmail_message' && !name.startsWith('mailbox_'))}),
  ]) {
    const run = execution(definition), before = JSON.stringify(run.snapshot)
    assert.deepEqual(importDefinition(exportDefinition(definition)), definition)
    assert.equal(run.snapshot.definitionDigest, digest(definition))
    for (const [computerEnabled, enabled] of [[false, false], [true, false], [false, true], [true, true]] as const) {
      overrideDeploymentSwitch('issueTools', enabled)
      const tools = registry.coordinatorTools(owner, bot, undefined, {execution: run, computerEnabled})
      const allowedFactoryTools = new Set<string>(enabled ? [...scopedRoutingFactoryTools, ...scopedLifecycleFactoryTools] : [])
      const expected = definition.tools.filter(name =>
        (enabled || (name !== 'create_issue' && name !== 'update_issue')) &&
        (!knownFactoryTools.has(name) || allowedFactoryTools.has(name)))
      assert.deepEqual(Object.keys(tools).sort(), [...expected].sort())
    }
    assert.equal(JSON.stringify(run.snapshot), before)
  }
  } finally {
    factoryGateKeys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i] })
  }
})

test('Coordinator-only Factory tools do not construct entries that the scoped registry replaces', () => {
  const coordinatorOnly = factoryRegistry.factoryCoordinatorTools(owner, scope)
  const scoped = registry.createCoordinatorRegistry(owner, bot, scope, {
    switches: { issueTools: true, factoryRouting: true, factoryLifecycle: true }, execution: execution(),
  })
  assert.deepEqual(Object.keys(coordinatorOnly).filter(name => Object.hasOwn(scoped, name)), [])
})

test('Factory gates narrow frozen grants, preserve ordinary tools and keep named Bots on scoped entry points', async () => {
  const saved = factoryGateKeys.map(key => process.env[key])
  const scopedFactoryTools = new Set<string>([...scopedRoutingFactoryTools, ...scopedLifecycleFactoryTools])
  const coordinatorOnly = FACTORY_TOOL_IDS.filter(name => !scopedFactoryTools.has(name))
  const definitions = [
    parseDefinition({...DEFAULT_AGENT_DEFINITION, tools: ['web_search', 'dispatch_run']}),
    DEFAULT_AGENT_DEFINITION,
    parseDefinition({...DEFAULT_AGENT_DEFINITION, tools: [...new Set([...DEFAULT_AGENT_DEFINITION.tools, ...scopedRoutingFactoryTools, ...scopedLifecycleFactoryTools])]}),
  ]
  try {
    for (const issues of [false, true]) for (const routing of [false, true]) for (const lifecycle of [false, true]) {
      overrideDeploymentSwitch('issueTools', issues)
      process.env.MIKKA_FACTORY_ROUTING_ENABLED = routing ? '1' : '0'
      process.env.MIKKA_FACTORY_LIFECYCLE_ENABLED = lifecycle ? '1' : '0'
      for (const botId of [COORDINATOR_BOT, bot]) for (const definition of definitions) {
        calls.length = 0
        const coordinator = botId === COORDINATOR_BOT
        const run = execution(definition), snapshot = JSON.stringify(run.snapshot)
        const tools = registry.coordinatorTools(owner, botId, scope, {coordinator, execution: run})
        const availableFactoryTools = new Set<string>(issues && routing ? [
          ...scopedRoutingFactoryTools,
          ...(lifecycle ? scopedLifecycleFactoryTools : []),
        ] : [])
        const expected = definition.tools.filter(name =>
          !name.startsWith('mailbox_') && // This matrix leaves the independent mailbox host catalogue disabled.
          (issues || (name !== 'create_issue' && name !== 'update_issue')) &&
          (!knownFactoryTools.has(name) || availableFactoryTools.has(name)))
        assert.deepEqual(Object.keys(tools).sort(), expected.sort(), `issues=${issues}, routing=${routing}, lifecycle=${lifecycle}, bot=${botId}`)
        assert.ok(tools.web_search)
        assert.ok(tools.dispatch_run)
        for (const name of Object.keys(tools)) assert.ok(run.snapshot.effectiveTools.includes(name), `${name} was not granted by the snapshot`)
        for (const name of coordinatorOnly) assert.equal(tools[name], undefined, `${name} cannot use an owner-wide step for any Bot`)
        if (tools.list_factory_requests) {
          await invoke(tools, 'list_factory_requests', {})
          assert.deepEqual(calls, [{name: 'factory-read-scoped', args: [owner, scope, botId]}])
        }
        assert.equal(JSON.stringify(run.snapshot), snapshot)
      }
    }
    const unknown = execution()
    unknown.snapshot.effectiveTools = [...unknown.snapshot.effectiveTools, 'unknown_factory_capability']
    assert.throws(() => registry.coordinatorTools(owner, COORDINATOR_BOT, scope, { coordinator: true, execution: unknown}), /agentToolUnavailable:unknown_factory_capability/)
  } finally {
    factoryGateKeys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i] })
  }
})

test('new deployment defaults cannot rewrite a persisted builtin/custom head or a replayed execution', async () => {
  for (const source of ['builtin', 'user'] as const) {
    const definition = parseDefinition({...DEFAULT_AGENT_DEFINITION, tools: ['web_search'], instructions: 'Saved profile'})
    const version = {id: bot, version: 1, definition, digest: 'stored-digest', source, base_version: null}
    const saved = execution(definition), before = JSON.stringify(saved)
    const queries: string[] = []
    const client = {release() {}, async query(sql: string) {
      queries.push(sql)
      if (['begin', 'commit', 'rollback'].includes(sql)) return {rows: []}
      if (sql.startsWith('select id from "user"')) return {rows: [{id: owner}], rowCount: 1}
      if (sql.startsWith('insert into agent_kit_heads')) return {rows: []}
      if (sql.startsWith('select active_version')) return {rows: [{active_version: bot, workspace_id: null}]}
      if (sql.startsWith('select id,version,definition')) return {rows: [version]}
      if (sql.startsWith('select id,snapshot,status')) return {rows: [saved]}
      throw Error(`Unexpected write or query in persisted-profile test: ${sql}`)
    }}
    const store = new AgentKitStore({connect: async () => client} as unknown as ConstructorParameters<typeof AgentKitStore>[0])
    const actor = {ownerId: owner, botId: null, workspaceId: null}
    const currentDefaults = builtinAgentDefinition({computerEnabled: true})
    assert.deepEqual((await store.active(actor, currentDefaults)).definition, definition)
    assert.deepEqual(await store.beginExecution(actor, 'saved-turn', 'new host', async () => { throw Error('Replay must not re-resolve') }, currentDefaults), saved)
    assert.equal(JSON.stringify(saved), before)
    assert.ok(!queries.some(sql => /^(update|insert into agent_kit_versions|insert into agent_kit_executions)/.test(sql)))
  }
})


test('Factory dispatch and ordinary dispatch keep separate host entry points and frozen capability selection', async () => {
  const previous = factoryGateKeys.map(key => process.env[key])
  try {
  for (const key of factoryGateKeys) process.env[key] = '1'
  calls.length = 0
  const tools = registry.coordinatorTools(owner, COORDINATOR_BOT, scope, { coordinator: true, execution: execution()})
  const ordinary = {agentId: bot, repo: 'https://github.com/synthetic-owner/synthetic-repository.git', issueId: bot, model: {harness: 'codex' as const}}
  const factory = {agentId: bot, deviceRepoId: bot, binding: {taskId: bot, issueId: bot, attemptId: bot, revision: 1, candidateId: null}}
  assert.equal((await asSchema(tools.dispatch_run.inputSchema).validate!(ordinary)).success, true)
  assert.equal((await asSchema(tools.dispatch_run.inputSchema).validate!({agentId: bot, deviceRepoId: bot, issueId: bot})).success, false)
  await invoke(tools, 'dispatch_run', ordinary)
  assert.equal(tools.dispatch_factory_run, undefined)
  await invoke(tools, 'dispatch_factory_task', factory)
  assert.deepEqual(calls, [
    {name: 'ordinary-dispatch', args: [owner, {...ordinary,requestKey:'dispatch:synthetic-call'}, scope, COORDINATOR_BOT, execution()]},
    {name: 'factory-dispatch', args: [owner, factory, scope, COORDINATOR_BOT]},
  ])
  const saved = execution(parseDefinition({...DEFAULT_AGENT_DEFINITION, tools: DEFAULT_AGENT_DEFINITION.tools.filter(name => !(FACTORY_TOOL_IDS as readonly string[]).includes(name))}))
  const snapshot = JSON.stringify(saved)
  const replayed = registry.coordinatorTools(owner, COORDINATOR_BOT, scope, { coordinator: true, execution: saved})
  assert.ok(replayed.dispatch_run)
  for (const name of FACTORY_TOOL_IDS) assert.equal(replayed[name], undefined)
  assert.equal(JSON.stringify(saved), snapshot)
  } finally {
    factoryGateKeys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i] })
  }
})

test('tools a saved version gets from the ledger keep the scheduled read-only and native scope limits', async () => {
  const ledgerTools = ['find_repository', 'github_tools', 'github_call'] as const
  const saved = parseDefinition({...DEFAULT_AGENT_DEFINITION, tools: DEFAULT_AGENT_DEFINITION.tools.filter(name => !(ledgerTools as readonly string[]).includes(name)), instructions: 'Saved before #990'})
  const run = execution(saved)
  run.snapshot.effectiveTools = platformEffectiveTools({source: 'user', createdAt: '2026-11-02T12:00:00Z', tools: saved.tools}, DEFAULT_AGENT_DEFINITION.tools)
  for (const name of ledgerTools) assert.ok(run.snapshot.effectiveTools.includes(name) && !run.snapshot.definition.tools.includes(name), name)
  const readOnly = registry.coordinatorTools(owner, bot, undefined, {execution: run, readOnly: true})
  for (const name of [...ledgerTools, 'send_email', 'call_app_tool', 'dispatch_run', 'schedule_create']) assert.equal(readOnly[name], undefined, `${name} reached a scheduled read-only turn`)
  assert.ok(readOnly.web_search)
  calls.length = 0
  const tools = registry.coordinatorTools(owner, bot, scope, {execution: run})
  await invoke(tools, 'github_call', {name: 'get_me', arguments: {}})
  await invoke(tools, 'find_repository', {name: 'mikka'})
  assert.deepEqual(calls, [
    {name: 'github', args: [owner, {name: 'get_me', arguments: {}}, scope]},
    {name: 'find-repository', args: [owner, {name: 'mikka'}, scope]},
  ])
})


test('project decisions use the same host-bound step in hosted and native Coordinator turns', async () => {
  const input = { kind: 'confirm', title: 'Keep route', summary: 'Keep the current route', reason: 'Meets the constraints', idempotencyKey: 'decision-1' }
  for (const nativeScope of [undefined, scope]) {
    calls.length = 0
    const run = execution()
    const tools = registry.coordinatorTools(owner, bot, nativeScope, { execution: run })
    assert.ok(tools.record_decision)
    assert.equal((await asSchema(tools.record_decision.inputSchema).validate!({ ...input, actor: { userId: 'forged' } })).success, false)
    await invoke(tools, 'record_decision', input)
    assert.deepEqual(calls, [{ name: 'project-decision', args: [owner, bot, run.id, input, nativeScope] }])
    const old = execution({ ...DEFAULT_AGENT_DEFINITION, tools: DEFAULT_AGENT_DEFINITION.tools.filter(name => name !== 'record_decision') })
    assert.equal(registry.coordinatorTools(owner, bot, nativeScope, { execution: old }).record_decision, undefined)
    assert.equal(registry.coordinatorTools(owner, bot, nativeScope, { execution: run, readOnly: true }).record_decision, undefined)
  }
})

test('repository discovery adds workspace facts only for hosted turns that omit the live repository list', async () => {
  const input = {}
  calls.length = 0
  const hosted = registry.coordinatorTools(owner, bot, undefined, {execution: execution(), lazyGitHubContext: true})
  await invoke(hosted, 'find_repository', input)
  assert.deepEqual(calls, [{name: 'find-repository', args: [owner, input, undefined, bot]}])

  calls.length = 0
  const native = registry.coordinatorTools(owner, bot, scope, {execution: execution(), lazyGitHubContext: true})
  await invoke(native, 'find_repository', input)
  assert.deepEqual(calls, [{name: 'find-repository', args: [owner, input, scope]}])

  for (const options of [{}, {coordinator: true}, {execution: execution()}]) {
    calls.length = 0
    const legacyOrSlack = registry.coordinatorTools(owner, bot, undefined, options)
    await invoke(legacyOrSlack, 'find_repository', input)
    assert.deepEqual(calls, [{name: 'find-repository', args: [owner, input, undefined]}])
  }

  const readOnly = registry.coordinatorTools(owner, bot, undefined, {execution: execution(), readOnly: true, lazyGitHubContext: true})
  assert.equal(readOnly.find_repository, undefined)
})

test('Factory task readers distinguish receipt IDs without changing validation, host bindings or metadata budget', async t => {
  const switches = { issueTools: true, factoryRouting: true, factoryLifecycle: true }
  const taskId = '10000000-0000-4000-8000-000000000011'
  const issueId = '10000000-0000-4000-8000-000000000012'
  const originalDescription = "Read this chat’s task, exact operation binding and retained execution evidence. V2 uses one public stage with optional needsYou; clarification records missing information/permissions and needsSpec. Use binding for subsequent controls. Older tasks keep their legacy contract."
  const cases = [
    { name: 'named Bot', tools: registry.coordinatorTools(owner, bot, scope, { switches, execution: execution() }), botId: bot },
    { name: 'Coordinator', tools: registry.coordinatorTools(owner, COORDINATOR_BOT, scope, { switches, coordinator: true, execution: execution() }), botId: COORDINATOR_BOT },
  ]
  for (const item of cases) await t.test(item.name, async () => {
    const read = item.tools.get_factory_task
    assert.ok(read)
    const schema = asSchema(read.inputSchema)
    const inputSchema = await schema.jsonSchema
    const originalInput = z.object({ taskId: z.uuid() }).strict()
    const originalSchema = await asSchema(originalInput).jsonSchema
    const withoutDescription = structuredClone(inputSchema)
    const parameter = withoutDescription.properties?.taskId
    assert.ok(parameter && typeof parameter === 'object')
    const parameterDescription = parameter.description
    delete parameter.description
    assert.deepEqual(withoutDescription, originalSchema, 'only parameter documentation may change')

    assert.deepEqual(await schema.validate!({ taskId }), { success: true, value: { taskId } })
    // Both namespaces are UUIDs: documentation must distinguish them, not a new lookup or format rule.
    assert.deepEqual(await schema.validate!({ taskId: issueId }), { success: true, value: { taskId: issueId } })
    for (const input of [{}, { taskId: 'not-a-uuid' }, { issueId }]) assert.equal((await schema.validate!(input)).success, false)
    const unknown = await schema.validate!({ taskId, issueId })
    assert.equal(unknown.success, false)

    calls.length = 0
    await invoke(item.tools, 'get_factory_task', { taskId })
    assert.deepEqual(calls, [{ name: 'factory-read-scoped-id', args: [owner, taskId, scope, item.botId] }])

    const description = read.description
    assert.ok(typeof description === 'string')
    assert.match(description, /Factory/)
    assert.match(description, /get_issue\/dispatch_run/)
    assert.match(description, /V2 stage\/needsYou; legacy unchanged/)
    assert.equal(typeof parameterDescription, 'string')
    assert.match(parameterDescription ?? '', /Factory receipt/)
    assert.match(parameterDescription ?? '', /readTask\.input\.taskId/)
    assert.match(parameterDescription ?? '', /binding\.taskId/)
    assert.match(parameterDescription ?? '', /legacy task\.id/)
    assert.match(parameterDescription ?? '', /Not an Issue ID/)

    const metadataBytes = (description: string | undefined, parameters: typeof inputSchema) =>
      Buffer.byteLength(JSON.stringify({ name: 'get_factory_task', description, inputSchema: parameters }), 'utf8')
    const beforeBytes = metadataBytes(originalDescription, originalSchema)
    const afterBytes = metadataBytes(description, inputSchema)
    assert.ok(afterBytes <= beforeBytes, 'serialized tool description and complete input schema cannot grow')
    t.diagnostic(JSON.stringify({ surface: item.name, beforeBytes, afterBytes, deltaBytes: afterBytes - beforeBytes }))

    assert.deepEqual(await asSchema(item.tools.get_issue.inputSchema).validate!({ issueId }), { success: true, value: { issueId } })
    assert.equal((await asSchema(item.tools.dispatch_run.inputSchema).validate!({ issueId, readOnly: true, model: { harness: 'codex' } })).success, true)
  })
})
