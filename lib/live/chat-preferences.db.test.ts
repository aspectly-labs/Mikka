import assert from 'node:assert/strict'
import { wireKeys } from '../../tests/support/wire-keys'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import test, { mock } from 'node:test'
import { Pool } from 'pg'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database'
import { orderMigrations } from '../../scripts/migration-order.mjs'
import { observePoolCommits } from '../db/commit-effects'
import type { LiveInvalidation } from '@mikka/protocol/live'
import { liveChannelId, type LiveScope } from './scope'

const url = process.env.E2E_DATABASE_URL
if (process.env.REQUIRE_DB === '1') assert.ok(url, 'REQUIRE_DB=1 needs PostgreSQL')
if (url) assert.ok(disposableDatabase(process.env, url), 'loopback *_e2e only')

test('preference changes wake the owner’s active workspace lists', { skip: !url }, async t => {
  const pending: (() => Promise<void>)[] = []
  const sent: { scope: LiveScope; events: LiveInvalidation[] }[] = []
  const nextServer = await import('@/lib/server-runtime/server')
  mock.module('@/lib/server-runtime/server', { namedExports: { ...nextServer, after: (work: () => Promise<void>) => { pending.push(work) } } })
  const channelScopes = new Map<string, LiveScope>(), unexpected: string[] = []
  const previous = { url: process.env.DEVICE_GATEWAY_URL, secret: process.env.DEVICE_GATEWAY_PUSH_SECRET }
  t.mock.property(process, 'env', { ...process.env, MIKKA_EDITION: 'cloud' })
  process.env.DEVICE_GATEWAY_URL = 'https://gateway.example.invalid'
  process.env.DEVICE_GATEWAY_PUSH_SECRET = 'isolated-preference-live-secret'
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const target = new URL(String(input))
    assert.equal(target.hostname, 'gateway.example.invalid', 'no provider or production request is allowed')
    const scope = channelScopes.get(target.pathname)
    if (!scope) unexpected.push(target.pathname)
    const events: LiveInvalidation[] = wireKeys(JSON.parse(String(options?.body)), 'a key carries a kind and an id, never the preference')
    sent.push({ scope: scope ?? { ownerId: 'unexpected', workspaceId: target.pathname }, events })
    return new Response(null, { status: 204 })
  })
  const admin = new Pool({ connectionString: url, max: 1 })
  const name = `preference_live_${randomUUID().replaceAll('-', '')}_e2e`
  await createTestDatabase(admin, name, 'template0')
  const target = new URL(url!); target.pathname = `/${name}`
  const database = new Pool({ connectionString: target.toString(), max: 6 })
  observePoolCommits(database)
  const globalDb = globalThis as unknown as { workspacePool?: Pool }
  const previousWorkspace = globalDb.workspacePool
  globalDb.workspacePool = database
  const { db, createRequestDatabaseScope, withDatabaseTransaction } = await import('../db/request-scope')
  const scope = createRequestDatabaseScope(target.toString())
  const drain = async () => { while (pending.length) await Promise.all(pending.splice(0).map(work => work())) }
  try {
    const dir = new URL('../../drizzle/', import.meta.url)
    for (const file of orderMigrations((await readdir(dir)).filter(file => file.endsWith('.sql')))) await database.query(await readFile(new URL(file, dir), 'utf8'))
    for (const userId of ['owner', 'peer']) {
      await database.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$1||'@preference.example.invalid',true,now(),now())`, [userId])
    }
    const home = randomUUID(), team = randomUUID()
    for (const ownerId of ['owner', 'peer']) for (const workspaceId of [home, team]) {
      const value = { ownerId, workspaceId }; channelScopes.set(`/v1/live/${liveChannelId(value)}/push`, value)
    }
    await database.query(`INSERT INTO mikka_workspaces(id,"userId",name,kind) VALUES ($1,'owner','Home','personal'),($2,'owner','Team','team')`, [home, team])
    for (const [workspace, userId] of [[home, 'owner'], [team, 'owner'], [team, 'peer']]) {
      await database.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status) VALUES($1,$2,$2,$2,'member','active')`, [workspace, userId])
    }
    await t.test('an archive preference wakes only the owner’s active workspace lists after commit and stays quiet on replay or rollback', async () => {
      const { readPreferences, savePreferences } = await import('../preferences')
      const suspended = randomUUID()
      await database.query(`INSERT INTO mikka_workspaces(id,"userId",name,kind) VALUES ($1,'peer','Suspended','team')`, [suspended])
      await database.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status)
        VALUES ($1,'owner','owner','owner','member','suspended')`, [suspended])
      await drain()
      sent.length = 0
      const change = (archiveIdleAfterDays: 0 | 7) => savePreferences('owner', { archiveIdleAfterDays })
      const visibleDays = async () => (await database.query<{ days: number }>(
        `SELECT coalesce((SELECT "integerValue" FROM personal_setting_values
          WHERE "userId"='owner' AND "workspaceId" IS NULL AND key='archiveIdleAfterDays'),30) AS days`,
      )).rows[0]!.days
      await scope.run(() => db.transaction(outer => withDatabaseTransaction(outer, async () => {
        assert.equal((await change(7)).archiveIdleAfterDays, 7)
        assert.equal(await visibleDays(), 30)
        await drain()
        assert.deepEqual(sent, [])
      })))
      assert.equal(await visibleDays(), 7)
      await drain()
      assert.deepEqual(sent.map(({ scope: recipient, events }) => ({ recipient, kinds: events.map(event => [event.kind, event.id]).sort() }))
        .sort((a, b) => a.recipient.workspaceId.localeCompare(b.recipient.workspaceId)), [home, team].sort().map(workspaceId => ({
          recipient: { ownerId: 'owner', workspaceId }, kinds: [['group_list', workspaceId], ['thread_list', workspaceId]],
        })))
      sent.length = 0
      await scope.run(() => change(7))
      await assert.rejects(scope.run(() => db.transaction(outer => withDatabaseTransaction(outer, async () => {
        await change(0)
        throw new Error('archive preference rollback')
      }))), /archive preference rollback/)
      await drain()
      assert.equal(await visibleDays(), 7)
      assert.equal((await scope.run(() => readPreferences('peer'))).archiveIdleAfterDays, 30)
      assert.deepEqual(sent, [])
      assert.deepEqual(unexpected, [])
    })
  } finally {
    await drain().catch(() => {})
    if (previous.url === undefined) delete process.env.DEVICE_GATEWAY_URL; else process.env.DEVICE_GATEWAY_URL = previous.url
    if (previous.secret === undefined) delete process.env.DEVICE_GATEWAY_PUSH_SECRET; else process.env.DEVICE_GATEWAY_PUSH_SECRET = previous.secret
    globalDb.workspacePool = previousWorkspace
    await scope.close(); await database.end()
    await dropTestDatabase(admin, name); await admin.end()
    mock.restoreAll()
  }
})
