import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
import { withBasePath } from '@/lib/base-path'
import { SLACK_SETTINGS_RETURN_COOKIE } from '@/lib/slack/browser-return'

const origin = 'https://fixture.example'
const installer = 'fixture.slack-installer'
const workspace = 'f6a2f5d8-1c08-4f20-9ba5-ffb596f2443c'
const startPath = '/api/integrations/slack/connect'
const callbackPath = withBasePath('/api/integrations/slack/callback')
const legacyPath = withBasePath('/?section=plugins&app=slack&installation=failed')
const stateCookie = 'mikka-slack-install'
const handoff = 'h'.repeat(43)
const oauth = 'o'.repeat(43)
let viewer: string | null
let workspaceAccess: boolean
let providerRejectsCode: boolean
let jar: Map<string, string>
let states: Map<string, 'handoff' | 'oauth'>
let exchanges: number
let accepted: string[]

const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports })
stub('../../../../../lib/auth.ts', { auth: { api: { getSession: async () => viewer ? { user: { id: viewer } } : null } } })
stub('../../../../../lib/db/index.ts', { pool: {} })
stub('../../../../../lib/request-log.ts', { withRequestLog: (_path: string, handler: unknown) => handler })
stub('../../../../../lib/primitives/define-route.ts', {
  defineRoute: (_spec: unknown, handler: (ctx: { request: Request }) => Response) =>
    (request: Request) => handler({ request }),
})
stub('../../../../../lib/server-runtime/headers.ts', {
  cookies: async () => ({ get: (name: string) => ({ value: jar.get(name) }) }),
})
stub('../../../../../lib/task-workspace.ts', {
  withTaskWorkspace: async (user: { id: string }, scope: string, fn: () => Promise<unknown>) => {
    assert.equal(user.id, installer)
    assert.equal(scope, workspace)
    if (!workspaceAccess) throw new Error('Permission withdrawn')
    return fn()
  },
})
stub('../../../../../lib/slack/installation-store.ts', {
  consumeInstall: async (_pool: unknown, account: string, token: string, purpose: 'handoff' | 'oauth') => {
    if (account !== installer || states.get(token) !== purpose) return null
    states.delete(token)
    return workspace
  },
  startInstall: async (_pool: unknown, account: string, scope: string, purpose: 'oauth') => {
    assert.equal(account, installer)
    assert.equal(scope, workspace)
    states.set(oauth, purpose)
    return oauth
  },
  acceptInstall: async (_pool: unknown, account: string, scope: string) => {
    accepted.push(account + ':' + scope)
  },
})
stub('../../../../../lib/slack/install-provider.ts', {
  SLACK_STATE_COOKIE: stateCookie,
  SLACK_CALLBACK_PATH: callbackPath,
  SLACK_INSTALL_RETURN_PATH: legacyPath,
  installPlatform: () => ({ redirect: origin + callbackPath }),
  authorizeSlack: (_platform: unknown, state: string) => 'https://slack.com/oauth/v2/authorize?state=' + state,
  redeemSlackCode: async (_platform: unknown, code: string) => {
    assert.equal(code, 'fixture-code')
    exchanges += 1
    if (providerRejectsCode) throw new Error('Fixture provider refused the code')
    return { fixture: true }
  },
})

let connect: typeof import('./route')
let callback: typeof import('../callback/route')
before(async () => {
  connect = await import('./route')
  callback = await import('../callback/route')
})
beforeEach(() => {
  viewer = installer
  workspaceAccess = true
  providerRejectsCode = false
  jar = new Map()
  states = new Map([[handoff, 'handoff']])
  exchanges = 0
  accepted = []
})

const location = (response: Response) => new URL(response.headers.get('location')!)
const dest = (response: Response) => {
  const url = location(response)
  assert.equal(url.origin, origin)
  return url.pathname + url.search
}
const settingsPath = (section: string, outcome: string) =>
  withBasePath(`/settings?section=${section}&workspace=${workspace}&app=slack&installation=${outcome}`)

async function start(settings?: string) {
  const url = new URL(withBasePath(startPath), origin)
  url.searchParams.set('intent', handoff)
  if (settings) url.searchParams.set('settings', settings)
  const response = await connect.GET(new Request(url))
  for (const cookie of response.headers.getSetCookie()) {
    const [name, value] = cookie.split(';')[0].split('=')
    jar.set(name, decodeURIComponent(value))
  }
  return response
}

async function finish(reply: 'connected' | 'cancelled' | 'failed') {
  const url = new URL(callbackPath, origin)
  url.searchParams.set('state', oauth)
  if (reply === 'connected') url.searchParams.set('code', 'fixture-code')
  else url.searchParams.set('error', reply === 'cancelled' ? 'access_denied' : 'temporarily_unavailable')
  return callback.GET(new Request(url))
}

test('returns a successful browser install to the original authorized workspace and Settings section', async () => {
  const authorization = await start('integrations')
  assert.equal(location(authorization).origin, 'https://slack.com')
  assert.equal(location(authorization).searchParams.get('state'), oauth)
  const metadata = authorization.headers.getSetCookie().find(cookie => cookie.startsWith(SLACK_SETTINGS_RETURN_COOKIE + '='))
  assert.ok(metadata?.includes('HttpOnly') && metadata.includes('SameSite=Lax') &&
    metadata.includes('Secure') && metadata.includes('Max-Age=600') && metadata.includes('Path=' + callbackPath))

  const response = await finish('connected')
  assert.equal(dest(response), settingsPath('integrations', 'connected'))
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  for (const name of [stateCookie, SLACK_SETTINGS_RETURN_COOKIE]) {
    const expired = response.headers.getSetCookie().find(cookie => cookie.startsWith(name + '='))
    assert.ok(expired?.includes('Max-Age=0') && expired.includes('Path=' + callbackPath))
  }
  assert.deepEqual(accepted, [installer + ':' + workspace])
  assert.equal(exchanges, 1)
  assert.equal(dest(await finish('connected')), legacyPath)
  assert.equal(exchanges, 1)
})

test('keeps cancelled and failed installs in scoped Settings without contacting Slack', async () => {
  for (const outcome of ['cancelled', 'failed'] as const) {
    states.set(handoff, 'handoff')
    await start('connections')
    assert.equal(dest(await finish(outcome)), settingsPath('connections', outcome))
  }
  assert.equal(exchanges, 0)
  assert.deepEqual(accepted, [])
})

test('returns a provider redemption failure to the original Settings panel without accepting an installation', async () => {
  providerRejectsCode = true
  await start('integrations')
  assert.equal(dest(await finish('connected')), settingsPath('integrations', 'failed'))
  assert.equal(exchanges, 1)
  assert.deepEqual(accepted, [])
})

test('legacy or stale return metadata keeps the existing Plugins destination', async () => {
  await start()
  assert.equal(jar.has(SLACK_SETTINGS_RETURN_COOKIE), false)
  assert.equal(dest(await finish('connected')), legacyPath.replace('failed', 'connected') + '&workspaceId=' + workspace)

  states.set(handoff, 'handoff')
  await start('integrations')
  jar.set(SLACK_SETTINGS_RETURN_COOKIE, 'different-state.connections')
  assert.equal(dest(await finish('cancelled')), legacyPath)
  assert.equal(exchanges, 1)
})

test('another viewer or withdrawn workspace access cannot use the contextual return', async () => {
  await start('integrations')
  viewer = 'another-viewer'
  assert.equal(dest(await finish('connected')), legacyPath)
  viewer = installer
  workspaceAccess = false
  assert.equal(dest(await finish('cancelled')), legacyPath)
  assert.equal(exchanges, 0)
  assert.deepEqual(accepted, [])
})

test('sign-in retains only the allowlisted optional Settings marker on the handoff', async () => {
  viewer = null
  const permitted = location(await start('connections'))
  assert.equal(permitted.pathname, withBasePath('/sign-in'))
  assert.equal(permitted.searchParams.get('next'), startPath + '?intent=' + handoff + '&settings=connections')
  const rejected = location(await start('https://elsewhere.example'))
  assert.equal(rejected.searchParams.get('next'), startPath + '?intent=' + handoff)
})
