import test, { after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createRequestScope, runRequestScope } from '../apps/api/src/context'
import { pool } from '../lib/db'
import { readThreadRunIds } from '../lib/threads/read'
import { startGitHubAccessHttp } from './fakes/github-access-http.mjs'
import { seedAgent, seedIssue, seedWorkRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

const PULL = 'https://github.com/example/one/pull/42'
const headSha = 'a'.repeat(40)
const repo = { id: 91, full_name: 'example/one', private: true, allow_merge_commit: true }
const realFetch = globalThis.fetch
const github = await startGitHubAccessHttp({ getRepositories: () => [repo] })
globalThis.fetch = github.routeFetch(async () => assert.fail('unexpected external request')) as typeof fetch
const environment = {
  GITHUB_APP_ID: String(github.state.appId),
  MIKKA_EDITION: 'cloud',
  BETTER_AUTH_URL: 'https://mikka.test',
}
const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]))
Object.assign(process.env, environment)
after(async () => {
  globalThis.fetch = realFetch
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await github.close()
})
const { drainThreadPullMergeIntents, listThreadPulls, setThreadPullMergeIntent } = await import('../lib/thread-pulls')
const { saveGitHubConnection } = await import('../lib/github/connection')

async function readyPull(t: TestContext, userId: string, onRead: () => Promise<void>) {
  const token = `fixture-token-${userId}`
  const path = '/repos/example/one/pulls/42'
  const date = new Date().toISOString()
  const pullRequest = {
    number: 42, title: 'One pull', bodyText: '', state: 'OPEN', isDraft: false, createdAt: date, updatedAt: date,
    additions: 1, deletions: 0, changedFiles: 1, headRefName: 'feature', baseRefName: 'main', headRefOid: headSha,
    mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', author: null,
    labels: { nodes: [] }, reviews: { nodes: [] }, commits: { nodes: [{ commit: { oid: headSha, statusCheckRollup: null } }] },
  }
  await saveGitHubConnection(userId, { githubAccountId: '42', githubLogin: 'fixture-user' }, { access_token: token })
  github.state.onRequest = async (url, request) => {
    if (request.headers.authorization !== `Bearer ${token}`) return new Response(null, { status: 401 })
    if (request.method === 'POST' && url.pathname === '/graphql') {
      await onRead()
      return Response.json({ data: { repository: { databaseId: repo.id, nameWithOwner: repo.full_name, pullRequest } } })
    }
    if (request.method === 'GET' && url.pathname === path) {
      return Response.json({ state: 'open', merged: false, head: { sha: headSha }, mergeable_state: 'clean' })
    }
    if (request.method === 'PUT' && url.pathname === `${path}/merge`) {
      return Response.json({ merged: true, sha: 'b'.repeat(40) })
    }
  }
  t.after(() => { github.state.onRequest = null })
  return () => github.requests.filter(request => request.method === 'PUT')
}

async function runWithPull() {
  const userId = await seedUser(pool, 'thread-pulls')
  const ws = await seedWorkspace(pool, userId, [{ userId, role: 'admin' }])
  const agent = await seedAgent(pool, userId)
  const issue = await seedIssue(pool, userId, ws.id, { registered: true })
  const run = await seedWorkRun(pool, { userId, agentId: agent, workspaceId: ws.id, issueId: issue })
  await pool.query(
    `INSERT INTO run_publications ("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest")
     VALUES ($1,$2,$3,$4,$5,'published',$6::jsonb)`,
    [run, userId, issue, 'https://github.com/example/one.git', 'github.com/example/one',
      JSON.stringify({ url: PULL, title: 'One pull', state: 'open', headSha })])
  const identity = await readThreadRunIds(pool, userId, run)
  assert.ok(identity?.threadId)
  return { userId, workspaceId: ws.id, issueId: issue, runId: run, agentId: agent,
    pullScope: { ownerId: userId, workspaceId: ws.id, issueId: issue, threadId: identity.threadId, runId: run } }
}

test('listThreadPulls returns the published pull parsed off its receipt', async () => {
  const { pullScope, issueId } = await runWithPull()
  const pulls = await listThreadPulls(pool, pullScope)
  assert.equal(pulls.length, 1)
  assert.equal(pulls[0]!.repo, 'example/one')
  assert.equal(pulls[0]!.number, 42)
  assert.equal(pulls[0]!.url, PULL)
  assert.equal(pulls[0]!.state, 'open')
  assert.equal(pulls[0]!.issueId, issueId)
  assert.equal(pulls[0]!.autoMerge, false)
  assert.equal(pulls[0]!.mergeIntentState, null)
})

test('the receipt reader rejects an ambiguous persisted Thread rather than guessing the original chain', async () => {
  const { userId, workspaceId, issueId, agentId, pullScope } = await runWithPull()
  await seedWorkRun(pool, { userId, workspaceId, issueId, agentId, threadId: pullScope.threadId })
  assert.deepEqual(await listThreadPulls(pool, pullScope), [])
})

test('a follow-up turn can cancel the earlier publication without a head SHA', async () => {
  const { userId, workspaceId, issueId, runId, agentId, pullScope } = await runWithPull()
  const armed = await setThreadPullMergeIntent(pool, userId, workspaceId, [runId],
    { repo: 'example/one', number: 42, headSha, enabled: true })
  assert.equal(armed?.state, 'armed')
  let pulls = await listThreadPulls(pool, pullScope)
  assert.equal(pulls[0]!.autoMerge, true)
  assert.equal(pulls[0]!.mergeIntentState, 'armed')
  const root = await readThreadRunIds(pool, userId, runId)
  const followup = await seedWorkRun(pool, { userId, workspaceId, issueId, agentId, threadId: root!.threadId, continuesRunId: runId })
  const chain = await readThreadRunIds(pool, userId, followup)
  const cleared = await setThreadPullMergeIntent(pool, userId, workspaceId, chain!.runIds,
    { repo: 'Example/One', number: 42, enabled: false })
  assert.equal(cleared?.state, 'cancelled')
  pulls = await listThreadPulls(pool, pullScope)
  assert.equal(pulls[0]!.autoMerge, false)
  assert.equal(pulls[0]!.mergeIntentState, 'cancelled')
})

test('only a published head of a visible task can be armed', async () => {
  const { userId, workspaceId, runId, issueId } = await runWithPull()
  const state = await setThreadPullMergeIntent(pool, userId, workspaceId, [runId],
    { repo: 'example/two', number: 7, headSha: 'b'.repeat(40), enabled: true })
  assert.equal(state, null)
  const pull = { repo: repo.full_name, number: 42, enabled: true as const }
  assert.equal(await setThreadPullMergeIntent(pool, userId, workspaceId, [runId], { ...pull, headSha: 'b'.repeat(40) }), null)
  await pool.query(`UPDATE issues SET content='{"attrs":{"mikka":{"deletedAt":"2026-11-01T16:00:00Z"}}}' WHERE id=$1`, [issueId])
  assert.equal(await setThreadPullMergeIntent(pool, userId, workspaceId, [runId], { ...pull, headSha }), null)
})

test('re-arming during GitHub reads cancels the pending write, then recovery merges the current choice once', async t => {
  const { userId, workspaceId, runId, pullScope } = await runWithPull()
  const arm = () => setThreadPullMergeIntent(pool, userId, workspaceId, [runId],
    { repo: repo.full_name, number: 42, headSha, enabled: true })
  await arm()
  const outsider = await seedUser(pool, 'thread-pulls-out')
  assert.equal((await listThreadPulls(pool, { ...pullScope, ownerId: outsider })).length, 0)
  assert.equal((await drainThreadPullMergeIntents(pool, outsider, [runId])).length, 0)
  let reset = false
  const writes = await readyPull(t, userId, async () => {
    if (!reset) { await arm(); reset = true }
  })
  const { dispatchVerifiedGitHubWebhook } = await import('../lib/github/webhook-dispatch')
  async function deliver(source: string) {
    const scope = createRequestScope(new Request('https://mikka.test/api/webhooks/github'))
    const body = JSON.stringify({ action: 'completed', installation: { id: 11 }, repository: repo,
      check_suite: { id: 91, status: 'completed', conclusion: 'success', head_sha: 'b'.repeat(40),
        pull_requests: [{ number: 42, head: { sha: source } }] } })
    await runRequestScope(scope, () => dispatchVerifiedGitHubWebhook('check_suite', body, { defer: true, eveSubscribed: true }))
    assert.equal(github.requests.length, 0, 'no GitHub reads before webhook acknowledgement')
    await scope.after.finish()
  }
  await deliver('c'.repeat(40))
  assert.equal(github.requests.length, 0)
  await deliver(headSha)
  assert.equal(reset, true)
  assert.equal(writes().length, 0)
  const { recoverThreadPullMerges } = await import('../lib/thread-pull-recovery')
  await pool.query(`UPDATE thread_pull_merge_intents SET "updatedAt"=now()-interval '1 hour' WHERE "runId"=$1`, [runId])
  await recoverThreadPullMerges(pool)
  assert.equal(writes().length, 1)
  assert.equal(JSON.parse(writes()[0]!.bodyText).sha, headSha)
  assert.equal((await listThreadPulls(pool, pullScope))[0]?.mergeIntentState, 'merged')
})
