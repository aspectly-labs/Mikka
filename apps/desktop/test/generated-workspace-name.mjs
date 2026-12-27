import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { fingerprintOwnedRows, TestAccountPool } from '../../../scripts/test-accounts/pool.mjs'
import { retainedAuditFingerprints } from '../../../scripts/test-accounts/retained-resource-audit.mjs'

const importOptions = { parentURL: import.meta.url, tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) }

const fail = code => { throw Object.assign(new Error(code), { code }) }
const requireTrue = (value, code = 'WORKSPACE_NAME_CLEANUP_UNPROVEN') => { if (!value) fail(code) }
const nameState = (name, expected) => ({ en: name === expected.en, zhCN: name === expected['zh-CN'] })

/**
 * The real UI localizes its owner's generated personal-workspace name. Preserve
 * that behavior, then restore only this exact fixture change through its normal
 * authenticated read after all native work has drained. No business SQL writes,
 * baseline changes, or credential access. Every check uses the pool fingerprint.
 */
export async function captureGeneratedWorkspaceName(scope, { includePeerCoordinator = false } = {}) {
  requireTrue(scope?.pool instanceof TestAccountPool, 'WORKSPACE_NAME_SCOPE_REQUIRED')
  const lease = { ...scope.lease }
  const owners = [scope.owner?.userId, scope.peer?.userId]
  requireTrue(owners.every(value => typeof value === 'string' && value) && owners[0] !== owners[1], 'WORKSPACE_NAME_SCOPE_REQUIRED')
  const { defaultWorkspaceName } = await tsImport('../../../lib/workspace-name.ts', importOptions)
  const { encode, decode } = await tsImport('../../../lib/desktop-rpc/wire.ts', importOptions)
  const evidence = { captured: false, phase: 'capture', restored: false }
  const readers = includePeerCoordinator ? ['owner', 'peer'] : ['owner']
  let original

  async function snapshot(projectNames = false) {
    await scope.assertActive()
    requireTrue(scope.lease.id === lease.id && scope.lease.generation === lease.generation, 'WORKSPACE_NAME_SCOPE_REQUIRED')
    return scope.pool.transaction(async client => {
      await scope.pool.current(client, lease, { readOnly: true, requireUnexpired: true })
      const accounts = (await client.query('SELECT role,user_id,baseline FROM mikka_test_accounts.accounts WHERE pair_id=$1 ORDER BY role', [lease.pairId])).rows
      requireTrue(accounts.length === 2 && accounts[0].role === 'owner' && accounts[0].user_id === owners[0] && accounts[1].role === 'peer' && accounts[1].user_id === owners[1], 'WORKSPACE_NAME_SCOPE_REQUIRED')
      requireTrue(accounts.every(account => /^[a-f0-9]{64}$/.test(account.baseline)), 'WORKSPACE_NAME_SCOPE_REQUIRED')
      const states = {}
      for (const { role, user_id: userId, baseline } of accounts) {
        const initial = original?.[role]
        requireTrue(scope[role].userId === userId && (!initial || initial.baseline === baseline), 'WORKSPACE_NAME_SCOPE_REQUIRED')
        const owned = await scope.pool.ownedRows(client, userId)
        // Use only this account's immutable receipts for both real and projected hashes.
        const receipts = await retainedAuditFingerprints(client, userId)
        const state = { baseline, matches: fingerprintOwnedRows(owned, receipts) === baseline }
        states[role] = state
        if (!readers.includes(role)) continue
        const users = (owned.get('user') ?? []).filter(row => row.value.id === userId)
        const personal = (owned.get('mikka_workspaces') ?? []).filter(row => row.value.userId === userId && row.value.kind === 'personal')
        requireTrue(users.length === 1 && personal.length === 1, 'WORKSPACE_NAME_SCOPE_REQUIRED')
        const workspace = personal[0].value
        const userName = users[0].value.name
        requireTrue(typeof userName === 'string' && typeof workspace.name === 'string', 'WORKSPACE_NAME_SCOPE_REQUIRED')
        Object.assign(state, { id: workspace.id, name: workspace.name, userName })
        if (projectNames && !state.matches) {
          requireTrue(state.id === initial.id)
          const rows = (await client.query(
            'SELECT jsonb_set(to_jsonb(w), \'{name}\', to_jsonb($2::text), false)::text AS data FROM public.mikka_workspaces w WHERE id=$1 AND "userId"=$3 AND kind=\'personal\'',
            [initial.id, initial.name, userId],
          )).rows
          requireTrue(rows.length === 1 && typeof rows[0].data === 'string')
          requireTrue(isDeepStrictEqual(JSON.parse(rows[0].data), { ...workspace, name: initial.name }))
          state.projected = fingerprintOwnedRows(owned, receipts, { id: initial.id, text: rows[0].data })
        }
      }
      await scope.pool.current(client, lease, { readOnly: true, requireUnexpired: true })
      return states
    }, { readOnly: true })
  }

  original = await snapshot()
  for (const role of readers) {
    const state = original[role]
    state.expected = {
      en: defaultWorkspaceName('en', state.userName).slice(0, 120),
      'zh-CN': defaultWorkspaceName('zh-CN', state.userName).slice(0, 120),
    }
    state.locale = ['en', 'zh-CN'].find(value => state.name === state.expected[value])
  }
  evidence.captured = true
  evidence.initialName = nameState(original.owner.name, original.owner.expected)
  evidence.initialOwnerMatchesSealedBaseline = original.owner.matches

  return {
    read() { return structuredClone(evidence) },
    async restore({ drained } = {}) {
      requireTrue(drained === true, 'WORKSPACE_NAME_DRAIN_REQUIRED')
      evidence.phase = 'original-auth-cleanup'
      // Exactly the same registered-session and login-audit cleanup as release.
      // This keeps the lease active and does not mark it clean or close its DB.
      await scope.assertActive()
      await scope.pool.revokeSessions(scope.lease)
      evidence.phase = 'preflight'
      const current = await snapshot(true)
      evidence.beforeName = nameState(current.owner.name, original.owner.expected)
      evidence.peerMatchesSealedBaseline = current.peer.matches
      if (!includePeerCoordinator) requireTrue(current.peer.matches)
      // Prove both footprints before reauthenticating either account.
      const changed = []
      for (const role of readers) {
        const before = current[role], initial = original[role]
        requireTrue(before.id === initial.id && before.userName === initial.userName)
        if (before.matches) {
          requireTrue(before.name === initial.name)
          continue
        }
        requireTrue(initial.locale && before.name !== initial.name && Object.values(initial.expected).includes(before.name))
        requireTrue(before.projected === initial.baseline)
        requireTrue(typeof scope[role].reauthenticate === 'function', 'WORKSPACE_NAME_REAUTH_REQUIRED')
        changed.push(role)
      }
      if (changed.length) evidence.onlyGeneratedNameDifference = true
      for (const role of changed) {
        const account = scope[role], initial = original[role]
        evidence.phase = 'reauthenticate'
        await account.reauthenticate()
        evidence.phase = 'restore'
        const response = await account.request('/api/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-mikka-rpc': '1', 'x-mikka-locale': initial.locale },
          body: JSON.stringify({ version: 1, action: 'workspace-settings.getWorkspaceGeneral', args: encode([initial.id]) }),
        })
        const body = await response.json()
        requireTrue(response.status === 200 && body?.version === 1 && body?.ok === true, 'WORKSPACE_NAME_RESTORE_FAILED')
        const value = decode(body.result)
        requireTrue(value && !value.error && value.id === initial.id && value.name === initial.name && value.personal === true && value.canEdit === true, 'WORKSPACE_NAME_RESTORE_FAILED')
      }
      if (changed.length) {
        evidence.phase = 'restored-auth-cleanup'
        await scope.pool.revokeSessions(scope.lease)
      }
      evidence.phase = 'verify'
      const after = changed.length ? await snapshot() : current
      evidence.afterName = nameState(after.owner.name, original.owner.expected)
      evidence.ownerMatchesSealedBaseline = after.owner.matches
      evidence.peerMatchesSealedBaseline = after.peer.matches
      requireTrue(after.owner.matches && after.peer.matches, 'WORKSPACE_NAME_RESTORE_FAILED')
      for (const role of readers) {
        const final = after[role], initial = original[role]
        requireTrue(final.id === initial.id && final.name === initial.name && final.userName === initial.userName, 'WORKSPACE_NAME_RESTORE_FAILED')
      }
      evidence.restored = changed.length > 0
      evidence.phase = evidence.restored ? 'restored' : 'unchanged'
      return structuredClone(evidence)
    },
  }
}
