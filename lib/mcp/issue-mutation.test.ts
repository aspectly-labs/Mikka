import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { actingContext } from '@/lib/activity-actor'
import { workspaceMembers, workspaces } from '@/lib/db/workspace-schema'
import { organizationWorkspaces } from '@/lib/db/governance-schema'

type Receipt = { userId: string; toolCallId: string; operation: string; inputHash: string; issueId: string; result: Record<string, unknown>; effects: unknown[] }
const receipts = new Map<string, Receipt>()
const issues: string[] = []
const dialect = new PgDialect()
const workspaceId = '53100000-0000-4000-8000-000000000001'
const key = (condition: SQL) => JSON.stringify(dialect.sqlToQuery(condition).params)
let allowed = true
const wake = mock.fn(async (_userId: string) => {})
const access = mock.fn(async () => { if (!allowed) throw new Error('issueNotFound') })
mock.module('@/lib/coordinator/wake', { namedExports: { wakeCoordinator: wake } })
mock.module('@/lib/issue-access', { namedExports: { requireIssueAccess: access } })
const queryExecutor = {
  async execute(query: SQL) { assert.match(dialect.sqlToQuery(query).sql, /pg_advisory_xact_lock/); assert.match(String(dialect.sqlToQuery(query).params[0]), /^issue-tool:/) },
  select() { return { from() { return { where(condition: SQL) { return { async limit() { const row = receipts.get(key(condition)); return row ? [structuredClone(row)] : [] } } } } } } },
  insert() { return { async values(receipt: Receipt) { receipts.set(JSON.stringify([receipt.userId, receipt.toolCallId]), structuredClone(receipt)) } } },
  update() { return { set(values: Partial<Receipt>) { return { async where(condition: SQL) { const row = receipts.get(key(condition)); assert.ok(row); Object.assign(row, structuredClone(values)) } } } } },
}
const executor = {
  ...queryExecutor,
  async transaction<T>(callback: (tx: typeof queryExecutor) => Promise<T>): Promise<T> {
    const snapshot = structuredClone(receipts), savedIssues = [...issues]
    try { return await callback(queryExecutor) }
    catch (error) {
      receipts.clear(); for (const [key, value] of snapshot) receipts.set(key, value)
      issues.splice(0, issues.length, ...savedIssues)
      throw error
    }
  },
}
mock.module('@/lib/db', { namedExports: { db: executor,
  pool: { query: async () => { throw new Error('Unexpected APP authority query for the no-Organization mutation fixture') } },
  withDatabaseTransaction: (_tx: unknown, fn: () => unknown) => fn() } })
const workspaceTransaction = { select: (columns: Record<string, unknown>) => ({ from: (table: unknown) => {
  let organizationJoined = false
  const selection = { leftJoin(joined: unknown, predicate: SQL) {
    assert.equal(table, workspaceMembers); assert.equal(joined, organizationWorkspaces)
    assert.deepEqual(columns, { id: workspaceMembers.userId, organizationId: organizationWorkspaces.organizationId })
    const join = dialect.sqlToQuery(predicate)
    assert.equal(join.sql, '"mikka_organization_workspaces"."workspaceId" = "mikka_workspace_members"."workspaceId"')
    assert.deepEqual(join.params, [])
    organizationJoined = true
    return selection
  }, where: (condition: SQL) => ({ for: async (mode: string, options?: { of?: unknown }) => {
  assert.equal(mode, 'share')
  const query = dialect.sqlToQuery(condition)
  assert.ok(query.params.includes(workspaceId))
  if (table === workspaces) return [{ id: workspaceId, kind: 'team', ownerId: 'owner' }]
  assert.equal(table, workspaceMembers); assert.ok(query.params.includes('active'))
  assert.equal(organizationJoined, true); assert.equal(options?.of, workspaceMembers)
  const userId = query.params[1]
  assert.ok(userId === 'owner' || userId === 'other-owner')
  return [{ id: userId, organizationId: null }]
} }) }
  return selection
} }) }
mock.module('@/lib/workspace-db', { namedExports: {
  workspaceDb: { transaction: (work: (tx: typeof workspaceTransaction) => unknown) => work(workspaceTransaction) },
  workspacePool: { query: async () => { throw new Error('Issue mutation must use its held Workspace transaction') } },
} })
let mutate: typeof import('./issue-mutation').idempotentIssueMutation
before(async () => {
  const implementation = (await import('./issue-mutation')).idempotentIssueMutation
  mutate = (userId, ...args) => actingContext.run({ userId, tokenWorkspaceId: workspaceId }, () => implementation(userId, ...args))
})
beforeEach(() => { receipts.clear(); issues.length = 0; allowed = true; wake.mock.resetCalls(); access.mock.resetCalls() })

test('replaying an older receipt retries a failed wake without repeating the mutation', async () => {
  const change = mock.fn(async () => ({ id: 'issue', title: 'Original title' }))
  const request = () => mutate('owner', 'create_issue', 'call', { title: 'Original title' }, change)
  await request()
  const [receipt] = receipts.values()
  receipt.effects.push({ kind: 'wake', userId: receipt.userId })
  wake.mock.mockImplementationOnce(async () => { throw new Error('temporary wake failure') })
  await assert.rejects(request(), /temporary wake failure/)
  assert.deepEqual(await request(), { id: 'issue', title: 'Original title' })
  assert.equal(access.mock.callCount(), 2, 'each replay rechecks access')
  await request()
  assert.equal(change.mock.callCount(), 1)
  assert.deepEqual(wake.mock.calls.map(call => call.arguments), [['owner'], ['owner']], 'a successful wake clears the receipt')
})

test('validation failure rolls back the partial write and leaves no receipt', async () => {
  await assert.rejects(mutate('owner', 'create_issue', 'call', {}, async () => {
    issues.push('partial')
    throw new Error('memberNotJoined')
  }), /memberNotJoined/)
  assert.deepEqual(issues, [])
  assert.equal(receipts.size, 0)
  assert.equal(wake.mock.callCount(), 0)
})

test('receipts are owner scoped, compare normalized payloads and reject revoked access', async () => {
  const change = mock.fn(async () => ({ id: 'issue' }))
  await mutate('owner', 'update_issue', 'call', { title: 'Task', status: 'doing' }, change)
  await mutate('owner', 'update_issue', 'call', { status: 'doing', title: 'Task', labels: undefined }, change)
  assert.equal(change.mock.callCount(), 1)
  await assert.rejects(mutate('owner', 'update_issue', 'call', { title: 'Other' }, change), /issueToolCallConflict/)
  await assert.rejects(mutate('owner', 'create_issue', 'call', { title: 'Task', status: 'doing' }, change), /issueToolCallConflict/)
  await mutate('other-owner', 'update_issue', 'call', { title: 'Task', status: 'doing' }, change)
  assert.equal(change.mock.callCount(), 2)
  allowed = false
  await assert.rejects(mutate('owner', 'update_issue', 'call', { title: 'Task', status: 'doing' }, change), /issueNotFound/)
  for (const invalid of ['', 'x'.repeat(201)]) await assert.rejects(mutate('owner', 'create_issue', invalid, {}, change), /issueToolCallConflict/)
  assert.equal(change.mock.callCount(), 2)
})
