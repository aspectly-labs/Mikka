import assert from 'node:assert/strict'
import test from 'node:test'
import { gmailNotification } from '@/lib/suggestions/notification'

test('a stale scoring attempt does not open a supplemental provider read or a second decision', async t => {
  let active = true, reads = 0, decisions = 0, loseAt: 'decision' | 'read' = 'decision'
  t.mock.method(console, 'error', () => {})
  t.mock.module('@/lib/execution-settings', { namedExports: { executionWorkspace: async () => 'synthetic-workspace' } })
  t.mock.module('@/lib/coordinator/decide', { namedExports: { decide: async () => {
    decisions++
    if (loseAt === 'decision') active = false
    return new Map([['level', { type: 'choice', name: 'level', choice: 'unclear' }]])
  } } })
  t.mock.module('@/lib/composio', { namedExports: { runComposioAction: async () => {
    reads++; if (loseAt === 'read') active = false
    return { accountId: 'synthetic', data: { messageText: 'A longer synthetic notification than before' } }
  } } })
  const { scoreWithAdmission } = await import('./score')
  const item = gmailNotification('synthetic-owner', { id: 'fixture', subject: 'Fixture' })
  assert.ok(item); item.connectedAccountId = 'synthetic'
  const check = async () => { if (!active) throw new Error('lease no longer held') }
  assert.equal(await scoreWithAdmission(item, [], null, new Date(), check), null)
  assert.equal(decisions, 1); assert.equal(reads, 0)
  active = true; loseAt = 'read'
  assert.equal(await scoreWithAdmission(item, [], null, new Date(), check), null)
  assert.equal(decisions, 2, 'only the first decision of each independent attempt ran')
  assert.equal(reads, 1)
})
