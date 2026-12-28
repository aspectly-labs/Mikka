import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import type { Pool } from 'pg'

const scope = { ownerId: 'requester', workspaceId: 'workspace' }
const entry = { id: 'selected', harness: 'claude_code', model: 'claude-haiku-5-5',
  source: { kind: 'subscription', connectionId: 'connection' } } as const
let memberAllowed = true, stale = true
const calls: string[] = []
const quota = () => ({ vendor: 'claude_code', source: 'official', status: 'ok', plan: 'Pro',
  observedAt: new Date(Date.now() - (stale ? 61_000 : 0)).toISOString(),
  windows: [{ kind: 'five_hour', used: .2, resetsAt: '2030-01-01T00:00:00Z' }] })
mock.module(new URL('./subscription-runtime.ts', import.meta.url).href, { namedExports: { subscriptionRuntime: () => ({
  workspace: async (...args: string[]) => {
    calls.push('workspace'); assert.deepEqual(args, [scope.ownerId, scope.workspaceId])
    if (!memberAllowed) throw new Error('fixture membership revoked')
  },
  usage: async () => { calls.push('settings-usage'); stale = false },
  allowance: async (owner: string, connection: string, signal: AbortSignal) => {
    calls.push('allowance'); assert.deepEqual([owner, connection], [scope.ownerId, 'connection'])
    assert.equal(signal.aborted, false); stale = false
  },
}) } })
mock.module(new URL('./model-provider-health.ts', import.meta.url).href, { namedExports: {
  providerHealthStates: async () => new Map(), providerSourceKey: () => 'subscription:connection',
} })
const { credentialStates } = await import('./model-order')
const query = { query: async () => ({ rows: [{ id: 'connection', provider: 'claude', epoch: '1',
  state: 'connected', paused: false, removed: false, quota: quota() }] }) } as unknown as Pool
const read = () => credentialStates(query, scope, [entry],
  [{ ...entry, name: entry.model, provider: 'claude' }], undefined, { probe: 'always' })
beforeEach(() => { calls.length = 0; memberAllowed = true; stale = true })

test('concurrent startup checks share one workspace check and both read its refreshed allowance', async () => {
  for (const state of await Promise.all([read(), read()])) assert.equal(state.get(entry.id)?.credential.usable, true)
  assert.deepEqual([...calls], ['workspace', 'allowance'])
})

test('membership denial cannot start either allowance or Settings usage', async () => {
  memberAllowed = false
  const state = await read()
  assert.equal(state.get(entry.id)?.credential.usable, false)
  assert.deepEqual([...calls], ['workspace'])
})

test('each completed forced refresh still performs a fresh allowance call', async () => {
  await read(); await read()
  assert.equal(calls.filter(call => call === 'allowance').length, 2)
  assert.equal(calls.includes('settings-usage'), false)
})
