// Workspace app permissions through the same settings object the definition
// route wires (`createWritePolicySettings` + the real membership lease), against
// a real PostgreSQL. Members read; only an admin saves; a save lands in the
// workspace the request names.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createWritePolicySettings } from './write-policy-settings'
import { dbUrl, seedBot, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

const settingsFor = async (pool: import('pg').Pool) => {
  const { workspacePool } = await import('../workspace-db')
  const { acquireWorkspaceMembership } = await import('../workspace-membership-guard')
  // This is the guard the definition route passes: the workspace named by the
  // Bot scope, with the caller's membership and admin role re-checked in the transaction.
  return createWritePolicySettings(pool, scope => scope.workspaceId
    ? (_tx, signal) => acquireWorkspaceMembership(workspacePool, { workspaceId: scope.workspaceId!, userId: scope.ownerId }, signal)
    : undefined)
}

test('workspace app permissions', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const { AgentKitError } = await import('../agent-kit/store')
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const { workspacePool } = await import('../workspace-db')
  t.after(async () => { await Promise.all([pool.end(), workspacePool.end()]) })
  const settings = await settingsFor(pool)
  const rejects = (promise: Promise<unknown>, code: string) =>
    assert.rejects(promise, (error: unknown) => error instanceof AgentKitError && error.code === code)

  const admin = await seedUser(pool, 'admin'), member = await seedUser(pool, 'member')
  const ws = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
  const other = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
  const bot = await seedBot(pool, ws.id, admin), memberBot = await seedBot(pool, ws.id, member), otherBot = await seedBot(pool, other.id, admin)
  // A head that names a workspace must name its Bot too (agent_kit_heads_check1);
  // only the owner-scoped legacy 'coordinator' row may carry neither. These rows
  // exist so the gate below can prove it ignores them.
  await pool.query('insert into agent_kit_heads(owner_id,bot_key,bot_id,workspace_id) values($1,$2::text,$2::uuid,$3),($4,$5::text,$5::uuid,$3),($1,$6::text,$6::uuid,$7)',
    [admin, bot, ws.id, member, memberBot, otherBot, other.id])
  const workspaceScope = { ownerId: admin, botId: bot, workspaceId: ws.id }
  const memberScope = { ownerId: member, botId: memberBot, workspaceId: ws.id }
  const otherScope = { ownerId: admin, botId: otherBot, workspaceId: other.id }

  await t.test('a member reads the workspace policy but cannot save it', async () => {
    assert.deepEqual(await settings.readWorkspace(memberScope), { permissions: {}, version: '0' })
    await rejects(settings.setWorkspace(memberScope, { slack: 'deny' }, '0'), 'workspaceAccessDenied')
    assert.deepEqual(await settings.readWorkspace(memberScope), { permissions: {}, version: '0' })
  })

  await t.test('an admin can persist both app and write tool keys', async () => {
    const saved = { slack: 'deny', send_slack_message: 'deny' } as const
    assert.deepEqual(await settings.setWorkspace(workspaceScope, saved, '0'), { permissions: saved, version: '1' })
    assert.deepEqual(await settings.readWorkspace(workspaceScope), { permissions: saved, version: '1' })
  })

  await t.test('a save lands in the workspace the request names, not another one', async () => {
    assert.deepEqual(await settings.readWorkspace(otherScope), { permissions: {}, version: '0' })
    await settings.setWorkspace(otherScope, { slack: 'allow' }, '0')
    assert.equal((await settings.readWorkspace(otherScope)).permissions.slack, 'allow')
    assert.equal((await settings.readWorkspace(workspaceScope)).permissions.slack, 'deny')
  })

  await t.test('the definition route rejects a member save and accepts an admin save', async () => {
    const { createAgentDefinitionHandler } = await import('../agent-kit/http')
    const { agentKitDefaults, agentKitStore, agentScope } = await import('../agent-kit/service')
    const handler = createAgentDefinitionHandler({
      enabled: () => true,
      authenticate: async request => request.headers.get('x-test-owner'),
      scope: async (ownerId, botId) => agentScope(ownerId, botId),
      store: agentKitStore,
      writePolicy: { enabled: () => true, settings },
      defaults: agentKitDefaults(),
      evaluate: async () => ({}),
    })
    const command = (ownerId: string, botId: string, permissions: unknown, expectedVersion: string, extra = {}) => new Request(`https://fixture.invalid/api/bots/${botId}/definition`, {
      method: 'POST',
      headers: { origin: 'https://fixture.invalid', 'content-type': 'application/json', 'x-test-owner': ownerId },
      body: JSON.stringify({ action: 'set_workspace_write_policy', permissions, expectedVersion, ...extra }),
    })
    const version = (await settings.readWorkspace(workspaceScope)).version
    await settings.setWorkspace(workspaceScope, { ...(await settings.readWorkspace(workspaceScope)).permissions, slack: 'deny' }, version)
    const before = (await settings.readWorkspace(workspaceScope)).version
    const denied = await handler(command(member, memberBot, { slack: 'allow' }, before), memberBot)
    assert.equal(denied.status, 403)
    assert.deepEqual(await denied.json(), { error: 'workspaceAccessDenied' })
    assert.equal((await settings.readWorkspace(workspaceScope)).permissions.slack, 'deny')
    const permissions = Object.fromEntries(Array.from({ length: 99 }, (_, i) => [`tool_${i}`, 'deny']))
    const full = { ...permissions, slack: 'allow' }
    for (const extra of [{ action: 'set_write_policy' }, { ownerId: member }, { expectedVersion: '00' }, { expectedVersion: 0 }])
      assert.equal((await handler(command(admin, bot, full, before, extra), bot)).status, 400)
    for (const invalid of [{ slack: 'ask' }, { browser_payment: 'ask' }, { github: 'permit' }, { 'Bad-Key': 'deny' }, { ...full, extra: 'deny' }]) {
      assert.equal((await handler(command(admin, bot, invalid, before), bot)).status, 400)
      await assert.rejects(async () => settings.setWorkspace(workspaceScope, invalid, before), { name: 'ZodError' })
    }
    assert.equal((await settings.readWorkspace(workspaceScope)).permissions.slack, 'deny')
    const saved = await handler(command(admin, bot, full, before), bot)
    assert.equal(saved.status, 200)
    assert.equal((await settings.readWorkspace(workspaceScope)).permissions.slack, 'allow')
  })

})
