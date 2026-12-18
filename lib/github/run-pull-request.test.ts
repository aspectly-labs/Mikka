import assert from 'node:assert/strict'
import test from 'node:test'
import { createHmac } from 'node:crypto'
import { githubRepository, openRunPullRequest, PublicationError } from './run-pull-request'
import { workflowResult, verifyWorkflowResult } from './workflow-result'
import { bodyWithPublicationEvidence, publicationEvidenceDigest, validPublicationEvidence, type PublicationEvidence } from '../captures/publication-contract'

const issueId = '10000000-0000-4000-8000-000000000001'
const commit = 'a'.repeat(40)
const token = 'synthetic-user-token'
const input = { remoteKey: 'v2/github.com/owner/repo', githubAccountId: '456', token, issueId, identifier: 'MIK-42', title: 'Fix redirect', summary: 'Fixed and verified.', branch: 'mikka/mik-42', commit, baseBranch: null }
const marker = `<!-- mikka-issue:${issueId} -->`
const pr = { number: 77, node_id: 'PR_synthetic_77', html_url: 'https://github.com/owner/repo/pull/77', state: 'open', draft: false, merged_at: null, body: `Result\n\n${marker}`, head: { ref: input.branch, repo: { id: 789 } }, base: { repo: { id: 789 } } }

test('a signed workflow receipt preserves the configured task branch and rejects a changed signature', () => {
  const now = Date.parse('2026-11-20T22:00:00Z'), timestamp = String(now / 1000), secret = 'synthetic-workflow-receipt-key'
  const base = { version: 1, deliveryId: 'delivery-1', installationId: 1, repositoryId: 2, repository: 'owner/repo', workflowId: 3, workflowRunId: 4, attempt: 1, headSha: commit, conclusion: 'success' }
  for (const branch of ['mikka/mik-42', 'team/changes/mik-42', 'mik-42']) {
    const body = JSON.stringify({ ...base, branch })
    const headers = new Headers({ 'x-mikka-ci-time': timestamp,
      'x-mikka-ci-signature': createHmac('sha256', secret).update('mikka-ci-workflow-v1\n' + timestamp + '\n' + body).digest('hex') })
    assert.equal(workflowResult.parse(JSON.parse(body)).branch, branch)
    assert.equal(verifyWorkflowResult(body, headers, secret, now), true)
    assert.equal(verifyWorkflowResult(JSON.stringify({ ...base, branch: 'other/mik-42' }), headers, secret, now), false)
  }
  for (const branch of ['main', 'team//mik-42', '../mik-42', 'team/mik-0', 'team/mik-01', 'team/mik-42;push']) {
    assert.equal(workflowResult.safeParse({ ...base, branch }).success, false)
  }
})

function stub(options: { branch?: string; autoMerge?: 'enabled' | 'denied' | 'wrong-id' | 'rate-limited'; installation?: 'allowed' | 'denied'; title?: string; userId?: number; repository?: 'missing' | 'renamed'; existing?: unknown[]; create?: 'timeout' | '422' | 'malformed'; head?: string; lines?: { additions: number; deletions: number }; review?: boolean; checksDenied?: boolean; detailFailure?: number | 'timeout'; detailOverride?: Record<string, unknown>; createdOverride?: Record<string, unknown> } = {}) {
  const calls: { path: string; method: string; body: Record<string, unknown> | null; authorization: string }[] = []
  const branch = options.branch ?? input.branch
  const fixturePr = { ...pr, head: { ...pr.head, ref: branch } }
  let created = false
  let createdPr: typeof pr & { title?: string; additions?: number; deletions?: number; changed_files?: number } = fixturePr
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url))
    assert.equal(parsed.origin, 'https://api.github.com')
    assert.equal(init?.redirect, 'error')
    const path = parsed.pathname
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : null
    const authorization = new Headers(init?.headers).get('authorization') ?? ''
    calls.push({ path, method, body, authorization })
    assert.equal(authorization, `Bearer ${token}`, 'every request uses the person\'s own token')
    if (path === '/user') return Response.json({ id: options.userId ?? 456, login: 'new-login' })
    if (path === '/installation/repositories') return Response.json({ repositories: options.installation === 'allowed' ? [{ id: 789, full_name: 'owner/repo', default_branch: 'trunk' }] : [] })
    if (path === '/repos/owner/repo') return options.repository === 'missing' ? Response.json({}, { status: 404 })
      : Response.json({ id: 789, full_name: options.repository === 'renamed' ? 'owner/other' : 'owner/repo', default_branch: 'trunk' })
    if (path.endsWith(`/git/ref/heads/${branch}`)) return Response.json({ object: { sha: options.head ?? commit } })
    if (path.endsWith('/pulls') && method === 'GET') {
      assert.equal(parsed.searchParams.get('head'), `owner:${branch}`)
      assert.equal(parsed.searchParams.get('state'), 'all')
      return Response.json(created ? [createdPr] : options.existing ?? [])
    }
    if (path.endsWith('/pulls/77') && method === 'GET') {
      if (options.detailFailure === 'timeout') throw new Error('synthetic-detail-secret')
      if (options.detailFailure) return Response.json({ message: 'synthetic-detail-secret' }, { status: options.detailFailure })
      return Response.json({ ...(created ? createdPr : options.existing?.[0] as object ?? fixturePr), ...options.lines,
        ...(options.review ? { head: { ...fixturePr.head, sha: commit }, changed_files: 3 } : {}), ...options.detailOverride })
    }
    if (path.endsWith('/check-runs')) return options.checksDenied ? Response.json({}, { status: 403 }) : Response.json({ total_count: 1, check_runs: [
      { id: 1, name: 'CI', head_sha: commit, app: { id: 10 }, check_suite: { id: 100 }, status: 'completed', conclusion: 'success', started_at: '2026-11-09T13:00:00Z', completed_at: '2026-11-09T13:01:00Z' },
    ] })
    if (path.endsWith('/status')) return Response.json({ sha: commit, total_count: 0, statuses: [] })
    if (path.endsWith('/pulls') && method === 'POST') {
      created = true
      createdPr = { ...fixturePr, ...(options.title ? { title: options.title } : {}), ...options.lines, draft: body?.draft === true, ...options.createdOverride }
      if (options.create === 'timeout') throw new Error('transport failure containing synthetic-secret')
      if (options.create === '422') return Response.json({ message: 'synthetic-secret' }, { status: 422 })
      if (options.create === 'malformed') return Response.json({}, { status: 201 })
      return Response.json(createdPr, { status: 201 })
    }
    if (path === '/graphql' && String(body?.query).includes('enablePullRequestAutoMerge')) {
      if (options.autoMerge === 'denied') return Response.json({}, { status: 403 })
      if (options.autoMerge === 'rate-limited') return Response.json({}, { status: 429, headers: { 'retry-after': '1200' } })
      return Response.json({ data: { enablePullRequestAutoMerge: { pullRequest: { id: options.autoMerge === 'wrong-id' ? 'different-pr' : pr.node_id, autoMergeRequest: { enabledAt: '2026-11-20T19:00:00Z' } } } } })
    }
    if (path === '/graphql') return Response.json({ data: { convertPullRequestToDraft: { pullRequest: { id: pr.node_id, isDraft: true } } } })
    throw new Error(`Unexpected test request ${method} ${path}`)
  }) as typeof fetch
  return { calls, fetcher }
}

test('requires canonical github.com identity; user-controlled URLs cannot receive credentials', () => {
  assert.deepEqual(githubRepository('v2/github.com/a/b'), { owner: 'a', repo: 'b', path: '/repos/a/b' })
  for (const key of ['github.com/a/b', 'https://github.com/a/b', 'v2/github.com.evil/a/b', 'v2/github.com/a/b/extra', 'v2/github.com/a/..', 'v2/file/localhost/tmp/origin', 'v2/github.com/Owner/repo']) assert.throws(() => githubRepository(key), PublicationError)
})

test('standalone receipt adopts only the matching already-opened PR and never mutates GitHub', async () => {
  const {threadPullIdentity} = await import('@mikka/protocol/run')
  const threadId='80000000-0000-4000-8000-000000000531', {branch,marker} = threadPullIdentity(threadId)
  const options={...input, issueId:null, identifier:'', branch, existingOnly:true, allowCreate:false, threadPull:{threadId,number:77}}
  const native = { ...pr, head:{...pr.head,ref:branch,sha:commit}, body:'A change the person asked for.\n'+marker }
  const good=stub({branch,existing:[native]}); const got=await openRunPullRequest({...options,fetcher:good.fetcher})
  assert.equal(got.url,pr.html_url); assert.equal(got.headSha,commit); assert.ok(good.calls.every(c=>c.method==='GET'))
  assert.ok(!good.calls.some(c => c.path.includes('/git/ref/heads/')))
  const merged=stub({branch, existing:[native], detailOverride:{state:'closed', merged_at:'2026-12-17T00:00:00Z'}})
  assert.equal((await openRunPullRequest({...options,fetcher:merged.fetcher})).state,'merged')
  assert.ok(!merged.calls.some(c => c.path.includes('/git/ref/heads/')))
  for (const writes of [{draft:true}, {allowCreate:true}]) {
    const unused=stub()
    await assert.rejects(openRunPullRequest({...options,...writes,fetcher:unused.fetcher}), {code:'publication_mismatch'})
    assert.deepEqual(unused.calls,[])
  }
  for (const override of [{body:'Another Thread'}, {head:{...native.head,sha:'b'.repeat(40)}}, {number:78}]) {
    const wrong=stub({branch, existing:[native],detailOverride:override})
    await assert.rejects(openRunPullRequest({...options,fetcher:wrong.fetcher}),PublicationError)
    assert.ok(wrong.calls.every(c=>c.method==='GET'))
  }
})

test('custom branch/title prefixes preserve the exact task binding and verified drafts describe their preference', async () => {
  const branch = 'engineering/fix/mik-42', { calls, fetcher } = stub({ branch, title: '[Team] MIK-42: Fix redirect' })
  await openRunPullRequest({ ...input, branch, titlePrefix: '[Team]', draft: true, verificationStatus: 'passed', fetcher })
  const created = calls.find(call => call.method === 'POST' && call.path.endsWith('/pulls'))!
  assert.equal(created.body?.title, '[Team] MIK-42: Fix redirect')
  assert.equal(created.body?.head, branch)
  assert.equal(created.body?.draft, true)
  assert.match(String(created.body?.body), /Opened as a draft by the pull request defaults/)
  assert.doesNotMatch(String(created.body?.body), /Verification was not run/)
  for (const wrong of ['engineering/another-42', 'engineering/mik-43', 'refs/../mik-42', 'mikka/mik-42;echo']) {
    await assert.rejects(openRunPullRequest({ ...input, branch: wrong, fetcher }), { code: 'publication_mismatch' })
  }
})

test('a native-created PR receives the frozen prefix through the current write fence without replacing its public title', async () => {
  let current = { ...pr, title: 'Public agent summary', head: { ...pr.head, sha: commit } }
  const fixture = stub({ existing: [current] })
  let inside = false, patches = 0
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith('/pulls/77')) {
      if (init?.method === 'PATCH') {
        assert.equal(inside, true)
        const body = JSON.parse(String(init.body))
        assert.deepEqual(Object.keys(body), ['title'])
        assert.equal(body.title, '[Team] Public title edited after lookup')
        current = { ...current, title: body.title }; patches++
      }
      return Response.json(current)
    }
    return fixture.fetcher(url, init)
  }
  const withWrite = async <T>(write: () => Promise<T>) => {
    inside = true
    // The write must read current public text, not the stale list receipt.
    current = { ...current, title: 'Public title edited after lookup' }
    try { return await write() } finally { inside = false }
  }
  const options = { ...input, title: 'PRIVATE task title', titlePrefix: '[Team]', fetcher }
  assert.equal((await openRunPullRequest({ ...options, withWrite })).title, '[Team] Public title edited after lookup')
  assert.equal((await openRunPullRequest(options)).title, current.title)
  assert.equal(patches, 1)
  assert.equal(fixture.calls.some(call => call.method === 'POST'), false)
})

test('prefix adoption refuses stale authority, a changed provider head and an unacknowledged title', async () => {
  const current = { ...pr, title: 'Public title', head: { ...pr.head, sha: commit } }
  for (const kind of ['authority', 'head', 'acknowledgement'] as const) {
    const fixture = stub({ existing: [current] })
    let writes = 0, inside = false
    const fetcher: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/pulls/77')) {
        if (init?.method === 'PATCH') { writes++; return Response.json(current) }
        return Response.json(inside && kind === 'head' ? { ...current, head: { ...current.head, sha: 'b'.repeat(40) } } : current)
      }
      return fixture.fetcher(url, init)
    }
    await assert.rejects(openRunPullRequest({ ...input, titlePrefix: '[Team]', fetcher, withWrite: async write => {
      if (kind === 'authority') throw new PublicationError('issue_unavailable')
      inside = true
      try { return await write() } finally { inside = false }
    } }), { code: kind === 'authority' ? 'issue_unavailable' : kind === 'head' ? 'branch_changed' : 'github_request_failed' })
    assert.equal(writes, kind === 'acknowledgement' ? 1 : 0)
  }
  const fixture = stub({ existing: [{ ...current, state: 'closed' }] })
  assert.equal((await openRunPullRequest({ ...input, titlePrefix: '[Team]', fetcher: fixture.fetcher })).title, current.title)
  assert.equal(fixture.calls.some(call => call.method !== 'GET'), false)
})

test('auto merge uses the verified user and native expected-head merge queue inside the current authority fence', async () => {
  const { calls, fetcher } = stub({ review: true, autoMerge: 'enabled' })
  let fenced = false
  const guarded = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(url)).pathname === '/graphql' && String(init?.body).includes('enablePullRequestAutoMerge')) assert.equal(fenced, true)
    return fetcher(url, init)
  }) as typeof fetch
  const result = await openRunPullRequest({ ...input, autoMerge: true, verificationStatus: 'passed', fetcher: guarded,
    withWrite: async write => { fenced = true; try { return await write() } finally { fenced = false } } })
  assert.equal(result.state, 'open', 'queued is not merged')
  assert.equal(result.autoMergeEnabled, true)
  const mutation = calls.find(call => call.path === '/graphql')!
  assert.deepEqual(mutation.body?.variables, { id: pr.node_id, head: commit })
  assert.match(String(mutation.body?.query), /expectedHeadOid: \$head, mergeMethod: MERGE/)
  for (const invalid of [{ verificationStatus: 'failed' as const }, { verificationStatus: 'not_run' as const }, { draft: true }]) {
    const denied = stub({ review: true })
    await assert.rejects(openRunPullRequest({ ...input, autoMerge: true, verificationStatus: 'passed', ...invalid, fetcher: denied.fetcher }), { code: 'publication_mismatch' })
    assert.equal(denied.calls.length, 0)
  }
  const installation = stub({ installation: 'allowed' })
  await assert.rejects(openRunPullRequest({ ...input, installationId: '99', autoMerge: true, verificationStatus: 'passed', fetcher: installation.fetcher }), { code: 'github_identity_required' })
  assert.equal(installation.calls.length, 0)
})

test('auto merge reports native refusal, wrong identity and changed head without inventing a queue receipt', async () => {
  for (const [options, code] of [
    [{ autoMerge: 'denied' as const }, 'github_access_denied'],
    [{ autoMerge: 'wrong-id' as const }, 'github_request_failed'],
    [{ head: 'b'.repeat(40) }, 'branch_changed'],
    [{ detailOverride: { head: { ...pr.head, sha: 'b'.repeat(40) } } }, 'branch_changed'],
  ] as const) {
    const { fetcher } = stub({ review: true, ...options })
    if ('autoMerge' in options) {
      const result = await openRunPullRequest({ ...input, autoMerge: true, verificationStatus: 'passed', fetcher })
      assert.equal(result.url, pr.html_url)
      assert.equal(result.state, 'open')
      assert.equal(result.autoMergeEnabled, undefined)
      assert.equal(result.autoMergeError, code)
      continue
    }
    await assert.rejects(openRunPullRequest({ ...input, autoMerge: true, verificationStatus: 'passed', fetcher }), { code })
  }
})

test('a GitHub rate limit preserves the published PR and marks auto-merge retryable', async () => {
  const { fetcher } = stub({ review: true, autoMerge: 'rate-limited' })
  const before = Date.now()
  const result = await openRunPullRequest({ ...input, autoMerge: true, verificationStatus: 'passed', fetcher })
  assert.equal(result.url, pr.html_url)
  assert.equal(result.autoMergeEnabled, undefined)
  assert.equal(result.autoMergeError, 'github_unavailable')
  assert.equal(result.autoMergeRetryable, true)
  assert.ok(result.autoMergeRetryAt! >= before + 1_200_000)
})

test('opens one issue-marked PR on the default branch with the person\'s own token, after checking it is theirs', async () => {
  const { calls, fetcher } = stub()
  assert.deepEqual(await openRunPullRequest({ ...input, fetcher }), { url: pr.html_url, state: 'open' })
  assert.ok(calls.findIndex(call => call.path === '/user') < calls.findIndex(call => call.path.endsWith('/pulls')))
  assert.ok(!calls.some(call => call.path.includes('/installation') || call.path.includes('/access_tokens')), 'no App installation token is minted')
  const create = calls.find(call => call.path.endsWith('/pulls') && call.method === 'POST')!
  assert.equal(create.body?.base, 'trunk')
  assert.equal(create.body?.head, input.branch)
  assert.equal(create.body?.title, 'MIK-42: Fix redirect')
  assert.ok(String(create.body?.body).endsWith(marker))
})

test('a host-issued cloud installation token verifies its repository membership without pretending to be a user', async () => {
  const { calls, fetcher } = stub({ installation: 'allowed' })
  assert.deepEqual(await openRunPullRequest({ ...input, githubAccountId: undefined, installationId: '99', fetcher }), { url: pr.html_url, state: 'open' })
  assert.ok(calls.some(call => call.path === '/installation/repositories'))
  assert.ok(!calls.some(call => call.path === '/user'))
  assert.equal(calls.filter(call => call.method === 'POST' && call.path.endsWith('/pulls')).length, 1)
})

test('an installation token that merely reads a public repository cannot publish without installation membership', async () => {
  const { calls, fetcher } = stub({ installation: 'denied' })
  await assert.rejects(openRunPullRequest({ ...input, githubAccountId: undefined, installationId: '99', fetcher }), { code: 'github_access_denied' })
  assert.ok(!calls.some(call => call.method === 'POST'))
})

test('a created PR carries the line counts GitHub reported; a reply without them stores none', async () => {
  const { fetcher } = stub({ lines: { additions: 18, deletions: 4 } })
  assert.deepEqual(await openRunPullRequest({ ...input, fetcher }), { url: pr.html_url, state: 'open', additions: 18, deletions: 4 })
  const { fetcher: bare } = stub()
  assert.deepEqual(await openRunPullRequest({ ...input, fetcher: bare }), { url: pr.html_url, state: 'open' })
})

test('a duplicate completion finds its existing PR without posting', async () => {
  const { calls, fetcher } = stub({ existing: [pr] })
  assert.deepEqual(await openRunPullRequest({ ...input, fetcher }), { url: pr.html_url, state: 'open' })
  assert.equal(calls.filter(call => call.path.endsWith('/pulls') && call.method === 'POST').length, 0)
})

test('publication ingestion resolves list omissions and synchronizes checks once for the verified PR head', async () => {
  const { calls, fetcher } = stub({ existing: [pr], lines: { additions: 8, deletions: 2 }, review: true })
  const result = await openRunPullRequest({ ...input, fetcher })
  assert.equal(result.branch, input.branch)
  assert.equal(result.headSha, commit)
  assert.equal(result.changedFiles, 3)
  assert.equal(result.additions, 8)
  assert.equal(result.reviewChecks?.complete, true)
  assert.deepEqual(Object.values(result.reviewChecks!.entries).map(item => item.state), ['passed'])
  assert.equal(calls.filter(call => call.path.endsWith('/pulls/77')).length, 1)
  assert.equal(calls.filter(call => call.path.includes(`/commits/${commit}/`)).length, 2)
  assert.equal(calls.filter(call => call.method === 'POST').length, 0)
})

test('a newly created PR resolves full details before persisting its approval summary', async () => {
  const { calls, fetcher } = stub({ review: true, lines: { additions: 7, deletions: 1 } })
  const result = await openRunPullRequest({ ...input, fetcher })
  assert.equal(result.changedFiles, 3)
  assert.equal(result.additions, 7)
  assert.equal(result.reviewChecks?.complete, true)
  assert.ok(calls.findIndex(call => call.path.endsWith('/pulls/77')) > calls.findIndex(call => call.path.endsWith('/pulls') && call.method === 'POST'))
})

test('a missing checks permission leaves review metadata unknown without blocking an existing publication', async () => {
  const { fetcher } = stub({ existing: [pr], review: true, checksDenied: true })
  const result = await openRunPullRequest({ ...input, fetcher })
  assert.equal(result.url, pr.html_url)
  assert.equal(result.reviewChecks, null)
})

test('an optional detail refusal retains the verified PR with unknown checks and no recovery or second write', async () => {
  for (const existing of [undefined, [{ ...pr, head: { ...pr.head, sha: commit } }]]) {
    for (const detailFailure of ['timeout', 401, 403, 404, 429, 502] as const) {
      const { calls, fetcher } = stub({ existing, detailFailure })
      const result = await openRunPullRequest({ ...input, fetcher })
      assert.equal(result.url, pr.html_url); assert.equal(result.state, 'open')
      assert.equal(result.reviewChecks, null)
      assert.equal(result.additions, undefined); assert.equal(result.deletions, undefined); assert.equal(result.changedFiles, undefined)
      assert.equal(result.headSha, existing ? commit : undefined)
      assert.equal(calls.filter(call => call.path.endsWith('/pulls/77')).length, 1, 'one optional enrichment attempt')
      assert.equal(calls.filter(call => call.path.endsWith('/pulls') && call.method === 'GET').length, 1, 'detail failure is not an ambiguous POST')
      assert.equal(calls.filter(call => call.path.endsWith('/pulls') && call.method === 'POST').length, existing ? 0 : 1)
      assert.equal(calls.filter(call => call.path.includes('/commits/')).length, 0, 'a refused detail does not trigger more metadata reads')
      assert.doesNotMatch(JSON.stringify(result), /synthetic-detail-secret|synthetic-user-token/)
    }
  }
})

test('a contradictory detail identity is a hard failure after a successful POST, never a fallback to old evidence', async () => {
  const cases = [
    [{ body: 'Unrelated human work' }, 'pull_request_conflict'],
    [{ head: { ...pr.head, ref: 'mikka/mik-43' } }, 'pull_request_conflict'],
    [{ head: { ...pr.head, repo: { id: 999 } } }, 'pull_request_conflict'],
    [{ base: { repo: { id: 999 } } }, 'pull_request_conflict'],
    [{ head: { ...pr.head, sha: 'b'.repeat(40) } }, 'branch_changed'],
    [{ number: 78, html_url: 'https://github.com/owner/repo/pull/78' }, 'pull_request_conflict'],
    [{ node_id: 'PR_other' }, 'pull_request_conflict'],
    [{ html_url: 'https://other.invalid/pull/77' }, 'github_request_failed'],
  ] as const
  for (const [detailOverride, code] of cases) {
    const { calls, fetcher } = stub({ detailOverride })
    await assert.rejects(openRunPullRequest({ ...input, fetcher }), { code })
    assert.equal(calls.filter(call => call.path.endsWith('/pulls/77')).length, 1)
    assert.equal(calls.filter(call => call.path.endsWith('/pulls') && call.method === 'GET').length, 1)
    assert.equal(calls.filter(call => call.path.endsWith('/pulls') && call.method === 'POST').length, 1)
  }
})

test('optional detail data cannot rescue an invalid original POST receipt', async () => {
  const { calls, fetcher } = stub({ createdOverride: { body: 'Unrelated human work' }, detailOverride: { body: pr.body } })
  await assert.rejects(openRunPullRequest({ ...input, fetcher }), { code: 'pull_request_conflict' })
  assert.equal(calls.filter(call => call.path.endsWith('/pulls/77')).length, 0)
  assert.equal(calls.filter(call => call.path.endsWith('/pulls') && call.method === 'GET').length, 1)
})

test('a detail refusal still requires the normal authority fence to convert an unverified PR to draft', async () => {
  const { calls, fetcher } = stub({ existing: [pr], detailFailure: 502 })
  await assert.rejects(openRunPullRequest({ ...input, fetcher, draft: true,
    withWrite: async () => { throw new PublicationError('issue_unavailable') },
  }), { code: 'issue_unavailable' })
  assert.equal(calls.filter(call => call.path === '/graphql').length, 0)
})

test('missing verification opens an explicitly unverified draft PR', async () => {
  const { calls, fetcher } = stub()
  assert.deepEqual(await openRunPullRequest({ ...input, fetcher, draft: true }), { url: pr.html_url, state: 'draft' })
  const create = calls.find(call => call.path.endsWith('/pulls') && call.method === 'POST')!
  assert.equal(create.body?.draft, true)
  assert.match(String(create.body?.body), /Verification was not run/)
})

test('an unverified continuation converts its existing marked open PR to draft', async () => {
  const { calls, fetcher } = stub({ existing: [pr] })
  assert.deepEqual(await openRunPullRequest({ ...input, fetcher, draft: true }), { url: pr.html_url, state: 'draft' })
  assert.ok(!calls.some(call => call.path.endsWith('/pulls') && call.method === 'POST'))
  const convert = calls.find(call => call.path === '/graphql')!
  assert.deepEqual(convert.body?.variables, { id: pr.node_id })
  assert.match(String(convert.body?.query), /convertPullRequestToDraft/)
  assert.equal(convert.authorization, `Bearer ${token}`)
})

test('a full task output list refuses a new external PR before POST', async () => {
  const { calls, fetcher } = stub()
  await assert.rejects(openRunPullRequest({ ...input, fetcher, allowCreate: false }), { code: 'pull_request_limit' })
  assert.ok(!calls.some(call => call.path.endsWith('/pulls') && call.method === 'POST'))
})

test('each GitHub mutation uses the host authority fence, including conversion', async () => {
  for (const existing of [undefined, [pr]]) {
    const { calls, fetcher } = stub({ existing })
    let inside = false, fences = 0
    const guardedFetch: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      if ((path.endsWith('/pulls') || path === '/graphql') && init?.method === 'POST') assert.equal(inside, true)
      return fetcher(url, init)
    }
    await openRunPullRequest({ ...input, draft: Boolean(existing), fetcher: guardedFetch,
      withWrite: async write => { fences++; inside = true; try { return await write() } finally { inside = false } },
    })
    assert.equal(fences, 1)
    assert.equal(calls.filter(call => (call.path.endsWith('/pulls') || call.path === '/graphql') && call.method === 'POST').length, 1)
  }
})

test('authority lost during repository lookup prevents create and draft mutation', async () => {
  for (const existing of [undefined, [pr]]) {
    const { calls, fetcher } = stub({ existing })
    await assert.rejects(openRunPullRequest({ ...input, draft: Boolean(existing), fetcher,
      withWrite: async () => { throw new PublicationError('issue_unavailable') },
    }), { code: 'issue_unavailable' })
    assert.equal(calls.filter(call => (call.path.endsWith('/pulls') || call.path === '/graphql') && call.method === 'POST').length, 0)
  }
})

test('ambiguous POST timeout, malformed reply and concurrent 422 converge on the existing PR', async () => {
  for (const create of ['timeout', '422', 'malformed'] as const) {
    const { calls, fetcher } = stub({ create })
    assert.deepEqual(await openRunPullRequest({ ...input, fetcher }), { url: pr.html_url, state: 'open' })
    assert.equal(calls.filter(call => call.path.endsWith('/pulls') && call.method === 'POST').length, 1)
  }
})

test('reads all GitHub PR states without reopening or duplicating a closed PR', async () => {
  for (const [override, state] of [[{ draft: true }, 'draft'], [{ state: 'closed' }, 'closed'], [{ state: 'closed', merged_at: '2026-10-28T02:00:00Z' }, 'merged']] as const) {
    const { fetcher, calls } = stub({ existing: [{ ...pr, ...override }] })
    assert.equal((await openRunPullRequest({ ...input, fetcher })).state, state)
    assert.equal(calls.filter(call => call.path.endsWith('/pulls') && call.method === 'POST').length, 0)
  }
})

test('never adopts an unrelated PR sharing the branch', async () => {
  const { fetcher, calls } = stub({ existing: [{ ...pr, body: 'A human PR' }] })
  await assert.rejects(openRunPullRequest({ ...input, fetcher }), { code: 'pull_request_conflict' })
  assert.equal(calls.filter(call => call.path.endsWith('/pulls') && call.method === 'POST').length, 0)
})

test('a token of another GitHub account, or a repository it cannot reach, opens no PR', async () => {
  for (const [options, code] of [
    [{ userId: 999 }, 'github_reconnect_required'], [{ repository: 'missing' }, 'github_access_denied'], [{ repository: 'renamed' }, 'github_access_denied'],
  ] as const) {
    const { fetcher, calls } = stub(options)
    await assert.rejects(openRunPullRequest({ ...input, fetcher }), { code })
    assert.ok(!calls.some(call => call.path.endsWith('/pulls')))
  }
})

test('no token or no linked identity sends nothing to GitHub', async () => {
  const { fetcher, calls } = stub()
  await assert.rejects(openRunPullRequest({ ...input, fetcher, githubAccountId: '' }), { code: 'github_identity_required' })
  await assert.rejects(openRunPullRequest({ ...input, fetcher, token: '' }), { code: 'github_identity_required' })
  assert.equal(calls.length, 0)
})

test('verifies the pushed SHA and refuses a changed branch before any write', async () => {
  const { fetcher, calls } = stub({ head: 'b'.repeat(40) })
  await assert.rejects(openRunPullRequest({ ...input, fetcher }), { code: 'branch_changed' })
  assert.ok(!calls.some(call => call.path.endsWith('/pulls')))
})

test('transport errors become safe retryable codes without leaking request bodies', async () => {
  const fetcher = (async () => { throw new Error('private-key-value token-value') }) as typeof fetch
  await assert.rejects(openRunPullRequest({ ...input, fetcher }), error => {
    assert.ok(error instanceof PublicationError)
    assert.equal(error.code, 'github_unavailable')
    assert.equal(error.retryable, true)
    assert.doesNotMatch(error.message, /private-key-value|token-value/)
    return true
  })
})

 test('delivery records the title returned by GitHub, including a reused PR', async () => {
  const title = 'Actual GitHub title'
  for (const options of [{ title }, { existing: [{ ...pr, title }] }]) {
    const { fetcher } = stub(options)
    const result = await openRunPullRequest({ ...input, fetcher })
    assert.equal(result.title, title)
  }
})

test('GitHub rejecting the person\'s token asks them to reconnect; other refusals keep their status without the body', async () => {
  const rejected = (status: number) => (async () => Response.json({ message: 'synthetic-secret' }, { status })) as unknown as typeof fetch
  await assert.rejects(openRunPullRequest({ ...input, fetcher: rejected(401) }), { code: 'github_reconnect_required', retryable: false })
  await assert.rejects(openRunPullRequest({ ...input, fetcher: rejected(400) }), error => {
    assert.ok(error instanceof PublicationError)
    assert.equal(error.code, 'github_request_failed')
    assert.equal(error.status, 400)
    assert.doesNotMatch(error.message, /synthetic-secret|synthetic-user-token/)
    return true
  })
})

// Keep the visual publication fixture stateful for managed-body write/readback.
const visualPr = { number: 77, node_id: 'PR_synthetic_77', html_url: 'https://github.com/owner/repo/pull/77', state: 'open', draft: false, merged_at: null, body: `Result\n\n${marker}`, head: { ref: input.branch, sha: commit, repo: { id: 789 } }, base: { repo: { id: 789 } } }

function visualStub(options: { installation?: 'allowed' | 'denied'; title?: string; userId?: number; repository?: 'missing' | 'renamed'; existing?: unknown[]; create?: 'timeout' | '422' | 'malformed'; head?: string; headAfterRead?: string; prHead?: string; patchHead?: string; patch?: 'malformed' | 'timeout'; lines?: { additions: number; deletions: number } } = {}) {
  const calls: { path: string; method: string; body: Record<string, unknown> | null; authorization: string }[] = []
  let created = false, patched = false, headReads = 0
  let current = { ...visualPr, ...((options.existing?.[0] ?? {}) as typeof visualPr) }
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url))
    assert.equal(parsed.origin, 'https://api.github.com')
    assert.equal(init?.redirect, 'error')
    const path = parsed.pathname
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : null
    const authorization = new Headers(init?.headers).get('authorization') ?? ''
    calls.push({ path, method, body, authorization })
    assert.equal(authorization, `Bearer ${token}`, 'every request uses the person\'s own token')
    if (path === '/user') return Response.json({ id: options.userId ?? 456, login: 'new-login' })
    if (path === '/installation/repositories') return Response.json({ repositories: options.installation === 'allowed' ? [{ id: 789, full_name: 'owner/repo', default_branch: 'trunk' }] : [] })
    if (path === '/repos/owner/repo') return options.repository === 'missing' ? Response.json({}, { status: 404 })
      : Response.json({ id: 789, full_name: options.repository === 'renamed' ? 'owner/other' : 'owner/repo', default_branch: 'trunk' })
    if (path.endsWith('/git/ref/heads/mikka/mik-42')) return Response.json({ object: { sha: ++headReads > 1 ? options.headAfterRead ?? options.head ?? commit : options.head ?? commit } })
    if (path.endsWith('/pulls') && method === 'GET') {
      assert.equal(parsed.searchParams.get('head'), 'owner:mikka/mik-42')
      assert.equal(parsed.searchParams.get('state'), 'all')
      return Response.json(created || patched ? [current] : options.existing ?? [])
    }
    if (path.endsWith('/pulls') && method === 'POST') {
      created = true
      current = { ...visualPr, head: {...visualPr.head,sha:options.prHead ?? commit}, body: String(body?.body ?? ''), draft: body?.draft === true }
      if (options.create === 'timeout') throw new Error('transport failure containing synthetic-secret')
      if (options.create === '422') return Response.json({ message: 'synthetic-secret' }, { status: 422 })
      if (options.create === 'malformed') return Response.json({}, { status: 201 })
      return Response.json({ ...current, ...(options.title ? { title: options.title } : {}), ...options.lines, draft: body?.draft === true }, { status: 201 })
    }
    if (path.endsWith('/pulls/77') && method === 'GET') return Response.json(current)
    if (path.endsWith('/pulls/77') && method === 'PATCH') {
      patched = true
      current = { ...current, head:{...current.head,sha:options.patchHead ?? current.head.sha}, body: String(body?.body ?? '') }
      if (options.patch === 'timeout') throw new Error('ambiguous patch')
      if (options.patch === 'malformed') return Response.json({ ...current, body: `Missing evidence\n\n${marker}` })
      return Response.json(current)
    }
    if (path === '/graphql') return Response.json({ data: { convertPullRequestToDraft: { pullRequest: { id: visualPr.node_id, isDraft: true } } } })
    throw new Error(`Unexpected test request ${method} ${path}`)
  }) as typeof fetch
  return { calls, fetcher }
}

function visualEvidence(patch: Partial<PublicationEvidence> = {}): PublicationEvidence {
  const unsigned = {
    version: 1 as const, taskId: '20000000-0000-4000-8000-000000000001', candidateId: '30000000-0000-4000-8000-000000000001',
    runId: '40000000-0000-4000-8000-000000000001', sha: commit, userId: 'owner', issueId,
    captures: [{ captureId: '50000000-0000-4000-8000-000000000001', kind: 'video' as const, contentType: 'video/mp4' as const,
      size: 1024, durationMs: 1500, sha256: '1'.repeat(64), url: `https://mikka.example/mikka/api/captures/shared/mkc_${'v'.repeat(32)}` }],
    ...patch,
  }
  return { ...unsigned, digest: publicationEvidenceDigest(unsigned) }
}

test('a verified capture receipt appears in the created PR description and is acknowledged by its digest', async () => {
  const evidence = visualEvidence(), { fetcher, calls } = visualStub()
  const published = await openRunPullRequest({ ...input, fetcher, visualEvidence: evidence })
  assert.equal(published.evidenceDigest, evidence.digest)
  const body = String(calls.find(call => call.method === 'POST' && call.path.endsWith('/pulls'))?.body?.body)
  assert.ok(body.includes(evidence.captures[0].url)); assert.ok(body.includes(commit)); assert.ok(body.endsWith(marker))
  assert.ok(!body.includes(`/api/captures/${evidence.captures[0].captureId}`), 'private capture URLs never enter the public PR')
  assert.equal(calls.filter(call => call.method === 'PATCH').length, 0)
})

test('a new Factory PR uses host prose without disclosing the private task title, summary, URLs, personal data or keys', async () => {
  const { fetcher,calls }=visualStub()
  const privateValues=['alice.patient@example.invalid','https://internal.invalid/customer/123','ghp_0123456789abcdefghijklmnop','PRIVATE-PROJECT-CODE']
  await openRunPullRequest({...input,fetcher,visualEvidence:visualEvidence(),identifier:privateValues[3],
    title:`Private record for ${privateValues[0]}`,summary:privateValues.join(' ')})
  const created=calls.find(call=>call.method==='POST'&&call.path.endsWith('/pulls'))!
  assert.equal(created.body?.title,`Factory implementation (${issueId})`)
  const publicBody=String(created.body?.body)
  assert.ok(publicBody.includes('Implementation prepared for human review'))
  for (const value of privateValues) assert.ok(!JSON.stringify(created.body).includes(value))
  assert.ok(publicBody.endsWith(marker))
})

test('a repaired run updates only the managed evidence block, preserves human prose and is idempotent', async () => {
  const old = visualEvidence({ sha: 'b'.repeat(40) }), current = visualEvidence()
  const initial = bodyWithPublicationEvidence(`Human introduction\n\n${marker}`, issueId, old)!.replace('\n\n' + marker, '\n\nHuman follow-up.\n\n' + marker)
  const { fetcher, calls } = visualStub({ existing: [{ ...visualPr, body: initial }] })
  let fenced = false
  const guarded: typeof fetch = async (url, init) => {
    if (init?.method === 'PATCH') assert.ok(fenced)
    return fetcher(url, init)
  }
  const withWrite = async <T>(write: () => Promise<T>) => { fenced = true; try { return await write() } finally { fenced = false } }
  const first = await openRunPullRequest({ ...input, fetcher: guarded, visualEvidence: current, withWrite })
  assert.equal(first.evidenceDigest, current.digest)
  const patch = String(calls.find(call => call.method === 'PATCH')?.body?.body)
  assert.ok(patch.includes('Human introduction')); assert.ok(patch.includes('Human follow-up.'))
  assert.ok(patch.includes(current.digest)); assert.ok(!patch.includes(old.digest)); assert.ok(patch.endsWith(marker))
  assert.equal((await openRunPullRequest({ ...input, fetcher, visualEvidence: current })).evidenceDigest, current.digest)
  assert.equal(calls.filter(call => call.method === 'PATCH').length, 1)
})

test('private, credential-bearing, foreign-shaped or mismatched evidence never sends a GitHub request', async () => {
  const original = visualEvidence()
  for (const url of [
    `https://mikka.example/api/captures/${original.captures[0].captureId}`,
    `https://user:password@mikka.example/api/captures/shared/mkc_${'v'.repeat(32)}`,
    `https://mikka.example/api/captures/shared/mkc_${'v'.repeat(32)}?token=secret`,
    `http://mikka.example/api/captures/shared/mkc_${'v'.repeat(32)}`,
    `https://127.0.0.1/api/captures/shared/mkc_${'v'.repeat(32)}`,
    `https://mikka.example/api/captures/shared/mkc_${'v'.repeat(32)}\n`,
  ]) {
    const evidence = visualEvidence({ captures: [{ ...original.captures[0], url }] })
    assert.equal(validPublicationEvidence(evidence), null)
    const { fetcher, calls } = visualStub()
    await assert.rejects(openRunPullRequest({ ...input, fetcher, visualEvidence: evidence }), { code: 'factory_public_evidence_required' })
    assert.equal(calls.length, 0)
  }
  for (const evidence of [visualEvidence({ sha: 'b'.repeat(40) }), { ...original, digest: '0'.repeat(64) },
    visualEvidence({captures:[{...original.captures[0],size:101*1024*1024}]})]) {
    const { fetcher, calls } = visualStub()
    await assert.rejects(openRunPullRequest({ ...input, fetcher, visualEvidence: evidence }), { code: 'factory_public_evidence_required' })
    assert.equal(calls.length, 0)
  }
})

test('loopback evidence links are confined to the local test-account fixture', () => {
  const evidence = visualEvidence({ captures: [{ ...visualEvidence().captures[0], url: `http://127.0.0.1:3110/mikka/api/captures/shared/mkc_${'v'.repeat(32)}` }] })
  const saved = ['MIKKA_LOCAL_TEST_ACCOUNTS', 'E2E_DATABASE_URL', 'MIKKA_DATABASE_URL', 'DATABASE_URL'].map(name => [name, process.env[name]] as const)
  try {
    process.env.MIKKA_LOCAL_TEST_ACCOUNTS = '1'
    process.env.E2E_DATABASE_URL = 'postgresql://fixture:fixture@127.0.0.1:55432/fixture_e2e'
    process.env.MIKKA_DATABASE_URL = process.env.E2E_DATABASE_URL
    process.env.DATABASE_URL = process.env.E2E_DATABASE_URL
    assert.equal(validPublicationEvidence(evidence)?.captures[0].url, evidence.captures[0].url)
    process.env.MIKKA_LOCAL_TEST_ACCOUNTS = '0'
    assert.equal(validPublicationEvidence(evidence), null)
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('a missing evidence write acknowledgement never returns a successful publication receipt', async () => {
  const { fetcher } = visualStub({ existing: [visualPr], patch: 'malformed' })
  await assert.rejects(openRunPullRequest({ ...input, fetcher, visualEvidence: visualEvidence() }), { code: 'github_request_failed' })
})

test('Factory evidence never acknowledges another commit when the branch changes during create or reuse', async () => {
  const evidence=visualEvidence(), other='b'.repeat(40)
  const created=visualStub({headAfterRead:other})
  await assert.rejects(openRunPullRequest({...input,visualEvidence:evidence,fetcher:created.fetcher}),{code:'branch_changed'})
  assert.equal(created.calls.filter(call=>call.method==='POST').length,0,'the ref is reread inside the create fence')
  const movedOnCreate=visualStub({prHead:other})
  await assert.rejects(openRunPullRequest({...input,visualEvidence:evidence,fetcher:movedOnCreate.fetcher}),{code:'branch_changed'})
  const reused=visualStub({headAfterRead:other,existing:[{...visualPr,body:bodyWithPublicationEvidence(visualPr.body,issueId,evidence)}]})
  await assert.rejects(openRunPullRequest({...input,visualEvidence:evidence,fetcher:reused.fetcher}),{code:'branch_changed'})
  assert.equal(reused.calls.filter(call=>call.method==='PATCH').length,0,'an unchanged managed body still rechecks its head')
  const movedOnPatch=visualStub({patchHead:other,existing:[visualPr]})
  await assert.rejects(openRunPullRequest({...input,visualEvidence:evidence,fetcher:movedOnPatch.fetcher}),{code:'branch_changed'})
})

test('an unrelated or malformed managed block is never overwritten', async () => {
  for (const body of ['Human PR', `Human\n<!-- mikka-visual-evidence:start -->\n\n${marker}`]) {
    const { fetcher, calls } = visualStub({ existing: [{ ...visualPr, body }] })
    await assert.rejects(openRunPullRequest({ ...input, fetcher, visualEvidence: visualEvidence() }), { code: 'pull_request_conflict' })
    assert.equal(calls.filter(call => call.method === 'PATCH').length, 0)
  }
})

test('visual acknowledgement and cached review metadata share the verified publication head', async () => {
  for (const existing of [undefined, [visualPr]]) {
    const evidence = visualEvidence(), fixture = visualStub({ existing })
    const fetcher: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/check-runs')) return Response.json({ total_count: 1, check_runs: [
        { id: 1, name: 'CI', head_sha: commit, app: { id: 10 }, check_suite: { id: 100 }, status: 'completed', conclusion: 'success', started_at: '2026-11-09T13:00:00Z', completed_at: '2026-11-09T13:01:00Z' },
      ] })
      if (path.endsWith('/status')) return Response.json({ sha: commit, total_count: 0, statuses: [] })
      const response = await fixture.fetcher(url, init)
      if (path.endsWith('/pulls/77')) return Response.json({ ...await response.json(), additions: 8, deletions: 2, changed_files: 3 })
      return response
    }
    const result = await openRunPullRequest({ ...input, fetcher, visualEvidence: evidence })
    assert.equal(result.evidenceDigest, evidence.digest)
    assert.equal(result.branch, input.branch); assert.equal(result.headSha, commit)
    assert.equal(result.additions, 8); assert.equal(result.deletions, 2); assert.equal(result.changedFiles, 3)
    assert.equal(result.reviewChecks?.complete, true)
    assert.deepEqual(Object.values(result.reviewChecks!.entries).map(item => item.state), ['passed'])
    assert.equal(fixture.calls.filter(call => call.path.endsWith('/pulls') && call.method === 'POST').length, existing ? 0 : 1)
    assert.equal(fixture.calls.filter(call => call.method === 'PATCH').length, existing ? 1 : 0)
  }
})

test('optional metadata refusal cannot bypass the mandatory visual read on create, reuse or POST recovery', async () => {
  for (const mode of ['create', 'reuse', 'recovery'] as const) {
    const fixture = visualStub({ ...(mode === 'reuse' ? { existing: [visualPr] } : {}), ...(mode === 'recovery' ? { create: 'timeout' } : {}) })
    const fetcher: typeof fetch = async (url, init) => {
      const response = await fixture.fetcher(url, init)
      return new URL(String(url)).pathname.endsWith('/pulls/77') && (init?.method ?? 'GET') === 'GET'
        ? Response.json({ message: 'synthetic-detail-secret' }, { status: 403 }) : response
    }
    await assert.rejects(openRunPullRequest({ ...input, fetcher, visualEvidence: visualEvidence() }), { code: 'github_access_denied' })
    assert.equal(fixture.calls.filter(call => call.method === 'PATCH').length, 0)
    assert.equal(fixture.calls.filter(call => call.path.endsWith('/pulls') && call.method === 'POST').length, mode === 'reuse' ? 0 : 1)
    assert.equal(fixture.calls.filter(call => call.path.endsWith('/pulls') && call.method === 'GET').length, mode === 'recovery' ? 2 : 1)
  }
})

test('a closed PR without acknowledged visual evidence stays blocked when optional details are unavailable', async () => {
  const fixture = visualStub({ existing: [{ ...visualPr, state: 'closed' }] })
  const fetcher: typeof fetch = async (url, init) => {
    const response = await fixture.fetcher(url, init)
    return new URL(String(url)).pathname.endsWith('/pulls/77')
      ? Response.json({}, { status: 502 }) : response
  }
  await assert.rejects(openRunPullRequest({ ...input, fetcher, visualEvidence: visualEvidence() }), { code: 'factory_public_evidence_required' })
  assert.equal(fixture.calls.filter(call => call.method !== 'GET').length, 0)
})

test('a contradictory successful detail cannot repair a visual publication identity or trigger another POST', async () => {
  for (const [override, code] of [
    [{ body: 'Unrelated human work' }, 'pull_request_conflict'],
    [{ head: { ...visualPr.head, sha: 'b'.repeat(40) } }, 'branch_changed'],
    [{ base: { repo: { id: 999 } } }, 'pull_request_conflict'],
    [{ html_url: 'https://other.invalid/pull/77' }, 'github_request_failed'],
  ] as const) {
    const fixture = visualStub()
    const fetcher: typeof fetch = async (url, init) => {
      const response = await fixture.fetcher(url, init)
      return new URL(String(url)).pathname.endsWith('/pulls/77') && (init?.method ?? 'GET') === 'GET'
        ? Response.json({ ...await response.json(), ...override }) : response
    }
    await assert.rejects(openRunPullRequest({ ...input, fetcher, visualEvidence: visualEvidence() }), { code })
    assert.equal(fixture.calls.filter(call => call.path.endsWith('/pulls') && call.method === 'POST').length, 1)
    assert.equal(fixture.calls.filter(call => call.path.endsWith('/pulls') && call.method === 'GET').length, 1)
    assert.equal(fixture.calls.filter(call => call.method === 'PATCH').length, 0)
  }
})
