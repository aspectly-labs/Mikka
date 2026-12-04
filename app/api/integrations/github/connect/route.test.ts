import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
import { withBasePath } from '@/lib/base-path'

const origin = 'https://fixture.example'
const starter = 'fixture.viewer'
const team = '12345678-1234-4123-8123-123456789abc'
const callbackPath = withBasePath('/api/auth/callback/github')
const connectPath = withBasePath('/api/integrations/github/connect')
const defaultReturn = withBasePath('/?section=plugins&app=github')
const settings = (section: 'integrations' | 'connections') => `/settings?section=${section}&workspace=${team}&app=github`
const settingsCookie = 'mikka-github-settings-return'
let viewer: string | null
let configured: boolean
let exchanges: number
const linked: string[] = []

const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports })
stub('../../../../../lib/auth.ts', { auth: { api: { getSession: async () => viewer ? { user: { id: viewer } } : null }, $context: {} } })
stub('../../../../../lib/auth-config.ts', { resolveAppOrigin: () => origin })
stub('../../../../../lib/request-log.ts', { withRequestLog: (_path: string, handler: unknown) => handler })
stub('../../../../../lib/primitives/define-route.ts', { defineRoute: (_spec: unknown, handler: (ctx: { request: Request }) => Response) => (request: Request) => handler({ request }) })
stub('../../../../../lib/github/app-config.ts', { readGitHubAppConfig: async () => configured ? { clientId: 'synthetic-client', clientSecret: 'synthetic-config' } : {} })
stub('../../../../../lib/github/oauth-token.ts', { exchangeGitHubOAuthToken: async () => { exchanges++; return { access_token: 'synthetic-provider-result' } } })
stub('../../../../../lib/db/index.ts', {
  db: { insert: () => ({ values: ({ userId }: { userId: string }) => ({ onConflictDoUpdate: async () => { linked.push(userId) } }) }) },
  pool: { query: () => { throw new Error('Unexpected integration database query') } },
})
mock.module('better-auth/oauth2', { namedExports: { setTokenUtil: async () => 'synthetic-sealed-result', decryptOAuthToken: async () => { throw new Error('Unexpected token decryption') } } })
const provider = mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
  assert.equal(String(input), 'https://api.github.com/user')
  return Response.json({ id: 12, login: 'fixture-github' })
})

let route: typeof import('./route')
let callback: typeof import('../../../../../lib/github/connect-callback')
before(async () => {
  route = await import('./route')
  callback = await import('../../../../../lib/github/connect-callback')
})
beforeEach(() => { viewer = starter; configured = true; exchanges = 0; linked.length = 0; provider.mock.resetCalls() })

const location = (response: Response) => new URL(response.headers.get('location')!)
const dest = (response: Response) => {
  const url = location(response)
  assert.equal(url.origin, origin)
  return url.pathname + url.search
}
const hasCookie = (response: Response, name: string) => response.headers.getSetCookie().some(cookie => cookie.startsWith(name + '='))
const start = async (returnTo?: string) => {
  const url = new URL(connectPath, origin)
  if (returnTo !== undefined) url.searchParams.set('returnTo', returnTo)
  return route.GET(new Request(url))
}
const finish = async (reply: 'code' | 'cancel', authorization: Response, settingsAuthorization: Response | null = authorization) => {
  const url = new URL(callbackPath, origin)
  const state = location(authorization).searchParams.get('state')
  assert.ok(state)
  url.searchParams.set('state', state)
  if (reply === 'code') url.searchParams.set('code', 'synthetic-code')
  else url.searchParams.set('error', 'access_denied')
  const cookies = [
    ...authorization.headers.getSetCookie().filter(cookie => cookie.startsWith('mikka-github-connect=')),
    ...(settingsAuthorization?.headers.getSetCookie().filter(cookie => cookie.startsWith(settingsCookie + '=')) ?? []),
  ].map(value => value.split(';')[0]).join('; ')
  const response = await callback.handleGitHubConnectCallback(new Request(url, { headers: { cookie: cookies } }))
  assert.ok(response)
  return response
}

test('browser connect returns successful and cancelled authorizations to their originating Settings section and workspace', async () => {
  const success = await start(settings('integrations'))
  const metadata = success.headers.getSetCookie().find(value => value.startsWith(settingsCookie + '='))
  assert.ok(metadata?.includes(`Path=${callbackPath}`) && metadata?.includes('Max-Age=600') &&
    metadata?.includes('HttpOnly') && metadata?.includes('SameSite=Lax') && metadata?.includes('Secure'))
  assert.equal(success.headers.get('cache-control'), 'no-store')
  assert.equal(success.headers.get('referrer-policy'), 'no-referrer')
  const completed = await finish('code', success)
  assert.equal(dest(completed), withBasePath(settings('integrations')))
  for (const name of ['mikka-github-connect', settingsCookie]) {
    const expired = completed.headers.getSetCookie().find(cookie => cookie.startsWith(name + '='))
    assert.ok(expired?.includes('Max-Age=0') && expired?.includes(`Path=${callbackPath}`))
  }
  const cancelled = await finish('cancel', await start(settings('connections')))
  assert.equal(dest(cancelled), withBasePath(settings('connections') + '&github=link-failed&reason=cancelled'))
  assert.deepEqual(linked, [starter])
  assert.equal(exchanges, 1)
  assert.equal(provider.mock.callCount(), 1)
})

test('existing browser callbacks fall back when Settings context is missing, stale or belongs to a different session', async () => {
  const first = await start(settings('integrations'))
  const second = await start(settings('connections'))
  assert.equal(hasCookie(await start(), settingsCookie), false)
  for (const returnCookie of [null, first]) {
    const completed = await finish('cancel', second, returnCookie)
    assert.equal(dest(completed), defaultReturn + '&github=link-failed&reason=cancelled')
  }
  viewer = 'another.viewer'
  assert.equal(dest(await finish('code', first)), defaultReturn + '&github=link-failed&reason=account')
  assert.equal(dest(await finish('cancel', first)), defaultReturn + '&github=link-failed&reason=cancelled')
  assert.equal(exchanges, 0)
  assert.deepEqual(linked, [])
  assert.equal(provider.mock.callCount(), 0)
})

test('pre-authorize failures and sign-in preserve only the existing GitHub Settings destinations', async () => {
  configured = false
  const accepted = settings('integrations')
  assert.equal(dest(await start(accepted)), withBasePath(accepted + '&github=link-failed'))
  const personal = '/settings?section=connections&app=github'
  assert.equal(dest(await start(personal)), withBasePath(personal + '&github=link-failed'))
  for (const rejected of [
    '/settings?section=account&app=github',
    '/settings?section=connections&app=linear',
    '/settings?section=connections&app=github&workspace=not-a-workspace',
    `${accepted}&workspace=${team}`,
    accepted + '#details',
    new URL(accepted, 'https://elsewhere.example').href,
  ]) {
    assert.equal(dest(await start(rejected)), defaultReturn + '&github=link-failed')
  }
  viewer = null
  const signedOut = location(await start(accepted))
  assert.equal(signedOut.pathname, withBasePath('/sign-in'))
  assert.equal(signedOut.searchParams.get('next'), accepted)
  const oldDesktop = new URL(connectPath, origin)
  oldDesktop.searchParams.set('returnTo', accepted)
  const intent = 'ghi_' + 'd'.repeat(43)
  oldDesktop.searchParams.set('intent', intent)
  const signIn = location(await route.GET(new Request(oldDesktop)))
  assert.equal(signIn.searchParams.get('next'), '/?section=plugins&app=github&intent=' + intent)
})
