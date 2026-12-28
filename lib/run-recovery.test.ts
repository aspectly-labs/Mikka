import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'

let calls = 0
let fail = false
mock.module(new URL('./run-leases.ts', import.meta.url).href, { namedExports: {
  sweepExpiredRunLeases: async () => { calls++; if (fail) throw new Error('private-database-error'); return { owners: 3, failed: 1 } },
} })
let reconciled = 0
mock.module(new URL('./computer/reconcile.ts', import.meta.url).href, { namedExports: {
  reconcileCloudMachines: async () => { reconciled++; return 2 },
} })
const expireReviews = mock.fn(async () => ({ closed: 2, pending: 1 }))
mock.module(new URL('./coding-workspace/review-sessions.ts', import.meta.url).href, { namedExports: { expireReviewSessions: expireReviews } })
let judged = 0
mock.module(new URL('./run-outcome-judge.ts', import.meta.url).href, { namedExports: {
  judgePendingOutcomes: async () => { judged++; return 4 },
} })
let ended = 0
mock.module(new URL('./cloud-computer/thread-lifecycle-due.ts', import.meta.url).href, { namedExports: {
  reconcileDueThreadMachines: async () => { ended++; return { reconciled: 5, pending: 0 } },
} })
let retried = 0
mock.module(new URL('./cloud-computer/workspace-teardown.ts', import.meta.url).href, { namedExports: {
  retrySandboxKills: async () => { retried++; return { killed: 1, pending: 1 } },
} })
let orphanReports = 0
mock.module(new URL('./cloud-computer/orphan-sandboxes.ts', import.meta.url).href, { namedExports: {
  reportOrphanSandboxes: async () => { orphanReports++; return null },
} })
let backstops = 0
const recoverReplies = mock.fn(async () => 1)
mock.module(new URL('./thread-pull-recovery.ts', import.meta.url).href, { namedExports: {
  recoverThreadPullMerges: async () => {},
} })
mock.module(new URL('./thread-delivery-queue.ts', import.meta.url).href, { namedExports: {
  recoverStandaloneReplies: recoverReplies,
  recoverGitHubThreadEvents: async () => 0,
} })
mock.module(new URL('./device-session.ts', import.meta.url).href, { namedExports: {
  closeLostDeviceSessions: async () => { backstops++; return { checked: 2, closed: 1 } },
} })
mock.module(new URL('./db/index.ts', import.meta.url).href, { namedExports: { pool: {}, db: {} } })
// A developer's object storage configuration can enable archive pruning.
// Exercise the sweep without opening a database or touching external storage.
mock.module(new URL('./cloud-computer/task-workspace-archive-store.ts', import.meta.url).href, { namedExports: {
  portableTaskArchiveEnabled: () => true,
  pruneTaskWorkspaceArchives: async () => false,
} })
let swept: number[] = []
let taskSweeps = 0
mock.module(new URL('./factory/watchdog.ts', import.meta.url).href, { namedExports: {
  sweepFactoryWatchdog: async () => { taskSweeps++; return { scanned: 3, recovered: 1, blocked: 1, deferred: 1, failed: 0 } },
} })
mock.module(new URL('./group-conversations-route.ts', import.meta.url).href, { namedExports: {
  resumePendingGroupTurns: async (deadline: number) => { swept.push(deadline); return { groups: 1 } },
} })

let recoverRuns: typeof import('./run-recovery')['recoverRuns']
before(async () => { ({ recoverRuns } = await import('./run-recovery')) })
beforeEach(() => {
  calls = 0
  fail = false
  reconciled = 0
  judged = 0
  ended = 0
  retried = 0
  orphanReports = 0
  backstops = 0
  taskSweeps = 0
  swept = []
  expireReviews.mock.resetCalls()
  recoverReplies.mock.resetCalls()
})

test('recoverRuns orchestrates all sub-sweeps, returns bounded counts, and defers group turns within the 220s deadline', async () => {
  const later: (() => Promise<unknown>)[] = []
  const counts = await recoverRuns(work => { later.push(work) })
  // Stale Bot computers are reconciled, ended runs judged (R-52), closed tasks' sandboxes ended and deleted workspaces' unfinished kills retried, in the same pass.
  assert.deepEqual(counts, {
    owners: 3,
    failed: 1,
    sessions: { checked: 2, closed: 1 },
    machines: 2,
    outcomes: 4,
    reviewSessions: { closed: 2, pending: 1 },
    taskMachines: { reconciled: 5, pending: 0 },
    sandboxKills: { killed: 1, pending: 1 },
    tasks: { scanned: 3, recovered: 1, blocked: 1, deferred: 1, failed: 0 },
  })
  assert.equal(calls, 1)
  assert.equal(taskSweeps, 1)
  assert.equal(backstops, 1, 'the session backstop runs once per full recovery sweep')
  assert.equal(recoverReplies.mock.callCount(), 1)
  assert.equal(orphanReports, 1, 'leftover sandboxes are reported once per full recovery sweep')
  assert.equal(reconciled, 1)
  assert.equal(expireReviews.mock.callCount(), 1)
  assert.equal(judged, 1)
  assert.equal(ended, 1)
  assert.equal(retried, 1)
  // Queued group turns are resumed via the caller's post-response hook, within the 220s deadline.
  assert.equal(later.length, 1)
  assert.equal(swept.length, 0)
  await later.pop()!()
  assert.equal(swept.length, 1)
  assert.ok(swept[0] > Date.now() + 200_000 && swept[0] <= Date.now() + 220_000)
})

test('isolated lease sweep failure reports failedSweeps without leaking error text and does not starve other sweeps', async () => {
  const later: (() => Promise<unknown>)[] = []
  fail = true
  const degraded = await recoverRuns(work => { later.push(work) })
  assert.ok('failedSweeps' in degraded)
  assert.deepEqual(degraded.failedSweeps, ['leases'])
  assert.doesNotMatch(JSON.stringify(degraded), /private-database-error/)
  assert.equal(degraded.owners, 0)
  assert.equal(degraded.failed, 0)
  assert.equal(taskSweeps, 1, 'an isolated lease failure does not starve the independent task watchdog')
  assert.equal(recoverReplies.mock.callCount(), 1)
  assert.equal(reconciled, 1, 'machine reconciliation still runs')
  assert.equal(judged, 1, 'outcome judgment still runs')
  assert.equal(later.length, 1)
})

test('lost runs are reclaimed by this sweep only, not by the task-run poll, a device report or a session report', async () => {
  const { readFile } = await import('node:fs/promises')
  for (const file of ['../app/actions/task-runs.ts', '../app/v1/devices/[deviceId]/report/route.ts', './device-session.ts']) {
    assert.doesNotMatch(await readFile(new URL(file, import.meta.url), 'utf8'), /reclaimLostRuns/, file)
  }
})
