import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { fingerprintOwnedRows } from '../../../scripts/test-accounts/pool.mjs'
import { observeAccountRelease } from './account-release-observer.mjs'

const row = value => ({ value, text: JSON.stringify(value) })
const event = row({ id: 'private-event', ownerId: 'private-owner', action: 'delete', source: 'source_deleted' })
const receipt = { table_name: 'resource_access_events', record_id: event.value.id, fingerprint: createHash('sha256').update(event.text).digest('hex') }

function fixture() {
  const lease = { id: 'private-lease', pairId: 'private-pair', generation: 1, environmentId: 'private-environment' }
  const peer = new Map([['resource_access_workspace_epochs', []], ['resource_access_events', []]])
  const owner = structuredClone(peer)
  const workspace = { id: 'private-row', userId: 'private-owner', name: 'private-original-name', updatedAt: 'private-time' }
  owner.set('mikka_workspaces', [row(workspace)])
  const accounts = [
    { role: 'owner', user_id: 'private-owner', baseline: fingerprintOwnedRows(owner, new Map()) },
    { role: 'peer', user_id: 'private-peer', baseline: fingerprintOwnedRows(peer, new Map()) },
  ]
  const retained = []
  let reason = null
  const client = { async query(sql, args) {
    if (sql.startsWith('SELECT role')) return { rows: accounts }
    if (sql.includes("to_regclass('mikka_test_accounts.retained_audit')")) return { rows: [{ receipts: 'mikka_test_accounts.retained_audit' }] }
    if (sql.includes('FROM mikka_test_accounts.retained_audit')) return { rows: args[0] === 'private-owner' ? retained : [] }
    return { rows: [{ blocked_reason: reason }] }
  } }
  const result = { state: 'released', privateId: 'private-result' }
  const pool = {
    current: async (_client, value, options) => { assert.equal(value, lease); assert.equal(options.readOnly, true); assert.equal(options.requireUnexpired, true) },
    transaction: async (callback, options) => { assert.deepEqual(options, { readOnly: true }); return callback(client) },
    ownedRows: async (_client, id) => id === 'private-owner' ? owner : peer,
    release: async () => result,
  }
  return { scope: { lease, owner: { userId: 'private-owner' }, peer: { userId: 'private-peer' }, pool }, result, owner, peer, retained,
    mutate: () => { owner.set('mikka_workspaces', [row({ ...workspace, name: 'private-renamed-name' })]); reason = 'ACCOUNT_DIRTY'; result.state = 'quarantined' } }
}
test('observer preserves actual release identity while reporting only changed field names and counts', async () => {
  const f = fixture(), original = f.scope.pool.release
  const observation = await observeAccountRelease(f.scope)
  f.mutate()
  assert.equal(await f.scope.pool.release(f.scope.lease, { outcome: 'clean' }), f.result)
  const report = observation.read()
  assert.equal(report.blockedReason, 'ACCOUNT_DIRTY')
  assert.deepEqual(report.owner.changes, [{ table: 'mikka_workspaces', beforeRows: 1, afterRows: 1, changedFieldValueSets: ['name'], otherChangedFieldCount: 0 }])
  assert.equal(report.owner.matchesSealedBaselineBefore, true)
  assert.equal(report.owner.matchesSealedBaselineAfter, false)
  assert.equal(report.peer.matchesSealedBaselineAfter, true)
  assert.ok(!JSON.stringify(report).includes('private-'))
  observation.restore()
  assert.equal(f.scope.pool.release, original)
})
test('a clean release matches both sealed baselines with empty epoch tables and ignores other leases', async () => {
  const f = fixture(), observation = await observeAccountRelease(f.scope)
  assert.equal(await f.scope.pool.release({ ...f.scope.lease, id: 'other' }, {}), f.result)
  assert.deepEqual(observation.read(), { observed: false })
  assert.equal(await f.scope.pool.release(f.scope.lease, {}), f.result)
  const report = observation.read()
  assert.equal(report.blockedReason, null)
  for (const account of [report.owner, report.peer]) {
    assert.deepEqual(account, { matchesSealedBaselineBefore: true, matchesSealedBaselineAfter: true, changedTableCount: 0, changes: [] })
  }
})
test('an exact receipt can restore a dirty baseline without changing the raw audit row', async () => {
  const f = fixture()
  f.owner.set('resource_access_events', [event])
  const observation = await observeAccountRelease(f.scope)
  f.retained.push(receipt)
  assert.equal(await f.scope.pool.release(f.scope.lease, {}), f.result)
  assert.deepEqual(observation.read().owner, { matchesSealedBaselineBefore: false, matchesSealedBaselineAfter: true, changedTableCount: 0, changes: [] })
})
test('checkpoints show raw audit changes while only the matching account and bytes qualify for retention', async () => {
  const f = fixture(), observation = await observeAccountRelease(f.scope)
  f.retained.push(receipt)
  f.owner.set('resource_access_events', [event])
  f.peer.set('resource_access_events', [event])
  const added = await observation.checkpoint()
  assert.equal(added.owner.matchesSealedBaselineAfter, true)
  assert.equal(added.peer.matchesSealedBaselineAfter, false)
  assert.deepEqual(added.owner.changes, [{ table: 'other', beforeRows: 0, afterRows: 1, changedFieldValueSets: ['id', 'ownerId'], otherChangedFieldCount: 2 }])
  assert.ok(!JSON.stringify(added).includes('private-'))
  f.owner.set('resource_access_events', [row({ ...event.value, action: 'changed' })])
  const changed = await observation.checkpoint()
  assert.equal(changed.owner.matchesSealedBaselineBefore, true)
  assert.equal(changed.owner.matchesSealedBaselineAfter, false)
  assert.deepEqual(changed.owner.changes, [{ table: 'other', beforeRows: 1, afterRows: 1, changedFieldValueSets: [], otherChangedFieldCount: 1 }])
})
test('original rejection and observation read failure never alter release behavior', async () => {
  const f = fixture(), error = new Error('private-failure')
  f.scope.pool.release = async () => { throw error }
  const observation = await observeAccountRelease(f.scope)
  await assert.rejects(f.scope.pool.release(f.scope.lease, {}), actual => actual === error)
  assert.deepEqual(observation.read(), { observed: false })
  const g = fixture(), second = await observeAccountRelease(g.scope)
  g.scope.pool.ownedRows = async () => { throw new Error('private-read-failure') }
  assert.equal(await g.scope.pool.release(g.scope.lease, {}), g.result)
  assert.deepEqual(second.read(), { observed: false, failure: 'ACCOUNT_DIAGNOSTIC_READ_FAILED' })
})

test('per-step checkpoints expose only the actual transition and preserve final release', async () => {
  const f = fixture(), observation = await observeAccountRelease(f.scope)
  assert.equal((await observation.checkpoint()).owner.changedTableCount, 0)
  f.mutate()
  const changed = await observation.checkpoint()
  assert.deepEqual(changed.owner.changes[0].changedFieldValueSets, ['name'])
  assert.ok(!JSON.stringify(changed).includes('private-'))
  assert.equal((await observation.checkpoint()).owner.changedTableCount, 0)
  assert.equal(await f.scope.pool.release(f.scope.lease, {}), f.result)
  assert.equal(observation.read().blockedReason, 'ACCOUNT_DIRTY')
})
