// Real PostgreSQL: the panel/preview access rule rejects non-members and
// cross-workspace callers (#2935), keys layout by the thread's root run, and
// keeps state per viewer.
import assert from 'node:assert/strict'
import test from 'node:test'
import { tokenWorkspace } from '../lib/tokens/principal'
import { dbUrl, seedAgent, seedIssue, seedPersonalWorkspace, seedRun, seedUser, seedWorkRun, seedWorkspace } from './support/workspace-admin-db'

test('thread panel access rejects outsiders and keeps layout per viewer and thread', { skip: !dbUrl, timeout: 60_000 }, async () => {
  const { pool } = await import('../lib/db')
  const { readThreadPreview } = await import('../lib/thread-preview')
  const { threadPanelAccess, readThreadPanelState, writeThreadPanelState } = await import('../lib/thread-panel')
  const owner = await seedUser(pool, 'panel-owner'), member = await seedUser(pool, 'panel-member')
  const outsider = await seedUser(pool, 'panel-outsider'), suspended = await seedUser(pool, 'panel-suspended')
  const workspace = await seedWorkspace(pool, owner, [
    { userId: owner, role: 'admin' }, { userId: member, role: 'member' }, { userId: suspended, role: 'member', status: 'suspended' }])
  const foreign = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
  const issueId = await seedIssue(pool, owner, workspace.id)
  const foreignIssue = await seedIssue(pool, outsider, foreign.id)
  const personal = await seedPersonalWorkspace(pool, owner)
  const personalIssue = await seedIssue(pool, owner, personal)
  const task = { userId: owner, agentId: await seedAgent(pool, owner), workspaceId: workspace.id, issueId }
  const runA = await seedWorkRun(pool, task)
  const runB = await seedWorkRun(pool, task)
  const foreignRun = await seedWorkRun(pool, { userId: outsider, agentId: await seedAgent(pool, outsider), workspaceId: foreign.id, issueId: foreignIssue })
  const personalRun = await seedWorkRun(pool, { ...task, workspaceId: personal, issueId: personalIssue })
  const strayRun = await seedWorkRun(pool, { ...task, issueId: null })
  const { rows: [root] } = await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [runA])
  const retry = await seedRun(pool, { ...task, threadId: root.thread_id })
  await pool.query('UPDATE agent_runs SET "retryOf"=$2 WHERE id=$1', [retry, runA])
  const unbound = await seedRun(pool, task)
  const group = await seedWorkRun(pool, task)
  await pool.query("UPDATE agent_runs SET kind='group_chat' WHERE id=$1", [group])

  const pinned = { id: owner, [tokenWorkspace]: personal }
  for (const run of [unbound, group, foreignRun, strayRun, '00000000-0000-4000-8000-000000000000']) {
    assert.equal(await threadPanelAccess({ id: owner }, issueId, run), null)
  }
  for (const user of [{ id: suspended }, { id: outsider }, pinned]) {
    assert.equal(await threadPanelAccess(user, issueId, runA), null)
    assert.equal(await readThreadPreview(user, issueId), null)
  }
  assert.equal(await threadPanelAccess({ id: owner }, 'not-a-task', runA), null)
  assert.equal(await threadPanelAccess({ id: owner }, foreignIssue, foreignRun), null)
  assert.equal(await threadPanelAccess({ id: outsider }, personalIssue, personalRun), null)
  assert.equal(await threadPanelAccess({ id: owner }, personalIssue, personalRun), personalRun)
  assert.equal(await threadPanelAccess(pinned, personalIssue, personalRun), personalRun)
  assert.equal((await readThreadPreview(pinned, personalIssue))?.runId, personalRun)

  // A teammate may arrange their own panel but cannot preview another person's reply.
  assert.equal(await threadPanelAccess({ id: owner }, issueId, runA), runA)
  assert.equal(await threadPanelAccess({ id: owner }, issueId, retry), runA)
  assert.equal(await threadPanelAccess({ id: member }, issueId, runB), runB)
  assert.equal((await readThreadPreview({ id: owner }, issueId))?.runId, retry)
  assert.equal(await readThreadPreview({ id: member }, issueId), null)

  // State is one row per viewer per thread: writes never cross members or
  // the task's two threads.
  await writeThreadPanelState(owner, runA, { tabs: ['runs'], active: 'runs', open: true })
  await writeThreadPanelState(owner, runB, { tabs: ['diff'], active: 'diff', open: true })
  await writeThreadPanelState(member, runA, { tabs: ['files', 'usage'], active: 'usage', open: false })
  assert.deepEqual(await readThreadPanelState(owner, runA), { tabs: ['runs'], active: 'runs', open: true })
  assert.deepEqual(await readThreadPanelState(owner, runB), { tabs: ['diff'], active: 'diff', open: true })
  assert.deepEqual(await readThreadPanelState(member, runA), { tabs: ['files', 'usage'], active: 'usage', open: false })
  await writeThreadPanelState(owner, runA, { tabs: [], active: '', open: false })
  assert.deepEqual(await readThreadPanelState(owner, runA), { tabs: [], active: '', open: false })
  assert.deepEqual(await readThreadPanelState(member, runA), { tabs: ['files', 'usage'], active: 'usage', open: false })

  const teammate = await seedWorkRun(pool, { ...task, userId: member, agentId: await seedAgent(pool, member) })
  assert.equal((await readThreadPreview({ id: member }, issueId))?.runId, teammate)
  await pool.query("UPDATE resource_access_policies SET visibility='private' WHERE kind='task' AND id=$1", [issueId])
  assert.equal(await threadPanelAccess({ id: member }, issueId, teammate), null)
  assert.equal(await readThreadPreview({ id: member }, issueId), null)
  assert.equal(await threadPanelAccess({ id: owner }, issueId, runA), runA)
  await pool.query(`UPDATE issues SET content='{"type":"doc","attrs":{"mikka":{"deletedAt":"2026-01-01T00:00:00Z"}}}' WHERE id=$1`, [issueId])
  assert.equal(await threadPanelAccess({ id: owner }, issueId, runA), null)
  assert.equal(await readThreadPreview({ id: owner }, issueId), null)

  await pool.query(`DELETE FROM thread_panel_states WHERE "runId" = ANY($1::uuid[])`, [[runA, runB]])
})
