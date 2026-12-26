import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { isE2eTarget } from '../../tests/helpers/e2e-target.mjs'
import { ownLiveRuntime } from '../../tests/support/live-runtime'
import { seedCoordinator } from '../../tests/support/coordinator-bot'

let databaseUrl: string | undefined
try {
  const target = new URL(process.env.E2E_DATABASE_URL ?? '')
  if (isE2eTarget(target.href) && process.env.MIKKA_DATABASE_URL === target.href
    && process.env.DATABASE_URL === target.href) databaseUrl = target.href
} catch { /* no eligible disposable CI database */ }
if (!databaseUrl && process.env.REQUIRE_DB === '1') throw new Error('REQUIRE_DB=1 requires the matching Actions loopback mikka_e2e database')
const dbTest = databaseUrl ? test : test.skip

const settle = () => new Promise(resolve => setTimeout(resolve, 50))

dbTest('event-driven Coordinator wakes fire once per commit and never on rollback', async t => {
  await ownLiveRuntime(t)
  const [{ createRequestDatabaseScope, db }, { recordCoordinatorEvent }, { userMessageEvent }, { sql }] = await Promise.all([
    import('../db'), import('../coordinator-event-store'), import('../coordinator-events'), import('drizzle-orm'),
  ])
  const { coordinatorWakeTransport } = await import('./wake-after-commit')
  const ownerWakes: string[] = []
  coordinatorWakeTransport.wake = async userId => { ownerWakes.push(userId) }
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-wake-events-${randomUUID()}`
  t.after(async () => {
    delete coordinatorWakeTransport.wake
    t.diagnostic(JSON.stringify({ event: 'coordinator_db_fixture_retained', fixtureOwnerIds: [owner], database: 'mikka_e2e' }))
    await scope.close()
  })
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${owner}, 'Wake fixture', ${`${owner}@example.invalid`}, false, now(), now())`)
    const botId = (await seedCoordinator(owner)).botId

    ownerWakes.length = 0
    await db.transaction(async tx => {
      await recordCoordinatorEvent(tx, userMessageEvent(owner, 'Producer one', { botId }))
      await recordCoordinatorEvent(tx, { userId: owner, botId, kind: 'run_report', dedupeKey: `test-report-${randomUUID()}`, issueId: null, runId: null, payload: { text: 'A report' } })
      await settle()
      assert.deepEqual(ownerWakes, [], 'nothing before COMMIT')
    })
    await settle()
    assert.deepEqual(ownerWakes, [owner])

    ownerWakes.length = 0
    await assert.rejects(db.transaction(async tx => {
      await recordCoordinatorEvent(tx, userMessageEvent(owner, 'Rolled back', { botId }))
      throw new Error('synthetic rollback')
    }), /synthetic rollback/)
    await settle()
    assert.deepEqual(ownerWakes, [])
  })
})
