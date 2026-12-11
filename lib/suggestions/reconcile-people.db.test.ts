import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { seedUser } from '../../tests/support/workspace-admin-db'
import { claimReconcilePerson, dueReconcilePeople, finishReconcilePerson, holdsReconcilePerson } from './reconcile-people'

const target = process.env.E2E_DATABASE_URL
const isolated = Boolean(target && disposableDatabase(process.env, target) && process.env.MIKKA_DATABASE_URL === target && process.env.DATABASE_URL === target)
if (process.env.REQUIRE_DB === '1') assert.ok(isolated, 'matching disposable loopback *_e2e database is required')

test('existing and previously unregistered connection owners use one stable, oldest-first person budget', { skip: !isolated }, async t => {
  const pg = new Pool({ connectionString: target })
  const client = await pg.connect()
  t.after(async () => { client.release(); await pg.end() })
  // This one connection shadows only the two read tables. Neither the cron nor its tests enumerate unrelated fixture owners.
  await client.query('CREATE TEMP TABLE composio_accounts (LIKE public.composio_accounts INCLUDING DEFAULTS)')
  await client.query('CREATE TEMP TABLE suggestion_trigger_checks (LIKE public.suggestion_trigger_checks INCLUDING DEFAULTS)')
  const now = new Date('2026-11-12T12:00:00Z')
  await client.query(`INSERT INTO suggestion_trigger_checks ("userId","checkedAt","reconciledAt") VALUES
    ('old','2026-01-01','2026-01-01'), ('fresh',$1,$1), ('b', '2026-02-01',NULL)`, [now])
  await client.query(`INSERT INTO composio_accounts ("accountId","userId",toolkit,"updatedAt") VALUES
    ('one','a','gmail','2026-02-01'), ('two','a','notion','2026-05-01'),
    ('other','x','slack','2026-05-01'), ('existing','fresh','gmail','2025-01-01'),
    ('unsupported','z','calendar','2025-01-01')`)
  const expected = [{ userId: 'old', missing: false }, { userId: 'a', missing: true }, { userId: 'b', missing: false }, { userId: 'x', missing: true }]
  assert.deepEqual(await dueReconcilePeople(client, now, 86_400_000, 2), expected.slice(0, 2))
  assert.deepEqual(await dueReconcilePeople(client, now, 86_400_000, 10), expected)
})

test('repeated provider failures cannot starve missing owners or the tail of the existing queue', { skip: !isolated }, async t => {
  const pg = new Pool({ connectionString: target })
  const client = await pg.connect()
  t.after(async () => { client.release(); await pg.end() })
  await client.query('CREATE TEMP TABLE composio_accounts (LIKE public.composio_accounts INCLUDING DEFAULTS)')
  await client.query('CREATE TEMP TABLE suggestion_trigger_checks (LIKE public.suggestion_trigger_checks INCLUDING DEFAULTS INCLUDING INDEXES)')
  const now = new Date()
  await client.query(`INSERT INTO suggestion_trigger_checks ("userId","checkedAt") SELECT 'old-'||lpad(i::text,3,'0'),now()-interval '30 days' FROM generate_series(1,120) i`)
  await client.query(`INSERT INTO composio_accounts ("accountId","userId",toolkit) SELECT 'id-'||i,'missing-'||i,'gmail' FROM generate_series(1,30) i`)
  const first = await dueReconcilePeople(client, now, 86_400_000, 100)
  assert.equal(first.length, 100); assert.equal(first.filter(x => x.missing).length, 20)
  for (const owner of first) {
    const token = await claimReconcilePerson(client, owner, now, 86_400_000); assert.ok(token)
    assert.equal(await finishReconcilePerson(client, owner.userId, token, false, now), true)
  }
  const firstIds = new Set(first.map(x => x.userId))
  const immediately = await dueReconcilePeople(client, now, 86_400_000, 100)
  assert.equal(immediately.length, 50); assert.ok(immediately.every(x => !firstIds.has(x.userId)))
  // Model the next hourly sweep: these failures are eligible again, but are behind never-attempted older owners.
  await client.query(`UPDATE suggestion_trigger_checks SET "reconcileAfter"=clock_timestamp()-interval '1 second' WHERE "reconcileAfter" IS NOT NULL`)
  const next = await dueReconcilePeople(client, now, 86_400_000, 100)
  assert.equal(next.length, 100)
  assert.ok(immediately.every(x => next.some(y => x.userId === y.userId)))
})

test('independent sessions fence provider work, callback repair, late receipts and worker loss', { skip: !isolated, timeout: 20_000 }, async t => {
  const { pool } = await import('@/lib/db')
  const peer = new Pool({ connectionString: target })
  t.after(async () => { await Promise.all([pool.end(), peer.end()]) })
  const owner = await seedUser(pool, 'synthetic-suggestions-enrollment-a')
  const other = await seedUser(pool, 'synthetic-suggestions-enrollment-b')
  const now = new Date()
  const connections = new Map([[owner, 'synthetic-' + randomUUID()], [other, 'synthetic-' + randomUUID()]])
  const repairs: Array<[string, string]> = []
  let failNext = false, blockedOnce = false
  const firstReads: string[] = [], briefings: string[] = []
  let allow!: () => void, started!: () => void
  const release = new Promise<void>(r => { allow = r })
  const pending = new Promise<void>(r => { started = r })
  const composio = await import('../composio')
  t.mock.module('../composio', { namedExports: { ...composio, getComposio: () => ({
    connectedAccounts: { list: async ({userIds}: {userIds:string[]}) => {
      assert.equal(userIds.length, 1)
      const id = connections.get(userIds[0]); assert.ok(id)
      if (userIds[0] === owner && !blockedOnce) { blockedOnce = true; started(); await release }
      return { items: [{id,status:'ACTIVE',toolkit:{slug:'gmail'}}, {id:id+'-expired',status:'EXPIRED',toolkit:{slug:'gmail'}}] }
    } },
    triggers: { listTypes: async () => ({items:[{slug:'GMAIL_NEW_GMAIL_MESSAGE',toolkit:{slug:'gmail'}}]}),
      listActive: async () => ({items:[]}),
      create: async (userId:string,_slug:string,{connectedAccountId}:{connectedAccountId:string}) => { if (failNext) { failNext = false; throw new Error('synthetic subscription unavailable') }
        repairs.push([userId,connectedAccountId]) } },
  }), runComposioAction: async (userId:string, action:string) => {
    assert.equal(action,'fetch_recent_gmail'); firstReads.push(userId)
    return { accountId: connections.get(userId), data: { messages: [] } }
  } } })
  t.mock.module('./store', {namedExports: {
    ingestNotifications: async () => {}, recordTimeZone: async () => {},
    writeFirstBriefing: async (id:string) => { briefings.push(id) },
  }})
  const {ensureComposioTriggers,bootstrapSuggestions} = await import('./sources')
  const [one,two] = await Promise.all([claimReconcilePerson(pool,{userId:owner,missing:true},now,86_400_000),claimReconcilePerson(peer,{userId:owner,missing:true},now,86_400_000)])
  assert.notEqual(Boolean(one),Boolean(two)); const first = one ?? two; assert.ok(first)
  const repairing = ensureComposioTriggers(owner,{force:true,leaseToken:first})
  try {
    await pending
    assert.equal(await claimReconcilePerson(peer,{userId:owner,missing:false},now,86_400_000),null, 'second cron cannot enter while provider stalls')
    await bootstrapSuggestions(owner,'composio',null)
    assert.deepEqual(firstReads,[owner], 'connection callback still reads Gmail for the first briefing')
    assert.deepEqual(briefings,[owner])
    assert.equal(repairs.length,0, 'callback does not duplicate the active subscription repair')
    const secondOwner = await claimReconcilePerson(peer,{userId:other,missing:true},now,86_400_000); assert.ok(secondOwner)
    await ensureComposioTriggers(other,{force:true,leaseToken:secondOwner})
    assert.equal(await finishReconcilePerson(peer,other,first,true,now),false,'token must belong to this owner')
    assert.equal(await finishReconcilePerson(peer,other,secondOwner,true,now),true)
  } finally { allow(); await repairing }
  assert.deepEqual(repairs.sort(),[...connections.entries()].sort())
  await peer.query(`UPDATE suggestion_trigger_checks SET "reconcileAfter"=clock_timestamp()-interval '1s' WHERE "userId"=$1`,[owner])
  assert.equal(await holdsReconcilePerson(peer,owner,first),false)
  const replacement = await claimReconcilePerson(peer,{userId:owner,missing:false},now,86_400_000);assert.ok(replacement)
  assert.equal(await finishReconcilePerson(pool,owner,first,true,now),false,'expired or replaced worker cannot publish success')
  assert.equal(await finishReconcilePerson(peer,owner,replacement,false,now),true)
  assert.equal(await claimReconcilePerson(peer,{userId:owner,missing:false},now,86_400_000),null,'failure is deferred, not marked successful')

  const retryOwner = await seedUser(pool, 'synthetic-suggestions-lease-retry')
  connections.set(retryOwner, 'synthetic-' + randomUUID())
  const initial = await claimReconcilePerson(peer, { userId: retryOwner, missing: true }, now, 86_400_000)
  assert.ok(initial); failNext = true
  await assert.rejects(ensureComposioTriggers(retryOwner,{force:true,leaseToken:initial}), /repair incomplete/)
  assert.equal(await finishReconcilePerson(peer,retryOwner,initial,false,now),true)
  const stale = await peer.query(`SELECT "checkedAt","reconciledAt" FROM suggestion_trigger_checks WHERE "userId"=$1`, [retryOwner])
  assert.equal(stale.rows[0].checkedAt.getTime(),0)
  assert.equal(stale.rows[0].reconciledAt,null)
  await peer.query(`UPDATE suggestion_trigger_checks SET "reconcileAfter"=clock_timestamp()-interval '1 second' WHERE "userId"=$1`,[retryOwner])
  const retried = await claimReconcilePerson(peer, { userId: retryOwner, missing: false }, now, 86_400_000)
  assert.ok(retried)
  await ensureComposioTriggers(retryOwner,{leaseToken:retried})
  assert.ok(repairs.some(([id]) => id === retryOwner), 'scheduled retry repairs an initially-failed trigger without forcing the callback')
  assert.equal(await finishReconcilePerson(peer,retryOwner,retried,true,now),true)
})
