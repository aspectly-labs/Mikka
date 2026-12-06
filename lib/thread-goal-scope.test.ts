import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { desktopActionSchemas } from '@/lib/desktop-rpc/schemas'

const issueWorkspaceCalls: Array<{ workspaceId: string; issueId: string; action: string }> = []
const taskWorkspaceCalls: Array<{ workspaceId: string }> = []
let transactionCalls = 0

mock.module('@/lib/issue-scope-authorization', {
  namedExports: {
    withIssueWorkspace: async (
      _reader: unknown,
      workspaceId: string,
      access: { issueId: string; action: string },
      work: (workspace: { id: string }, tx: { kind: string }) => Promise<unknown>,
    ) => {
      issueWorkspaceCalls.push({ workspaceId, issueId: access.issueId, action: access.action })
      return work({ id: workspaceId }, { kind: 'issue-tx' })
    },
  },
})

mock.module('@/lib/task-workspace', {
  namedExports: {
    withTaskWorkspace: async (
      _reader: unknown,
      workspaceId: string,
      work: (workspace: { id: string }) => Promise<unknown>,
    ) => {
      taskWorkspaceCalls.push({ workspaceId })
      return work({ id: workspaceId })
    },
  },
})

mock.module('@/lib/db', {
  namedExports: {
    db: {
      transaction: async (work: (tx: { kind: string }) => Promise<unknown>) => {
        transactionCalls++
        return work({ kind: 'standalone-tx' })
      },
    },
    withDatabaseTransaction: async (_tx: unknown, work: () => Promise<unknown>) => work(),
  },
})

const { threadGoalIssueScope, withThreadGoalWorkspace } = await import('./thread-goal-scope')

const workspaceId = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0001'
const issueId = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0002'
const runId = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0003'
const goalId = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0004'
const requestId = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0005'

test('withThreadGoalWorkspace authorizes standalone Threads (issueId: null) without requiring a Task', async () => {
  issueWorkspaceCalls.length = 0
  taskWorkspaceCalls.length = 0
  transactionCalls = 0

  const result = await withThreadGoalWorkspace('user_1', workspaceId, null, async (workspace, tx) => ({
    workspaceId: workspace.id,
    txKind: (tx as unknown as { kind: string }).kind,
  }))

  assert.deepEqual(result, { workspaceId, txKind: 'standalone-tx' })
  assert.equal(issueWorkspaceCalls.length, 0)
  assert.deepEqual(taskWorkspaceCalls, [{ workspaceId }])
  assert.equal(transactionCalls, 1)
})

test('withThreadGoalWorkspace preserves Task canSteer ACL locking when issueId is present', async () => {
  issueWorkspaceCalls.length = 0
  taskWorkspaceCalls.length = 0
  transactionCalls = 0

  const result = await withThreadGoalWorkspace('user_1', workspaceId, issueId, async (workspace, tx) => ({
    workspaceId: workspace.id,
    txKind: (tx as unknown as { kind: string }).kind,
  }))

  assert.deepEqual(result, { workspaceId, txKind: 'issue-tx' })
  assert.deepEqual(issueWorkspaceCalls, [{ workspaceId, issueId, action: 'canSteer' }])
  assert.equal(taskWorkspaceCalls.length, 0)
  assert.equal(transactionCalls, 0)
})

test('threadGoalIssueScope distinguishes standalone Threads from Task-linked Threads', () => {
  const standalone = threadGoalIssueScope(null)
  const linked = threadGoalIssueScope(issueId)
  assert.ok(standalone)
  assert.ok(linked)
  assert.notDeepEqual(standalone, linked)
})

test('Goal desktop RPC input schemas accept both standalone (issueId: null) and Task-linked Threads', () => {
  for (const targetIssueId of [null, issueId]) {
    const baseTarget = { issueId: targetIssueId, runId, goalId, expectedOwnerId: 'user_1', expectedWorkspaceId: workspaceId }
    assert.equal(desktopActionSchemas['agents.pauseThreadGoal'].safeParse([baseTarget]).success, true)
    assert.equal(desktopActionSchemas['agents.clearThreadGoal'].safeParse([baseTarget]).success, true)
    assert.equal(desktopActionSchemas['agents.resumeThreadGoal'].safeParse([{ ...baseTarget, requestId }]).success, true)
  }
  assert.equal(
    desktopActionSchemas['agents.pauseThreadGoal'].safeParse([{ issueId: 'not-a-uuid', runId, goalId, expectedOwnerId: 'user_1', expectedWorkspaceId: workspaceId }]).success,
    false,
  )
})
