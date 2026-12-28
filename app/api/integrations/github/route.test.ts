import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
import { GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE } from '@/lib/github/personal-connection-contract'

let owner: string | null = 'owner'
let resultOwner = 'owner'
let cloud = true
let failure: Error | null = null
let authorizations = 0
let persistedAccountId: string | null = '42'
const disconnects: Array<{ viewerId: string; githubAccountId?: string }> = []
const token = 'synthetic-provider-token-canary'
const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports })
const auth = { api: { getSession: async () => owner ? { user: { id: owner }, session: { id: 'owner-session' } } : null } }
class GitHubAccessError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code) }
}
class CloudServiceError extends Error {
  constructor(readonly code: string) { super(code) }
}
stub('../../../../lib/api-auth.ts', { getApiSession: auth.api.getSession })
stub('../../../../lib/auth.ts', { auth })
stub('../../../../lib/fresh-session.ts', { withFreshSession: (fn: () => unknown) => fn() })
stub('../../../../lib/github/cloud.ts', { useCloudGitHub: async () => cloud })
stub('../../../../lib/cloud-services/errors.ts', { CloudServiceError, cloudErrorStatus: () => 403 })
stub('../../../../lib/github/connection.ts', {
  githubConnection: async () => persistedAccountId && ({ githubAccountId: persistedAccountId, githubLogin: 'test-owner', accessToken: token }),
  githubConnectConfigured: async () => true,
  disconnectGitHub: async (viewerId: string, githubAccountId?: string) => {
    disconnects.push({ viewerId, githubAccountId })
    return Boolean(persistedAccountId && (githubAccountId === undefined || githubAccountId === persistedAccountId))
  },
})
stub('../../../../lib/github/user-access.ts', { GitHubAccessError, listAuthorizedRepositories: async (viewerId: string, headers: Headers) => {
  assert.equal(viewerId, owner)
  assert.equal(headers.has('cookie'), !headers.has('authorization'))
  authorizations++
  if (resultOwner !== viewerId) throw new GitHubAccessError('authRequired', 401)
  if (failure) throw failure
  return { githubAccountId: '42', token, installations: ['100'], repositories: [{ fullName: 'test/repository' }] }
} })
let route: typeof import('./route')
let connectionRoute: typeof import('./connection/route')
before(async () => { [route, connectionRoute] = await Promise.all([import('./route'), import('./connection/route')]) })
beforeEach(() => {
  owner = 'owner'; resultOwner = 'owner'; cloud = true; failure = null; authorizations = 0
  persistedAccountId = '42'; disconnects.length = 0
})
const request = (personalConnectionView = true) => new Request('https://mikka.example/api/integrations/github', {
  headers: { cookie: 'session=synthetic', ...(personalConnectionView ? { accept: GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE } : {}) },
})

test('verified cloud identity is readable by its owner without exposing credentials or making another authorization call', async () => {
  for (const isCloud of [true, false]) {
    cloud = isCloud
    const response = await route.GET(request()), body = await response.json()
    assert.equal(response.status, 200)
    assert.equal(body.viewerId, 'owner'); assert.equal(body.githubAccountId, '42')
    assert.equal(body.personalConnectionAccountId, cloud ? null : '42')
    assert.equal(body.login, cloud ? null : 'test-owner'); assert.equal(body.source, cloud ? 'cloud' : undefined)
    assert.equal(body.connected, true); assert.equal(body.installed, true)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(response.headers.get('content-type'), GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE)
    assert.equal(JSON.stringify(body).includes(token), false)
  }
  assert.equal(authorizations, 2, 'one existing authorized discovery per normal request')
  assert.deepEqual(disconnects, [])
})

test('desktop OAuth discovery receives only the signed bearer headers and refuses PAT substitution', async () => {
  const read = (authorization: string) => route.GET(new Request('https://mikka.example/api/integrations/github', {
    headers: { authorization, cookie: 'session=another-account', accept: GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE },
  }))
  assert.equal((await read('Bearer ' + 'a'.repeat(48))).status, 200)
  const rejected = await read('Bearer mkp_' + 'a'.repeat(43))
  assert.equal(rejected.status, 403)
  assert.equal(rejected.headers.get('content-type'), GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE)
  assert.deepEqual(await rejected.json(), { error: 'sessionRequired' })
  assert.equal(authorizations, 1)
})

test('the legacy read keeps the original representation', async () => {
  cloud = false
  const response = await route.GET(request(false))
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.deepEqual(await response.json(), { viewerId: 'owner', configured: true, connected: true, githubAccountId: '42',
    login: 'test-owner', installed: true, repositories: [{ fullName: 'test/repository' }] })
})

test('an account supplied by legacy sign-in or a changed personal row has no confirmed deletion target', async () => {
  cloud = false
  for (const [account, expectedTarget] of [[null, null], ['43', undefined]] as const) {
    persistedAccountId = account
    const body = await (await route.GET(request())).json()
    assert.equal(body.connected, true)
    assert.equal(body.personalConnectionAccountId, expectedTarget)
  }
  assert.deepEqual(disconnects, [])
})

test('anonymous and mismatched viewer identities cannot read a linked GitHub account', async () => {
  owner = null
  assert.deepEqual(await (await route.GET(request())).json(), { error: 'authRequired' })
  assert.equal(authorizations, 0)
  owner = 'owner'; resultOwner = 'peer'
  const response = await route.GET(request())
  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { viewerId: 'owner', error: 'authRequired' })
})

test('a failed or disconnected provider cannot leave a verified account in the response', async () => {
  for (const error of [new GitHubAccessError('githubNotConnected', 409), new Error(token), new CloudServiceError('cloud_access_denied')]) {
    failure = error
    const body = await (await route.GET(request())).json()
    assert.equal(body.githubAccountId, undefined)
    assert.equal(JSON.stringify(body).includes(token), false)
  }
})

test('an unavailable provider only verifies removal when the viewer has no personal row', async () => {
  for (const error of [new GitHubAccessError('githubNotConfigured', 503), new GitHubAccessError('githubNotConnected', 409)]) {
    failure = error
    persistedAccountId = '42'
    const unknown = await (await route.GET(request())).json()
    assert.equal(unknown.connected, false)
    assert.equal(unknown.personalConnectionAccountId, undefined)
    persistedAccountId = null
    const absent = await (await route.GET(request())).json()
    assert.equal(absent.personalConnectionAccountId, null)
  }
  assert.deepEqual(disconnects, [])
})

const disconnectRequest = (body?: unknown, path = '/connection', origin = 'https://mikka.example', authorization?: string) => new Request(
  `https://mikka.example/api/integrations/github${path}`, {
    method: 'DELETE',
    headers: { cookie: 'session=synthetic', origin, 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  },
)

test('bound disconnect refuses missing targets, other viewers, PAT credentials and cloud connections before deleting', async () => {
  cloud = false
  const target = { viewerId: 'owner', githubAccountId: '42' }
  assert.equal((await connectionRoute.DELETE(disconnectRequest())).status, 400)
  assert.equal((await connectionRoute.DELETE(disconnectRequest({ ...target, githubAccountId: '' }))).status, 400)
  assert.equal((await connectionRoute.DELETE(disconnectRequest({ ...target, viewerId: 'peer' }))).status, 409)
  assert.equal((await connectionRoute.DELETE(disconnectRequest(target, '/connection', 'https://other.example'))).status, 403)
  assert.equal((await connectionRoute.DELETE(disconnectRequest(target, '/connection', 'https://mikka.example', 'Bearer mkp_fixture'))).status, 403)
  cloud = true
  assert.equal((await connectionRoute.DELETE(disconnectRequest(target))).status, 403)
  assert.deepEqual(disconnects, [])
})

test('bound disconnect sends only the session viewer and confirmed account to the writer and preserves the legacy request', async () => {
  cloud = false
  const target = { viewerId: 'owner', githubAccountId: '42' }
  persistedAccountId = '43'
  const changed = await connectionRoute.DELETE(disconnectRequest(target))
  assert.equal(changed.status, 409)
  assert.deepEqual(await changed.json(), { viewerId: 'owner', error: 'githubDisconnectTargetChanged' })
  persistedAccountId = '42'
  const disconnected = await connectionRoute.DELETE(disconnectRequest(target))
  assert.equal(disconnected.status, 200)
  assert.deepEqual(await disconnected.json(), target)
  assert.deepEqual(await (await route.DELETE(disconnectRequest(undefined, ''))).json(), { viewerId: 'owner' })
  assert.deepEqual(disconnects, [target, target, { viewerId: 'owner', githubAccountId: undefined }])
})
