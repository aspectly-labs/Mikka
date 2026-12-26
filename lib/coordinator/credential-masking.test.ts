import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import type { PoolClient } from 'pg'
import { observeCommitEffects } from '../db/commit-effects'
import { coordinatorSessions } from '../db/schema'
import { GitHubAccessError } from '../github/user-access-error'

// The safety floor (decision 2026-11-02-1600): a GitHub token never persists in
// Coordinator memory. The actual store function runs against an in-memory stand-in.
const token = 'ghu_' + 'S'.repeat(36)
const updates: Record<string, unknown>[] = []
let memory = ''
const client = { async query(command: string) {
  assert.ok(['BEGIN', 'COMMIT', 'ROLLBACK'].includes(command))
  return { command, rows: [] }
} } as unknown as PoolClient
observeCommitEffects(client)
const tx = {
  session: { client },
  async execute() { return { rows: [] } },
  insert(table: unknown) {
    assert.equal(table, coordinatorSessions)
    return { values: () => ({ async onConflictDoNothing() {} }) }
  },
  select() {
    const builder = { from: () => builder, where: () => ({ for: async () => [{ memory }] }) }
    return builder
  },
  update(table: unknown) {
    assert.equal(table, coordinatorSessions)
    return { set(value: Record<string, unknown>) { updates.push(value); return { where: () => Promise.resolve(undefined) } } }
  },
}
const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports })
stub('../db/index.ts', { db: { ...tx, transaction: async <T>(fn: (value: typeof tx) => Promise<T>) => {
  await client.query('BEGIN')
  try { const result = await fn(tx); await client.query('COMMIT'); return result }
  catch (error) { await client.query('ROLLBACK'); throw error }
} }, pool: { query: async () => ({ rows: [{ present: false }] }) } })
stub('../agent-runs.ts', { visibleRuns: () => {}, readRun: () => {} })
stub('../issue-access.ts', { issueForUser: () => {} })
stub('../issue-visibility.ts', { issueVisibility: () => {} })
// Saving memory must not enter the unrelated GitHub read/auth graph.
stub('../github/user-access.ts', { GitHubAccessError, githubRepositoryReadCredential: () => assert.fail('chat masking must not read GitHub source') })
stub('../task-identifier-server.ts', { taskIdentifiers: () => {}, syncWorkspaceTaskPrefix: () => {}, taskIdentifierNamespaceInUse: () => {} })
stub('../artifacts/store.ts', { artifactSummaries: () => {} })
stub('./wake.ts', { coordinatorEnabled: () => false, wakeCoordinator: async () => {} })

let store: typeof import('./store')
before(async () => { store = await import('./store') })

test('a memory edit never stores a token', async () => {
  updates.length = 0; memory = 'earlier'
  const result = await store.editMemory('owner', current => ({ memory: `${current}\nkey ${token}`, result: { remembered: true } }), 'bot')
  assert.deepEqual(result, { remembered: true })
  const saved = updates.find(update => 'memory' in update)
  assert.equal(saved?.memory, 'earlier\nkey [secret:github-token]')
})
