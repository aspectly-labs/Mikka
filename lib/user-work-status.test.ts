import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveUserWorkStatus, USER_WORK_STATUSES, userWorkStatusFromTaskState, userWorkStatusSchema, type UserWorkStatusRun, type UserWorkStatusTask } from './user-work-status'
import { taskStateOf } from './task-state'

const task = (status = 'todo', prs: string[] = [], archivedAt: string | null = null): UserWorkStatusTask => ({
  status,
  archivedAt,
  metadata: { pullRequests: prs.map(state => ({ url: 'https://github.com/acme/app/pull/1', state: state as 'open' })) },
})
const run = (status: string, extra: Partial<UserWorkStatusRun> = {}): UserWorkStatusRun => ({ status, outcome: null, ...extra })
const failure = (category: 'subscription' | 'api_key' | 'quota' | 'access_denied' | 'timeout'): NonNullable<UserWorkStatusRun['failureDetails']> => ({
  schemaVersion: 1,
  code: 'run_failed',
  category,
  runId: 'run',
  occurredAt: '2026-12-06T00:00:00Z',
  appVersion: 'test',
})

test('canonical 6-state enum validates exactly the 6 user display work statuses', () => {
  assert.deepEqual([...USER_WORK_STATUSES], ['working', 'waiting', 'needs_you', 'done', 'blocked', 'archived'])
  for (const status of USER_WORK_STATUSES) assert.equal(userWorkStatusSchema.parse(status), status)
  for (const invalid of ['running', 'queued', 'failed', 'todo', 'paused', 'canceled', '']) {
    assert.equal(userWorkStatusSchema.safeParse(invalid).success, false)
  }
})

test('archived always wins over task, run, factory, and machine states', () => {
  assert.equal(deriveUserWorkStatus({ archived: true, task: task('todo'), run: run('running') }), 'archived')
  assert.equal(deriveUserWorkStatus({ archivedAt: '2026-12-06T00:00:00Z', run: run('waiting_input') }), 'archived')
  assert.equal(deriveUserWorkStatus({ task: task('done', [], '2026-12-06T00:00:00Z'), run: run('failed') }), 'archived')
})

test('closed task statuses map to done and beat active runs or open PRs', () => {
  for (const status of ['done', 'canceled', 'cancelled', 'duplicate']) {
    assert.equal(deriveUserWorkStatus({ task: task(status, ['open']), run: run('running') }), 'done')
    assert.equal(deriveUserWorkStatus({ task: task(status) }), 'done')
  }
})

test('publication without a receipt cannot reopen a decision based on the issue or PR alone', () => {
  const factory = { stage: 'handoff' as const }
  assert.equal(deriveUserWorkStatus({ factory, task: task('review', ['open']) }), 'waiting')
  assert.equal(deriveUserWorkStatus({ factory, task: task('review', ['open']), run: run('running') }), 'working')
})

test('active factory needsYou handoffs map cleanly to needs_you and blocked', () => {
  for (const kind of ['question', 'spec_review', 'pr_review'] as const) {
    assert.equal(deriveUserWorkStatus({
      task: task('todo'),
      run: run('failed'),
      factory: { stage: 'running', needsYou: { kind, title: 'Review' }, completion: null } as unknown as Parameters<typeof deriveUserWorkStatus>[0]['factory'],
    }), 'needs_you')
  }
  for (const kind of ['blocked', 'failed'] as const) {
    assert.equal(deriveUserWorkStatus({
      task: task('todo'),
      run: run('running'),
      factory: { stage: 'running', needsYou: { kind, title: 'Blocked' }, completion: null } as unknown as Parameters<typeof deriveUserWorkStatus>[0]['factory'],
    }), 'blocked')
  }
  assert.equal(deriveUserWorkStatus({
    factory: { stage: 'completed', needsYou: null, completion: null } as unknown as Parameters<typeof deriveUserWorkStatus>[0]['factory'],
  }), 'done')
  assert.equal(deriveUserWorkStatus({
    factory: { stage: 'completed', completion: 'merged' },
    run: run('queued'),
  }), 'done')
  assert.equal(deriveUserWorkStatus({
    factory: { stage: 'completed', completion: 'answered' },
    run: run('queued'),
  }), 'done')
})

test('run states project into working, waiting, needs_you, blocked, and done', () => {
  for (const status of ['preparing', 'running', 'finishing']) {
    assert.equal(deriveUserWorkStatus({ run: run(status) }), 'working')
  }
  assert.equal(deriveUserWorkStatus({ run: run('queued') }), 'waiting')
  assert.equal(deriveUserWorkStatus({ run: run('waiting_input') }), 'needs_you')
  assert.equal(deriveUserWorkStatus({ run: run('running', { awaitingApproval: true }) }), 'needs_you')
  assert.equal(deriveUserWorkStatus({ run: run('paused', { pauseReason: 'human_control' }) }), 'needs_you')
  assert.equal(deriveUserWorkStatus({ run: run('succeeded', { outcome: 'needs_input' }) }), 'needs_you')

  for (const blockedRun of [
    run('failed'),
    run('timed_out'),
    run('succeeded', { outcome: 'failed' }),
    run('succeeded', { outcome: 'blocked' }),
    run('paused'),
    run('paused', { pauseReason: 'quota_exhausted' }),
    run('queued', { deviceOffline: true }),
    run('failed', { failureDetails: failure('subscription') }),
    run('failed', { failureDetails: failure('api_key') }),
    run('failed', { failureDetails: failure('quota') }),
    run('failed', { failureDetails: failure('access_denied') }),
  ]) {
    assert.equal(deriveUserWorkStatus({ run: blockedRun }), 'blocked')
  }

  for (const status of ['succeeded', 'cancelled', 'stopped']) {
    assert.equal(deriveUserWorkStatus({ run: run(status) }), 'done')
    assert.equal(deriveUserWorkStatus({ task: task('todo'), run: run(status) }), 'waiting')
  }

  assert.equal(deriveUserWorkStatus({ task: task('todo'), run: run('failed', { threadReplacedBy: 'next-thread' }) }), 'waiting')
})

test('PR review, machine states, dependency blocks, and fail-closed defaults project accurately', () => {
  assert.equal(deriveUserWorkStatus({ task: task('review') }), 'needs_you')
  assert.equal(deriveUserWorkStatus({ task: task('todo', ['open']), run: run('succeeded', { outcome: 'done' }) }), 'needs_you')
  assert.equal(deriveUserWorkStatus({ task: task('todo', ['draft']) }), 'needs_you')
  assert.equal(deriveUserWorkStatus({ task: task('todo', ['closed']) }), 'waiting')

  for (const state of ['waking', 'provisioning', 'starting', 'booting', 'restarting', 'snapshotting']) {
    assert.equal(deriveUserWorkStatus({ machine: { state } }), 'working')
  }
  for (const state of ['error', 'failed', 'offline', 'unhealthy']) {
    assert.equal(deriveUserWorkStatus({ machine: { state } }), 'blocked')
  }
  for (const state of ['sleeping', 'paused', 'queued', 'pending', 'waiting']) {
    assert.equal(deriveUserWorkStatus({ machine: { state } }), 'waiting')
  }

  assert.equal(deriveUserWorkStatus({ task: task('todo'), block: { reason: 'dependency', blockerId: 'b1', blockerIdentifier: 'MIK-1' } }), 'blocked')
  assert.equal(deriveUserWorkStatus({ task: task('todo'), block: { reason: 'flagged' } }), 'blocked')
  assert.equal(deriveUserWorkStatus({ schedule: { nextAt: '2030-01-01T00:00:00Z' } }), 'waiting')
  assert.equal(deriveUserWorkStatus({}), 'waiting')
})

test('userWorkStatusFromTaskState maps every TaskStateView consistently', () => {
  const todoIssue = { status: 'todo', metadata: { pullRequests: [] } }
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, { runId: 'r1', status: 'running', outcome: null })), 'working')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, { runId: 'r1', status: 'queued', outcome: null })), 'waiting')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, { runId: 'r1', status: 'waiting_input', outcome: null })), 'needs_you')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, { runId: 'r1', status: 'failed', outcome: null })), 'blocked')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, { runId: 'r1', status: 'paused', outcome: null })), 'blocked')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, null, { block: { reason: 'flagged' } })), 'blocked')
  assert.equal(userWorkStatusFromTaskState(taskStateOf({ status: 'done', metadata: { pullRequests: [] } }, null)), 'done')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, null), { archived: true }), 'archived')
})
