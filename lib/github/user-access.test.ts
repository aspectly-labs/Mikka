import '../../tests/support/server-only.mjs'
import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import type { RequestBudget } from '../request-budget'

const originalAppId = process.env.GITHUB_APP_ID
let cloudMode = false
let cloudCredential: { token: string; expiresAt: Date; installationId: string; githubAccountId?: string } | null = null
let cloudMintError: Error | null = null
const cloudCalls: { userId: string; scope: string; path: string; body?: Record<string, unknown>; budget?: RequestBudget }[] = []
mock.module(new URL('../db/index.ts', import.meta.url).href, { namedExports: { pool: {
  async query(sql: string) {
    if (sql.includes('cloud_service_bindings')) return { rows: cloudMode ? [{ revoked: false, scopes: ['github'] }] : [], rowCount: cloudMode ? 1 : 0 }
    if (sql.includes('cloud_github_installations')) return {
      rows: cloudCredential ? [{ installation_id: cloudCredential.installationId, account_id: '42', account_login: 'owner', account_type: 'User', github_account_id: cloudCredential.githubAccountId ?? null }] : [],
      rowCount: cloudCredential ? 1 : 0,
    }
    return { rows: [], rowCount: 0 }
  },
  async connect() { return { async query() { return { rows: [], rowCount: 0 } }, release() {} } },
} } })
mock.module(new URL('../edition.ts', import.meta.url).href, { namedExports: { isCloudEdition: () => false } })
mock.module(new URL('../cloud-services/runtime.ts', import.meta.url).href, { namedExports: {
  cloudRequest: async (userId: string, scope: string, path: string, init?: RequestInit, budget?: RequestBudget) => {
    cloudCalls.push({ userId, scope, path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}), budget })
    if (cloudMintError) throw cloudMintError
    if (path === '/v1/github/installation-token' && cloudCredential) {
      return Response.json({ token: cloudCredential.token, expiresAt: cloudCredential.expiresAt.toISOString() })
    }
    return Response.json({ installations: [], githubAccountId: null, subject: 'user:person-1', workspaceId: '00000000-0000-4000-8000-000000000001' })
  },
} })
mock.module(new URL('./app-config.ts', import.meta.url).href, { namedExports: { readGitHubAppConfig: async () => ({ id: process.env.GITHUB_APP_ID ?? null, source: 'environment' }) } })
const requestHeaders = new Headers({ cookie: 'test-session' })
let user: string | null = 'person-1'
let sessionUsers: (string | null)[] = []
let accounts = [{ id: 'internal-account', userId: 'person-1', providerId: 'github', accountId: '42' }]
const getAccessToken = mock.fn(async (_input: { headers?: Headers; body: { accountId: string; userId?: string } }) => ({ accessToken: 'private-test-token' }))
// The server-side account lookup with no request: Better Auth's adapter, by user id.
const findAccounts = mock.fn(async (userId: string) => accounts.filter(row => row.userId === userId))
mock.module(new URL('../auth.ts', import.meta.url).href, { namedExports: { auth: { api: {
  getSession: async ({ headers }: { headers: Headers }) => { assert.equal(headers, requestHeaders); const id = sessionUsers.length ? sessionUsers.shift() : user; return id ? { user: { id }, session: { id: 'github-fixture-session' } } : null },
  listUserAccounts: async () => accounts,
  getAccessToken,
}, $context: Promise.resolve({ internalAdapter: { findAccounts } }) } } })
let connected: { token: string; githubAccountId: string } | null = null
let connectionLogin: string | null = null
let connectConfigured = true
const connectionToken = mock.fn(async (_userId: string, _options?: { minValidityMs?: number; budget?: RequestBudget }) => connected)
mock.module(new URL('./connection.ts', import.meta.url).href, { namedExports: {
  githubConnectConfigured: () => connectConfigured,
  githubConnectionToken: connectionToken,
  githubConnection: async () => connectionLogin ? { githubAccountId: '42', githubLogin: connectionLogin } : null,
  disconnectGitHub: async () => {},
} })

const repository = { id: 91, full_name: 'Owner/Project', private: true }
const installation = { id: 11, app_id: 4840908, suspended_at: null }
const pullRequest = { number: 7, title: 'Add issue activity', state: 'open', merged: false, created_at: '2026-10-26T09:30:00Z', merged_at: null, updated_at: '2026-10-27T12:00:00Z', base: { repo: repository } }
const json = (value: unknown, next = false) => Response.json(value, { headers: next ? { link: '<https://api.github.com/ignored?cursor=next>; rel="next"' } : {} })
let answer: (url: URL) => Response | Promise<Response> = () => { throw new Error('Unexpected GitHub request') }
let expectedToken = 'private-test-token'
const fetchMock = mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input))
  assert.equal(url.origin, 'https://api.github.com')
  assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${expectedToken}`)
  assert.equal(init?.redirect, 'error')
  assert.equal(init?.cache, 'no-store')
  return answer(url)
})
let access: typeof import('./user-access')
let GET: typeof import('../../app/api/integrations/github/route')['GET']
before(async () => {
  access = await import('./user-access')
  ;({ GET } = await import('../../app/api/integrations/github/route'))
})
beforeEach(() => {
  process.env.GITHUB_APP_ID = '4840908'
  user = 'person-1'
  sessionUsers = []
  accounts = [{ id: 'internal-account', userId: user, providerId: 'github', accountId: '42' }]
  connected = null
  cloudMode = false
  cloudCredential = null
  cloudMintError = null
  expectedToken = 'private-test-token'
  cloudCalls.length = 0
  connectionLogin = null
  connectConfigured = true
  connectionToken.mock.resetCalls()
  connectionToken.mock.mockImplementation(async () => connected)
  getAccessToken.mock.resetCalls()
  getAccessToken.mock.mockImplementation(async () => ({ accessToken: 'private-test-token' }))
  fetchMock.mock.resetCalls()
  answer = url => {
    if (url.pathname === '/user') return json({ id: 42 })
    if (url.pathname === '/user/installations') return json({ installations: [installation] })
    if (url.pathname === '/user/installations/11/repositories') return json({ repositories: [repository] })
    if (url.pathname === '/repos/owner/project') return json(repository)
    if (url.pathname === '/repos/Owner/Project/pulls/7') return json(pullRequest)
    throw new Error(`Unexpected path ${url.pathname}`)
  }
})
after(() => {
  fetchMock.mock.restore()
  if (originalAppId === undefined) delete process.env.GITHUB_APP_ID
  else process.env.GITHUB_APP_ID = originalAppId
})
const paths = () => fetchMock.mock.calls.map(call => new URL(String(call.arguments[0])).pathname)
const failure = (code: string, status: number) => (error: unknown) => error instanceof access.GitHubAccessError && error.code === code && error.status === status

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve))

test('branch pages use the admitted repository ID and return only names and commit SHAs', async () => {
  connected = { token: expectedToken, githubAccountId: '42' }
  const original = answer
  const sha = 'a'.repeat(40)
  answer = url => url.pathname === '/repositories/91/branches'
    ? Response.json([{ name: 'team/feature', commit: { sha, url: 'unused' } }], {
      headers: url.searchParams.get('page') === '1' ? { link: '<https://api.github.com/unused>; rel="next"' } : {},
    }) : original(url)
  const { GET } = await import('../../app/api/integrations/github/repositories/branches/route')
  const call = (query: string) => GET({ url: 'https://mikka.test/api/integrations/github/repositories/branches?' + query, headers: requestHeaders, signal: new AbortController().signal } as Request)
  const first = await call('repository=Owner/Project')
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), { repository: 'Owner/Project', branches: [{ name: 'team/feature', sha }], nextPage: 2 })
  assert.equal((await (await call('repository=Owner/Project&page=2')).json()).nextPage, null)
  assert.equal((await call('repository=Other/Repo')).status, 403)
  assert.equal((await call('repository=Owner/Project&page=-1')).status, 400)
  assert.equal((await call('repository=../Project')).status, 400)
  user = null
  assert.equal((await call('repository=Owner/Project')).status, 401)
  assert.equal(paths().filter(path => path.endsWith('/branches')).length, 2)
})

test('a pull request’s files are read inside the admitted repository ID and come back as the review page’s diff', async () => {
  connected = { token: expectedToken, githubAccountId: '42' }
  const original = answer
  const baseSha = 'b'.repeat(40), headSha = 'c'.repeat(40)
  answer = url => {
    if (url.pathname === '/repositories/91/pulls/7') return json({
      number: 7, title: 'Any PR, not only ours', state: 'closed', merged: true, merged_at: '2026-11-18T00:00:00Z',
      html_url: 'https://github.com/Owner/Project/pull/7',
      base: { ref: 'main', sha: baseSha, repo: repository }, head: { ref: 'feature', sha: headSha },
    })
    if (url.pathname !== '/repositories/91/pulls/7/files') return original(url)
    return url.searchParams.get('page') === '1'
      ? json([{ filename: 'src/app.ts', status: 'modified', patch: '@@ -1,1 +1,2 @@\n kept\n+added\n' }], true)
      : json([
        { filename: 'assets/logo.png', status: 'modified' },
        { filename: 'src/new.ts', status: 'renamed', previous_filename: 'src/old.ts', patch: '@@ -1,1 +1,1 @@\n-old\n+new\n' },
        { filename: '.github/workflows/ci.yml', status: 'added', patch: '@@ -0,0 +1,1 @@\n+on: push\n' },
      ])
  }
  const { GET } = await import('../../app/api/integrations/github/repositories/pulls/files/route')
  const call = (query: string) => GET({ url: 'https://mikka.test/api/integrations/github/repositories/pulls/files?' + query, headers: requestHeaders, signal: new AbortController().signal } as Request)
  const response = await call('repo=Owner/Project&number=7')
  assert.equal(response.status, 200)
  const files = await response.json()
  assert.equal(files.url, 'https://github.com/Owner/Project/pull/7')
  assert.equal(files.state, 'merged')
  assert.deepEqual([files.base, files.head], [{ ref: 'main', sha: baseSha }, { ref: 'feature', sha: headSha }])
  assert.deepEqual(files.changes.files.map((file: { path: string; previousPath: string | null; status: string; binary: boolean }) =>
    [file.path, file.previousPath, file.status, file.binary]), [
    ['src/app.ts', null, 'modified', false],
    ['assets/logo.png', null, 'modified', true],
    ['src/new.ts', 'src/old.ts', 'renamed', false],
    // A dotfile path is an ordinary changed file, not something to hide.
    ['.github/workflows/ci.yml', null, 'added', false],
  ])
  assert.deepEqual([files.changes.additions, files.changes.deletions], [3, 1])
  // A file GitHub sent no patch for lists and draws no lines; the rest of the change is not claimed.
  assert.deepEqual([files.patchUnavailable, files.moreFiles], [1, false])
  assert.equal('patch' in files, false)
  assert.equal(paths().filter(path => path.endsWith('/pulls/7/files')).length, 2)
  // Opt-in ?format=patch exposes the raw unified diff text alongside parsed changes.
  const patchRes = await call('repo=Owner/Project&number=7&format=patch')
  assert.equal(patchRes.status, 200)
  const patchFiles = await patchRes.json()
  assert.equal(typeof patchFiles.patch, 'string')
  assert.match(patchFiles.patch, /diff --git a\/src\/app\.ts b\/src\/app\.ts\n--- a\/src\/app\.ts\n\+\+\+ b\/src\/app\.ts\n@@/)
  assert.match(patchFiles.patch, /--- \/dev\/null\n\+\+\+ b\/\.github\/workflows\/ci\.yml\n@@/)
  assert.match(patchFiles.patch, /--- a\/src\/old\.ts\n\+\+\+ b\/src\/new\.ts\n@@/)
  assert.match(patchFiles.patch, /\+added/)
  assert.equal((await call('repo=Owner/Project&number=7&format=invalid')).status, 400)
  // Another repository than the admitted one never receives a pull request read.
  assert.equal((await call('repo=Other/Repo&number=7')).status, 403)
  assert.equal((await call('repo=Owner/Project&number=0')).status, 400)
  user = null
  assert.equal((await call('repo=Owner/Project&number=7')).status, 401)
})

test('an exact repository read uses one viewer token for live user/App intersection and the final repository identity', async () => {
  connected = { token: 'private-test-token', githubAccountId: '42' }
  const budget = { deadline: Date.now() + 25_000, signal: new AbortController().signal }
  const credential = await access.githubRepositoryReadCredential('person-1', 'v2/github.com/owner/project', budget)
  assert.deepEqual(credential, { token: 'private-test-token', githubAccountId: '42', kind: 'user', repository: {
    id: '91', installationId: '11', fullName: 'Owner/Project', htmlUrl: 'https://github.com/Owner/Project', private: true,
  } })
  assert.deepEqual(paths(), ['/user', '/user/installations', '/user/installations/11/repositories', '/repos/owner/project'])
  assert.deepEqual(connectionToken.mock.calls.map(call => call.arguments), [['person-1', { budget }]])
  assert.equal(getAccessToken.mock.callCount(), 0)
  assert.deepEqual(cloudCalls, [], 'an exact local read does not call cloud mint or discover unrelated cloud repositories')
  assert.ok(fetchMock.mock.calls.every(call => call.arguments[1]?.signal instanceof AbortSignal))
})

test('an unselected exact repository never receives a credential, even if another repository is authorized', async () => {
  await assert.rejects(access.githubRepositoryReadCredential('person-1', 'v2/github.com/owner/unselected'), failure('githubRepositoryForbidden', 403))
  assert.deepEqual(paths(), ['/user', '/user/installations', '/user/installations/11/repositories'])
  assert.deepEqual(cloudCalls, [])
})

test('a repository name reused for a different GitHub ID is refused after the live intersection', async () => {
  const previous = answer
  answer = url => url.pathname === '/repos/owner/project' ? json({ ...repository, id: 92 }) : previous(url)
  await assert.rejects(access.githubRepositoryReadCredential('person-1', 'v2/github.com/owner/project'), failure('githubRepositoryForbidden', 403))
  assert.equal(paths().at(-1), '/repos/owner/project')
  assert.equal(connectionToken.mock.callCount(), 1)
})

test('a cloud read mints only the frozen repository with the caller budget and then verifies its actual identity', async () => {
  cloudMode = true
  expectedToken = 'installation-read-fixture'
  cloudCredential = { token: expectedToken, installationId: '22', githubAccountId: '42', expiresAt: new Date(Date.now() + 3_600_000) }
  const budget = { deadline: Date.now() + 25_000 }
  const credential = await access.githubRepositoryReadCredential('person-1', 'v2/github.com/owner/project', budget)
  assert.equal(credential.kind, 'installation')
  assert.equal(credential.repository.id, '91')
  assert.equal(credential.repository.installationId, '22')
  assert.equal(credential.token, expectedToken)
  assert.deepEqual(cloudCalls, [{ userId: 'person-1', scope: 'github', path: '/v1/github/installation-token', body: { installationId: '22', repositories: ['project'] }, budget }])
  assert.deepEqual(paths(), ['/repos/owner/project'])
  assert.equal(connectionToken.mock.callCount(), 0)
  assert.equal(getAccessToken.mock.callCount(), 0)
})

test('a refused cloud mint never falls back to a local user credential', async () => {
  cloudMode = true
  cloudCredential = { token: 'installation-read-fixture', installationId: '22', githubAccountId: '42', expiresAt: new Date(Date.now() + 3_600_000) }
  const refusal = new Error('Fixture broker refusal')
  cloudMintError = refusal
  await assert.rejects(access.githubRepositoryReadCredential('person-1', 'v2/github.com/owner/project'), error => error === refusal)
  assert.equal(connectionToken.mock.callCount(), 0)
  assert.equal(getAccessToken.mock.callCount(), 0)
  assert.equal(fetchMock.mock.callCount(), 0)
})

test('a cloud installation credential can never supply a missing human write identity', async () => {
  cloudMode = true
  cloudCredential = { token: 'installation-read-fixture', installationId: '22', expiresAt: new Date(Date.now() + 3_600_000) }
  accounts = []
  await assert.rejects(access.githubTokenForUser('person-1'), failure('githubNotConnected', 409))
  assert.deepEqual(cloudCalls, [])
  assert.equal(fetchMock.mock.callCount(), 0)
})

test('cancellation observed after credential persistence prevents downstream GitHub reads', async () => {
  const controller = new AbortController(), reason = new DOMException('Fixture request cancelled', 'AbortError')
  connectionToken.mock.mockImplementation(async () => {
    controller.abort(reason)
    return { token: 'private-test-token', githubAccountId: '42' }
  })
  await assert.rejects(access.githubRepositoryReadCredential('person-1', 'v2/github.com/owner/project', {
    deadline: Date.now() + 25_000, signal: controller.signal,
  }), error => error === reason)
  assert.equal(connectionToken.mock.callCount(), 1)
  assert.equal(fetchMock.mock.callCount(), 0)
  assert.equal(getAccessToken.mock.callCount(), 0)
})

test('the repository authorization chain has one aggregate page budget before an exact read', async () => {
  answer = url => {
    if (url.pathname === '/user') return json({ id: 42 })
    if (url.pathname === '/user/installations') return json({ installations: [installation] })
    if (url.pathname === '/user/installations/11/repositories') return json({ repositories: [] }, true)
    throw new Error('No exact repository request may escape an incomplete authorization catalogue')
  }
  await assert.rejects(access.githubRepositoryReadCredential('person-1', 'v2/github.com/owner/project', {
    deadline: Date.now() + 25_000,
  }), failure('githubUnavailable', 502))
  assert.equal(fetchMock.mock.callCount(), 100)
  assert.equal(paths().some(path => path.startsWith('/repos/')), false)
})

test('one fresh token starts identity and the first installation page together, then gates repositories on both', { timeout: 2_000 }, async () => {
  const userStarted = deferred<void>(), identity = deferred<Response>(), firstPage = deferred<Response>()
  const previous = answer
  answer = url => {
    if (url.pathname === '/user') { userStarted.resolve(); return identity.promise }
    if (url.pathname === '/user/installations') return firstPage.promise
    return previous(url)
  }
  let completed = false
  const pending = access.listRepositoriesForUser('person-1').finally(() => { completed = true })
  try {
    await userStarted.promise
    assert.deepEqual(paths(), ['/user', '/user/installations'])
    assert.equal(connectionToken.mock.callCount(), 1)
    assert.equal(getAccessToken.mock.callCount(), 1)
    firstPage.resolve(json({ installations: [installation] }))
    await nextTurn()
    assert.equal(completed, false)
    assert.equal(paths().some(path => path.endsWith('/repositories')), false)
    identity.resolve(json({ id: 42 }))
    assert.deepEqual((await pending).repositories.map(repo => repo.fullName), ['Owner/Project'])
    assert.equal(fetchMock.mock.callCount(), 3)
  } finally {
    identity.resolve(json({ id: 42 }))
    firstPage.resolve(json({ installations: [installation] }))
    await pending.catch(() => {})
  }
})

test('an identity rejection waits for the already-started installation read and keeps identity error priority', { timeout: 2_000 }, async () => {
  const userStarted = deferred<void>(), firstPage = deferred<Response>()
  answer = url => {
    if (url.pathname === '/user') { userStarted.resolve(); return new Response('private identity body', { status: 401 }) }
    if (url.pathname === '/user/installations') return firstPage.promise
    throw new Error('Repository read before identity approval')
  }
  let completed = false
  const pending = access.listRepositoriesForUser('person-1')
  const checked = assert.rejects(pending, failure('githubReconnectRequired', 401)).finally(() => { completed = true })
  try {
    await userStarted.promise
    await nextTurn()
    assert.deepEqual(paths(), ['/user', '/user/installations'])
    assert.equal(completed, false)
    firstPage.resolve(new Response('private installation body', { status: 503 }))
    await checked
    assert.equal(fetchMock.mock.callCount(), 2)
    assert.equal(connectionToken.mock.callCount(), 1)
  } finally {
    firstPage.resolve(json({ installations: [] }))
    await checked
  }
})

for (const scenario of [
  { name: 'identity mismatch wins over installation refusal', identity: () => json({ id: 43 }), installations: () => new Response('private body', { status: 403 }), code: 'githubReconnectRequired', status: 401 },
  { name: 'malformed identity wins over revoked installation', identity: () => json({ id: [] }), installations: () => new Response('private body', { status: 401 }), code: 'githubUnavailable', status: 502 },
  { name: 'revoked identity wins over malformed installation', identity: () => new Response('private body', { status: 401 }), installations: () => json({ installations: null }), code: 'githubReconnectRequired', status: 401 },
  { name: 'valid identity preserves installation refusal', identity: () => json({ id: 42 }), installations: () => new Response('private body', { status: 403 }), code: 'githubRepositoryForbidden', status: 403 },
]) {
  test(scenario.name, async () => {
    connected = { token: 'private-test-token', githubAccountId: '42' }
    answer = url => url.pathname === '/user' ? scenario.identity() : scenario.installations()
    await assert.rejects(access.listRepositoriesForUser('person-1'), failure(scenario.code, scenario.status))
    assert.deepEqual(paths(), ['/user', '/user/installations'])
    assert.equal(connectionToken.mock.callCount(), 1)
    assert.equal(getAccessToken.mock.callCount(), 0)
  })
}

test('only the current session account is selected, and Better Auth receives its internal id', async () => {
  accounts.unshift({ id: 'other-account', userId: 'other-person', providerId: 'github', accountId: '50' })
  const result = await access.listAuthorizedRepositories('person-1', requestHeaders)
  assert.deepEqual(result, { githubAccountId: '42', installations: ['11'], repositories: [{ id: '91', installationId: '11', fullName: 'Owner/Project', htmlUrl: 'https://github.com/Owner/Project', private: true, description: null, homepage: null, pushedAt: null }] })
  assert.deepEqual(getAccessToken.mock.calls[0].arguments, [{ headers: requestHeaders, body: { accountId: 'internal-account' } }])
  assert.equal(JSON.stringify(result).includes('private-test-token'), false)
})

test('a Plugins → GitHub connection is used before any GitHub sign-in account, even one for another GitHub id', async () => {
  connected = { token: 'private-test-token', githubAccountId: '42' }
  accounts = [{ id: 'internal-account', userId: 'person-1', providerId: 'github', accountId: '77' }]
  const result = await access.listAuthorizedRepositories('person-1', requestHeaders)
  assert.equal(result.githubAccountId, '42')
  assert.equal(getAccessToken.mock.callCount(), 0)
})

test('a user id with no request reads that user\'s own legacy GitHub account server-side', async () => {
  findAccounts.mock.resetCalls()
  accounts = [{ id: 'other-account', userId: 'other-person', providerId: 'github', accountId: '50' }, { id: 'internal-account', userId: 'person-1', providerId: 'github', accountId: '42' }]
  answer = url => {
    if (url.pathname === '/user') return json({ id: 42, login: 'octo' })
    if (url.pathname === '/user/installations') return json({ installations: [{ ...installation, account: { login: 'octo' } }] })
    if (url.pathname === '/user/installations/11/repositories') return json({ repositories: [repository] })
    throw new Error(`Unexpected path ${url.pathname}`)
  }
  const result = await access.listRepositoriesForUser('person-1')
  assert.deepEqual(result, { githubAccountId: '42', login: 'octo', installationAccounts: ['octo'], installations: ['11'], repositories: [{ id: '91', installationId: '11', fullName: 'Owner/Project', htmlUrl: 'https://github.com/Owner/Project', private: true, description: null, homepage: null, pushedAt: null }] })
  assert.deepEqual(findAccounts.mock.calls.map(call => call.arguments), [['person-1']])
  assert.deepEqual(getAccessToken.mock.calls[0].arguments, [{ body: { accountId: 'internal-account', userId: 'person-1' } }])
  assert.equal(JSON.stringify(result).includes('private-test-token'), false)
})

test('a user id with no request uses that user\'s connection first, and has no fallback to another user\'s account', async () => {
  findAccounts.mock.resetCalls()
  connected = { token: 'private-test-token', githubAccountId: '42' }
  assert.deepEqual((await access.listRepositoriesForUser('person-1')).repositories.map(repo => repo.fullName), ['Owner/Project'])
  assert.equal(findAccounts.mock.callCount(), 0)
  connected = null
  accounts = [{ id: 'other-account', userId: 'other-person', providerId: 'github', accountId: '42' }]
  await assert.rejects(access.listRepositoriesForUser('person-1'), failure('githubNotConnected', 409))
  assert.equal(getAccessToken.mock.callCount(), 0)
})

test('the integration status names the connected GitHub login', async () => {
  connected = { token: 'private-test-token', githubAccountId: '42' }
  connectionLogin = 'octo'
  const body = await (await GET({ headers: requestHeaders } as Request)).json()
  assert.equal(body.login, 'octo')
  assert.equal(body.connected, true)
})

test('all installation and repository pages are read; other apps, suspended installs and empty repos are excluded', async () => {
  answer = url => {
    const page = url.searchParams.get('page')
    if (url.pathname === '/user') return json({ id: 42 })
    if (url.pathname === '/user/installations') return page === '1'
      ? json({ installations: [{ ...installation, app_id: 99 }, { ...installation, id: 12, suspended_at: '2026-10-27T10:00:00Z' }, installation] }, true)
      : json({ installations: [{ ...installation, id: 13 }] })
    if (url.pathname === '/user/installations/11/repositories') return page === '1' ? json({ repositories: [repository, null] }, true) : json({ repositories: [{ ...repository, id: 92, full_name: 'Owner/Second' }] })
    if (url.pathname === '/user/installations/13/repositories') return json({ repositories: [] })
    throw new Error('Unexpected repository scope')
  }
  const result = await access.listAuthorizedRepositories('person-1', requestHeaders)
  assert.deepEqual(result.installations, ['11', '13'])
  assert.deepEqual(result.repositories.map(repo => repo.id), ['91', '92'])
  assert.equal(fetchMock.mock.callCount(), 6)
  assert.deepEqual(fetchMock.mock.calls.map(call => { const url = new URL(String(call.arguments[0])); return url.pathname + url.search }), [
    '/user', '/user/installations?per_page=100&page=1',
    '/user/installations/11/repositories?per_page=100&page=1', '/user/installations/11/repositories?per_page=100&page=2',
    '/user/installations?per_page=100&page=2', '/user/installations/13/repositories?per_page=100&page=1',
  ])
  assert.equal(paths().some(path => path.includes('/12/')), false)
})

test('session, account and configuration failures do not call GitHub', async () => {
  user = null
  assert.equal((await GET({ headers: requestHeaders } as Request)).status, 401)
  user = 'person-1'; accounts = []
  await assert.rejects(access.listAuthorizedRepositories('person-1', requestHeaders), failure('githubNotConnected', 409))
  delete process.env.GITHUB_APP_ID
  await assert.rejects(access.listAuthorizedRepositories('person-1', requestHeaders), failure('githubNotConfigured', 503))
  assert.equal(fetchMock.mock.callCount(), 0)
})

test('missing or revoked token and token/account identity mismatch require reconnection', async () => {
  getAccessToken.mock.mockImplementation(async () => { throw new Error('private provider response') })
  await assert.rejects(access.listAuthorizedRepositories('person-1', requestHeaders), failure('githubReconnectRequired', 401))
  getAccessToken.mock.mockImplementation(async () => ({ accessToken: 'private-test-token' }))
  answer = () => new Response('private upstream body', { status: 401 })
  await assert.rejects(access.listAuthorizedRepositories('person-1', requestHeaders), failure('githubReconnectRequired', 401))
  answer = () => json({ id: 43 })
  await assert.rejects(access.listAuthorizedRepositories('person-1', requestHeaders), failure('githubReconnectRequired', 401))
  assert.deepEqual(paths(), ['/user', '/user/installations', '/user', '/user/installations'])
})

test('permissions and upstream faults fail clearly without exposing provider bodies', async () => {
  for (const [status, code, expected] of [[403, 'githubRepositoryForbidden', 403], [404, 'githubRepositoryForbidden', 403], [500, 'githubUnavailable', 502]] as const) {
    answer = () => new Response('private provider error with credentials', { status })
    await assert.rejects(access.listAuthorizedRepositories('person-1', requestHeaders), failure(code, expected))
  }
  answer = () => new Response('rate limit', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
  await assert.rejects(access.listAuthorizedRepositories('person-1', requestHeaders), failure('githubUnavailable', 502))
  answer = () => json({ installations: 'malformed' })
  await assert.rejects(access.listAuthorizedRepositories('person-1', requestHeaders), failure('githubUnavailable', 502))
})

test('PR state comes from the authorized repository and returns canonical data', async () => {
  for (const [state, merged, expected] of [['open', false, 'open'], ['closed', false, 'closed'], ['closed', true, 'merged']] as const) {
    const previous = answer
    answer = url => url.pathname.startsWith('/repos/') ? json({ ...pullRequest, state, merged, merged_at: state === 'closed' && merged ? '2026-10-27T11:00:00Z' : null }) : previous(url)
    const result = await access.readAuthorizedPullRequest(requestHeaders, 'https://github.com/owner/project/pull/7/')
    assert.deepEqual(result, { userId: 'person-1', githubAccountId: '42', repoId: '91', installationId: '11', number: 7, url: 'https://github.com/Owner/Project/pull/7', state: expected, updatedAt: '2026-10-27T12:00:00Z', title: 'Add issue activity', createdAt: '2026-10-26T09:30:00Z', mergedAt: state === 'closed' && merged ? '2026-10-27T11:00:00Z' : null })
  }
})

test('missing or malformed event clocks stay unavailable instead of falling back to updated_at', async () => {
  const previous = answer
  answer = url => url.pathname.startsWith('/repos/') ? json({ ...pullRequest, created_at: 'not-a-date', merged_at: 'bad' }) : previous(url)
  const result = await access.readAuthorizedPullRequest(requestHeaders, 'https://github.com/Owner/Project/pull/7')
  assert.equal(result.updatedAt, '2026-10-27T12:00:00Z')
  assert.equal(result.createdAt, null)
  assert.equal(result.mergedAt, null)
})

test('PR URLs cannot redirect credentials or select another host', async () => {
  for (const url of ['http://github.com/Owner/Project/pull/7', 'https://github.com.evil.test/Owner/Project/pull/7', 'https://evil.test/Owner/Project/pull/7', 'https://github.com@evil.test/Owner/Project/pull/7', 'https://github.com/Owner/Project/pull/7?url=https://evil.test', 'https://github.com/Owner/Project/pull/7#x', 'https://github.com/Owner/Project/pull/9007199254740992', 'https://github.com/Owner/Project/pull/0']) {
    await assert.rejects(access.readAuthorizedPullRequest(requestHeaders, url), failure('githubPullRequestInvalid', 400))
  }
  assert.equal(fetchMock.mock.callCount(), 0)
  assert.equal(getAccessToken.mock.callCount(), 0)
})

test('unknown repository and repository removed between requests cannot be read', async () => {
  await assert.rejects(access.readAuthorizedPullRequest(requestHeaders, 'https://github.com/Owner/Unselected/pull/7'), failure('githubRepositoryForbidden', 403))
  assert.equal(paths().some(path => path.startsWith('/repos/')), false)
  await access.readAuthorizedPullRequest(requestHeaders, 'https://github.com/Owner/Project/pull/7')
  const previous = answer
  answer = url => url.pathname.endsWith('/repositories') ? json({ repositories: [] }) : previous(url)
  fetchMock.mock.resetCalls()
  await assert.rejects(access.readAuthorizedPullRequest(requestHeaders, 'https://github.com/Owner/Project/pull/7'), failure('githubRepositoryForbidden', 403))
  assert.equal(paths().some(path => path.startsWith('/repos/')), false)
})

test('a mismatched repository or malformed PR response is never persisted as trusted status', async () => {
  const previous = answer
  answer = url => url.pathname.startsWith('/repos/') ? json({ ...pullRequest, base: { repo: { id: 92 } } }) : previous(url)
  await assert.rejects(access.readAuthorizedPullRequest(requestHeaders, 'https://github.com/Owner/Project/pull/7'), failure('githubUnavailable', 502))
})

test('issue readback uses the selected repository and rejects PR objects without returning private content', async () => {
  const previous=answer
  const issue={id:703,number:7,html_url:'https://github.com/Owner/Project/issues/7',state:'open',updated_at:'2026-10-31T04:00:00Z',body:'private provider body'}
  answer=url=>url.pathname==='/repos/Owner/Project/issues/7'?json(issue):previous(url)
  assert.deepEqual(await access.readAuthorizedIssue(requestHeaders,issue.html_url),{userId:'person-1',githubAccountId:'42',repoId:'91',installationId:'11',issueId:'703',number:7,url:issue.html_url,state:'open',updatedAt:issue.updated_at})
  answer=url=>url.pathname==='/repos/Owner/Project/issues/7'?json({...issue,pull_request:{url:'https://api.github.com/repos/Owner/Project/pulls/7'}}):previous(url)
  await assert.rejects(access.readAuthorizedIssue(requestHeaders,issue.html_url),failure('githubUnavailable',502))
})

test('issue URLs cannot choose another host, redirect credentials, or infer an issue from a PR',async()=>{
  for(const url of ['https://github.com/Owner/Project/pull/7','https://github.com.evil.test/Owner/Project/issues/7','http://github.com/Owner/Project/issues/7','https://github.com/Owner/Project/issues/7?x=1','https://github.com/Owner/Project/issues/7#x'])
    await assert.rejects(access.readAuthorizedIssue(requestHeaders,url),failure('githubIssueInvalid',400))
  assert.equal(fetchMock.mock.callCount(),0)
  await assert.rejects(access.readAuthorizedIssue(requestHeaders,'https://github.com/Owner/Unselected/issues/7'),failure('githubRepositoryForbidden',403))
  assert.equal(paths().some(path=>path.startsWith('/repos/')),false)
})

test('settings API exposes connection/install state and never credentials', async () => {
  const call = () => GET({ headers: requestHeaders } as Request)
  let response = await call()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const result = await response.json()
  assert.equal(result.installed, true)
  assert.equal(result.viewerId, 'person-1')
  assert.equal(result.githubAccountId, '42')
  assert.equal('userId' in result, false)
  assert.equal(JSON.stringify(result).includes('private-test-token'), false)
  answer = url => url.pathname === '/user' ? json({ id: 42 }) : json({ installations: [] })
  assert.deepEqual(await (await call()).json(), { viewerId: 'person-1', configured: true, connected: true, githubAccountId: '42', login: null, installed: false, repositories: [] })
  accounts = []
  assert.deepEqual(await (await call()).json(), { viewerId: 'person-1', configured: true, connected: false, installed: false, repositories: [] })
  // Link GitHub is offered only when the connect route can start GitHub's authorization.
  connectConfigured = false
  assert.deepEqual(await (await call()).json(), { viewerId: 'person-1', configured: false, connected: false, installed: false, repositories: [] })
  connectConfigured = true
  delete process.env.GITHUB_APP_ID
  assert.deepEqual(await (await call()).json(), { viewerId: 'person-1', configured: false, connected: false, installed: false, repositories: [] })
})

test('settings API refuses repository data resolved for a different session viewer', async () => {
  sessionUsers = ['person-1', 'person-2']
  accounts = [{ id: 'internal-account', userId: 'person-2', providerId: 'github', accountId: '42' }]
  const response = await GET({ headers: requestHeaders } as Request)
  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { viewerId: 'person-1', error: 'authRequired' })
  assert.deepEqual(sessionUsers, ['person-2'], 'the verified viewer is reused for request-bound OAuth')
  assert.equal(getAccessToken.mock.callCount(), 0)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
})

test('settings API returns sanitized auth/provider failures with no-store', async () => {
  answer = () => new Response('private token error', { status: 401 })
  let response = await GET({ headers: requestHeaders } as Request)
  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { viewerId: 'person-1', error: 'githubReconnectRequired' })
  user = null
  response = await GET({ headers: requestHeaders } as Request)
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await response.json(), { error: 'authRequired' })
})

test('settings errors carry the cookie viewer so another displayed account cannot offer reconnection', async () => {
  user = 'person-2'
  accounts = [{ id: 'second-account', userId: user, providerId: 'github', accountId: '42' }]
  answer = () => new Response('private revoked token response', { status: 401 })
  const response = await GET({ headers: requestHeaders } as Request)
  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { viewerId: 'person-2', error: 'githubReconnectRequired' })
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
})

test('repository tree resolves the admitted numeric repository and checks its immutable tree before returning visible paths', async () => {
  const previous = answer, commitSha = '1'.repeat(40), treeSha = '2'.repeat(40)
  let truncated = false
  answer = url => {
    if (url.pathname === `/repositories/${repository.id}/commits/feature%2Fqa`) return json({ sha: commitSha, commit: { tree: { sha: treeSha } } })
    if (url.pathname === `/repositories/${repository.id}/git/trees/${treeSha}`) {
      assert.equal(url.searchParams.get('recursive'), '1')
      return json({ sha: treeSha, truncated, tree: [
        { path: 'src', mode: '040000', type: 'tree', sha: '3'.repeat(40) },
        { path: '.env', mode: '100644', type: 'blob', sha: '4'.repeat(40), size: 0 },
      ] })
    }
    return previous(url)
  }
  const read = () => access.readRepositoryTree('person-1', 'owner/project', 'feature/qa', { deadline: Date.now() + 25_000 })
  assert.deepEqual(await read(), { repository: repository.full_name, commitSha, treeSha,
    entries: [{ path: 'src', mode: '040000', type: 'tree', sha: '3'.repeat(40) }] })
  truncated = true
  await assert.rejects(read, /workspace_snapshot_unavailable/)
})

test('admitted repository returns matching recent PR openers, independent of reviewers and repeated names', async () => {
  const previous = answer
  answer = url => {
    if (url.pathname === '/repositories/91/pulls') {
      assert.equal(url.searchParams.get('state'), 'all')
      assert.equal(url.searchParams.get('per_page'), '50')
      return Response.json([{ user: { login: 'Ada' } }, { user: { login: 'Ada' } },
        { user: { login: 'Grace' }, requested_reviewers: [{ login: 'Ada-Reviewer' }] }])
    }
    return previous(url)
  }
  assert.deepEqual(await access.recentRepositoryPullAuthors('person-1', 'v2/github.com/owner/project', 'ad', { deadline: Date.now() + 25_000 }), ['Ada'])
})

test('workspace merge totals count both periods and withhold a partial or inaccessible denominator', async () => {
  connected = { token: expectedToken, githubAccountId: '42' }
  const previous = answer
  const queries: string[] = []
  answer = url => {
    if (url.pathname !== '/search/issues') return previous(url)
    const q = url.searchParams.get('q')!
    queries.push(q)
    return json({ total_count: q.endsWith('11-07') ? 5 : 8, incomplete_results: false })
  }
  const read = (...keys: string[]) => access.countWorkspaceMergedPulls('person-1', keys,
    new Date('2026-11-08Z'), new Date('2026-11-15Z'), new Date('2026-11-01Z'))
  const key = 'v2/github.com/owner/project'
  assert.deepEqual(await read(key, key), { current: 8, previous: 5 })
  assert.deepEqual(queries.sort(), ['repo:Owner/Project is:pr is:merged merged:2026-11-01..2026-11-07', 'repo:Owner/Project is:pr is:merged merged:2026-11-08..2026-11-14'])
  connected = null // The older GitHub sign-in account must also be able to count merges.
  assert.deepEqual(await read(key), { current: 8, previous: 5 })
  assert.deepEqual(await read(key, 'v2/github.com/other/private'), { current: null, previous: null })
  answer = url => url.pathname === '/search/issues' ? json({ total_count: 0, incomplete_results: true }) : previous(url)
  assert.deepEqual(await read(key), { current: null, previous: null })
})

test('unknown webhook mergeability uses the same authorized repository, installation, PR and commit', async () => {
  connected = { token: expectedToken, githubAccountId: '42' }
  const head = '1'.repeat(40)
  const original = answer
  answer = url => url.pathname === '/repositories/91/pulls/7' ? json({ number: 7, state: 'open', head: { sha: head }, mergeable: false }) : original(url)
  const check = (installation: number, sha = head) => access.authorizedPullWake('person-1', 'owner/project', 91, installation, { number: 7, head: sha })
  assert.equal(await check(11), true)
  assert.equal(await check(12), false)
  assert.equal(await access.authorizedPullWake('person-1', 'owner/project', 91, 12), false)
  assert.equal(await check(11, '2'.repeat(40)), false)
  answer = url => url.pathname === '/repositories/91/pulls/7' ? json({ number: 7, state: 'open', head: { sha: head }, mergeable: null }) : original(url)
  assert.equal(await check(11), null)
  assert.equal(await check(11, '2'.repeat(40)), false, 'a different head cannot schedule a recheck')
})
