import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, mock, test } from 'node:test'
import { seedCoordinator } from './support/coordinator-bot'
import { disposableDatabase } from './helpers/e2e-target.mjs'

// Settings backend actions (docs/settings-backend/prefs.md) against a real,
// disposable Postgres. The session is stubbed. Runs against a
// loopback *_e2e database whose URL is also MIKKA_DATABASE_URL and DATABASE_URL.
// Skipped otherwise; REQUIRE_DB=1 makes that fail.
const target = process.env.E2E_DATABASE_URL
const databaseUrl = disposableDatabase() && process.env.MIKKA_DATABASE_URL === target && process.env.DATABASE_URL === target ? target : undefined
if (!databaseUrl && process.env.REQUIRE_DB === '1') throw new Error('REQUIRE_DB=1 requires a matching loopback e2e database')
const dbTest = databaseUrl ? test : test.skip

let sessionUser: { id: string; name: string; email: string } | null = null
const people = { alex: `test-prefs-alex-${randomUUID()}`, dana: `test-prefs-dana-${randomUUID()}` }
const as = (id: string | null) => { sessionUser = id ? { id, name: id, email: `${id}@example.com` } : null }

type Modules = Awaited<ReturnType<typeof load>>
let m: Modules
async function load() {
  const [preferences, memory, db, schema, drizzle, suggestionsStore, timeZone, personal] = await Promise.all([
    import('@/app/actions/preferences'), import('@/app/actions/memory'), import('@/lib/db'), import('@/lib/db/schema'), import('drizzle-orm'),
    import('@/lib/suggestions/store'), import('@/lib/suggestions/time-zone'), import('@/lib/coordinator/personal-instructions'),
  ])
  return { preferences, memory, db: db.db, pool: db.pool, schema, drizzle, suggestionsStore, timeZone, personal }
}

before(async () => {
  if (!databaseUrl) return
  mock.module('@/lib/server-runtime/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) } })
  mock.module('@/lib/intl/i18n-server', { namedExports: { getLocale: async () => 'en', getTranslations: async () => Object.assign((key: string) => key, { has: () => true }) } })
  mock.module('@/lib/auth', { namedExports: {
    auth: { api: { getSession: async () => sessionUser ? { user: sessionUser, session: { id: 'preferences-fixture-session' } } : null } },
    authBaseURL: 'https://memory-rpc.example.invalid', googleEnabled: false, githubSignInEnabled: async () => false,
  } })
  mock.module('@/lib/session', { namedExports: { getSession: async () => sessionUser ? { user: sessionUser, session: { id: 'preferences-fixture-session' } } : null } })
  mock.module('@/lib/api-auth', { namedExports: {
    auth: { api: { getSession: async () => sessionUser ? { user: sessionUser, session: { id: 'preferences-fixture-session' } } : null } },
    getApiSession: async () => sessionUser ? { user: sessionUser, session: { id: 'preferences-fixture-session' } } : null,
    apiWorkspaceAllowed: (session: { tokenWorkspaceId?: string }, workspaceId: string) =>
      !session.tokenWorkspaceId || session.tokenWorkspaceId === workspaceId,
  } })
  m = await load()
  const { db, drizzle: { sql } } = m
  for (const id of Object.values(people)) await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${id}, ${id}, ${`${id}@example.com`}, false, now(), now())`)
})

after(async () => {
  if (!databaseUrl) return
  const { db, schema, drizzle: { inArray } } = m
  const ids = Object.values(people)
  await db.delete(schema.userFacts).where(inArray(schema.userFacts.userId, ids))
  await db.delete(schema.attentionMatters).where(inArray(schema.attentionMatters.userId, ids))
  await db.delete(schema.attentionSettings).where(inArray(schema.attentionSettings.userId, ids))
  await db.delete(schema.userTimeZones).where(inArray(schema.userTimeZones.userId, ids))
  await db.delete(schema.briefings).where(inArray(schema.briefings.userId, ids))
  await db.delete(schema.users).where(inArray(schema.users.id, ids))
  await (await import('@/lib/builtin-gateway/runtime')).builtinGateway()?.stop()
  await (await import('@/lib/workspace-db')).workspacePool.end()
  await m.pool.end()
})

dbTest('every action needs a session', async () => {
  as(null)
  const { preferences, memory } = m
  assert.deepEqual(await preferences.updatePreferences({ sendKey: 'modEnter' }), { error: 'authRequired', params: undefined })
  for (const result of [
    await preferences.getTimeZoneSetting(), await preferences.setTimeZone('UTC'),
    await preferences.reportTimeZone('UTC'), await memory.clearMemory(),
  ]) assert.equal(result.error, 'authRequired')
  await assert.rejects(preferences.getPreferences(), { code: 'authRequired' })
  await assert.rejects(memory.getMemory(), { code: 'authRequired' })
})


dbTest('preferences read both optional owner rows in one statement without losing defaults or isolation', async t => {
  const { readPreferences, DEFAULT_PREFERENCES } = await import('@/lib/preferences')
  const { withDatabaseClient } = await import('@/lib/db')
  const { db, pool, schema } = m
  const owner = 'test-preference-read-' + randomUUID(), peer = 'test-preference-peer-' + randomUUID()
  const client = await pool.connect()
  const counts: number[] = []
  const read = async (id: string) => {
    const observed = mock.method(client, 'query')
    try {
      const value = await readPreferences(id)
      counts.push(observed.mock.callCount())
      return value
    } finally { observed.mock.restore() }
  }
  const stored = {
    archiveIdleAfterDays: 30,
    pushDecide: false, pushReview: false, pushFinished: false, pushBriefing: false, organizationInvitationEmails: false,
    pushWhen: schema.PUSH_WHEN.find(value => value !== 'always')!,
    memoryEnabled: false, sendKey: 'modEnter' as const, personalInstructions: 'Synthetic owner preference',
    dailySuggestions: true,
  }
  const shown = { ...stored, dailySuggestions: false, proactive: true }
  try {
    await withDatabaseClient(client, async () => {
      await client.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now()),($3,$3,$4,true,now(),now())',
        [owner, owner + '@example.invalid', peer, peer + '@example.invalid'])
      await db.insert(schema.userPreferences).values({ userId: peer, ...stored, personalInstructions: 'Synthetic peer preference' })
      await db.insert(schema.attentionSettings).values({ userId: peer, enabled: false })
      assert.deepEqual(await read(owner), DEFAULT_PREFERENCES, 'neither owner row must not borrow the peer rows')
      await db.insert(schema.attentionSettings).values({ userId: owner, enabled: false })
      assert.deepEqual(await read(owner), { ...DEFAULT_PREFERENCES, proactive: false }, 'attention-only preserves the disabled switch')
      await db.delete(schema.attentionSettings).where(m.drizzle.eq(schema.attentionSettings.userId, owner))
      await db.insert(schema.userPreferences).values({ userId: owner, ...stored, suggestionSources: { synthetic: false } })
      assert.deepEqual(await read(owner), shown, 'preferences-only preserves every flag and the attention default')
      await db.insert(schema.attentionSettings).values({ userId: owner, enabled: false })
      assert.deepEqual(await read(owner), { ...shown, proactive: false }, 'both rows preserve independent switches')
      await db.update(schema.attentionSettings).set({ enabled: true }).where(m.drizzle.eq(schema.attentionSettings.userId, owner))
      await db.update(schema.userPreferences).set({ memoryEnabled: true }).where(m.drizzle.eq(schema.userPreferences.userId, owner))
      assert.deepEqual(await read(owner), { ...shown, memoryEnabled: true, dailySuggestions: true }, 'the next read sees both writes without a cache')
      assert.deepEqual(await read(peer), { ...shown, personalInstructions: 'Synthetic peer preference', proactive: false }, 'another owner stays isolated')
      assert.deepEqual(await read("missing' OR '1'='1"), DEFAULT_PREFERENCES, 'the owner remains a bound text parameter')
      t.diagnostic(JSON.stringify({ kind: 'preferences_statement_count', readCases: counts.length, queryCounts: counts }))
      assert.deepEqual(counts, Array.from({ length: counts.length }, () => 1), 'each complete authorized owner snapshot uses one database statement')
      const failure = new Error('synthetic_preferences_query_failure')
      const rejected = mock.method(client, 'query', async () => { throw failure })
      try {
        await assert.rejects(readPreferences(owner), error => error === failure || (error as { cause?: unknown }).cause === failure)
        assert.equal(rejected.mock.callCount(), 1, 'database errors are not retried or converted to defaults')
      } finally { rejected.mock.restore() }
    })
  } finally {
    try {
      await client.query('DELETE FROM attention_settings WHERE "userId"=ANY($1::text[])', [[owner, peer]])
      await client.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[owner, peer]])
    } finally { client.release() }
  }
})

dbTest('a rejected preference save restores the proactive switch, waiting matter and quiet history', async () => {
  const { db, schema, drizzle: { eq, sql } } = m
  const { readPreferences, savePreferences } = await import('@/lib/preferences')
  const owner = people.dana
  const matterId = randomUUID()
  const constraint = sql.identifier('test_pref_' + randomUUID().replaceAll('-', ''))
  await db.insert(schema.attentionMatters).values({
    id: matterId, userId: owner, matterKey: matterId, source: 'gmail', title: 'Waiting', level: 'high', assessment: {}, evidence: {}, state: 'waiting',
  })
  const readState = async () => {
    const { proactive, personalInstructions } = await readPreferences(owner)
    const [matter] = await db.select({ state: schema.attentionMatters.state }).from(schema.attentionMatters).where(eq(schema.attentionMatters.id, matterId))
    const logs = await db.select({ action: schema.attentionLog.action }).from(schema.attentionLog).where(eq(schema.attentionLog.matterId, matterId))
    return { proactive, personalInstructions, state: matter.state, log: logs.map(entry => entry.action) }
  }
  const initial = await readState()
  assert.deepEqual(initial, { proactive: true, personalInstructions: '', state: 'waiting', log: [] })
  const patch = { proactive: false, personalInstructions: 'Reject this test preference' }
  await db.execute(sql`ALTER TABLE user_preferences ADD CONSTRAINT ${constraint} CHECK ("personalInstructions" <> 'Reject this test preference') NOT VALID`)
  try {
    await assert.rejects(savePreferences(owner, patch), (error: { cause?: { code?: string } }) => error.cause?.code === '23514')
    assert.deepEqual(await readState(), initial, 'a failed save must leave all three tables unchanged')
  } finally {
    await db.execute(sql`ALTER TABLE user_preferences DROP CONSTRAINT ${constraint}`)
  }
  await savePreferences(owner, patch)
  await savePreferences(owner, patch)
  assert.deepEqual(await readState(), { proactive: false, personalInstructions: patch.personalInstructions, state: 'quiet', log: ['quiet'] })
  assert.equal((await readPreferences(people.alex)).proactive, true)
  await savePreferences(owner, { proactive: true, personalInstructions: '' })
})

dbTest('independent preference patches submitted together both survive', async () => {
  const { readPreferences, savePreferences } = await import('@/lib/preferences')
  const owner = people.dana
  await savePreferences(owner, { pushReview: true, pushBriefing: true })
  const { withDatabaseClient } = await import('@/lib/db')
  const [gate, first, second] = await Promise.all([m.pool.connect(), m.pool.connect(), m.pool.connect()])
  try {
    // Hold the eventual upsert so both requests are in flight before either can commit.
    const pids = await Promise.all([first, second].map(async client => (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number))
    await gate.query('BEGIN')
    await gate.query('SELECT 1 FROM user_preferences WHERE "userId" = $1 FOR UPDATE', [owner])
    const writes = Promise.allSettled([
      withDatabaseClient(first, () => savePreferences(owner, { pushReview: false })),
      withDatabaseClient(second, () => savePreferences(owner, { pushBriefing: false })),
    ])
    try {
      const deadline = Date.now() + 10000
      while (true) {
        const { rows } = await gate.query('SELECT DISTINCT pid FROM pg_locks WHERE pid = ANY ($1::int[]) AND NOT granted', [pids])
        if (rows.length === 2) break
        assert.ok(Date.now() < deadline, 'both writers acquired a connection and waited for a lock')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    } finally {
      await gate.query('ROLLBACK')
      await writes
    }
    for (const write of await writes) if (write.status === 'rejected') throw write.reason
  } finally {
    gate.release()
    first.release()
    second.release()
  }
  const saved = await readPreferences(owner)
  assert.deepEqual([saved.pushReview, saved.pushBriefing], [false, false])
})

dbTest('preferences: send key, personal instructions and daily suggestions save with their rules', async () => {
  as(people.alex)
  const { preferences } = m
  const defaults = await preferences.getPreferences()
  assert.equal(defaults.sendKey, 'enter')
  assert.equal(defaults.personalInstructions, '')
  assert.equal(defaults.dailySuggestions, true)
  const saved = await preferences.updatePreferences({ sendKey: 'modEnter', personalInstructions: '  回答用中文  ' })
  assert.equal(saved.error, undefined)
  assert.equal(!saved.error && saved.sendKey, 'modEnter')
  assert.equal(!saved.error && saved.personalInstructions, '回答用中文')
  assert.equal((await preferences.updatePreferences({ personalInstructions: '字'.repeat(2001) })).error, 'personalInstructionsTooLong')
  assert.equal((await preferences.updatePreferences({ sendKey: 'tab' })).error, 'validationGeneric')
  assert.equal((await preferences.getPreferences()).personalInstructions, '回答用中文', 'a refused patch changes nothing')

  // 每日建议 needs 记忆.
  for (const days of [3, 7, 14, 30, 90, 0]) {
    const written = await preferences.updatePreferences({ archiveIdleAfterDays: days })
    assert.equal(written.error, undefined)
    if (!written.error) assert.equal(written.archiveIdleAfterDays, days)
  }
  assert.equal((await preferences.updatePreferences({ archiveIdleAfterDays: 1 })).error, 'validationGeneric')
  assert.equal((await preferences.getPreferences()).archiveIdleAfterDays, 0)
  const memoryOff = await preferences.updatePreferences({ memoryEnabled: false })
  assert.equal(!memoryOff.error && memoryOff.dailySuggestions, false, 'turning 记忆 off turns 每日建议 off')
  assert.equal((await preferences.updatePreferences({ dailySuggestions: true })).error, 'dailySuggestionsNeedMemory')
  assert.equal((await preferences.updatePreferences({ dailySuggestions: true, memoryEnabled: false })).error, 'dailySuggestionsNeedMemory')
  assert.equal((await preferences.getPreferences()).dailySuggestions, false)
  const memoryOn = await preferences.updatePreferences({ memoryEnabled: true })
  assert.equal(!memoryOn.error && memoryOn.dailySuggestions, false, 'turning 记忆 back on leaves 每日建议 for the person to turn on')
  const both = await preferences.updatePreferences({ memoryEnabled: true, dailySuggestions: true })
  assert.equal(!both.error && both.dailySuggestions, true)
  assert.equal((await preferences.getPreferences()).sendKey, 'modEnter', 'other settings are kept')
})

dbTest('personal instructions reach the next prompt for the Coordinator and Bots, and leave it when cleared', async () => {
  as(people.alex)
  const { preferences, personal } = m
  await preferences.updatePreferences({ personalInstructions: 'Always answer in haiku.' })
  const prompt = await personal.withPersonalInstructions(people.alex, 'BASE RULES')
  assert.ok(prompt.startsWith('BASE RULES\n\n## The person\'s own instructions'))
  assert.match(prompt, /<personal_instructions>\nAlways answer in haiku\.\n<\/personal_instructions>/)
  assert.equal(await personal.withPersonalInstructions(people.dana, 'BASE RULES'), 'BASE RULES', 'another person\'s instructions stay theirs')
  await preferences.updatePreferences({ personalInstructions: '' })
  assert.equal(await personal.withPersonalInstructions(people.alex, 'BASE RULES'), 'BASE RULES')
})

dbTest('the first and later Bot carry the person\'s saved instructions after their own rules and drop them once cleared', async () => {
  as(people.alex)
  const { preferences } = m
  const { composeEveInstructions } = await import('@/lib/coordinator/product-instructions')
  const { createOwnedBot } = await import('@/lib/bot-create')
  const { botId, workspaceId } = await seedCoordinator(people.alex)
  const later = await createOwnedBot({ ownerId: people.alex, workspaceId }, { name: 'Harbor', shape: 'clover' })
  const namedBots = [[botId, 'Coordinator'], [later.id, later.name]] as const
  await preferences.updatePreferences({ personalInstructions: 'Sign every reply with 🐧.' })
  for (const [bot, name] of namedBots) {
    const instructions = await composeEveInstructions(people.alex, bot)
    const rules = instructions.indexOf(`You are ${name}, one of the person's bots in Mikka`)
    assert.notEqual(rules, -1, 'every Bot runs under its own name')
    assert.match(instructions, /<personal_instructions>\nSign every reply with 🐧\.\n<\/personal_instructions>/)
    assert.ok(instructions.indexOf('<personal_instructions>') > rules)
  }
  await preferences.updatePreferences({ personalInstructions: '' })
  for (const [bot] of namedBots) assert.doesNotMatch(await composeEveInstructions(people.alex, bot), /personal_instructions|Sign every reply/)
})

dbTest('time zone: a picked zone survives browser and IP reports until 自动', async () => {
  as(people.alex)
  const { preferences, suggestionsStore: { recordTimeZone }, timeZone: { manualTimeZone } } = m
  assert.deepEqual(await preferences.getTimeZoneSetting(), { timeZone: null, source: 'auto', detected: null })
  assert.equal((await preferences.reportTimeZone('Mars/Base')).error, 'timeZoneInvalid')
  assert.deepEqual(await preferences.reportTimeZone('Asia/Shanghai'), { timeZone: 'Asia/Shanghai', source: 'auto', detected: 'Asia/Shanghai' })
  assert.deepEqual(await preferences.getTimeZoneSetting(), { timeZone: 'Asia/Shanghai', source: 'auto', detected: 'Asia/Shanghai' })
  for (const bad of ['Mars/Base', 'asia/shanghai', '', 42, null]) assert.equal((await preferences.setTimeZone(bad)).error, 'timeZoneInvalid', String(bad))
  assert.deepEqual(await preferences.setTimeZone('America/New_York'), { timeZone: 'America/New_York', source: 'manual', detected: 'Asia/Shanghai' })
  assert.deepEqual(await preferences.reportTimeZone('Europe/Paris'), { timeZone: 'America/New_York', source: 'manual', detected: 'Europe/Paris' })
  await recordTimeZone(people.alex, 'Asia/Tokyo', { replace: false })
  assert.deepEqual(await preferences.getTimeZoneSetting(), { timeZone: 'America/New_York', source: 'manual', detected: 'Europe/Paris' })
  assert.equal(await manualTimeZone(people.alex), 'America/New_York')
  assert.deepEqual(await preferences.setTimeZone('auto'), { timeZone: 'Europe/Paris', source: 'auto', detected: 'Europe/Paris' })
  assert.equal(await manualTimeZone(people.alex), null)
  await recordTimeZone(people.alex, 'Asia/Shanghai')
  assert.deepEqual(await preferences.getTimeZoneSetting(), { timeZone: 'Asia/Shanghai', source: 'auto', detected: 'Asia/Shanghai' }, 'under 自动 the browser decides again')

  as(people.dana)
  assert.deepEqual(await preferences.setTimeZone('UTC'), { timeZone: 'UTC', source: 'manual', detected: null })
  await recordTimeZone(people.dana, 'Asia/Tokyo', { replace: false })
  assert.deepEqual(await preferences.getTimeZoneSetting(), { timeZone: 'UTC', source: 'manual', detected: 'Asia/Tokyo' }, 'an IP guess fills the missing detected zone only')
  await m.db.delete(m.schema.userTimeZones).where(m.drizzle.eq(m.schema.userTimeZones.userId, people.dana))
  await preferences.setTimeZone('Europe/Berlin')
  assert.deepEqual(await preferences.setTimeZone('auto'), { timeZone: null, source: 'auto', detected: null }, '自动 with nothing detected yet forgets the zone')
})

dbTest('attention API counts only the signed-in person’s rolling 24-hour spends by budget', async () => {
  const { GET } = await import('@/app/api/coordinator/attention/route')
  const { db, schema } = m
  const request = (query = '') => GET(new Request('https://memory-rpc.example.invalid/api/coordinator/attention' + query))
  const budgets = async () => {
    const response = await request()
    assert.equal(response.status, 200)
    return response.json()
  }
  as(null)
  assert.equal((await request()).status, 401)
  as(people.alex)
  assert.equal((await request('?userId=' + people.dana)).status, 400)
  const fresh = { open: true, remaining: 24 }
  assert.deepEqual((await budgets()).notify, fresh)
  const matterId = randomUUID()
  await db.insert(schema.attentionMatters).values({ id: matterId, userId: people.alex, matterKey: `test:${matterId}`, source: 'gmail', title: 't', level: 'high', assessment: {}, evidence: {}, state: 'notified' })
  const now = Date.now()
  await db.insert(schema.attentionLog).values([
    { id: randomUUID(), userId: people.alex, matterId, action: 'notify', spends: true, createdAt: new Date(now - 60_000) },
    { id: randomUUID(), userId: people.alex, matterId, action: 'notify', spends: true, createdAt: new Date(now - 23 * 3600_000) },
    { id: randomUUID(), userId: people.alex, matterId, action: 'notify', spends: true, createdAt: new Date(now - 25 * 3600_000) },
    { id: randomUUID(), userId: people.alex, matterId, action: 'notify', spends: false, createdAt: new Date(now - 60_000) },
    { id: randomUUID(), userId: people.alex, matterId, action: 'handoff', spends: true, createdAt: new Date(now - 60_000) },
  ])
  const current = await budgets()
  assert.deepEqual(current.notify, { open: true, remaining: 22 })
  assert.deepEqual(current.handoff, { open: true, remaining: 47 })
  as(people.dana)
  assert.deepEqual((await budgets()).notify, fresh)
})

dbTest('删除全部记忆 removes only the person\'s facts and getMemory counts them', async () => {
  const { memory, db, schema } = m
  const fact = (userId: string, subject: string, state: 'active' | 'expired' = 'active') => ({
    id: randomUUID(), userId, kind: 'interest' as const, subject, subjectKey: subject, value: { a: 1 }, evidence: [], confidence: 0.6,
    firstSeenAt: new Date(), lastSeenAt: new Date(), state,
  })
  await db.insert(schema.userFacts).values([fact(people.alex, 'tea'), fact(people.alex, 'coffee'), fact(people.alex, 'old', 'expired'), fact(people.dana, 'tea')])
  as(people.alex)
  const before = await memory.getMemory()
  assert.equal(before.total, 2)
  assert.equal(before.facts.length, 2)
  assert.deepEqual(await memory.clearMemory(), { removed: 2 })
  const cleared = await memory.getMemory()
  assert.equal(cleared.total, 0)
  assert.deepEqual(cleared.facts, [])
  const rows = await db.select().from(schema.userFacts).where(m.drizzle.eq(schema.userFacts.userId, people.alex))
  assert.ok(rows.every(row => row.state === 'deleted' && Object.keys(row.value).length === 0), 'soft-deleted with details cleared, like removeFact')
  assert.deepEqual(await memory.clearMemory(), { removed: 0 })
  as(people.dana)
  assert.equal((await memory.getMemory()).total, 1, 'another person\'s memory is untouched')
})

dbTest('memory browser RPC reaches actual actions for manual facts, scope, review and undo without taking a client owner', async () => {
  const [{ createBrowserRpc }, { desktopActions }, { decode }] = await Promise.all([
    import('@/lib/browser-rpc/handler'), import('@/lib/desktop-rpc/registry'), import('@/lib/desktop-rpc/wire'),
  ])
  const origin = 'https://memory-rpc.example.invalid'
  const handle = createBrowserRpc({
    trustedBaseURL: origin,
    authenticate: async headers => headers.get('cookie') === 'fixture=memory' && sessionUser ? sessionUser : null,
    scope: async (_identity, work) => work(),
    actions: desktopActions,
  })
  const send = (action: string, args: unknown[] = []) => handle(new Request(origin + '/mikka/api/rpc', {
    method: 'POST', headers: { origin, cookie: 'fixture=memory', 'x-mikka-rpc': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, action, args }),
  }))
  const call = async (action: string, args: unknown[] = []) => {
    const response = await send(action, args)
    assert.equal(response.status, 200, action)
    const payload = await response.json()
    assert.equal(payload.ok, true, action)
    return decode(payload.result)
  }
  as(null)
  assert.equal((await send('memory.getMemory')).status, 401)
  as(people.alex)
  const input = { requestId: randomUUID(), kind: 'preference', subject: 'RPC fixture ' + randomUUID() }
  assert.equal((await send('memory.addFact', [{ ...input, userId: people.dana }])).status, 400)
  const id = await call('memory.addFact', [input]) as string
  assert.match(id, /^[a-f0-9-]{36}$/)
  try {
    assert.equal(await call('memory.addFact', [input]), id, 'wire replay keeps the same idempotent insert')
    let view = await call('memory.getMemory') as Awaited<ReturnType<Modules['memory']['getMemory']>>
    const own = view.facts.find(fact => fact.id === id)!
    assert.equal(own.source?.kind, 'told')
    assert.equal(own.usedCount, 0)
    assert.deepEqual(own.recentUses, [])
    const personal = view.scopeOptions.workspaces[0].id
    assert.equal(await call('memory.setFactScope', [id, { kind: 'workspaces', ids: [personal] }]), true)
    assert.equal(await call('memory.reviewFact', [id, 'approve']), true)
    assert.equal(await call('memory.removeFact', [id]), true)
    view = await call('memory.getMemory') as typeof view
    assert.equal(view.facts.some(fact => fact.id === id), false)
    assert.deepEqual(view.undoable.find(fact => fact.id === id)?.actions, ['undo'])
    assert.equal(await call('memory.undoRemoveFact', [id]), true)
    assert.equal(await call('memory.undoRemoveFact', [id]), true)
    assert.equal((await call('memory.getMemory') as typeof view).facts.find(fact => fact.id === id)?.source?.kind, 'told')
    as(people.dana)
    assert.equal((await call('memory.getMemory') as typeof view).facts.some(fact => fact.id === id), false)
    assert.equal(await call('memory.removeFact', [id]), false)
    assert.equal(await call('memory.undoRemoveFact', [id]), false)
  } finally {
    await m.db.delete(m.schema.userFacts).where(m.drizzle.eq(m.schema.userFacts.id, id))
  }
})

dbTest('historical source opt-outs stay private, per recipient and read-only through current preferences', async () => {
  const { withDatabaseClient } = await import('@/lib/db')
  const { db, pool, schema, preferences, suggestionsStore: { keepEnabledSources } } = m
  const { alex, dana } = people
  as(alex)
  const suggestionSources = { gmail: false, googlecalendar: false, notion: true, github: false, linear: false }
  await db.insert(schema.userPreferences).values({ userId: alex, suggestionSources })
    .onConflictDoUpdate({ target: schema.userPreferences.userId, set: { suggestionSources } })
  assert.equal((await preferences.updatePreferences({ suggestionSources: { gmail: true } })).error, 'validationGeneric')
  const saved = await preferences.updatePreferences({ sendKey: 'modEnter' })
  assert.ok(!saved.error && saved.sendKey === 'modEnter')
  assert.equal('suggestionSources' in saved, false)
  assert.equal('suggestionSources' in await preferences.getPreferences(), false)

  const github = { userId: alex, source: 'github' }, linear = { userId: alex, source: 'linear' }
  const notion = { userId: alex, source: 'notion' }, slack = { userId: alex, source: 'slack' }
  const peer = { userId: dana, source: 'gmail' }
  const items = [{ userId: alex, source: 'gmail' }, github, peer, { userId: alex, source: 'googlecalendar' }, notion, slack, linear]
  const client = await pool.connect()
  try {
    await withDatabaseClient(client, async () => {
      const observed = mock.method(client, 'query')
      try {
        assert.deepEqual(await keepEnabledSources([github, linear]), [github, linear])
        assert.equal(observed.mock.callCount(), 0, 'independent connections skip source reads')
        assert.deepEqual(await keepEnabledSources(items), [github, peer, notion, slack, linear])
        assert.equal(observed.mock.callCount(), 1, 'one scoped read per batch across all recipients')
      } finally { observed.mock.restore() }
      const failure = new Error('synthetic_source_settings_failure')
      const rejected = mock.method(client, 'query', async () => { throw failure })
      try {
        await assert.rejects(keepEnabledSources(items), error => error === failure || (error as { cause?: unknown }).cause === failure)
      } finally { rejected.mock.restore() }
    })
  } finally { client.release() }
})

dbTest('每日建议 off: the briefings cron, the lazy read and the first briefing skip the person', async t => {
  as(people.dana)
  const { preferences, suggestionsStore: { todaysBriefing, writeDueBriefings, writeFirstBriefing }, db, schema, drizzle: { and, eq } } = m
  await preferences.setTimeZone('UTC')
  const now = new Date()
  now.setUTCHours(9, 0, 0, 0)
  t.mock.timers.enable({ apis: ['Date'], now })
  const todays = async () => db.select().from(schema.briefings).where(and(eq(schema.briefings.userId, people.dana), eq(schema.briefings.localDate, now.toISOString().slice(0, 10))))
  await db.delete(schema.briefings).where(eq(schema.briefings.userId, people.dana))

  assert.equal((await preferences.getPreferences()).dailySuggestions, true, 'on by default')
  await preferences.updatePreferences({ dailySuggestions: false })
  assert.equal(await todaysBriefing(people.dana, 'UTC'), null)
  await writeDueBriefings({ now })
  assert.equal((await todays()).length, 0, 'the cron skips them')
  assert.equal(await writeFirstBriefing(people.dana, 'UTC'), false)

  await preferences.updatePreferences({ dailySuggestions: true })
  await writeDueBriefings({ now })
  assert.equal((await todays()).length, 1, 'back on, the cron writes it again')

  await db.delete(schema.briefings).where(eq(schema.briefings.userId, people.dana))
  await preferences.updatePreferences({ memoryEnabled: false })
  assert.equal(await todaysBriefing(people.dana, 'UTC'), null, '记忆 off keeps it off')
  await writeDueBriefings({ now })
  assert.equal((await todays()).length, 0)
})

dbTest('the 线程完成 migration turns stored offs on, defaults new rows on, and a member can still turn it off', async () => {
  const { readFile } = await import('node:fs/promises')
  const migration = await readFile(new URL('../drizzle/20261031151353_push_finished_default_on.sql', import.meta.url), 'utf8')
  const client = await m.pool.connect()
  try {
    await client.query('begin')
    const schema = `push_finished_${randomUUID().replaceAll('-', '')}`
    await client.query(`create schema "${schema}"`)
    await client.query(`set local search_path to "${schema}"`)
    // The table as drizzle/20261027203647_mobile_push.sql created it, without the user foreign key.
    await client.query(`create table user_preferences ("userId" text primary key, "pushDecide" boolean not null default true, "pushReview" boolean not null default true, "pushFinished" boolean not null default false, "pushBriefing" boolean not null default true, "pushWhen" text not null default 'always', "memoryEnabled" boolean not null default true, "updatedAt" timestamptz not null default now())`)
    await client.query(`insert into user_preferences ("userId", "pushFinished") values ('old-default', false), ('already-on', true)`)
    await client.query(migration)
    await client.query(migration)
    await client.query(`insert into user_preferences ("userId") values ('new-member')`)
    const rows = await client.query(`select "userId", "pushFinished" from user_preferences order by "userId"`)
    assert.deepEqual(rows.rows, [{ userId: 'already-on', pushFinished: true }, { userId: 'new-member', pushFinished: true }, { userId: 'old-default', pushFinished: true }])
  } finally {
    await client.query('rollback')
    client.release()
  }
  // On the migrated app database: a member with no row reads on; turning it off sticks.
  as(people.dana)
  assert.equal((await m.preferences.getPreferences()).pushFinished, true)
  assert.equal((await m.preferences.updatePreferences({ pushFinished: false }) as { pushFinished: boolean }).pushFinished, false)
  assert.equal((await m.preferences.getPreferences()).pushFinished, false)
  await m.preferences.updatePreferences({ pushFinished: true })
})
