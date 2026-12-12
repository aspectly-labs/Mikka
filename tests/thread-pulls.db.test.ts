import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { pool } from '../lib/db'
import { readIssueMetadata, withIssueMetadata } from '../lib/issue-metadata'
import type { PullMergeResult } from '../lib/pull-directory'
import { seedAgent, seedIssue, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

const PULL = 'https://github.com/example/one/pull/42'
let submit: () => Promise<PullMergeResult> = async () => assert.fail('unexpected GitHub write')
mock.module('@/lib/github/pull-merge', { namedExports: {
  pullMergeDependencies: () => ({}),
  mergePullRequest: async (_owner: string, _input: unknown, _deps: unknown,
    claim: (send: typeof submit) => Promise<PullMergeResult>) => claim(submit),
} })
const { drainThreadPullMergeIntents, listThreadPulls, setThreadPullMergeIntent } = await import('../lib/thread-pulls')

async function runWithPull() {
  const userId = await seedUser(pool, 'thread-pulls')
  const ws = await seedWorkspace(pool, userId, [{ userId, role: 'admin' }])
  const agent = await seedAgent(pool, userId)
  const issue = await seedIssue(pool, userId, ws.id)
  const run = await seedRun(pool, { userId, agentId: agent, workspaceId: ws.id, issueId: issue })
  await pool.query(
    `INSERT INTO run_publications ("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest")
     VALUES ($1,$2,$3,$4,$5,'published',$6::jsonb)`,
    [run, userId, issue, 'https://github.com/example/one.git', 'github.com/example/one',
      JSON.stringify({ url: PULL, title: 'One pull', state: 'open', headSha: 'a'.repeat(40) })])
  return { userId, workspaceId: ws.id, issueId: issue, runId: run }
}

test('listThreadPulls returns the published pull parsed off its receipt', async () => {
  const { userId, runId, issueId } = await runWithPull()
  const pulls = await listThreadPulls(pool, userId, [runId])
  assert.equal(pulls.length, 1)
  assert.equal(pulls[0]!.repo, 'example/one')
  assert.equal(pulls[0]!.number, 42)
  assert.equal(pulls[0]!.url, PULL)
  assert.equal(pulls[0]!.state, 'open')
  assert.equal(pulls[0]!.issueId, issueId)
  assert.equal(pulls[0]!.autoMerge, false)
  assert.equal(pulls[0]!.mergeIntentState, null)
})

test('arm and clear the merge intent on a published pull', async () => {
  const { userId, workspaceId, issueId, runId } = await runWithPull()
  const armed = await setThreadPullMergeIntent(pool, userId, workspaceId, issueId, runId,
    { repo: 'example/one', number: 42, headSha: 'a'.repeat(40), enabled: true })
  assert.equal(armed, 'armed')
  let pulls = await listThreadPulls(pool, userId, [runId])
  assert.equal(pulls[0]!.autoMerge, true)
  assert.equal(pulls[0]!.mergeIntentState, 'armed')
  const cleared = await setThreadPullMergeIntent(pool, userId, workspaceId, issueId, runId,
    { repo: 'example/one', number: 42, enabled: false })
  assert.equal(cleared, 'cancelled')
  pulls = await listThreadPulls(pool, userId, [runId])
  assert.equal(pulls[0]!.autoMerge, false)
  assert.equal(pulls[0]!.mergeIntentState, 'cancelled')
})

test('cancelling from a later publication clears the earlier intent on the same thread', async () => {
  const { userId, workspaceId, issueId, runId } = await runWithPull()
  const input = { repo: 'example/one', number: 42, headSha: 'a'.repeat(40), enabled: true } as const
  await setThreadPullMergeIntent(pool, userId, workspaceId, issueId, runId, input)
  const agentId = await seedAgent(pool, userId)
  const later = await seedRun(pool, { userId, agentId, workspaceId, issueId })
  await pool.query(`INSERT INTO run_publications ("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest")
    SELECT $2,"userId","issueId","remoteUrl","remoteKey",status,"pullRequest" FROM run_publications WHERE "runId"=$1`, [runId, later])
  await setThreadPullMergeIntent(pool, userId, workspaceId, issueId, later, { ...input, enabled: false, headSha: null }, [runId, later])
  assert.equal((await listThreadPulls(pool, userId, [runId]))[0]!.mergeIntentState, 'cancelled')
  assert.deepEqual(await drainThreadPullMergeIntents(pool, userId, [runId, later]), [])
})

test('cancellation cannot report success during or after a committed GitHub merge', async t => {
  const { userId, workspaceId, issueId, runId } = await runWithPull()
  const input = { repo: 'example/one', number: 42, headSha: 'a'.repeat(40), enabled: true } as const
  assert.equal(await setThreadPullMergeIntent(pool, userId, workspaceId, issueId, runId, input), 'armed')
  const previous = submit
  t.after(() => { submit = previous })
  submit = async () => {
    await assert.rejects(pool.query('SELECT id FROM thread_pull_merge_intents WHERE "runId"=$1 FOR UPDATE NOWAIT', [runId]),
      { code: '55P03' })
    return { kind: 'merged', mergeCommitSha: 'b'.repeat(40) }
  }
  const [result] = await drainThreadPullMergeIntents(pool, userId, [runId])
  assert.equal(result?.outcome, 'merged')
  assert.equal(await setThreadPullMergeIntent(pool, userId, workspaceId, issueId, runId, { ...input, enabled: false }), null)
  assert.equal((await listThreadPulls(pool, userId, [runId]))[0]!.mergeIntentState, 'merged')
})

test('a deleted task blocks recovery and cannot be rearmed through a saved publication', async t => {
  const { userId, workspaceId, issueId, runId } = await runWithPull()
  const previous = submit
  t.after(() => { submit = previous })
  let submissions = 0
  submit = async () => {
    submissions++
    return { kind: 'merged', mergeCommitSha: 'b'.repeat(40) }
  }
  const arm = () => setThreadPullMergeIntent(pool, userId, workspaceId, issueId, runId,
    { repo: 'example/one', number: 42, headSha: 'a'.repeat(40), enabled: true })
  assert.equal(await arm(), 'armed')
  const deletedAt = new Date().toISOString()
  for (const attrs of [{ mikka: { deletedAt } }, { orvilo: { deletedAt } },
    { mikka: { deletedAt: null }, orvilo: { deletedAt } }]) {
    await pool.query('UPDATE issues SET content=$2 WHERE id=$1', [issueId, { type: 'doc', attrs }])
    assert.deepEqual(await drainThreadPullMergeIntents(pool, userId, [runId]), [])
    assert.equal(await arm(), null)
  }
  assert.equal(submissions, 0)
  const { rows: [task] } = await pool.query('SELECT content FROM issues WHERE id=$1', [issueId])
  const restored = withIssueMetadata(task.content, { ...readIssueMetadata(task.content), deletedAt: null })
  await pool.query('UPDATE issues SET content=$2 WHERE id=$1', [issueId, restored])
  assert.equal(await arm(), 'armed')
  const [result] = await drainThreadPullMergeIntents(pool, userId, [runId])
  assert.equal(result?.outcome, 'merged')
  assert.equal(submissions, 1)
})

test('a recovery wake for another workspace of the same owner cannot submit the intent', async () => {
  const { userId, workspaceId, issueId, runId } = await runWithPull()
  const other = await seedWorkspace(pool, userId, [{ userId, role: 'admin' }])
  const input = { repo: 'example/one', number: 42, headSha: 'a'.repeat(40), enabled: true } as const
  assert.equal(await setThreadPullMergeIntent(pool, userId, workspaceId, issueId, runId, input), 'armed')
  assert.deepEqual(await drainThreadPullMergeIntents(pool, userId, [runId], undefined, other.id), [])
  assert.equal(await setThreadPullMergeIntent(pool, userId, other.id, issueId, runId, { ...input, enabled: false }), null)
  assert.equal((await listThreadPulls(pool, userId, [runId]))[0]!.mergeIntentState, 'armed')
})

test('an intent cannot be planted on a pull the thread never published', async () => {
  const { userId, workspaceId, issueId, runId } = await runWithPull()
  const state = await setThreadPullMergeIntent(pool, userId, workspaceId, issueId, runId,
    { repo: 'example/two', number: 7, headSha: 'b'.repeat(40), enabled: true })
  assert.equal(state, null)
  const { rows } = await pool.query('SELECT 1 FROM thread_pull_merge_intents WHERE "runId"=$1', [runId])
  assert.equal(rows.length, 0)
})

test('another owner sees no pulls and no armed intents on the thread', async () => {
  const { userId, workspaceId, issueId, runId } = await runWithPull()
  await setThreadPullMergeIntent(pool, userId, workspaceId, issueId, runId,
    { repo: 'example/one', number: 42, headSha: 'a'.repeat(40), enabled: true })
  const outsider = await seedUser(pool, 'thread-pulls-out')
  assert.equal((await listThreadPulls(pool, outsider, [runId])).length, 0)
  assert.equal((await drainThreadPullMergeIntents(pool, outsider, [runId])).length, 0)
  // And the armed owner's drain is the only path that touches it — an
  // empty-run drain for the real owner still touches nothing here.
  assert.equal((await drainThreadPullMergeIntents(pool, userId, [])).length, 0)
})
