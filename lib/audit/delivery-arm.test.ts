import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'

// #1371: an audit receipt is delivered right after its business change commits, by the
// audit-retention due timer, not at the next hourly sweep.
const armed: Array<{ executor: unknown; kind: string }> = []
const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports })
stub('../db/index.ts', { pool: {}, db: {} })
stub('../workspace-db.ts', { workspacePool: {} })
stub('../due-timer.ts', { armDueTimerAfterCommit: (executor: unknown, kind: string) => { armed.push({ executor, kind }) } })

test('one insert and one audit-retention wake on the same transaction for a single receipt or a batch', async () => {
  const { enqueueWorkspaceAudit, enqueueWorkspaceAudits } = await import('./delivery')
  const inserted: { id: string }[][] = []
  const tx = { insert: () => ({ values: async (rows: { id: string }[]) => { inserted.push(rows) } }) } as never
  const event = { workspaceId: randomUUID(), actor: { type: 'system' }, action: 'audit.retention_changed', metadata: { retentionDays: 30, legalHold: false } } as const
  const id = await enqueueWorkspaceAudit(tx, event)
  assert.equal(inserted[0][0].id, id)
  const wake = { executor: tx, kind: 'audit-retention' }
  assert.deepEqual(armed, [wake])
  await enqueueWorkspaceAudits(tx, [event, event])
  assert.deepEqual(inserted.map(rows => rows.length), [1, 2])
  assert.deepEqual(armed, [wake, wake])
})
