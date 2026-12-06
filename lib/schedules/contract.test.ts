import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AUTOMATION_THREAD_MODES,
  automationThreadMode,
  commandSchema,
  definitionSchema,
  MAX_AUTOMATION_EVENT_TRIGGERS,
  webhookBatchListInput,
  type EventTrigger,
} from './contract'
import { parseRunSettings } from '../task-run-settings-schema'

const base = {
  title: 'Cron contract',
  timezone: 'UTC',
  timing: { kind: 'cron', expression: '*/5 * * * *' },
  task: { kind: 'reminder', text: 'hello' },
  misfire: 'catch_up_once',
  maxLatenessMinutes: 5,
} as const

test('cron definitions require a bounded five-field-shaped expression', () => {
  assert.equal(definitionSchema.parse(base).timing.kind, 'cron')
  assert.throws(() => definitionSchema.parse({ ...base, timing: { kind: 'cron', expression: '* * * *' } }))
  assert.throws(() => definitionSchema.parse({ ...base, timing: { kind: 'cron', expression: 'x'.repeat(101) } }))
})

test('maxConcurrent is optional and bounded from one to five', () => {
  assert.equal('maxConcurrent' in definitionSchema.parse(base), false, 'old definitions without the key still parse')
  for (const maxConcurrent of [1, 5]) assert.equal(definitionSchema.parse({ ...base, maxConcurrent }).maxConcurrent, maxConcurrent)
  for (const maxConcurrent of [0, 6, 1.5]) assert.throws(() => definitionSchema.parse({ ...base, maxConcurrent }))
})

test('unknown definition keys are rejected', () => {
  assert.throws(() => definitionSchema.parse({ ...base, visibility: 'workspace' }))
})

test('the automation event limit applies across GitHub, Linear and Slack together', () => {
  const task = { kind: 'dispatch_task', botId: null, prompt: 'Review the event' } as const
  const github = { source: 'github', event: 'pull_request_opened', repositories: ['v2/github.com/example/repo'] } as const
  const events: EventTrigger[] = [
    ...Array.from({ length: MAX_AUTOMATION_EVENT_TRIGGERS - 2 }, () => ({ ...github, repositories: [...github.repositories] })),
    { source: 'linear', event: 'issue_created', teams: ['team-1'] },
    { source: 'slack', event: 'message', channels: ['C0123'] },
  ]
  assert.equal(definitionSchema.parse({ ...base, task, events }).events?.length, MAX_AUTOMATION_EVENT_TRIGGERS)
  const overLimit = definitionSchema.safeParse({ ...base, task, events: [...events, events[0]] })
  assert.equal(overLimit.success, false)
  assert.deepEqual(overLimit.error.issues.map(({ code, path }) => ({ code, path })), [{ code: 'too_big', path: ['events'] }])
})

test('dispatch_task names a Bot or the Coordinator and keeps the task form’s own limits', () => {
  const task = { kind: 'dispatch_task', botId: null, prompt: 'Check the open PRs and fix failing CI' } as const
  assert.equal(definitionSchema.parse({ ...base, task }).task.kind, 'dispatch_task')
  const full = { ...task, botId: '12340000-0000-4000-8000-000000000001', title: 'Nightly CI', destination: { kind: 'cloud' }, profileId: 'default' }
  assert.deepEqual(definitionSchema.parse({ ...base, task: full }).task, full)
  assert.throws(() => definitionSchema.parse({ ...base, task: { ...task, botId: 'not-a-bot' } }))
  assert.throws(() => definitionSchema.parse({ ...base, task: { ...task, prompt: ' ' } }))
  assert.throws(() => definitionSchema.parse({ ...base, task: { ...task, title: 'x'.repeat(61) } }), 'the New task title limit')
  assert.throws(() => definitionSchema.parse({ ...base, task: { ...task, allowedActions: ['web_search'] } }), 'no read scope or other kind’s keys')
})

test('manual timing has no schedule of its own and run_now needs a request identity', async () => {
  assert.equal(definitionSchema.parse({ ...base, timing: { kind: 'manual' } }).timing.kind, 'manual')
  assert.throws(() => definitionSchema.parse({ ...base, timing: { kind: 'manual', at: '2030-01-01T00:00:00Z' } }))
  const { commandSchema } = await import('./contract')
  const scheduleId = '12340000-0000-4000-8000-000000000002'
  assert.equal(commandSchema.safeParse({ action: 'run_now', scheduleId, version: 1, requestId: '12340000-0000-4000-8000-000000000003' }).success, true)
  assert.equal(commandSchema.safeParse({ action: 'run_now', scheduleId, version: 1 }).success, false)
})

test('the signed webhook batch list accepts the same status and bounded page size as history', () => {
  const scheduleId = '12340000-0000-4000-8000-000000000003'
  for (const status of ['collecting', 'queued', 'cancelled']) {
    assert.deepEqual(webhookBatchListInput.parse({ scheduleId, status, limit: 1 }), { scheduleId, status, limit: 1 })
  }
  assert.equal(webhookBatchListInput.safeParse({ scheduleId, status: 'pending' }).success, false)
  assert.equal(webhookBatchListInput.safeParse({ scheduleId, limit: 0 }).success, false)
  assert.equal(webhookBatchListInput.safeParse({ scheduleId, limit: 101 }).success, false)
})

test('run settings belong to a dispatched task; an existing thread and its ID come together', () => {
  const dispatch = { ...base, task: { kind: 'dispatch_task', botId: null, prompt: 'Fix CI' } } as const
  const thread = '0f8a4a62-8f3f-4c2f-a1f8-5d6b2a0c9e11'
  assert.equal(definitionSchema.safeParse({ ...base, environmentId: thread }).success, false, 'a reminder has no Environment')
  assert.equal(definitionSchema.safeParse({ ...base, description: 'Says hello' }).success, true, 'any automation has a description')
  assert.equal(definitionSchema.safeParse({ ...dispatch, environmentId: thread, model: { id: 'claude-haiku-5-5', effort: 'low' }, machineSize: 'standard-4-16', runs: { pin: true } }).success, true)
  assert.equal(definitionSchema.safeParse({ ...dispatch, machineSize: 'huge' }).success, false)
  assert.equal(definitionSchema.safeParse({ ...dispatch, model: { id: 'x', effort: 'extreme' } }).success, false)
  assert.equal(definitionSchema.safeParse({ ...dispatch, eachRun: 'existing_thread' }).success, false)
  assert.equal(definitionSchema.safeParse({ ...dispatch, singleThreadId: thread }).success, false)
  assert.equal(definitionSchema.safeParse({ ...dispatch, eachRun: 'existing_thread', singleThreadId: thread }).success, true)
})

test('a stored request keeps its valid run settings when one field does not fit, and names the dropped one', () => {
  const environmentId = '6b1f1a2e-0d7b-4c57-9b0e-0e6f1f0b9a11'
  assert.deepEqual(parseRunSettings({ environmentId, machineSize: 'huge', pin: true, extra: 1 }),
    { settings: { environmentId, pin: true }, dropped: ['machineSize', 'extra'] })
  assert.deepEqual(parseRunSettings({ model: { id: 'gpt-6-luna', effort: 'extreme' }, environmentId }), { settings: { environmentId }, dropped: ['model'] })
  assert.deepEqual(parseRunSettings(undefined), { settings: {}, dropped: [] })
  assert.deepEqual(parseRunSettings('pin'), { settings: {}, dropped: ['run'] })
})

test('run_as is a command of its own; an action the store has no branch for is refused', () => {
  const id = '0f8a4a62-8f3f-4c2f-a1f8-5d6b2a0c9e11'
  assert.equal(commandSchema.safeParse({ action: 'run_as', scheduleId: id, version: 1, userId: null }).success, true)
  assert.equal(commandSchema.safeParse({ action: 'run_as_someone', scheduleId: id, version: 1, userId: null }).success, false)
})

test('Thread-first automation modes (new_thread | reuse_thread) work without mandatory Tasks while preserving R4 legacy aliases', () => {
  const dispatch = { ...base, task: { kind: 'dispatch_task', botId: null, prompt: 'Check nightly builds' } } as const
  const thread = '0f8a4a62-8f3f-4c2f-a1f8-5d6b2a0c9e11'

  assert.deepEqual(AUTOMATION_THREAD_MODES, ['new_thread', 'reuse_thread'])
  assert.equal(definitionSchema.safeParse({ ...dispatch, eachRun: 'new_thread' }).success, true)
  assert.equal(definitionSchema.safeParse({ ...dispatch, eachRun: 'reuse_thread' }).success, true)
  assert.equal(definitionSchema.safeParse({ ...dispatch, eachRun: 'reuse_thread', singleThreadId: thread }).success, true)

  // Negative cases: new_thread and legacy task modes must not carry singleThreadId; unknown modes rejected
  assert.equal(definitionSchema.safeParse({ ...dispatch, eachRun: 'new_thread', singleThreadId: thread }).success, false)
  assert.equal(definitionSchema.safeParse({ ...dispatch, eachRun: 'same_task', singleThreadId: thread }).success, false)
  assert.equal(definitionSchema.safeParse({ ...dispatch, eachRun: 'new_task', singleThreadId: thread }).success, false)
  assert.equal(definitionSchema.safeParse({ ...dispatch, eachRun: 'per_project' }).success, false)

  // Canonical projection maps both new Thread-first and legacy R4 modes onto the 2 canonical modes
  assert.equal(automationThreadMode({ eachRun: undefined }), 'new_thread')
  assert.equal(automationThreadMode({ eachRun: 'new_thread' }), 'new_thread')
  assert.equal(automationThreadMode({ eachRun: 'new_task' }), 'new_thread')
  assert.equal(automationThreadMode({ eachRun: 'reuse_thread' }), 'reuse_thread')
  assert.equal(automationThreadMode({ eachRun: 'same_task' }), 'reuse_thread')
  assert.equal(automationThreadMode({ eachRun: 'existing_thread' }), 'reuse_thread')
})
