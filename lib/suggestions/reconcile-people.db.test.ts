import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { seedUser } from '../../tests/support/workspace-admin-db'
import { dueReconcilePeople } from './reconcile-people'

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

test('two concurrent sweeps claim each missing owner once and repair only its active accounts', { skip: !isolated, timeout: 20_000 }, async t => {
  const { pool } = await import('@/lib/db')
  t.after(async () => { await pool.end() })
  const a = await seedUser(pool, 'synthetic-suggestions-enrollment-a'), b = await seedUser(pool, 'synthetic-suggestions-enrollment-b')
  const expected = new Map([[a, 'synthetic-' + randomUUID()], [b, 'synthetic-' + randomUUID()]])
  const calls: Array<[string, string]> = []
  const composio = await import('../composio')
  t.mock.module('../composio', { namedExports: { ...composio, getComposio: () => ({
    connectedAccounts: { list: async ({ userIds }: { userIds: string[] }) => {
      assert.equal(userIds.length, 1)
      const id = expected.get(userIds[0]); assert.ok(id)
      return { items: [{ id, status: 'ACTIVE', toolkit: { slug: 'gmail' } }, { id: id + '-revoked', status: 'EXPIRED', toolkit: { slug: 'gmail' } }] }
    } },
    triggers: {
      listTypes: async () => ({ items: [{ slug: 'GMAIL_NEW_GMAIL_MESSAGE', toolkit: { slug: 'gmail' } }] }),
      listActive: async () => ({ items: [] }),
      create: async (owner: string, _slug: string, { connectedAccountId }: { connectedAccountId: string }) => { calls.push([owner, connectedAccountId]) },
    },
  }) } })
  const { enrollMissingComposioTriggers } = await import('./sources')
  const [first, second, other] = await Promise.all([enrollMissingComposioTriggers(a), enrollMissingComposioTriggers(a), enrollMissingComposioTriggers(b)])
  assert.equal(Number(first) + Number(second), 1)
  assert.equal(other, true)
  assert.equal(await enrollMissingComposioTriggers(a), false)
  assert.deepEqual(calls.sort(), [...expected.entries()].sort())
  const registered = await pool.query<{ userId: string }>('SELECT "userId" FROM suggestion_trigger_checks WHERE "userId"=ANY($1::text[])', [[a, b]])
  assert.deepEqual(registered.rows.map(r => r.userId).sort(), [a,b].sort())
})
