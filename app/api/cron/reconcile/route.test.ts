import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'

// The single safety-net sweep (#1371): it runs only the jobs the one check says have work due.
const secret = 'isolated-reconcile-cron-fixture'
const idle = { wakes: false, schedules: false, recovery: false, deletions: false, artifactRetirements: false, audit: false, pushReceipts: false, workspaceEphemera: false, writeReceipts: false, billingEntitlements: false, pullMerges: false }
let due = idle
const ran: string[] = []
let wakesThrow = false
const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports })
stub('../../../../lib/db/index.ts', { pool: {} })
stub('../../../../lib/factory/runtime.ts', { factoryLifecycleEnabled: () => true })
stub('../../../../lib/reconcile-due.ts', { reconcileDue: async () => { ran.push('check'); return due } })
let wakeBatch: unknown = 'unset'
let recoveryFailedSweeps: string[] = []
stub('../../../../lib/coordinator/wake.ts', { retryCoordinatorWakes: async () => {
  ran.push('wakes'); wakeBatch = (await import('../../../../lib/abuse/context.ts')).decisionBatchCache.getStore()
  if (wakesThrow) throw new Error('private database text'); return { due: 1 }
} })
stub('../../../../lib/schedules/runtime.ts', { sweepSchedules: async () => { ran.push('schedules'); return { executed: 1 } } })
stub('../../../../lib/run-recovery.ts', { recoverRuns: async (groupTurns: (work: () => Promise<unknown>) => unknown) => { ran.push('recovery'); groupTurns(async () => {}); return { owners: 1, ...(recoveryFailedSweeps.length ? { failedSweeps: recoveryFailedSweeps } : {}) } } })
stub('../../../../lib/account/deletion-jobs.ts', { sweepAccountDeletions: async () => { ran.push('deletions'); return { scanned: 1, completed: 1, pending: 0 } } })
stub('../../../../lib/artifacts/retirement.ts', { sweepArtifactRetirements: async () => { ran.push('artifactRetirements'); return { scanned: 1, removed: 1 } } })
stub('../../../../lib/chat-attachments/store.ts', { cleanupChatFiles: async () => { ran.push('files'); return { retired: 0 } } })
stub('../../../../lib/workspace-db.ts', { workspacePool: {} })
stub('../../../../lib/audit/delivery.ts', { deliverWorkspaceAudits: async () => { ran.push('delivery'); return { delivered: 1, failed: 0 } } })
stub('../../../../lib/audit/retention.ts', { sweepAuditRetention: async () => { ran.push('retention'); return { scanned: 1, deleted: 0, pending: 0 } } })
stub('../../../../lib/mobile-push-delivery.ts', { recoverPhonePushReceipts: async () => { ran.push('pushReceipts'); return { scanned: 1, pending: 0, failed: 0 } } })
stub('../../../../lib/coding-workspace/retention.ts', { cleanupWorkspaceEphemera: async () => { ran.push('workspaceEphemera'); return { requests: 1, mentions: 1 } } })
stub('../../../../lib/billing/entitlement-outbox.ts', { drainBillingEntitlements: async () => { ran.push('billingEntitlements') } })
stub('../../../../lib/thread-pull-recovery.ts', { recoverThreadPullMerges: async () => { ran.push('pullMerges') } })
stub('../../../../lib/operations/write-receipt-sweep.ts', { sweepWriteReceipts: async () => { ran.push('writeReceipts'); return { retired: 1, readBack: 0, outcomes: {} } } })
stub('../../../../lib/due-timer.ts', { armDueTimer: async (kind: string) => { ran.push(`arm:${kind}`) }, replaceStaleDueTimers: async () => {} })
mock.module('@/lib/server-runtime/server', { namedExports: { after: () => {} } })
let GET: typeof import('./route')['GET']
before(async () => { ({ GET } = await import('./route')) })
beforeEach(() => { process.env.CRON_SECRET = secret; due = idle; ran.length = 0; wakesThrow = false; recoveryFailedSweeps = [] })
const call = (token: string | null = secret) => GET(new Request('http://127.0.0.1/mikka/api/cron/reconcile', { headers: token ? { authorization: `Bearer ${token}` } : {} }))

test('only the cron bearer can run it', async () => {
  assert.equal((await call(null)).status, 401)
  assert.equal((await call('incorrect')).status, 401)
  assert.deepEqual(ran, [])
})

test('an idle check runs nothing else and arms no timer', async () => {
  assert.equal((await call()).status, 200)
  assert.deepEqual(ran, ['check'])
})

test('artifact retirement runs without account, billing, or timer work', async () => {
  due = { ...idle, artifactRetirements: true }
  const response = await call()
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).artifactCleanup, { scanned: 1, removed: 1 })
  assert.deepEqual(ran, ['check', 'artifactRetirements'])
})

test('each job with lost work runs, and its due timer is re-armed', async () => {
  due = { ...idle, wakes: true, recovery: true }
  assert.equal((await call()).status, 200)
  assert.deepEqual(ran, ['check', 'wakes', 'recovery', 'arm:run-recovery'])
  ran.length = 0
  due = { ...idle, schedules: true }
  await call()
  assert.deepEqual(ran, ['check', 'schedules', 'arm:schedules'])
  ran.length = 0
  due = { ...idle, deletions: true }
  await call()
  assert.deepEqual(ran, ['check', 'deletions', 'files', 'arm:account-deletions'])
  ran.length = 0
  due = { ...idle, audit: true }
  await call()
  assert.deepEqual(ran, ['check', 'delivery', 'retention', 'arm:audit-retention'])
  ran.length = 0
  due = { ...idle, pushReceipts: true }
  await call()
  assert.deepEqual(ran, ['check', 'pushReceipts'])
  ran.length = 0
  due = { ...idle, workspaceEphemera: true }
  await call()
  assert.deepEqual(ran, ['check', 'workspaceEphemera'])
  ran.length = 0
  due = { ...idle, writeReceipts: true }
  await call()
  assert.deepEqual(ran, ['check', 'writeReceipts'])
  ran.length = 0
  due = { ...idle, billingEntitlements: true }
  await call()
  assert.deepEqual(ran, ['check', 'billingEntitlements', 'arm:billing-entitlements'])
  ran.length = 0
  due = { ...idle, pullMerges: true }
  await call()
  assert.deepEqual(ran, ['check', 'pullMerges'])
})

test('due wakes share one decision batch, so their admission and payer reads are not repeated per event', async () => {
  due = { ...idle, wakes: true }
  assert.equal((await call()).status, 200)
  assert.ok(wakeBatch instanceof Map, 'retryCoordinatorWakes runs inside decisionBatchCache')
})

test('a failure answers a bounded error without its text', async () => {
  due = { ...idle, wakes: true }
  wakesThrow = true
  const response = await call()
  assert.equal(response.status, 502)
  assert.doesNotMatch(await response.text(), /private/)
})

test('a degraded recovery pass fails its domain but independent due domains still run', async () => {
  due = { ...idle, recovery: true, writeReceipts: true }
  recoveryFailedSweeps = ['leases']
  const response = await call()
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.error, 'reconcileDegraded')
  assert.equal(body.domainOutcomes.recovery, 'failed')
  assert.equal(body.domainOutcomes.writeReceipts, 'completed')
  assert.deepEqual(ran, ['check', 'recovery', 'arm:run-recovery', 'writeReceipts'])
})


test('one due domain failure degrades the pass but independent due domains still run', async () => {
  due = { ...idle, wakes: true, schedules: true, recovery: true }
  wakesThrow = true
  const response = await call()
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.error, 'reconcileDegraded')
  assert.equal(body.domainOutcomes.wakes, 'failed')
  assert.equal(body.domainOutcomes.schedules, 'completed')
  assert.equal(body.domainOutcomes.recovery, 'completed')
  assert.doesNotMatch(JSON.stringify(body), /private/)
  assert.deepEqual(ran, ['check', 'wakes', 'schedules', 'arm:schedules', 'recovery', 'arm:run-recovery'])
})
