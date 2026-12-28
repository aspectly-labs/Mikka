import { withActivitySession } from './fixtures/activity-runtime.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequestScope, runRequestScope } from '../apps/api/src/context'
import { dbUrl, seedAgent, seedUser, seedWorkspace, seedWorkRun } from './support/workspace-admin-db'

test('the subagent action follows the latest child and checks owner and selected workspace', { skip: !dbUrl }, async () => {
  const { pool } = await import('../lib/db')
  const { readSubagentRuns } = await import('../app/actions/task-runs')
  const owner = await seedUser(pool, 'subagent')
  const peer = await seedUser(pool, 'crew-member')
  const shared = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: peer, role: 'member' }])
  const other = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const base = { userId: owner, workspaceId: shared.id, agentId: await seedAgent(pool, owner) }
  const parent = await seedWorkRun(pool, { ...base, status: 'running' })
  const child = await seedWorkRun(pool, { ...base, parentRunId: parent, threadRelation: 'subagent', brief: 'Check the patch' })
  const { rows: [row] } = await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [child])
  const next = await seedWorkRun(pool, {
    ...base, threadId: row.thread_id, continuesRunId: child, status: 'paused',
    createdAt: new Date(Date.now() + 1_000),
  })
  const read = (userId: string, workspaceId: string) => withActivitySession(userId, () => {
    const request = new Request('http://localhost/mikka/api/rpc', { headers: { 'x-mikka-workspace-id': workspaceId } })
    return runRequestScope(createRequestScope(request), () => readSubagentRuns(parent))
  }, workspaceId)
  const result = await read(owner, shared.id)
  assert.ok(Array.isArray(result))
  assert.equal(result.length, 1)
  assert.equal(result[0].id, child)
  assert.equal(result[0].latestRunId, next)
  assert.equal(result[0].status, 'paused')
  assert.equal(result[0].finishedAt, null)
  assert.equal(result[0].subagent.brief, 'Check the patch')
  assert.deepEqual(await read(peer, shared.id), { error: 'runNotFound' })
  assert.deepEqual(await read(owner, other.id), { error: 'runNotFound' })
})
