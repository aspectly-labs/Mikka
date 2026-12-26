import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { TestAccountPool } from '../../../scripts/test-accounts/pool.mjs'
import { captureGeneratedWorkspaceName } from './generated-workspace-name.mjs'
import { recordNativeCleanup } from './native-auth-diagnostics.mjs'

const importOptions = { parentURL: import.meta.url, tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) }

const { defaultWorkspaceName, renameGeneratedWorkspace } = await tsImport('../../../lib/workspace-name.ts', importOptions)
const { encode, decode } = await tsImport('../../../lib/desktop-rpc/wire.ts', importOptions)
const OWNER = 'owner-test', PEER = 'peer-test', ID = '11111111-1111-4111-8111-111111111111'
const PEER_ID = '22222222-2222-4222-8222-222222222222', PEER_NAME = 'Private peer'
const EPOCHS = 'resource_access_workspace_epochs'
const row = value => ({ value: structuredClone(value), text: JSON.stringify(value) })

async function fixture() {
  const ownerName = 'Private fixture owner'
  const originalName = defaultWorkspaceName('zh-CN', ownerName)
  const englishName = defaultWorkspaceName('en', ownerName)
  const owner = new Map([
    ['user', [row({ id: OWNER, name: ownerName })]],
    ['mikka_workspaces', [row({ id: ID, userId: OWNER, kind: 'personal', name: originalName, slug: null })]],
    ['workspace_audit_events', []],
    ['resource_access_events', []],
    ['resource_access_policies', [row({ id: 'fixture-policy', kind: 'chat', workspaceId: ID, ownerId: OWNER, visibility: 'private' })]],
    [EPOCHS, []],
  ])
  const peer = new Map([
    ['user', [row({ id: PEER, name: PEER_NAME })]],
    ['mikka_workspaces', [row({ id: PEER_ID, userId: PEER, kind: 'personal', name: defaultWorkspaceName('zh-CN', PEER_NAME) })]],
    ['workspace_audit_events', []], ['resource_access_events', []], [EPOCHS, []],
  ])
  const events = []
  const retained = [], peerRetained = []
  const lease = { id: 'lease-test', generation: 1, pairId: 'pair-test' }
  const replaceWorkspace = (patch, rows = owner) => rows.set('mikka_workspaces', [row({ ...rows.get('mikka_workspaces')[0].value, ...patch })])
  let responseFailure = false, changeAfterRestore = false
  const client = { async query(sql, args) {
    assert.match(sql, /^SELECT /)
    if (sql.includes('FROM mikka_test_accounts.accounts')) return { rows: structuredClone(accounts) }
    if (sql.includes("to_regclass('mikka_test_accounts.retained_audit')")) return { rows: [{ receipts: 'mikka_test_accounts.retained_audit' }] }
    if (sql.includes('FROM mikka_test_accounts.retained_audit')) return { rows: structuredClone(args[0] === OWNER ? retained : peerRetained) }
    assert.ok(sql.includes('jsonb_set(to_jsonb(w)'))
    const isOwner = args[2] === OWNER
    assert.deepEqual(args, isOwner ? [ID, originalName, OWNER] : [PEER_ID, defaultWorkspaceName('zh-CN', PEER_NAME), PEER])
    const workspace = (isOwner ? owner : peer).get('mikka_workspaces')[0].value
    return { rows: [{ data: JSON.stringify({ ...workspace, name: args[1] }) }] }
  } }
  const pool = Object.assign(Object.create(TestAccountPool.prototype), {
    async current(_client, value, options) { assert.equal(value.id, lease.id); assert.equal(value.generation, lease.generation); assert.deepEqual(options, { readOnly: true, requireUnexpired: true }) },
    async transaction(work, options) { assert.equal(options?.readOnly, true); return work(client) },
    async ownedRows(_client, id) { return structuredClone(id === OWNER ? owner : peer) },
    async revokeSessions(value) { assert.equal(value.id, lease.id); events.push('revoke'); for (const rows of [owner, peer]) rows.set('workspace_audit_events', []) },
  })
  const accounts = [
    { role: 'owner', user_id: OWNER, baseline: await pool.fingerprint(client, OWNER) },
    { role: 'peer', user_id: PEER, baseline: await pool.fingerprint(client, PEER) },
  ]
  function account(userId, id, rows, name) {
    const prefix = userId === OWNER ? '' : 'peer-'
    return {
      userId,
      async reauthenticate() { events.push(prefix + 'reauthenticate'); rows.set('workspace_audit_events', [row({ id: 'private-audit', action: 'auth.signed_in' })]) },
      async request(path, init) {
        events.push(prefix + 'request')
        assert.equal(path, '/api/rpc')
        assert.equal(init.method, 'POST')
        assert.deepEqual(init.headers, { 'content-type': 'application/json', 'x-mikka-rpc': '1', 'x-mikka-locale': 'zh-CN' })
        const body = JSON.parse(init.body)
        assert.equal(body.version, 1)
        assert.equal(body.action, 'workspace-settings.getWorkspaceGeneral')
        assert.deepEqual(decode(body.args), [id])
        if (responseFailure) return Response.json({ version: 1, ok: false, error: { code: 'authRequired' } }, { status: 401 })
        const next = renameGeneratedWorkspace(rows.get('mikka_workspaces')[0].value.name, 'zh-CN', name)
        assert.equal(next, defaultWorkspaceName('zh-CN', name))
        replaceWorkspace({ name: next }, rows)
        const value = { id, name: next, personal: true, canEdit: true }
        if (changeAfterRestore) replaceWorkspace({ slug: 'unexpected' }, rows)
        return Response.json({ version: 1, ok: true, result: encode(value) })
      },
    }
  }
  const scope = {
    pool, lease, async assertActive() {},
    owner: account(OWNER, ID, owner, ownerName),
    peer: account(PEER, PEER_ID, peer, PEER_NAME),
  }
  return { scope, owner, peer, events, originalName, englishName, ownerName, replaceWorkspace, retained, peerRetained,
    failResponse() { responseFailure = true }, changeAfterRestore() { changeAfterRestore = true } }
}

test('restores only a proven localized generated name through normal authenticated RPC, then exact cleanup', async () => {
  const f = await fixture(), helper = await captureGeneratedWorkspaceName(f.scope)
  f.replaceWorkspace({ name: f.englishName })
  const epoch = row({ workspaceId: ID, epoch: 1 })
  f.owner.set(EPOCHS, [epoch])
  const stages = []
  const result = await recordNativeCleanup('workspace-generated-name', () => helper.restore({ drained: true }), stages)
  assert.deepEqual(stages, [{ stage: 'workspace-generated-name', result: 'passed' }])
  assert.deepEqual(f.events, ['revoke', 'reauthenticate', 'request', 'revoke'])
  assert.equal(result.phase, 'restored')
  assert.equal(result.initialOwnerMatchesSealedBaseline, true)
  assert.deepEqual(f.owner.get(EPOCHS), [epoch])
  assert.deepEqual(result.initialName, { en: false, zhCN: true })
  assert.deepEqual(result.beforeName, { en: true, zhCN: false })
  assert.deepEqual(result.afterName, { en: false, zhCN: true })
  assert.equal(result.onlyGeneratedNameDifference, true)
  assert.equal(result.ownerMatchesSealedBaseline, true)
  assert.equal(result.peerMatchesSealedBaseline, true)
  const published = JSON.stringify(result)
  for (const privateValue of [OWNER, PEER, ID, f.ownerName, f.originalName, f.englishName, 'private-audit']) assert.equal(published.includes(privateValue), false)
})

test('name restoration shares the pool exact audit receipts without accepting a changed or unregistered row', async () => {
  for (const variant of ['receipted', 'changed', 'unregistered']) {
    const f = await fixture(), helper = await captureGeneratedWorkspaceName(f.scope)
    f.replaceWorkspace({ name: f.englishName })
    const audit = row({ id: 'retained-fixture-event', ownerId: OWNER, action: 'delete', source: 'source_deleted' })
    f.owner.set('resource_access_events', [audit])
    if (variant !== 'unregistered') f.retained.push({ table_name: 'resource_access_events', record_id: audit.value.id, fingerprint: createHash('sha256').update(audit.text).digest('hex') })
    if (variant === 'changed') f.owner.set('resource_access_events', [row({ ...audit.value, action: 'changed' })])
    if (variant === 'receipted') {
      assert.equal((await helper.restore({ drained: true })).phase, 'restored')
      assert.deepEqual(f.owner.get('resource_access_events'), [audit], 'immutable audit is retained in full')
    } else {
      await assert.rejects(helper.restore({ drained: true }), { code: 'WORKSPACE_NAME_CLEANUP_UNPROVEN' })
      assert.deepEqual(f.events, ['revoke'], 'an unproven footprint never reaches the restore RPC')
    }
  }
})

test('unchanged name needs no reauthentication or RPC and drain is mandatory', async () => {
  const f = await fixture(), helper = await captureGeneratedWorkspaceName(f.scope)
  await assert.rejects(helper.restore(), { code: 'WORKSPACE_NAME_DRAIN_REQUIRED' })
  assert.deepEqual(f.events, [])
  const result = await helper.restore({ drained: true })
  assert.deepEqual(f.events, ['revoke'])
  assert.equal(result.phase, 'unchanged')
  assert.equal(result.restored, false)
  assert.equal(result.ownerMatchesSealedBaseline, true)
})

test('custom names, unrelated workspace fields, ACL policy changes and peer changes fail before reauthentication', async () => {
  for (const variant of ['custom', 'owner-field', 'acl-policy', 'peer']) {
    const f = await fixture(), helper = await captureGeneratedWorkspaceName(f.scope)
    f.replaceWorkspace({ name: f.englishName })
    if (variant === 'custom') f.replaceWorkspace({ name: 'Unknown custom edit' })
    if (variant === 'owner-field') f.replaceWorkspace({ slug: 'unexpected' })
    if (variant === 'acl-policy') {
      const policy = f.owner.get('resource_access_policies')[0].value
      f.owner.set('resource_access_policies', [row({ ...policy, visibility: 'shared' })])
    }
    if (variant === 'peer') f.peer.set('user', [row({ id: PEER, name: 'Unexpected peer edit' })])
    await assert.rejects(helper.restore({ drained: true }), { code: 'WORKSPACE_NAME_CLEANUP_UNPROVEN' })
    assert.deepEqual(f.events, ['revoke'])
    assert.equal(helper.read().restored, false)
  }
})

test('a rejected normal RPC or a new unrelated change cannot report successful cleanup', async () => {
  for (const variant of ['response', 'after']) {
    const f = await fixture(), helper = await captureGeneratedWorkspaceName(f.scope)
    f.replaceWorkspace({ name: f.englishName })
    if (variant === 'response') f.failResponse()
    else f.changeAfterRestore()
    await assert.rejects(helper.restore({ drained: true }), { code: 'WORKSPACE_NAME_RESTORE_FAILED' })
    assert.notEqual(helper.read().phase, 'restored')
    assert.notEqual(helper.read().ownerMatchesSealedBaseline, true)
    // The surrounding original release remains able to revoke any newly
    // registered auth fixture even when restoration itself fails.
    await f.scope.pool.revokeSessions(f.scope.lease)
  }
})

test('dual-reader lifecycle proves both accounts before restoring only localized names with their own sessions', async () => {
  for (const mode of ['peer', 'both', 'ordinary-parity', 'unknown-audit', 'after']) {
    const f = await fixture()
    const helper = await captureGeneratedWorkspaceName(f.scope, { includePeerCoordinator: mode !== 'ordinary-parity' })
    f.replaceWorkspace({ name: defaultWorkspaceName('en', PEER_NAME) }, f.peer)
    if (mode === 'both' || mode === 'unknown-audit') f.replaceWorkspace({ name: f.englishName })
    const audit = row({ id: 'peer-event', ownerId: PEER, action: 'delete', source: 'source_deleted' })
    f.peer.set('resource_access_events', [audit])
    if (mode !== 'unknown-audit') f.peerRetained.push({ table_name: 'resource_access_events', record_id: audit.value.id, fingerprint: createHash('sha256').update(audit.text).digest('hex') })
    if (mode === 'ordinary-parity' || mode === 'unknown-audit') {
      await assert.rejects(helper.restore({ drained: true }), { code: 'WORKSPACE_NAME_CLEANUP_UNPROVEN' })
      assert.deepEqual(f.events, ['revoke'])
    } else if (mode === 'after') {
      f.changeAfterRestore()
      await assert.rejects(helper.restore({ drained: true }), { code: 'WORKSPACE_NAME_RESTORE_FAILED' })
      assert.equal(helper.read().peerMatchesSealedBaseline, false)
    } else {
      const result = await helper.restore({ drained: true })
      assert.deepEqual(f.events, ['revoke', ...(mode === 'both' ? ['reauthenticate', 'request'] : []), 'peer-reauthenticate', 'peer-request', 'revoke'])
      assert.equal(result.ownerMatchesSealedBaseline, true)
      assert.equal(result.peerMatchesSealedBaseline, true)
      assert.equal(result.phase, 'restored')
      for (const value of [PEER_ID, PEER_NAME, PEER]) assert.equal(JSON.stringify(result).includes(value), false)
    }
    assert.deepEqual(f.peer.get('resource_access_events'), [audit])
  }
})
