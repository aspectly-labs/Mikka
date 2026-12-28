import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, mock, test } from 'node:test'
import { asSchema } from 'ai'
import { createIssueInput, requestIssueInput, updateIssueInput } from './issue-input'
import { DEFAULT_AGENT_DEFINITION } from '@/lib/agent-kit/builtin'
import { AGENT_TOOL_IDS, SCHEDULE_TOOL_IDS } from '@/lib/agent-kit/registry'
import { issueMutationsEnabled } from './issue-tools-enabled'
import { overrideDeploymentSwitch } from '@/lib/deployment-switches'
import { COORDINATOR_INSTRUCTIONS } from './instructions'
/** The person's Coordinator: an ordinary bot row, marked as the Coordinator. */
const COORDINATOR_BOT = '00000000-0000-4000-8000-0000000c0de1'

const created = mock.fn(async () => ({ id: 'created' }))
const updated = mock.fn(async () => ({ id: 'updated' }))
const dispatched = mock.fn(async () => ({ runId: 'queued' }))
const readIssue = mock.fn(async (..._args: unknown[]) => ({ id: 'read-issue' }))
const scheduled = mock.fn(async (..._args: unknown[]) => ({ id: 'schedule' }))
mock.module('@/workflows/coordinator/steps', { namedExports: { createIssue: created, updateIssue: updated, dispatchRun: dispatched, dispatchComputerThread: dispatched, getIssue: readIssue, scheduleCommand: scheduled } })
mock.module('@/workflows/coordinator/agent-kit-steps', { namedExports: {} })
mock.module('@/lib/composio-actions', { namedExports: { createComposioAITools: () => ({}), createGoogleAITools: () => ({}) } })
let registry: typeof import('@/workflows/coordinator/tools')
before(async () => { registry = await import('@/workflows/coordinator/tools') })
beforeEach(() => overrideDeploymentSwitch('issueTools', true))
afterEach(() => overrideDeploymentSwitch('issueTools', undefined))

test('issue tools default on; only an explicit kill switch turns them off', () => {
  assert.equal(issueMutationsEnabled(), true)
  overrideDeploymentSwitch('issueTools', false)
  assert.equal(issueMutationsEnabled(), false)
  overrideDeploymentSwitch('issueTools', undefined)
  assert.equal(issueMutationsEnabled(), true, 'default on')
  const previous = process.env.MIKKA_ISSUE_TOOLS_ENABLED
  process.env.MIKKA_ISSUE_TOOLS_ENABLED = '0'
  try { assert.equal(issueMutationsEnabled(), true, 'the old variable no longer decides') }
  finally { if (previous === undefined) delete process.env.MIKKA_ISSUE_TOOLS_ENABLED; else process.env.MIKKA_ISSUE_TOOLS_ENABLED = previous }
  const unset = registry.coordinatorTools('owner', COORDINATOR_BOT)
  assert.ok(unset.create_issue)
  assert.ok(unset.update_issue)
})

test('the kill switch removes the tools and never widens a frozen execution grant', () => {
  overrideDeploymentSwitch('issueTools', false)
  const disabled = registry.coordinatorTools('owner', COORDINATOR_BOT)
  assert.equal(disabled.create_issue, undefined)
  assert.equal(disabled.update_issue, undefined)
  assert.doesNotMatch(COORDINATOR_INSTRUCTIONS, /When task mutation tools are available|Respect the machine selected in a new-task request/)
  type Execution = NonNullable<NonNullable<Parameters<typeof registry.coordinatorTools>[3]>['execution']>
  const executionFor = (effectiveTools: string[]) => ({ id: 'execution', snapshot: { effectiveTools } }) as unknown as Execution
  assert.deepEqual(Object.keys(registry.coordinatorTools('owner', COORDINATOR_BOT, undefined, { execution: executionFor(['create_issue', 'get_issue']) })), ['get_issue'])
  overrideDeploymentSwitch('issueTools', true)
  assert.deepEqual(Object.keys(registry.coordinatorTools('owner', COORDINATOR_BOT, undefined, { execution: executionFor(['get_issue']) })), ['get_issue'])
  assert.throws(() => registry.coordinatorTools('owner', COORDINATOR_BOT, undefined, { execution: executionFor(['unregistered_tool']) }))
})

test('issue tools are available in the default definition and global capability registry', () => {
  for (const name of ['create_issue', 'update_issue'] as const) {
    assert.ok(DEFAULT_AGENT_DEFINITION.tools.includes(name))
    assert.ok(AGENT_TOOL_IDS.includes(name))
  }
})

test('GitHub discovery accepts an exact schema lookup and its bounded page cursor without adding call arguments', () => {
  const tools = registry.coordinatorTools('owner', COORDINATOR_BOT)
  const schema = tools.github_tools!.inputSchema as unknown as { safeParse(input: unknown): { success: boolean } }
  assert.equal(schema.safeParse({ tool: 'actions_run_trigger', cursor: 'x'.repeat(4096) }).success, true)
  assert.equal(schema.safeParse({ cursor: 'x'.repeat(4097) }).success, false)
  assert.equal(schema.safeParse({ name: 'actions_run_trigger', arguments: { method: 'run_workflow' } }).success, false)
})

test('scheduled reads cannot request write tools and retain their trusted read scope', async () => {
  const scope = { holder: 'holder', turnId: 'turn', callId: 'scope-call' }
  const tools = registry.coordinatorTools('owner', 'bot', scope, { readOnly: true, readToolIds: ['get_issue', 'create_issue', 'stop_run'] })
  assert.deepEqual(Object.keys(tools), ['get_issue'])
  const input = { issueId: '550e8400-e29b-41d4-a716-446655440000' }
  await tools.get_issue!.execute!(input, { toolCallId: 'scheduled-read', messages: [], context: {} })
  assert.deepEqual(readIssue.mock.calls.at(-1)!.arguments, ['owner', input, scope, 'bot'])
})

test('scheduled read restrictions narrow a frozen grant before instrumentation', () => {
  type Execution = NonNullable<NonNullable<Parameters<typeof registry.coordinatorTools>[3]>['execution']>
  const execution = { id: 'execution', snapshot: { effectiveTools: ['create_issue', 'dispatch_run', 'get_issue', 'web_search', 'schedule_create'] } } as unknown as Execution
  const tools = registry.coordinatorTools('owner', COORDINATOR_BOT, undefined, { execution, readOnly: true, readToolIds: ['get_issue', 'create_issue'] })
  assert.deepEqual(Object.keys(tools), ['get_issue'])
})

test('schedule tools use the host source event and SDK call identity', async () => {
  const sourceEventId = 'b4000000-0000-4000-8000-000000000004'
  const scope = { holder: 'holder', turnId: 'turn', callId: 'scope-call' }
  const tools = registry.coordinatorTools('owner', 'bot', scope, { sourceEventId })
  for (const name of SCHEDULE_TOOL_IDS) {
    assert.ok(DEFAULT_AGENT_DEFINITION.tools.includes(name))
    assert.ok((AGENT_TOOL_IDS as readonly string[]).includes(name))
    assert.ok(tools[name])
  }
  const definition = {
    title: 'Read the task', timezone: 'UTC', timing: { kind: 'once', at: '2030-01-01T09:00:00Z' },
    task: { kind: 'reminder', text: 'Read the task' }, misfire: 'catch_up_once', maxLatenessMinutes: 5,
  }
  const schema = tools.schedule_create!.inputSchema as unknown as { safeParse(input: unknown): { success: boolean } }
  assert.equal(schema.safeParse({ definition, sourceEventId: 'forged' }).success, false)
  await tools.schedule_create!.execute!({ definition }, { toolCallId: 'sdk-schedule', messages: [], context: {} })
  assert.deepEqual(scheduled.mock.calls.at(-1)!.arguments, ['owner', 'bot', sourceEventId, { action: 'create', requestId: 'sdk-schedule', definition }, scope])
})

test('schemas allow a human assignee and reject execution identities and workspace DB mutations', () => {
  const requested = { sourceEventId: '550e8400-e29b-41d4-a716-446655440000', title: 'Review login' }
  assert.deepEqual(requestIssueInput.parse({ ...requested, summary: '  Restore login redirects  ' }), { ...requested, summary: 'Restore login redirects' })
  assert.deepEqual(requestIssueInput.parse(requested), requested)
  assert.equal(requestIssueInput.safeParse({ ...requested, summary: 'a'.repeat(2001) }).success, false)
  assert.equal(requestIssueInput.safeParse({ ...requested, workspaceId: requested.sourceEventId }).success, false)
  assert.ok(createIssueInput.safeParse({ title: 'Review login', assigneeUserId: 'person' }).success)
  assert.ok(updateIssueInput.safeParse({ issueId: '550e8400-e29b-41d4-a716-446655440000', status: 'done', assigneeUserId: null }).success)
  assert.equal(createIssueInput.safeParse({ title: 'Task', assigneeAgentId: 'worker' }).success, false)
  assert.equal(createIssueInput.safeParse({ title: 'Task', projectId: '550e8400-e29b-41d4-a716-446655440000' }).success, false)
  assert.equal(createIssueInput.safeParse({ title: 'Task', status: 'invented' }).success, false)
})

test('mutations preserve the host user, Bot and scope and forward the SDK tool call id', async () => {
  const scope = { holder: 'holder', turnId: 'turn', callId: 'scope-call' }
  const tools = registry.coordinatorTools('owner', 'bot', scope)
  const options = { toolCallId: 'durable-call', messages: [], context: {} }
  await tools.create_issue!.execute!({ title: 'Requested task' }, options)
  await tools.update_issue!.execute!({ issueId: '550e8400-e29b-41d4-a716-446655440000', status: 'doing' }, options)
  assert.deepEqual(created.mock.calls[0].arguments, ['owner', { title: 'Requested task' }, 'durable-call', scope, 'bot'])
  assert.deepEqual(updated.mock.calls[0].arguments, ['owner', { issueId: '550e8400-e29b-41d4-a716-446655440000', status: 'doing' }, 'durable-call', scope, 'bot'])
})

test('create tool forwards only the host-provided request event, never a model argument', async () => {
  const eventId = 'b4000000-0000-4000-8000-000000000004'
  const tools = registry.coordinatorTools('owner', COORDINATOR_BOT, undefined, { taskEventId: eventId })
  const options = { toolCallId: 'event-call', messages: [], context: {} }
  assert.equal(createIssueInput.safeParse({ title: 'Task', taskEventId: 'forged' }).success, false)
  await tools.create_issue!.execute!({ title: 'Task' }, options)
  assert.deepEqual(created.mock.calls.at(-1)!.arguments, ['owner', { title: 'Task' }, 'event-call', undefined, COORDINATOR_BOT, eventId])
})

test('ordinary issue creation receives the original host request; model input cannot supply it', async () => {
  const sourceEventId = 'b4000000-0000-4000-8000-000000000007'
  const tools = registry.coordinatorTools('owner', COORDINATOR_BOT, undefined, { sourceEventId })
  await tools.create_issue!.execute!({title:'Requested task'}, {toolCallId:'new-sdk-id',messages:[],context:{}})
  assert.deepEqual(created.mock.calls.at(-1)!.arguments,['owner',{title:'Requested task'},'new-sdk-id',undefined,COORDINATOR_BOT,undefined,sourceEventId])
  assert.equal(createIssueInput.safeParse({title:'Task',sourceEventId:'forged'}).success,false)
})

test('both dispatch tools keep the original task event separate from the current owner message', async () => {
  const taskEventId = 'b4000000-0000-4000-8000-000000000004'
  const desktop = { issueId: 'b4000000-0000-4000-8000-000000000005', harness: 'codex' as const }
  const input = { issueId: desktop.issueId, agentId: 'b4000000-0000-4000-8000-000000000006', repo: 'example/repository', model: { harness: desktop.harness } }
  for (const sourceEventId of [undefined, 'b4000000-0000-4000-8000-000000000007']) {
    const tools = registry.coordinatorTools('owner', COORDINATOR_BOT, undefined, { taskEventId, sourceEventId, computerEnabled: true })
    const source = sourceEventId ? { sourceEventId } : {}
    for (const [tool, args, toolCallId] of [[tools.dispatch_run!, input, 'dispatch'], [tools.dispatch_bot_computer!, desktop, 'desktop']] as const) {
      const parsed = await asSchema(tool.inputSchema).validate!({ ...args, sourceEventId: taskEventId, taskEventId, requestEventId: taskEventId })
      assert.ok(parsed.success)
      assert.deepEqual(parsed.value, args)
      await tool.execute!(parsed.value, { toolCallId, messages: [], context: {} })
    }
    assert.deepEqual(dispatched.mock.calls.slice(-2).map(call => call.arguments), [
      ['owner', { ...input, requestKey: 'dispatch:dispatch', ...source }, undefined, COORDINATOR_BOT, undefined, taskEventId],
      ['owner', { ...desktop, botId: COORDINATOR_BOT, ...source }, 'desktop', undefined, undefined, COORDINATOR_BOT, taskEventId],
    ])
    assert.equal(tools.request_repository_push_approval, undefined, 'agents push with the person\'s own GitHub credential; Mikka asks for no approval')
  }
})

test('one task, one thread: dispatch takes newThread from the model but the person\'s message only from the host', async () => {
  const sourceEventId = 'b4000000-0000-4000-8000-000000000007'
  const tools = registry.coordinatorTools('owner', COORDINATOR_BOT, undefined, { sourceEventId })
  const dispatch = tools.dispatch_run!
  // Retrying or adding information goes to the existing thread; only an explicit request may start another.
  assert.match(String(dispatch.description), /one thread at a time/)
  assert.match(String(dispatch.description), /never to start over/)
  assert.match(COORDINATOR_INSTRUCTIONS, /Never dispatch a second thread/)
  const schema = dispatch.inputSchema as unknown as { safeParse(input: unknown): { success: boolean; data?: Record<string, unknown> } }
  const input = { issueId: 'b4000000-0000-4000-8000-000000000005', repo: 'example/repository', newThread: true, model: { harness: 'codex' as const } }
  assert.equal(schema.safeParse(input).success, true)
  // A model-supplied message id is not part of the tool's input.
  assert.equal('sourceEventId' in (schema.safeParse({ ...input, sourceEventId: 'forged' }).data ?? {}), false)
  await dispatch.execute!({ ...input, sourceEventId: 'forged' } as typeof input, { toolCallId: 'again', messages: [], context: {} })
  assert.deepEqual(dispatched.mock.calls.at(-1)!.arguments, ['owner', { ...input, requestKey: 'dispatch:again', sourceEventId }, undefined, COORDINATOR_BOT, undefined])
})

test('dispatch takes a named place: one of the person\'s computers by id, or the cloud, and reports where it runs', async () => {
  const tools = registry.coordinatorTools('owner', COORDINATOR_BOT)
  const dispatch = tools.dispatch_run!
  const schema = dispatch.inputSchema as unknown as { safeParse(input: unknown): { success: boolean } }
  const base = { issueId: 'b4000000-0000-4000-8000-000000000005', repo: 'example/repository', model: { harness: 'claude_code' as const } }
  assert.equal(schema.safeParse({ ...base, target: { deviceId: 'b4000000-0000-4000-8000-000000000008' } }).success, true)
  assert.equal(schema.safeParse({ ...base, target: 'cloud' }).success, true)
  assert.equal(schema.safeParse({ ...base, target: { deviceId: 'e2b.local' } }).success, false, 'a computer is named by its id from list_agents')
  assert.equal(schema.safeParse({ ...base, target: 'my-mac' }).success, false)
  assert.match(String(dispatch.description), /result\.placement/)
  assert.match(String(tools.list_agents!.description), /deviceId as dispatch_run target/)
  const target = { deviceId: 'b4000000-0000-4000-8000-000000000008' }
  await dispatch.execute!({ ...base, target }, { toolCallId: 'named', messages: [], context: {} })
  assert.deepEqual(dispatched.mock.calls.at(-1)!.arguments, ['owner', { ...base, target, requestKey: 'dispatch:named' }, undefined, COORDINATOR_BOT, undefined])
})
