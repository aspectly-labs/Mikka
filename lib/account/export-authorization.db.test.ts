// G08-001 authorization acceptance: account export follows the canonical
// resource ACL and an export-start tenant/authorization epoch. Real PG17 rows
// and membership state; no authorization or export-store mock.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { dbUrl, seedAgent, seedIssue, seedPersonalWorkspace, seedRun, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

const textDecoder = new TextDecoder()

async function cleanup(database: Pool, users: string[], workspaces: string[]) {
  await database.query('DELETE FROM coordinator_messages WHERE "userId"=ANY($1::text[])', [users])
  await database.query('DELETE FROM coordinator_sessions WHERE "userId"=ANY($1::text[])', [users])
  await database.query('DELETE FROM run_messages WHERE "userId"=ANY($1::text[])', [users])
  await database.query('DELETE FROM agent_runs WHERE "userId"=ANY($1::text[])', [users])
  await database.query('DELETE FROM issues WHERE "userId"=ANY($1::text[])', [users])
  await database.query('DELETE FROM bots WHERE "ownerId"=ANY($1::text[])', [users])
  await database.query('DELETE FROM agents WHERE "userId"=ANY($1::text[])', [users])
  await database.query('DELETE FROM mikka_workspace_members WHERE "userId"=ANY($1::text[])', [users])
  await database.query('DELETE FROM mikka_workspaces WHERE id=ANY($1::uuid[])', [workspaces])
  await database.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users])
}

async function exportOutcome(database: Pool, userId: string, beforeTenantRead?: () => Promise<void>) {
  const { streamAccountExport } = await import('./export')
  const { createTenantScope } = await import('../tenant-scope')
  const stream = streamAccountExport(createTenantScope({ id: userId }, 'account-export'), new Date(), {
    database,
    signal: new AbortController().signal,
    assertCurrent: async () => {},
  })
  const reader = stream.getReader()
  let text = '', first = true, error: unknown
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      text += textDecoder.decode(next.value, { stream: true })
      if (first) {
        first = false
        await beforeTenantRead?.()
      }
    }
  } catch (caught) { error = caught } finally { reader.releaseLock() }
  return { text, error, json: error ? null : JSON.parse(text) }
}

async function openExportFixture(t: import('node:test').TestContext, prefix: string, withTeam?: 'owner-admin' | 'with-peer') {
  const database = new Pool({ connectionString: dbUrl, max: 3 })
  const owner = await seedUser(database, `${prefix}-owner`)
  const personal = await seedPersonalWorkspace(database, owner)
  const users = [owner]
  const workspaces = [personal]
  let admin = ''
  let peer = ''
  let teamId = ''
  if (withTeam) {
    admin = await seedUser(database, `${prefix}-admin`)
    users.push(admin)
    const members: Array<{ userId: string; role: 'admin' | 'member' }> = [
      { userId: admin, role: 'admin' }, { userId: owner, role: 'member' },
    ]
    if (withTeam === 'with-peer') {
      peer = await seedUser(database, `${prefix}-peer`)
      users.push(peer)
      members.push({ userId: peer, role: 'member' })
    }
    teamId = (await seedWorkspace(database, admin, members)).id
    workspaces.push(teamId)
  }
  t.after(async () => { await cleanup(database, users, workspaces); await database.end() })
  return { database, owner, admin, peer, personal, teamId }
}

test('canonical ACL visibility, not row ownership alone, governs exported tenant metadata', { skip: !dbUrl }, async t => {
  const { database, owner, peer, teamId } = await openExportFixture(t, 'export-acl', 'with-peer')

  const ownerAgent = await seedAgent(database, owner)
  const peerAgent = await seedAgent(database, peer)
  const quarantinedThread = await seedRun(database, { userId: owner, agentId: ownerAgent, workspaceId: teamId })
  const privatePeerThread = await seedRun(database, { userId: peer, agentId: peerAgent, workspaceId: teamId })
  const sharedPeerThread = await seedRun(database, { userId: peer, agentId: peerAgent, workspaceId: teamId })
  const quarantinedTask = await seedIssue(database, owner, teamId)
  const sharedPeerTask = await seedIssue(database, peer, teamId)
  await database.query('UPDATE resource_access_policies SET visibility=$3 WHERE kind=$1 AND id=$2', ['thread', quarantinedThread, 'quarantined'])
  await database.query('UPDATE resource_access_policies SET visibility=$3 WHERE kind=$1 AND id=$2', ['thread', sharedPeerThread, 'shared'])
  await database.query('UPDATE resource_access_policies SET visibility=$3 WHERE kind=$1 AND id=$2', ['task', quarantinedTask, 'quarantined'])
  await database.query('UPDATE resource_access_policies SET visibility=$3 WHERE kind=$1 AND id=$2', ['task', sharedPeerTask, 'shared'])

  const result = await exportOutcome(database, owner)
  assert.equal(result.error, undefined)
  const threadIds = result.json.threads.map((row: { id: string }) => row.id)
  const taskIds = result.json.tasks.map((row: { id: string }) => row.id)
  assert.equal(threadIds.includes(quarantinedThread), false, 'quarantined owner metadata must not export')
  assert.equal(threadIds.includes(privatePeerThread), false, 'private peer metadata must not export')
  assert.equal(threadIds.includes(sharedPeerThread), true, 'shared peer metadata readable through the canonical ACL must export')
  assert.equal(taskIds.includes(quarantinedTask), false)
  assert.equal(taskIds.includes(sharedPeerTask), true)
})

test('workspace revocation after export start but before tenant enumeration fails instead of false-completing', { skip: !dbUrl }, async t => {
  const { database, owner, teamId } = await openExportFixture(t, 'export-revoke', 'owner-admin')
  const agent = await seedAgent(database, owner)
  await seedRun(database, { userId: owner, agentId: agent, workspaceId: teamId })

  const result = await exportOutcome(database, owner, async () => {
    await database.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [teamId, owner])
  })
  assert.match(String(result.error ?? ''), /workspace access revoked|authorization revoked|resource access revoked/i, 'revocation after the export-start snapshot must fail the stream')
  assert.equal(result.json, null)
})

test('workspace revocation between thread message pages stops the nested stream', { skip: !dbUrl }, async t => {
  const { database, owner, teamId } = await openExportFixture(t, 'export-message', 'owner-admin')
  const agent = await seedAgent(database, owner)
  const thread = await seedRun(database, { userId: owner, agentId: agent, workspaceId: teamId })
  for (let index = 0; index < 205; index++) {
    await database.query('INSERT INTO run_messages(id,"runId","userId",text,"createdAt") VALUES(gen_random_uuid(),$1,$2,$3,$4)',
      [thread, owner, `thread-message-${String(index).padStart(3, '0')}`, new Date(Date.UTC(2026, 0, 1, 0, 0, 0, index))])
  }

  const { streamAccountExport } = await import('./export')
  const { createTenantScope } = await import('../tenant-scope')
  const stream = streamAccountExport(createTenantScope({ id: owner }, 'account-export'), new Date(), {
    database,
    signal: new AbortController().signal,
    assertCurrent: async () => {},
  })
  const reader = stream.getReader()
  let text = '', revoked = false, error: unknown
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      text += textDecoder.decode(next.value, { stream: true })
      if (!revoked && text.includes('thread-message-000')) {
        revoked = true
        await database.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [teamId, owner])
      }
    }
  } catch (caught) { error = caught } finally { reader.releaseLock() }
  assert.equal(revoked, true, 'fixture must revoke only after nested message streaming has started')
  assert.match(String(error ?? ''), /workspace access revoked|authorization revoked|resource access revoked/i)
})


test('the export epoch distinguishes an ACL restriction from wider access before enumeration', { skip: !dbUrl }, async t => {
  const { database, owner, peer, teamId } = await openExportFixture(t, 'export-epoch', 'with-peer')
  const peerAgent = await seedAgent(database, peer)
  const sharedThread = await seedRun(database, { userId: peer, agentId: peerAgent, workspaceId: teamId })
  await database.query("UPDATE resource_access_policies SET visibility='shared' WHERE kind='thread' AND id=$1", [sharedThread])

  const result = await exportOutcome(database, owner, async () => {
    await database.query("UPDATE resource_access_policies SET visibility='private' WHERE kind='thread' AND id=$1", [sharedThread])
  })
  assert.match(String(result.error ?? ''), /resource access revoked|authorization revoked/i)
  assert.equal(result.json, null)

  const expanded = await exportOutcome(database, owner, async () => {
    await database.query("UPDATE resource_access_policies SET visibility='shared' WHERE kind='thread' AND id=$1", [sharedThread])
  })
  assert.equal(expanded.error, undefined)
  assert.ok(expanded.json.threads.some((row: { id: string }) => row.id === sharedThread))
})

test('unassigned history blocks incomplete export without creating a Bot or moving messages', { skip: !dbUrl }, async t => {
  const { database, owner } = await openExportFixture(t, 'export-nullbot')
  const sentinel = `legacy-null-bot-${randomUUID()}`
  await database.query('INSERT INTO coordinator_messages(id,"userId","botId",position,message) VALUES($1,$2,NULL,1,$3)',
    [randomUUID(), owner, JSON.stringify({ role: 'user', content: sentinel })])

  const result = await exportOutcome(database, owner)
  assert.match(String(result.error), /unassigned chat history/i)
  assert.equal(result.json, null)
  assert.ok(!result.text.includes(sentinel))
  assert.deepEqual((await database.query('SELECT "botId" FROM coordinator_messages WHERE "userId"=$1', [owner])).rows, [{ botId: null }])
  assert.equal((await database.query('SELECT 1 FROM bots WHERE "ownerId"=$1', [owner])).rowCount, 0)
})


test('export-start authorization uses one repeatable-read linearization point for tenant epochs and grants', { skip: !dbUrl }, async t => {
  const { database, owner, personal } = await openExportFixture(t, 'export-snapshot')
  const observe = (client: import('pg').PoolClient) => t.mock.method(client, 'query')
  let trace!: ReturnType<typeof observe>
  database.once('acquire', client => { trace = observe(client) })
  const { startExportAuthorization } = await import('../tenant-data/export-readers')
  const { createTenantScope } = await import('../tenant-scope')
  const authorization = await startExportAuthorization(createTenantScope({ id: owner }, 'account-export'), database, async () => {}, new AbortController().signal, assert.fail)
  assert.deepEqual(authorization.tenants, [personal])
  const observed = trace.mock.calls.map(call => call.arguments[0])
  const begin = observed.findIndex(query => /^BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY$/i.test(query))
  const deadline = observed.findIndex(query => /statement_timeout/i.test(query))
  const timestamp = observed.findIndex(query => /transaction_timestamp\(\)/i.test(query))
  const epoch = observed.findIndex(query => /resource_access_workspace_epochs/i.test(query))
  const grant = observed.findIndex(query => /resource_access_grants/i.test(query))
  const commit = observed.findIndex(query => /^COMMIT$/i.test(query))
  assert.ok(begin >= 0, 'snapshot must explicitly begin a repeatable-read transaction')
  assert.ok(begin < deadline && deadline < timestamp && timestamp < epoch && epoch < grant && grant < commit,
    `tenant epoch/grant reads must share one ordered snapshot: ${observed.join(' | ')}`)
})
