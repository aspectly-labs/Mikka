import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { Pool } from 'pg'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from './support/drop-test-database'
import { orderMigrations } from '../scripts/migration-order.mjs'

// Production promote 46566324966: the Coordinator chat ACL backfill failed with
// 55000 account_deletion_pending on a chat whose owner's account deletion is in
// progress, although that chat's policy row already existed. The guard fix sorts
// before the backfill, so the runner applies it first.
const FIX = '20261130173033_resource_acl_guard_existing_policy.sql'
const BACKFILL = '20261130173034_coordinator_chat_acl_registration.sql'
const url = process.env.E2E_DATABASE_URL
if (process.env.REQUIRE_DB === '1') assert.ok(url, 'REQUIRE_DB=1 needs PostgreSQL')
if (url) assert.ok(disposableDatabase(process.env, url), 'loopback *_e2e only')

test('the Coordinator chat backfill passes an owner under account deletion whose chat policy exists, and the deletion guard still refuses new or widened authority', { skip: !url, timeout: 240_000 }, async () => {
  const admin = new Pool({ connectionString: url, max: 1 })
  const name = `chat_acl_guard_${randomUUID().replaceAll('-', '')}_e2e`
  let pool: Pool | undefined
  try {
    await createTestDatabase(admin, name, 'template0')
    const target = new URL(url!); target.pathname = `/${name}`
    pool = new Pool({ connectionString: target.toString(), max: 1 })
    const directory = new URL('../drizzle/', import.meta.url)
    const files = orderMigrations((await readdir(directory)).filter(file => file.endsWith('.sql')))
    const fixAt = files.indexOf(FIX)
    assert.ok(fixAt >= 0 && files[fixAt + 1] === BACKFILL, 'the runner applies the fix immediately before the backfill')
    const sql = (file: string) => readFile(new URL(file, directory), 'utf8')
    for (const file of files.slice(0, fixAt)) await pool.query(await sql(file))
    const inTransaction = async (text: string) => {
      const client = await pool!.connect()
      try { await client.query('BEGIN'); await client.query(text); await client.query('COMMIT') }
      catch (error) { await client.query('ROLLBACK'); throw error }
      finally { client.release() }
    }

    const user = async (id: string) => pool!.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Fixture\',$2,true,now(),now())', [id, `${id}@example.invalid`])
    const coordinator = async (owner: string, workspace: string) => {
      const bot = randomUUID()
      await pool!.query('INSERT INTO bots(id,"ownerId","workspaceId",name) VALUES($1,$2,$3,\'Coordinator\')', [bot, owner, workspace])
      await pool!.query('INSERT INTO coordinator_bots("ownerId","workspaceId","botId") VALUES($1,$2,$3)', [owner, workspace, bot])
      return bot
    }
    const chat = async (owner: string, bot: string) => (await pool!.query('SELECT mikka_chat_resource_id($1,$2) AS id', [owner, bot])).rows[0].id as string
    const policy = async (id: string) => (await pool!.query(
      'SELECT "workspaceId","ownerId",visibility,provenance,revision::text FROM resource_access_policies WHERE kind=\'chat\' AND id=$1', [id])).rows[0]

    // An ordinary owner with no chat policy yet, and an owner whose account
    // deletion is stuck (as in production) and whose chat policy already exists.
    const [active, deleting] = [`active-${randomUUID()}`, `deleting-${randomUUID()}`]
    const [activeWorkspace, deletingWorkspace] = [randomUUID(), randomUUID()]
    await user(active); await user(deleting)
    const activeBot = await coordinator(active, activeWorkspace)
    const deletingBot = await coordinator(deleting, deletingWorkspace)
    const [activeChat, deletingChat] = [await chat(active, activeBot), await chat(deleting, deletingBot)]
    await pool.query('DELETE FROM resource_access_policies WHERE kind=\'chat\' AND id=$1', [activeChat])
    await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
      VALUES('chat',$1,$2,$3,'private','created') ON CONFLICT(kind,id) DO NOTHING`, [deletingChat, deletingWorkspace, deleting])
    const job = randomUUID()
    await pool.query('INSERT INTO account_deletion_guards("subjectId","jobId") VALUES($1,$2)', [deleting, job])
    await pool.query('INSERT INTO account_deletion_workspace_guards("workspaceId","jobId") VALUES($1,$2)', [deletingWorkspace, job])
    const before = await policy(deletingChat)
    assert.ok(before)

    // Without the fix the backfill fails exactly as production did.
    await assert.rejects(inTransaction(await sql(BACKFILL)), { code: '55000', message: 'account_deletion_pending' })

    await inTransaction(await sql(FIX))
    await inTransaction(await sql(BACKFILL))
    assert.deepEqual(await policy(activeChat), { workspaceId: activeWorkspace, ownerId: active, visibility: 'private', provenance: 'legacy_private', revision: '1' })
    assert.deepEqual(await policy(deletingChat), before, 'the frozen owner\'s policy is unchanged')

    // The guard still refuses every write that could create or widen authority.
    const fresh = randomUUID()
    await assert.rejects(pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
      VALUES('chat',$1,$2,$3,'private','created') ON CONFLICT(kind,id) DO NOTHING`, [fresh, deletingWorkspace, deleting]), { code: '55000' })
    assert.equal(await policy(fresh), undefined)
    await assert.rejects(pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
      VALUES('chat',$1,$2,$3,'shared','created') ON CONFLICT(kind,id) DO UPDATE SET visibility=EXCLUDED.visibility`, [deletingChat, deletingWorkspace, deleting]), { code: '55000' })
    await assert.rejects(pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
      VALUES('chat',$1,$2,$3,'private','created')`, [deletingChat, deletingWorkspace, deleting]), { code: '23505' })
    await assert.rejects(pool.query('UPDATE resource_access_policies SET visibility=\'shared\' WHERE kind=\'chat\' AND id=$1', [deletingChat]), { code: '55000' })
    await assert.rejects(pool.query(`INSERT INTO resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities)
      VALUES('chat',$1,'account',$2,ARRAY['canReadContent'])`, [deletingChat, active]), { code: '55000' })
    assert.deepEqual(await policy(deletingChat), before)

    // A new Coordinator still registers its chat for an ordinary owner, and the
    // backfill reruns as a no-op on rows that exist.
    const other = `other-${randomUUID()}`, otherWorkspace = randomUUID()
    await user(other)
    const otherChat = await chat(other, await coordinator(other, otherWorkspace))
    assert.equal((await policy(otherChat)).provenance, 'created')
    const backfill = await sql(BACKFILL)
    await inTransaction(backfill.slice(backfill.lastIndexOf('INSERT INTO resource_access_policies')))
    assert.deepEqual(await policy(deletingChat), before)

    for (const file of files.slice(fixAt + 2)) await pool.query(await sql(file))
  } finally {
    await dropTestDatabase(admin, name, pool).catch(() => {})
    await admin.end()
  }
})
