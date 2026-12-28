import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CLOSED_TASK_RETENTION_MS, THREAD_MACHINE_RETENTION_MS, threadMachineLifecycleDecision, type ThreadLifecycleRow,
} from './thread-lifecycle-decision'
import { logThreadLifecycle, threadLifecycleErrorKind } from './thread-lifecycle-log'

const THREAD_MACHINE_IDLE_MS = 2 * 60_000, THREAD_MACHINE_RESTORE_MS = 2 * 60_000
const now = Date.UTC(2026, 10, 7)
const running = { state: 'running' as const, endAt: now + 15 * 60_000 }
const paused = { state: 'paused' as const, endAt: null }
const row = (patch: Partial<ThreadLifecycleRow> = {}): ThreadLifecycleRow => ({
  runId: 'run', ownerId: 'owner', workspaceId: 'workspace', epoch: 3, sandboxId: 'vm', state: 'running', deviceId: 'device',
  workerLeaseUntil: null, leaseExpiresAt: null, lastActiveAt: now - THREAD_MACHINE_IDLE_MS, runningSince: now - THREAD_MACHINE_IDLE_MS,
  computeSeconds: 0, lifecycleAt: now, lifecycleAtVersion: new Date(now).toISOString(), lifecycle: {}, status: 'queued', stopRequestedAt: null, issueId: 'task', taskClosed: false,
  checkpointReady: false, ...patch,
})

test('an unclaimed VM pauses at two minutes even when a daemon heartbeat stays fresh', () => {
  const idle = row()
  assert.equal(threadMachineLifecycleDecision(idle, running, now - 1).action, 'keep')
  assert.equal(threadMachineLifecycleDecision(idle, running, now).action, 'pause')
  assert.equal(threadMachineLifecycleDecision(row({ leaseExpiresAt: now + 90_000 }), running, now).action, 'keep')
  assert.equal(threadMachineLifecycleDecision(row({ workerLeaseUntil: now + 90_000 }), running, now).action, 'keep')
})

test('preparing, running, finishing, waiting_input and human-control statuses are not safe points', () => {
  for (const status of ['preparing', 'running', 'finishing', 'waiting_input', 'paused']) {
    const decision = threadMachineLifecycleDecision(row({ status, leaseExpiresAt: now + 90_000 }), running, now)
    assert.equal(decision.action, 'keep', status)
  }
})

test('legacy quota waiting without a safe receipt is not mistaken for an expired execution lease', () => {
  const quota = row({ status: 'paused', pauseReason: 'quota_exhausted', safeExit: false })
  assert.deepEqual(threadMachineLifecycleDecision(quota, running, now),
    { action: 'wait', at: running.endAt, reason: 'quota_safe_point_unverified' })
  assert.equal(threadMachineLifecycleDecision(quota, paused, now).action, 'wait')
})

test('a terminal open task is parked; its workspace is not destroyed when its run ends', () => {
  for (const status of ['succeeded', 'failed', 'stopped', 'cancelled'])
    assert.equal(threadMachineLifecycleDecision(row({ status }), running, now).action, 'pause', status)
})

test('a bounded human review lease keeps a safely ended VM until its absolute deadline', () => {
  for (const status of ['succeeded', 'failed']) {
    const reviewed = row({ status, safeExit: true, reviewExpiresAt: now + 40_000 })
    assert.deepEqual(threadMachineLifecycleDecision(reviewed, running, now),
      { action: 'keep', at: now + 40_000, reason: 'human_review' })
    assert.deepEqual(threadMachineLifecycleDecision(reviewed, running, now + 40_000),
      { action: 'pause', at: now + 40_000, reason: 'run_ended' })
  }
})

test('review cannot defeat stop, cancellation, closure, lost execution or an unproved native exit', () => {
  const reviewed = row({ status: 'succeeded', safeExit: true, reviewExpiresAt: now + 60_000 })
  for (const patch of [{ stopRequestedAt: now }, { status: 'stopped' }, { status: 'cancelled' },
    { taskClosed: true }, { stopReason: 'device_lost' }, { safeExit: false }]) {
    assert.equal(threadMachineLifecycleDecision({ ...reviewed, ...patch }, running, now).action, 'pause', JSON.stringify(patch))
  }
  assert.equal(threadMachineLifecycleDecision({ ...reviewed, status: 'running', leaseExpiresAt: now - 1 }, running, now).reason,
    'execution_lease_lost')
})

test('review resume intent preserves the exact phase until completion, expiry or stop', () => {
  const pending = row({ status: 'succeeded', safeExit: true, state: 'paused', runningSince: null,
    reviewExpiresAt: now + 60_000, lifecycle: { phase: 'review_resume_requested' } })
  assert.deepEqual(threadMachineLifecycleDecision(pending, paused, now),
    { action: 'wait', at: now + 60_000, reason: 'human_review_resume' })
  assert.equal(threadMachineLifecycleDecision({ ...pending, stopRequestedAt: now }, running, now).action, 'pause')
})

test('stage handoff keeps the same VM for the admitted successor for 45 seconds, then parks', () => {
  const handoff = row({ status: 'succeeded', lifecycle: { phase: 'handoff', handoffRunId: 'next-run', handoffUntil: now + 45_000 } })
  assert.deepEqual(threadMachineLifecycleDecision(handoff, running, now), { action: 'wait', at: now + 45_000, reason: 'stage_handoff' })
  assert.equal(threadMachineLifecycleDecision(handoff, running, now + 45_000).action, 'pause')
  assert.equal(threadMachineLifecycleDecision({ ...handoff, taskClosed: true }, running, now).action, 'pause')
})

test('E2B runs on the user\'s own key: Mikka never stops a live run for its running time', () => {
  const long = row({ status: 'running', computeSeconds: 7 * 24 * 60 * 60, leaseExpiresAt: now + 90_000 })
  assert.deepEqual(threadMachineLifecycleDecision(long, running, now), { action: 'keep', at: now + 5 * 60_000, reason: 'active_run' })
})

test('closed task retirement needs both an hour of retention and a matching uploaded checkpoint', () => {
  const closed = row({ state: 'paused', status: 'succeeded', taskClosed: true, checkpointReady: true, lifecycle: { pausedAt: now } })
  assert.equal(threadMachineLifecycleDecision(closed, paused, now + CLOSED_TASK_RETENTION_MS - 1).action, 'wait')
  assert.equal(threadMachineLifecycleDecision(closed, paused, now + CLOSED_TASK_RETENTION_MS).action, 'retire')
  assert.deepEqual(threadMachineLifecycleDecision({ ...closed, checkpointReady: false }, paused, now + CLOSED_TASK_RETENTION_MS),
    { action: 'wait', at: null, reason: 'checkpoint_unverified' })
})

test('seven days and a Git checkpoint do not authorize destroying an open task native session', () => {
  const open = row({ state: 'paused', status: 'stopped', checkpointReady: true, lifecycle: { pausedAt: now } })
  assert.deepEqual(threadMachineLifecycleDecision(open, paused, now + THREAD_MACHINE_RETENTION_MS),
    { action: 'wait', at: null, reason: 'native_archive_unverified' })
})

test('an ended row with an unacknowledged kill remains recoverable; a pending creation keeps its deadline', () => {
  assert.equal(threadMachineLifecycleDecision(row({ state: 'ended' }), running, now).action, 'retire')
  assert.deepEqual(threadMachineLifecycleDecision(row({ state: 'ended', sandboxId: null, workerLeaseUntil: now + 5_000 }), null, now),
    { action: 'wait', at: now + 5_000 + 1, reason: 'creation_cleanup_unconfirmed' })
})

test('a restore waits on its lease, then on the restore cadence, and closes with the task', () => {
  const restoring = row({ state: 'restore', sandboxId: null, workerLeaseUntil: now + 60_000, restoreStartedAt: now })
  assert.deepEqual(threadMachineLifecycleDecision(restoring, null, now),
    { action: 'wait', at: now + 60_001, reason: 'provisioning' })
  assert.deepEqual(threadMachineLifecycleDecision({ ...restoring, workerLeaseUntil: null }, null, now),
    { action: 'wait', at: now + THREAD_MACHINE_RESTORE_MS, reason: 'provisioning' })
  assert.deepEqual(threadMachineLifecycleDecision({ ...restoring, taskClosed: true }, null, now),
    { action: 'stop', at: now + 30_000, reason: 'task_closed' })
  assert.equal(threadMachineLifecycleDecision({ ...restoring, taskClosed: true, stopRequestedAt: now }, null, now).action, 'wait',
    'an already requested stop is never re-requested in a tight loop')
  // A snapshot left on a paused row changes nothing until a wake needs it.
  assert.equal(threadMachineLifecycleDecision(row({ state: 'paused', snapshotState: 'ready', filesystemSnapshotId: 'snap' }), paused, now).action, 'wait')
})

test('a provider miss during the bootstrap lease is deferred until the creation deadline', () => {
  const initial = row({ state: 'starting', workerLeaseUntil: now + 60_000 })
  assert.deepEqual(threadMachineLifecycleDecision(initial, { state: 'missing', endAt: null }, now),
    { action: 'wait', at: now + 60_001, reason: 'provisioning' })
})

test('lifecycle transition logs hash identity and reject raw provider text and nonfinite numbers', t => {
  const log = t.mock.method(console, 'info', () => {})
  const privateValue = 'secret-token@example.com?key=private'
  logThreadLifecycle({ runId: privateValue, issueId: privateValue, sandboxId: privateValue, epoch: Infinity },
    { phase: privateValue, reason: privateValue, provider: privateValue, deadline: NaN, computeSeconds: 'Infinity', computeSource: privateValue })
  const [event, fields] = log.mock.calls[0].arguments
  assert.equal(event, 'thread_machine_lifecycle')
  assert.equal(JSON.stringify(fields).includes(privateValue), false)
  assert.equal(fields.phase, 'needs_reconciliation')
  assert.equal(fields.reason, 'unknown')
  assert.equal(fields.provider, 'not_observed')
  assert.equal(fields.epoch, null)
  assert.equal(fields.deadline, null)
  assert.equal(fields.computeSeconds, null)
  assert.equal(fields.computeSource, 'database_estimate')
  assert.match(fields.run!, /^[a-f0-9]{12}$/)
  assert.notEqual(fields.run, fields.task, 'identity domains cannot be linked accidentally')
  logThreadLifecycle({ runId: privateValue, epoch: 1 }, { phase: 'active' })
  assert.equal(fields.run, log.mock.calls[1].arguments[1].run)
  const error = new Error(privateValue); error.name = privateValue
  assert.equal(threadLifecycleErrorKind(error), 'UnknownError')
})
