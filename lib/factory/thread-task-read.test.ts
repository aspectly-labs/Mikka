import assert from 'node:assert/strict'
import test from 'node:test'
import type { PoolClient } from 'pg'
import { factorySourceAllowed } from './public-flow'
import { readThreadFactoryTaskId } from './thread-task-read'
import type { FactoryIssueScope } from './scope'

const ISSUE_ID = '51000000-0000-4000-8000-000000000001'
const TASK_ID = '51000000-0000-4000-8000-000000000002'
const WORKSPACE_ID = '51000000-0000-4000-8000-000000000003'
const OTHER_WORKSPACE_ID = '51000000-0000-4000-8000-000000000004'
const OTHER_ISSUE_ID = '51000000-0000-4000-8000-000000000005'

const boundIssue: FactoryIssueScope = {
  userId: 'owner',
  scope: 'workspace',
  scopeVersion: 1,
  workspaceId: WORKSPACE_ID,
  ownershipState: 'bound',
}

function makeDb(rows: Record<string, unknown>[]) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  return {
    calls,
    database: {
      async query(sql: string, params?: unknown[]) {
        calls.push({ sql, params: params ?? [] })
        return { rows }
      },
    } as unknown as Pick<PoolClient, 'query'>,
  }
}

test('owner gets canonical factoryTaskId when bound issue and factory source are authorized', async () => {
  const { database, calls } = makeDb([
    {
      id: TASK_ID,
      issueId: ISSUE_ID,
      userId: 'owner',
      workspaceId: WORKSPACE_ID,
      sourceAllowed: true,
    },
  ])

  const result = await readThreadFactoryTaskId(database, {
    viewerId: 'owner',
    ownerId: 'owner',
    issueId: ISSUE_ID,
    workspaceId: WORKSPACE_ID,
    issue: boundIssue,
  })

  assert.equal(result, TASK_ID)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.params, [ISSUE_ID, 'owner', WORKSPACE_ID])
  const sql = calls[0]?.sql ?? ''
  assert.ok(sql.includes(factorySourceAllowed), 'query must evaluate canonical factorySourceAllowed')
  assert.match(sql, /FROM factory_tasks t\s+WHERE t\."issueId"=\$1 AND t\."userId"=\$2 AND t\."workspaceId"=\$3/)
  assert.match(sql, /ORDER BY t\."updatedAt" DESC, t\.id DESC\s+LIMIT 1/)
  // Ensure factorySourceAllowed stays in SELECT, not WHERE, so a rejected newest task cannot resurrect an older one.
  const whereClause = sql.slice(sql.indexOf('WHERE'))
  assert.equal(whereClause.includes('coordinator_events'), false)
})

test('non-owner and empty viewer fail closed with null before touching Postgres', async () => {
  const { database, calls } = makeDb([
    {
      id: TASK_ID,
      issueId: ISSUE_ID,
      userId: 'owner',
      workspaceId: WORKSPACE_ID,
      sourceAllowed: true,
    },
  ])

  for (const viewerId of ['collaborator', 'bot-actor', '']) {
    const result = await readThreadFactoryTaskId(database, {
      viewerId,
      ownerId: 'owner',
      issueId: ISSUE_ID,
      workspaceId: WORKSPACE_ID,
      issue: boundIssue,
    })
    assert.equal(result, null)
  }
  assert.equal(calls.length, 0)
})

test('foreign workspace or unbound issue fails closed with null before touching Postgres', async () => {
  const { database, calls } = makeDb([
    {
      id: TASK_ID,
      issueId: ISSUE_ID,
      userId: 'owner',
      workspaceId: WORKSPACE_ID,
      sourceAllowed: true,
    },
  ])

  const cases: Array<{ workspaceId: string | null; issue: FactoryIssueScope | null | undefined }> = [
    { workspaceId: OTHER_WORKSPACE_ID, issue: boundIssue },
    { workspaceId: WORKSPACE_ID, issue: { ...boundIssue, workspaceId: OTHER_WORKSPACE_ID } },
    { workspaceId: WORKSPACE_ID, issue: { ...boundIssue, ownershipState: 'pending' } },
    { workspaceId: WORKSPACE_ID, issue: { ...boundIssue, ownershipState: undefined } },
    { workspaceId: WORKSPACE_ID, issue: null },
    { workspaceId: null, issue: boundIssue },
  ]

  for (const entry of cases) {
    const result = await readThreadFactoryTaskId(database, {
      viewerId: 'owner',
      ownerId: 'owner',
      issueId: ISSUE_ID,
      workspaceId: entry.workspaceId,
      issue: entry.issue,
    })
    assert.equal(result, null)
  }
  assert.equal(calls.length, 0)
})

test('thread without issue or without factory task returns null', async () => {
  const { database: emptyDb, calls: emptyCalls } = makeDb([])
  assert.equal(
    await readThreadFactoryTaskId(emptyDb, {
      viewerId: 'owner',
      ownerId: 'owner',
      issueId: null,
      workspaceId: WORKSPACE_ID,
      issue: null,
    }),
    null,
  )
  assert.equal(emptyCalls.length, 0)

  assert.equal(
    await readThreadFactoryTaskId(emptyDb, {
      viewerId: 'owner',
      ownerId: 'owner',
      issueId: ISSUE_ID,
      workspaceId: WORKSPACE_ID,
      issue: boundIssue,
    }),
    null,
  )
  assert.equal(emptyCalls.length, 1)
})

test('rejected factorySourceAllowed or mismatched DB row fails closed with null', async () => {
  const badRows = [
    { id: TASK_ID, issueId: ISSUE_ID, userId: 'owner', workspaceId: WORKSPACE_ID, sourceAllowed: false },
    { id: TASK_ID, issueId: ISSUE_ID, userId: 'other-owner', workspaceId: WORKSPACE_ID, sourceAllowed: true },
    { id: TASK_ID, issueId: OTHER_ISSUE_ID, userId: 'owner', workspaceId: WORKSPACE_ID, sourceAllowed: true },
    { id: TASK_ID, issueId: ISSUE_ID, userId: 'owner', workspaceId: OTHER_WORKSPACE_ID, sourceAllowed: true },
  ]

  for (const row of badRows) {
    const { database } = makeDb([row])
    const result = await readThreadFactoryTaskId(database, {
      viewerId: 'owner',
      ownerId: 'owner',
      issueId: ISSUE_ID,
      workspaceId: WORKSPACE_ID,
      issue: boundIssue,
    })
    assert.equal(result, null)
  }
})

test('side threads never inherit primary factoryTaskId and fork threads scope strictly to their own attempts', async () => {
  const row = [{ id: TASK_ID, issueId: ISSUE_ID, userId: 'owner', workspaceId: WORKSPACE_ID, sourceAllowed: true }]
  const base = { viewerId: 'owner', ownerId: 'owner', issueId: ISSUE_ID, workspaceId: WORKSPACE_ID, issue: boundIssue }
  const { database: noopDb, calls: noopCalls } = makeDb(row), forkRuns = ['51000000-0000-4000-8000-000000000098']
  assert.deepEqual([await readThreadFactoryTaskId(noopDb, { ...base, threadRelation: 'side', chainRunIds: [TASK_ID] }), await readThreadFactoryTaskId(noopDb, { ...base, threadRelation: 'fork', chainRunIds: [] }), noopCalls.length], [null, null, 0])
  const { database: forkDb, calls: forkCalls } = makeDb(row)
  assert.equal(await readThreadFactoryTaskId(forkDb, { ...base, threadRelation: 'fork', chainRunIds: forkRuns }), TASK_ID)
  assert.deepEqual(forkCalls[0]?.params, [ISSUE_ID, 'owner', WORKSPACE_ID, forkRuns])
  assert.match(forkCalls[0]?.sql ?? '', /EXISTS \(SELECT 1 FROM factory_attempts a WHERE a\."taskId"=t\.id AND a\."runId"=ANY\(\$4::uuid\[\]\)\)/)
})

test('thread-only resolution queries by threadId with issueId IS NULL and fails closed on mismatch', async () => {
  const threadId = '51000000-0000-4000-8000-000000000077'
  const { database, calls } = makeDb([
    { id: TASK_ID, issueId: null, threadId, userId: 'owner', workspaceId: WORKSPACE_ID, sourceAllowed: true },
  ])
  const result = await readThreadFactoryTaskId(database, {
    viewerId: 'owner',
    ownerId: 'owner',
    issueId: null,
    threadId,
    workspaceId: WORKSPACE_ID,
    issue: null,
  })
  assert.equal(result, TASK_ID)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.params, [threadId, 'owner', WORKSPACE_ID])
  const sql = calls[0]?.sql ?? ''
  assert.ok(sql.includes(factorySourceAllowed), 'thread-only query must evaluate canonical factorySourceAllowed')
  assert.match(sql, /FROM factory_tasks t\s+WHERE t\."threadId"=\$1 AND t\."issueId" IS NULL AND t\."userId"=\$2 AND t\."workspaceId"=\$3/)

  for (const badRow of [
    { id: TASK_ID, issueId: null, threadId, userId: 'owner', workspaceId: WORKSPACE_ID, sourceAllowed: false },
    { id: TASK_ID, issueId: ISSUE_ID, threadId, userId: 'owner', workspaceId: WORKSPACE_ID, sourceAllowed: true },
    { id: TASK_ID, issueId: null, threadId: '51000000-0000-4000-8000-000000000078', userId: 'owner', workspaceId: WORKSPACE_ID, sourceAllowed: true },
    { id: TASK_ID, issueId: null, threadId, userId: 'owner', workspaceId: OTHER_WORKSPACE_ID, sourceAllowed: true },
  ]) {
    const { database: badDb } = makeDb([badRow])
    assert.equal(await readThreadFactoryTaskId(badDb, {
      viewerId: 'owner', ownerId: 'owner', issueId: null, threadId, workspaceId: WORKSPACE_ID, issue: null,
    }), null)
  }

  // Empty string issueId never issues a UUID-cast query against issueId.
  const { database: emptyIssueDb, calls: emptyIssueCalls } = makeDb([])
  assert.equal(await readThreadFactoryTaskId(emptyIssueDb, {
    viewerId: 'owner', ownerId: 'owner', issueId: '', threadId: null, workspaceId: WORKSPACE_ID, issue: boundIssue,
  }), null)
  assert.equal(emptyIssueCalls.length, 0)
})
