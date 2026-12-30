import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { measured } from '../../tests/helpers/read-metrics'
import { seedCoordinator } from '../../tests/support/coordinator-bot'
import { seedUser } from '../../tests/support/workspace-admin-db'
import { localClock } from './briefing'

const target = process.env.E2E_DATABASE_URL
const enabled = Boolean(target && disposableDatabase(process.env, target) && process.env.MIKKA_DATABASE_URL === target && process.env.DATABASE_URL === target)
if (process.env.REQUIRE_DB === '1') assert.ok(enabled, 'matching isolated loopback *_e2e databases are required')

test('cron, explicit refresh and app connection deliver each briefing through the committed event', { skip: !enabled, timeout: 60_000 }, async t => {
  const direct: string[] = [], committed: string[] = [], scheduled: Promise<unknown>[] = []
  const wakeReady = new Map<string, () => void>()
  const next = await import('@/lib/server-runtime/server')
  t.mock.module('@/lib/server-runtime/server', { namedExports: { ...next, after: (work: () => Promise<unknown>) => { scheduled.push(work()) } } })
  t.mock.module('../coordinator/wake', { namedExports: { wakeCoordinator: async (userId: string) => { direct.push(userId) } } })
  const provider = await import('../composio')
  const gmailReads: string[] = []
  t.mock.module('../composio', { namedExports: {
    ...provider,
    getComposio: () => ({
      connectedAccounts: { list: async () => ({ items: [{ id: 'fixture-gmail', status: 'ACTIVE', toolkit: { slug: 'gmail' } }] }) },
      triggers: { listTypes: async () => ({ items: [] }), listActive: async () => ({ items: [] }) },
    }),
    runComposioAction: async (owner: string) => {
      gmailReads.push(owner)
      return { accountId: 'fixture-gmail', data: { messages: [] } }
    },
  } })
  let duringSelection: (() => Promise<void>) | undefined
  t.mock.module('../coordinator/decide', { namedExports: { decide: async () => {
    if (!duringSelection) return null
    await duringSelection()
    return new Map(['item0', 'item1', 'item2'].map(name => [name, { name, type: 'predicate', probability: 1 }]))
  } } })
  let visitor: string | undefined
  t.mock.module('../api-auth', { namedExports: { getApiSession: async () => visitor ? { user: { id: visitor } } : null } })
  const [{ db, pool }, { workspacePool }, { coordinatorWakeTransport }, { bootstrapSuggestions }, cron, suggestions] = await Promise.all([
    import('../db'), import('../workspace-db'), import('../coordinator/wake-after-commit'), import('./sources'),
    import('../../app/api/cron/briefings/route'), import('../../app/api/suggestions/route'),
  ])
  const people: string[] = []
  // Exercise both daily paths well inside the same local day at any CI hour.
  const timeZone = ['UTC', 'Asia/Tokyo', 'America/Los_Angeles'].find(zone => {
    const { hour } = localClock(zone, new Date())
    return hour >= 9 && hour < 21
  })
  assert.ok(timeZone)
  const secret = process.env.CRON_SECRET
  process.env.CRON_SECRET = 'local-briefing-route-fixture'
  t.after(async () => {
    if (secret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = secret
    delete coordinatorWakeTransport.wake
    for (const table of ['coordinator_events', 'briefings', 'suggestions', 'user_time_zones', 'suggestion_trigger_checks']) await pool.query(`DELETE FROM ${table} WHERE "userId"=ANY($1::text[])`, [people])
    await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [people])
    await (await import('../builtin-gateway/runtime')).builtinGateway()?.stop()
    await Promise.all([pool.end(), workspacePool.end()])
  })
  coordinatorWakeTransport.wake = async userId => {
    const row = await pool.query('SELECT id FROM coordinator_events WHERE "userId"=$1 AND kind=$2', [userId, 'daily_briefing'])
    assert.equal(row.rowCount, 1, 'the event is committed before dispatch')
    committed.push(userId)
    wakeReady.get(userId)?.()
  }
  async function person(withSuggestion = true) {
    const owner = await seedUser(pool, 'briefing-delivery')
    people.push(owner)
    await seedCoordinator(owner)
    if (withSuggestion) {
      await pool.query('INSERT INTO suggestions(id,"userId",source,"externalId",action,title,shown,"decidedBy","occurredAt") VALUES($1,$2,$3,$4,$5,$6,true,$7,now())',
        [randomUUID(), owner, 'github', randomUUID(), 'review', 'Review fixture', 'rule'])
    }
    return owner
  }
  const daily = await person(), empty = await person(false), lazy = await person(), first = await person()
  const waits = [daily, lazy, first].map(owner => new Promise<void>(resolve => { wakeReady.set(owner, resolve) }))
  const { recordTimeZone, writeDueBriefings } = await import('./store')
  await recordTimeZone(daily, timeZone)
  const cronRequest = new Request('http://localhost/api/cron/briefings', { headers: { authorization: 'Bearer local-briefing-route-fixture' } })
  const reject = `reject_briefing_${randomUUID().replaceAll('-', '')}`
  await pool.query(`ALTER TABLE coordinator_events ADD CONSTRAINT ${reject} CHECK ("userId" <> '${daily}' OR kind <> 'daily_briefing') NOT VALID`)
  try {
    const failed = await (await cron.GET(cronRequest)).json()
    assert.equal(failed.failed, 1)
    assert.equal((await pool.query('SELECT 1 FROM briefings WHERE "userId"=$1', [daily])).rowCount, 0, 'a failed handoff leaves the day eligible for retry')
  } finally {
    await pool.query(`ALTER TABLE coordinator_events DROP CONSTRAINT ${reject}`)
  }
  const dismissed = randomUUID(), snoozed = randomUUID()
  for (const id of [dismissed, snoozed]) {
    await pool.query(`INSERT INTO suggestions(id,"userId",source,"externalId",action,title,shown,"decidedBy","occurredAt")
      VALUES($1,$2,'github',$3,'review','Withheld',true,'rule',now())`, [id, daily, id])
  }
  duringSelection = async () => {
    await pool.query('UPDATE suggestions SET "dismissedAt"=now() WHERE id=$1', [dismissed])
    await pool.query(`INSERT INTO inbox_snoozes("workspaceId","userId","itemType","itemId","snoozedUntil")
      SELECT id,$1,'suggestion',$2,now()+interval '1 day' FROM mikka_workspaces WHERE "userId"=$1 AND kind='personal'`, [daily, snoozed])
    await pool.query(`UPDATE suggestions SET "actionTitle"='Review updated change' WHERE "userId"=$1 AND title='Review fixture'`, [daily])
  }
  await recordTimeZone(empty, timeZone)
  const result = await (await cron.GET(cronRequest)).json()
  duringSelection = undefined
  assert.equal(result.written, 1)
  assert.equal(result.pushed, 1)
  assert.equal(result.empty, 1)
  const { rows: [{ payload }] } = await pool.query(`SELECT payload FROM coordinator_events WHERE "userId"=$1 AND kind='daily_briefing'`, [daily])
  assert.equal(payload.total, 3)
  assert.deepEqual(payload.items.map((item: { title: string }) => item.title), ['Review updated change'])
  assert.equal((await (await cron.GET(cronRequest)).json()).pushed, 0)
  visitor = lazy
  const list = new Request('http://localhost/api/suggestions?tz=' + encodeURIComponent(timeZone))
  assert.equal((await suggestions.GET(list)).status, 200)
  assert.equal((await suggestions.GET(list)).status, 200)
  assert.equal((await pool.query('SELECT 1 FROM briefings WHERE "userId"=$1', [lazy])).rowCount, 0)
  const refresh = () => suggestions.POST(new Request(list.url, { method: 'POST', headers: { origin: new URL(list.url).origin } }))
  assert.deepEqual((await Promise.all([refresh(), refresh()])).map(response => response.status), [204, 204])
  assert.equal((await refresh()).status, 204)
  const { userPreferences } = await import('../db/schema')
  await db.insert(userPreferences).values({ userId: first, suggestionSources: { gmail: false } })
  await bootstrapSuggestions(first, timeZone)
  await bootstrapSuggestions(first, timeZone)
  await bootstrapSuggestions(empty, timeZone)
  assert.deepEqual(gmailReads, [empty], 'only the connected owner without a Gmail opt-out may fetch mail')
  await Promise.all(waits)
  await Promise.all(scheduled)
  assert.deepEqual(committed.sort(), [daily, lazy, first].sort())
  assert.deepEqual(direct, [], 'callers do not re-dispatch a queued or deduplicated briefing')

  await t.test('one recipient read respects each local day, cutoff, opt-outs and the cron budget', async () => {
    await pool.query('DELETE FROM user_time_zones WHERE "userId"=ANY($1::text[])', [people])
    const now = new Date('2026-11-01T02:00:00Z')
    const inZone = async (zone: string) => {
      const id = await seedUser(pool, 'briefing-zone')
      people.push(id)
      await recordTimeZone(id, zone)
      return id
    }
    const early = await inZone('Asia/Kathmandu') // 07:45
    assert.equal((await measured(() => writeDueBriefings({ now }))).statements, 1, 'no recipient read before 08:00')
    const east = await inZone('Asia/Tokyo'), west = await inZone('America/New_York')
    const before = await inZone('Asia/Tokyo'), at = await inZone('America/New_York')
    const off = await inZone('Asia/Shanghai'), noMemory = await inZone('Asia/Shanghai')
    await db.insert(userPreferences).values([{ userId: off, dailySuggestions: false }, { userId: noMemory, memoryEnabled: false }])
    await pool.query(`INSERT INTO briefings("userId","localDate",kind,"timeZone",highlights,counts,total,"createdAt") VALUES
      ($1,'2026-11-01','first','Asia/Tokyo','[]','{}',0,'2026-10-31T22:59:59.999Z'),
      ($2,'2026-10-31','first','America/New_York','[]','{}',0,'2026-10-31T12:00:00Z')`, [before, at])
    assert.deepEqual(await writeDueBriefings({ now, limit: 1, deadline: 0 }),
      { zones: 4, due: 1, written: 0, empty: 0, skipped: 0, failed: 0, deferred: 2, pushed: 0 })
    assert.equal((await writeDueBriefings({ now, limit: 1 })).empty, 1)
    assert.equal((await writeDueBriefings({ now })).empty, 2)
    const { rows } = await pool.query(`SELECT "userId", "localDate", "timeZone", kind FROM briefings WHERE "userId"=ANY($1::text[])`,
      [[early, east, west, before, at, off, noMemory]])
    assert.equal(rows.length, 4)
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.userId, [row.localDate, row.timeZone, row.kind]])), {
      [east]: ['2026-11-01', 'Asia/Tokyo', 'daily'], [west]: ['2026-10-31', 'America/New_York', 'daily'],
      [before]: ['2026-11-01', 'Asia/Tokyo', 'daily'], [at]: ['2026-10-31', 'America/New_York', 'first'],
    })
    const repeat = await measured(() => writeDueBriefings({ now }))
    assert.equal(repeat.value.due, 0)
    assert.equal(repeat.statements, 2, 'one zone read and one recipient read across all due zones')
  })
})
