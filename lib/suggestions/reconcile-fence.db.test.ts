import assert from 'node:assert/strict'
import test from 'node:test'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { seedUser } from '../../tests/support/workspace-admin-db'
import { seedCoordinator } from '../../tests/support/coordinator-bot'
import { claimReconcilePerson, finishReconcilePerson } from './reconcile-people'
import { reconcileFence, ReconcileNoLongerOwned } from './reconcile-fence'
import { gmailNotification } from './notification'

const target = process.env.E2E_DATABASE_URL
const isolated = Boolean(target && disposableDatabase(process.env, target) && process.env.MIKKA_DATABASE_URL === target && process.env.DATABASE_URL === target)
if (process.env.REQUIRE_DB === '1') assert.ok(isolated, 'matching isolated loopback databases are required')

test('a scorer returning to a replaced lease cannot persist or hand off; only the new owner can commit', { skip: !isolated, timeout: 30_000 }, async t => {
  const [{ db, pool }, { workspacePool }] = await Promise.all([import('@/lib/db'), import('@/lib/workspace-db')])
  t.after(() => Promise.all([pool.end(),workspacePool.end()]).then(() => {}))
  const owner = await seedUser(pool, 'synthetic-stale-scorer')
  await seedCoordinator(owner)
  const now = new Date()
  const first = await claimReconcilePerson(pool, { userId: owner, missing: true }, now, 86_400_000)
  assert.ok(first)
  const oldFence = reconcileFence(owner, first)
  let arrived!: () => void, release!: () => void, pause = true, calls = 0
  const started = new Promise<void>(resolve => { arrived = resolve })
  const resumed = new Promise<void>(resolve => { release = resolve })
  t.mock.module('@/lib/attention/score', { namedExports: { scoreWithAdmission: async () => {
    calls++
    if (pause) { arrived(); await resumed }
    return { level: 'low', handOver: false, decidedBy: 'rule', assessment: {} }
  } } })
  t.mock.module('@/lib/profile/extract', { namedExports: { extractFacts: async () => {} } })
  const { ingestNotifications } = await import('./store')
  const item = gmailNotification(owner, { id: 'synthetic-fence-message', subject: 'Synthetic receipt' })
  assert.ok(item)
  const attempt = ingestNotifications([item], { fence: oldFence })
  let replacement: string | null = null
  try {
    await started
    await pool.query(`UPDATE suggestion_trigger_checks SET "reconcileAfter"=clock_timestamp()-interval '1 second' WHERE "userId"=$1`,[owner])
    replacement = await claimReconcilePerson(pool, { userId: owner, missing: false }, now, 86_400_000)
    assert.ok(replacement)
  } finally { release() }
  await assert.rejects(attempt, ReconcileNoLongerOwned)
  const stored = async () => (await pool.query('SELECT 1 FROM suggestions WHERE "userId"=$1 AND "externalId"=$2', [owner,item.externalId])).rowCount
  assert.equal(await stored(), 0)
  assert.equal(await finishReconcilePerson(pool, owner, first, true, now), false)
  await assert.rejects(db.transaction(tx => oldFence.lock(tx, owner)), ReconcileNoLongerOwned)
  const next = reconcileFence(owner, replacement)
  await assert.rejects(db.transaction(tx => next.lock(tx, 'another-owner')), ReconcileNoLongerOwned)
  await assert.rejects(reconcileFence(owner, replacement, Date.now()-1).check(), ReconcileNoLongerOwned)
  pause = false
  await ingestNotifications([item], { fence: next })
  await ingestNotifications([item], { fence: next })
  assert.equal(await stored(), 1)
  assert.equal(calls, 2, 'the stale request was discarded; redelivery of the stored item did not score again')
  assert.equal(await finishReconcilePerson(pool, owner, replacement, true, now), true)
})
