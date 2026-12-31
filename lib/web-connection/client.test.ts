import assert from 'node:assert/strict'
import test from 'node:test'
import { WebServerDirectory } from './client'
import { installWebServerTransport } from './browser'
import { cloudAnalyticsSignal } from '../analytics/browser'
import type { WebFetch } from './discovery'
import { WORKSPACE_SELECTION_HEADER } from '../workspace-selection'
import { BASE_PATH } from '../base-path'

class Storage {
  values = new Map<string, string>()
  getItem(key: string) { return this.values.get(key) ?? null }
  setItem(key: string, value: string) { this.values.set(key, value) }
  removeItem(key: string) { this.values.delete(key) }
}
const discovery = { name: 'Acme', version: 'v1', edition: 'community', basePath: '/mikka', signIn: { email: true, google: false, github: false }, web: { enabled: true, protocol: { min: 2, max: 2 } } }
const session = (id: string, token = 't'.repeat(40)) => ({ token, user: { id, name: id, email: `${id}@example.test`, image: null, emailVerified: true }, session: { id: `session-${id}` } })
const code = 'c'.repeat(43)

function fixture(wrapFetch: (fetch: WebFetch) => WebFetch = fetch => fetch, appPath = '/mikka') {
  const storage = new Storage(), sessionStorage = new Storage(), calls: Request[] = []
  const users = new Map([['https://a.test', 'a'], ['https://b.test', 'b']])
  const tokens = new Map<string, string>()
  let hold: ((response: Response) => void) | undefined
  let holdExchange = false
  let changes = 0
  let respond: ((request: Request) => Response | Promise<Response>) | undefined
  const fetch: WebFetch = async (input, init) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(input, init)
    calls.push(request)
    const url = new URL(request.url)
    const basePath = url.pathname.split('/api/')[0] || discovery.basePath
    if (url.pathname.endsWith('/discovery')) return Response.json({ ...discovery, basePath })
    if (url.pathname.endsWith('/begin')) {
      const { state, callback } = await request.clone().json()
      const query = new URLSearchParams({ web: '1', web_state: state, web_callback: callback })
      return Response.json({ signInUrl: `${url.origin}${basePath}/sign-in?${query}` })
    }
    if (url.pathname.endsWith('/exchange')) return holdExchange ? new Promise(resolve => { hold = resolve }) : Response.json(session(users.get(url.origin)!, tokens.get(url.origin + basePath)))
    if (url.pathname.endsWith('/hold')) return new Promise(resolve => { hold = resolve })
    return respond ? respond(request) : Response.json({ ok: true })
  }
  const directory = new WebServerDirectory({ appUrl: `https://app.aspectlylabs.com${appPath}`, fetch: wrapFetch(fetch), storage, sessionStorage, onChange: () => { changes++ } })
  const signIn = async (host = 'a', path = '/mikka') => {
    const result = await directory.addServer(`https://${host}.test${path}`)
    assert.equal(result.status, 'ok')
    const begin = await directory.beginSignIn(`https://${host}.test${path}`)
    return directory.finishSignIn({ state: begin.state, code })
  }
  return { directory, storage, sessionStorage, calls, users, tokens, fetch, signIn, get changes() { return changes },
    respond: (handler: typeof respond) => { respond = handler },
    deferExchange: () => { holdExchange = true }, release: (response: Response) => hold!(response) }
}

const workspaceA = '6a3af5dc-6590-4723-a878-179c459a10a0', workspaceB = '71c67b5e-081d-4c05-8da3-1116c5e2b9e4'
const switching = (workspaceId: string) => ({ method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ version: 1, action: 'workspace.switchWorkspace', args: [workspaceId] }) })
const selected = (workspaceId: string) => Response.json({ version: 1, ok: true, result: { ok: true, data: { workspaceId } } }, { headers: { [WORKSPACE_SELECTION_HEADER]: workspaceId } })

test('a confirmed remote Workspace selection reaches every RPC/REST and survives reload only with its own session', async () => {
  const f = fixture(); await f.signIn()
  const ownerVersion = f.directory.getVersion(), before = f.changes
  f.respond(() => selected(workspaceA))
  const confirmed = await f.directory.fetch('/mikka/api/rpc', switching(workspaceA))
  assert.equal((await confirmed.json()).result.data.workspaceId, workspaceA, 'the switch response survives aborting older requests')
  assert.equal(f.directory.isCurrentResponse(confirmed), true)
  assert.equal(f.changes, before + 1, 'the browser read/asset cache invalidation runs on a confirmed Workspace transition')
  assert.equal(f.directory.getVersion(), ownerVersion, 'the selection acknowledgement does not invent an account change')
  f.respond(() => Response.json({ ok: true }))
  for (const path of ['/api/rpc', '/api/workspace', '/api/factory/tasks/task', '/api/live/ticket']) {
    await f.directory.fetch(`/mikka${path}`, { headers: { [WORKSPACE_SELECTION_HEADER]: workspaceB } })
    assert.equal(f.calls.at(-1)!.headers.get(WORKSPACE_SELECTION_HEADER), workspaceA, 'callers cannot replace the selected account preference')
    assert.equal(f.calls.at(-1)!.headers.has('cookie'), false)
  }
  const restored = new WebServerDirectory({ appUrl: 'https://app.aspectlylabs.com/mikka', fetch: f.fetch, storage: f.storage, sessionStorage: f.sessionStorage })
  await restored.fetch('/mikka/api/workspace')
  assert.equal(f.calls.at(-1)!.headers.get(WORKSPACE_SELECTION_HEADER), workspaceA)
  assert.equal(JSON.stringify([...f.storage.values]).includes(workspaceA), false, 'selection does not enter the persistent server directory')
  for (const path of ['/mikka/api/version', '/mikka/api/desktop/config']) {
    await f.directory.fetch(path)
    const request = f.calls.at(-1)!
    assert.equal(request.url, 'https://a.test' + path)
    assert.equal(request.headers.has(WORKSPACE_SELECTION_HEADER), false)
    assert.equal(request.headers.has('authorization'), false)
  }
})

test('server/account/logout transitions clear Workspace selection instead of inheriting another session preference', async () => {
  const f = fixture(); await f.signIn()
  f.respond(() => selected(workspaceA)); await f.directory.fetch('/mikka/api/rpc', switching(workspaceA))
  f.respond(undefined); await f.signIn('b')
  await f.directory.fetch('/mikka/api/workspace')
  assert.equal(f.calls.at(-1)!.headers.has(WORKSPACE_SELECTION_HEADER), false)
  await f.directory.switchServer('https://a.test/mikka', 'a')
  await f.directory.fetch('/mikka/api/workspace')
  assert.equal(f.calls.at(-1)!.headers.has(WORKSPACE_SELECTION_HEADER), false)
  f.respond(() => selected(workspaceA)); await f.directory.fetch('/mikka/api/rpc', switching(workspaceA))
  f.respond(undefined); f.users.set('https://a.test', 'another-account'); await f.signIn('a')
  await f.directory.fetch('/mikka/api/workspace')
  assert.equal(f.calls.at(-1)!.headers.has(WORKSPACE_SELECTION_HEADER), false)
  await f.directory.signOut()
  assert.equal(JSON.stringify([...f.sessionStorage.values]).includes(workspaceA), false)
})

test('failed or malformed selection acknowledgements cannot replace the last confirmed Workspace', async () => {
  const f = fixture(); await f.signIn()
  f.respond(() => selected(workspaceA)); await f.directory.fetch('/mikka/api/rpc', switching(workspaceA))
  f.respond(() => new Response(null, { status: 403, headers: { [WORKSPACE_SELECTION_HEADER]: workspaceB } }))
  assert.equal((await f.directory.fetch('/mikka/api/rpc', switching(workspaceB))).status, 403)
  f.respond(() => selected('not-a-workspace'))
  await assert.rejects(f.directory.fetch('/mikka/api/rpc', switching(workspaceB)), /web_connection_session_invalid/)
  f.respond(() => Response.json({ ok: true }))
  await f.directory.fetch('/mikka/api/workspace')
  assert.equal(f.calls.at(-1)!.headers.get(WORKSPACE_SELECTION_HEADER), workspaceA)
})

test('the newest switch intent wins and older reads or selection responses cannot replace it', async () => {
  const f = fixture(); await f.signIn()
  const pendingRead = f.directory.fetch('/mikka/api/hold')
  const refusedRead = assert.rejects(pendingRead, /web_connection_session_changed/)
  const oldRequest = f.calls.at(-1)!
  const requests = new Map<string, ReturnType<typeof Promise.withResolvers<Response>>>()
  const enteredA = Promise.withResolvers<void>(), enteredB = Promise.withResolvers<void>()
  f.respond(async request => {
    const workspaceId = (await request.json()).args[0] as string
    const response = Promise.withResolvers<Response>(); requests.set(workspaceId, response)
    ;(workspaceId === workspaceA ? enteredA : enteredB).resolve()
    return response.promise
  })
  const first = f.directory.fetch('/mikka/api/rpc', switching(workspaceA))
  const refusedFirst = assert.rejects(first, /web_connection_session_changed/)
  await enteredA.promise
  const latest = f.directory.fetch('/mikka/api/rpc', switching(workspaceB)); await enteredB.promise
  requests.get(workspaceB)!.resolve(selected(workspaceB))
  assert.equal((await (await latest).json()).result.data.workspaceId, workspaceB)
  assert.equal(oldRequest.signal.aborted, true)
  requests.get(workspaceA)!.resolve(selected(workspaceA)); f.release(Response.json({ private: 'old Workspace' }))
  await Promise.all([refusedFirst, refusedRead])
  f.respond(() => Response.json({ ok: true })); await f.directory.fetch('/mikka/api/workspace')
  assert.equal(f.calls.at(-1)!.headers.get(WORKSPACE_SELECTION_HEADER), workspaceB)
})

test('a switch keeps its own acknowledgement current but fences a body still streaming from the previous workspace', async () => {
  const f = fixture(); await f.signIn()
  f.respond(() => selected(workspaceA))
  const first = await f.directory.fetch('/mikka/api/rpc', switching(workspaceA))
  assert.equal((await first.json()).result.data.workspaceId, workspaceA)
  assert.equal(f.directory.isCurrentResponse(first), true)
  let body!: ReadableStreamDefaultController<Uint8Array>
  f.respond(() => new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller } })))
  const stale = await f.directory.fetch('/mikka/api/rpc', { method: 'POST', body: JSON.stringify({ action: 'issues.listIssues', args: [] }) })
  const pending = stale.json()
  assert.equal(f.directory.isCurrentResponse(stale), true)
  f.respond(() => selected(workspaceB))
  const latest = await f.directory.fetch('/mikka/api/rpc', switching(workspaceB))
  assert.equal((await latest.json()).result.data.workspaceId, workspaceB)
  body.enqueue(new TextEncoder().encode(JSON.stringify({ oldWorkspace: workspaceA }))); body.close()
  assert.equal((await pending).oldWorkspace, workspaceA)
  assert.equal(f.directory.isCurrentResponse(stale), false)
  assert.equal(f.directory.isCurrentResponse(latest), true)
})

test('credentials live only in browser session storage, public metadata never contains a token', async () => {
  const f = fixture()
  const account = await f.signIn()
  assert.equal(account.server, 'https://a.test/mikka')
  assert.equal('token' in account, false)
  assert.equal(JSON.stringify(f.directory.getServers()).includes('t'.repeat(40)), false)
  assert.equal(JSON.stringify([...f.storage.values]).includes('t'.repeat(40)), false)
  assert.equal(JSON.stringify([...f.sessionStorage.values]).includes('t'.repeat(40)), true)
  const begin = f.calls.find(request => request.url.endsWith('/begin'))!
  const body = await begin.json()
  assert.equal(body.callback, 'https://app.aspectlylabs.com/mikka/api/web/complete')
  assert.equal(body.challenge.length, 43); assert.equal('verifier' in body, false)
})

test('RPC, live ticket, upload and download route to the active account; bearer never follows redirects or foreign origins', async () => {
  const f = fixture(); await f.signIn()
  for (const path of ['/api/rpc', '/api/live/ticket?workspace=team', '/api/chat/attachments', '/api/artifacts/id/versions/1/download']) {
    await f.directory.fetch(`/mikka${path}`, { method: path === '/api/rpc' ? 'POST' : 'GET', headers: { 'x-deployment-id': 'cloud-build', cookie: 'cloud=cookie', authorization: 'Bearer cloud-token', 'x-mikka-session-cache': 'cloud-cache', 'x-mikka-rpc': '1' }, ...(path === '/api/rpc' ? { body: 'payload' } : {}) })
    const request = f.calls.at(-1)!
    assert.equal(new URL(request.url).origin, 'https://a.test')
    assert.equal(request.headers.get('authorization'), `Bearer ${'t'.repeat(40)}`)
    assert.equal(request.headers.has('cookie'), false); assert.equal(request.headers.has('x-deployment-id'), false); assert.equal(request.headers.has('x-mikka-session-cache'), false)
    assert.equal(request.credentials, 'omit'); assert.equal(request.redirect, 'error')
    if (path === '/api/rpc') { assert.ok(request.url.endsWith('/api/desktop/rpc')); assert.equal(await request.text(), 'payload') }
  }
  const before = f.calls.length
  for (const url of ['https://third-party.test/api/upload', 'https://a.test/other/api/upload', 'https://app.aspectlylabs.com/mikka/api/auth/get-session',
    '/mikka/api/auth/multi-session/list-device-sessions', '/mikka/api/auth/sign-out', 'https://a.test/mikka/api/auth/get-session', '/api/version',
    '/mikka/api/web/complete', 'https://app.aspectlylabs.com/events']) {
    const refusal = await f.directory.fetch(url, { headers: { authorization: 'Bearer unrelated' } })
    assert.equal(refusal.status, 403, url)
    assert.equal(f.directory.isCurrentResponse(refusal), true)
  }
  assert.equal(f.calls.length, before)
})

test('identical user and session IDs on separate hosts and base paths retain only their installation’s token', async () => {
  const f = fixture()
  f.users.set('https://b.test', 'a')
  const servers = ['https://a.test/mikka', 'https://b.test/mikka', 'https://a.test/other']
  for (const [index, server] of servers.entries()) {
    f.tokens.set(server, String(index).repeat(40))
    const url = new URL(server)
    await f.signIn(url.hostname[0], url.pathname)
  }
  const saved = JSON.parse(f.storage.getItem('mikka.web.servers.v1')!)
  // A legacy renderer's cache of site users has no authority over any server.
  f.storage.setItem('mikka.web.servers.v1', JSON.stringify({ ...saved, cloudUsers: ['a'] }))
  const restored = new WebServerDirectory({ appUrl: f.directory.app.href, storage: f.storage, sessionStorage: f.sessionStorage, fetch: f.fetch })
  assert.equal(restored.getSnapshot().account?.server, servers[2])
  assert.deepEqual(restored.getServers().map(server => server.accounts.map(account => account.user.id)), [['a'], ['a'], ['a']])
  for (const server of servers) {
    await restored.switchServer(server, 'a')
    await restored.fetch('/mikka/api/workspace')
    assert.equal(f.calls.at(-1)!.url, server + '/api/workspace')
    assert.equal(f.calls.at(-1)!.headers.get('authorization'), 'Bearer ' + f.tokens.get(server))
  }
  await restored.signOut()
  assert.equal(f.calls.at(-1)!.url, servers[2] + '/api/web/revoke')
  assert.equal(f.calls.at(-1)!.headers.get('authorization'), 'Bearer ' + f.tokens.get(servers[2]))
  assert.deepEqual(restored.getServers().map(server => server.accounts.length), [1, 1, 0])
})

test('switching aborts/fences old responses and disconnect clears only the selected server', async () => {
  const f = fixture(); await f.signIn(); await f.signIn('b')
  await f.directory.switchServer('https://a.test/mikka', 'a')
  const pending = f.directory.fetch('/mikka/api/hold')
  const oldRequest = f.calls.at(-1)!
  await f.directory.switchServer('https://b.test/mikka', 'b')
  assert.equal(oldRequest.signal.aborted, true)
  f.release(Response.json({ private: 'old account' }))
  await assert.rejects(pending, /web_connection_session_changed/)
  await f.directory.disconnectServer('https://a.test/mikka')
  assert.equal(f.directory.getSnapshot().account?.user.id, 'b')
  assert.equal(f.directory.getServers().length, 1)
  assert.ok(f.calls.at(-1)!.url.startsWith('https://a.test/'))
  await f.directory.signOut()
  assert.equal(f.directory.getSnapshot().account, null)
  assert.equal(f.directory.getSnapshot().expiredServer, 'https://b.test/mikka')
  assert.deepEqual(JSON.parse(f.sessionStorage.getItem('mikka.web.sessions.v1')!).credentials, [])
})

test('an unprobed stored address cannot start sign-in, and public input cannot provide a verifier or credential', async () => {
  const f = fixture()
  await assert.rejects(f.directory.beginSignIn('https://a.test/mikka'), /web_connection_probe_required/)
  await assert.rejects(f.directory.finishSignIn({ state: 'forged', code }), /web_connection_handoff_expired/)
  assert.equal(f.calls.length, 0)
})

test('a cloud read already in flight is also aborted and cannot populate the selected self-hosted account', async () => {
  const f = fixture()
  const pending = f.directory.fetch('/mikka/api/hold')
  const oldRequest = f.calls.at(-1)!
  await f.signIn()
  assert.equal(oldRequest.signal.aborted, true)
  assert.equal(oldRequest.headers.has('authorization'), false)
  f.release(Response.json({ private: 'cloud account' }))
  await assert.rejects(pending, /web_connection_session_changed/)
})

test('a late successful exchange cannot undo a later disconnect and its new session is revoked', async () => {
  const f = fixture(); await f.signIn()
  await f.directory.addServer('https://b.test')
  const begin = await f.directory.beginSignIn('https://b.test/mikka')
  f.deferExchange()
  const pending = f.directory.finishSignIn({ state: begin.state, code })
  await f.directory.disconnectServer('https://b.test/mikka')
  f.release(Response.json(session('b')))
  await assert.rejects(pending, /web_connection_session_changed/)
  assert.equal(f.directory.getSnapshot().account?.user.id, 'a')
  assert.equal(f.directory.getServers().some(item => item.url.includes('b.test')), false)
  assert.equal(f.calls.at(-1)?.url, 'https://b.test/mikka/api/web/revoke')
})

test('account switching invalidates pending login proofs before any exchange request', async () => {
  const f = fixture(); await f.signIn()
  const begin = await f.directory.beginSignIn('https://a.test/mikka')
  await f.directory.switchServer(null)
  const count = f.calls.length
  await assert.rejects(f.directory.finishSignIn({ state: begin.state, code }), /web_connection_handoff_expired/)
  assert.equal(f.calls.length, count)
})

test('version and public configuration go only to the selected installation with no authority or tracking headers', async () => {
  const f = fixture(); await f.signIn()
  for (const path of ['/mikka/api/version', '/mikka/api/desktop/config']) {
    const response = await f.directory.fetch(path, { headers: { cookie: 'site=1', authorization: 'Bearer must-not-cross', 'x-deployment-id': 'pinned', ...cloudCorrelationHeaders } })
    const request = f.calls.at(-1)!
    assert.equal(request.url, 'https://a.test' + path)
    assert.deepEqual([...request.headers], [])
    assert.equal(request.credentials, 'omit')
    assert.equal(request.referrerPolicy, 'no-referrer')
    assert.equal(request.redirect, 'error')
    assert.equal(f.directory.isCurrentResponse(response), true)
  }
  await f.directory.switchServer(null)
  await f.directory.fetch('/mikka/api/version', { headers: { authorization: 'Bearer site' } })
  assert.equal(f.calls.at(-1)!.url, 'https://app.aspectlylabs.com/mikka/api/version')
  assert.equal(f.calls.at(-1)!.headers.has('authorization'), false)
})

// Mirrors PostHog's host check and three header writes without loading its SDK
// or making network calls. The real directory runs inside/outside this layer.
const cloudCorrelationHeaders = {
  'x-posthog-session-id': 'synthetic-cloud-session',
  'x-posthog-window-id': 'synthetic-cloud-window',
  'x-posthog-distinct-id': 'synthetic-cloud-person',
}
function cloudTracing(fetch: WebFetch): WebFetch {
  return (input, init) => {
    const request = new Request(input, init)
    if (new URL(request.url).hostname === 'app.aspectlylabs.com') {
      for (const [name, value] of Object.entries(cloudCorrelationHeaders)) request.headers.set(name, value)
    }
    return fetch(request)
  }
}

for (const order of ['before', 'after'] as const) {
  test(`official correlation stays cloud-bound when tracing is installed ${order} the directory`, async () => {
    const f = fixture(order === 'before' ? cloudTracing : undefined)
    await f.signIn()
    const fetch = order === 'after' ? cloudTracing(f.directory.fetch) : f.directory.fetch
    const controller = new AbortController()
    await fetch('https://app.aspectlylabs.com/mikka/api/rpc', {
      method: 'POST', signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-mikka-locale': 'en', 'x-mikka-stream-key': 'synthetic-stream' },
      body: '{"synthetic":true}',
    })
    const remote = f.calls.at(-1)!
    assert.equal(remote.url, 'https://a.test/mikka/api/desktop/rpc')
    for (const name of Object.keys(cloudCorrelationHeaders)) assert.equal(remote.headers.get(name), null, name)
    assert.equal(remote.headers.get('authorization'), `Bearer ${'t'.repeat(40)}`)
    assert.equal(remote.headers.get('x-mikka-desktop-protocol'), '1')
    assert.equal(remote.headers.get('content-type'), 'application/json')
    assert.equal(remote.headers.get('x-mikka-locale'), 'en')
    assert.equal(remote.headers.get('x-mikka-stream-key'), 'synthetic-stream')
    assert.equal(remote.method, 'POST')
    assert.equal(await remote.text(), '{"synthetic":true}')
    controller.abort()
    assert.equal(remote.signal.aborted, true)

    await f.directory.switchServer(null)
    await fetch('https://app.aspectlylabs.com/mikka/api/rpc', { method: 'POST', body: '{}' })
    const cloud = f.calls.at(-1)!
    assert.equal(cloud.url, 'https://app.aspectlylabs.com/mikka/api/rpc')
    for (const [name, value] of Object.entries(cloudCorrelationHeaders)) assert.equal(cloud.headers.get(name), value, name)
    assert.equal(cloud.headers.has('authorization'), false)
  })
}

test('self-host POST bodies remain replayable over HTTP/1.1, including prepared Requests and multipart uploads', async () => {
  const forwarded: RequestInit[] = []
  const f = fixture(fetch => (input, init) => {
    if (init?.headers && new Headers(init.headers).has('authorization')) forwarded.push(init)
    return fetch(input, init)
  })
  await f.signIn()
  await f.directory.fetch('/mikka/api/rpc', { method: 'POST', body: '{"action":"desktop.bootstrap"}' })
  assert.equal(forwarded.at(-1)?.body, '{"action":"desktop.bootstrap"}')
  const parts = new FormData()
  parts.append('content', new Blob([new Uint8Array([0, 255, 17])]), 'example.bin')
  await f.directory.fetch(new Request('https://app.aspectlylabs.com/mikka/api/files', { method: 'POST', body: parts }))
  assert.ok(forwarded.at(-1)?.body instanceof Blob)
  const remote = f.calls.at(-1)!
  assert.equal(remote.credentials, 'omit')
  assert.equal(remote.redirect, 'error')
  const file = (await remote.formData()).get('content') as File
  assert.equal(file.name, 'example.bin')
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [0, 255, 17])
})

test('a renewed remote credential survives a late rejection of the previous credential', async () => {
  const f = fixture()
  await f.signIn('a')
  const oldResponse = Promise.withResolvers<Response>()
  const entered = Promise.withResolvers<void>()
  const renewed = 'r'.repeat(40)
  f.respond(request => {
    if (new URL(request.url).pathname.endsWith('/late')) {
      entered.resolve()
      return oldResponse.promise
    }
    return new Response(null, { headers: { 'x-mikka-session-token': renewed } })
  })
  const late = f.directory.fetch('/mikka/api/late')
  await entered.promise
  await f.directory.fetch('/mikka/api/workspace')
  oldResponse.resolve(new Response(null, { status: 401 }))
  const stale = await late
  assert.equal(stale.status, 401)
  assert.equal(f.directory.isCurrentResponse(stale), false, 'the previous credential cannot expire the renewed UI session')
  f.respond(() => new Response(null))
  await f.directory.fetch('/mikka/api/workspace')
  assert.equal(new URL(f.calls.at(-1)!.url).origin, 'https://a.test')
  assert.equal(f.calls.at(-1)!.headers.get('authorization'), 'Bearer ' + renewed)
  assert.equal(JSON.stringify([...f.storage.values]).includes(renewed), false)
  await f.directory.signOut()
  assert.equal(f.calls.at(-1)!.url, 'https://a.test/mikka/api/web/revoke')
  assert.equal(f.calls.at(-1)!.headers.get('authorization'), 'Bearer ' + renewed)
})

test('a revoked account stays on its installation across reload and cannot write to Cloud until selected', async () => {
  const f = fixture()
  await f.signIn('b')
  await f.signIn('a')
  f.respond(() => new Response(null, { status: 401 }))
  const expired = await f.directory.fetch('/mikka/api/workspace')
  assert.equal(expired.status, 401)
  assert.equal(f.directory.isCurrentResponse(expired), true)
  assert.equal(f.directory.getSnapshot().account, null)
  assert.equal(f.directory.getSnapshot().expiredServer, 'https://a.test/mikka')
  const target = { location: f.directory.app, fetch: f.fetch, localStorage: f.storage, sessionStorage: f.sessionStorage } as unknown as Window
  installWebServerTransport(target)
  const restored = Reflect.get(target, Symbol.for('mikka.web.server-transport'))
  assert.equal(restored.getSnapshot().expiredServer, 'https://a.test/mikka')
  assert.equal(restored.getServers().find((server: { active: boolean }) => server.active)?.url, 'https://a.test/mikka')
  const before = f.calls.length
  const refused = await target.fetch(`${BASE_PATH}/api/rpc`, switching(workspaceA))
  assert.equal(refused.status, 401)
  assert.equal(restored(refused), true, 'a settled refusal belongs to this pinned account generation')
  assert.equal(f.calls.length, before)
  assert.equal(restored.getSnapshot().account, null)
  f.respond(() => new Response(null))
  await restored.switchServer('https://b.test/mikka', 'b')
  assert.equal(restored(refused), false, 'switching accounts retires the pinned refusal')
  const remote = await target.fetch(`${BASE_PATH}/api/workspace`)
  assert.equal(restored(remote), true)
  assert.equal(new URL(f.calls.at(-1)!.url).origin, 'https://b.test')
  assert.equal(f.calls.at(-1)!.headers.get('authorization'), 'Bearer ' + session('b').token)
  assert.equal(restored.getSnapshot().account.user.id, 'b')
  await restored.switchServer(null)
  assert.equal(restored(remote), false)
  assert.equal(restored(await target.fetch(`${BASE_PATH}/api/workspace`)), true)
  assert.equal(new URL(f.calls.at(-1)!.url).origin, f.directory.app.origin)
  assert.equal(f.calls.at(-1)!.headers.has('authorization'), false)
})

test('signing out a connected account also retires its duplicated window without signing out another server', async () => {
  const f = fixture()
  await f.signIn('a')
  await f.signIn('b')
  const duplicate = () => {
    const sessionStorage = new Storage()
    for (const [key, value] of f.sessionStorage.values) sessionStorage.setItem(key, value)
    const target = { location: f.directory.app, fetch: f.fetch, localStorage: f.storage, sessionStorage, BroadcastChannel } as unknown as Window
    installWebServerTransport(target)
    return Reflect.get(target, Symbol.for('mikka.web.server-transport'))
  }
  const first = duplicate(), second = duplicate(), separate = duplicate()
  try {
    await separate.switchServer('https://a.test/mikka', 'a')
    const retired = new Promise<void>(resolve => second.subscribe(resolve))
    await first.signOut()
    await retired
    assert.equal(first.getSnapshot().account, null)
    assert.equal(second.getSnapshot().account, null)
    assert.equal(second.getSnapshot().expiredServer, 'https://b.test/mikka')
    assert.equal(separate.getSnapshot().account.user.id, 'a')
  } finally {
    await Promise.all([first, second, separate].map(transport => transport.switchServer(null)))
  }
})

test('the installed browser transport selects public identities and signs out only the active remote', async () => {
  const f = fixture()
  await f.signIn('a')
  await f.signIn('b')
  const target = { location: f.directory.app, fetch: f.fetch, localStorage: f.storage, sessionStorage: f.sessionStorage } as unknown as Window
  installWebServerTransport(target)
  const transport = Reflect.get(target, Symbol.for('mikka.web.server-transport'))
  assert.equal(cloudAnalyticsSignal(target).aborted, true)
  target.open = () => null
  await assert.rejects(transport.signInToServer('https://b.test/mikka'), /web_connection_popup_blocked/)
  assert.equal(transport.getSnapshot().account.user.id, 'b')
  // Installing a second, signed-out window must not change this window's live origin.
  installWebServerTransport({ location: f.directory.app, fetch: f.fetch } as unknown as Window)
  const live = 'wss://b.test/mikka/v1/live/id/socket'
  const gateway = 'wss://official-gateway.test/live/socket'
  assert.equal(transport.liveAllowed(live), true)
  assert.equal(transport.liveAllowed(gateway), false)
  assert.equal(transport.liveAllowed('wss://b.test/other/socket'), false)
  assert.equal(JSON.stringify([transport.getSnapshot(), transport.getServers()]).includes('t'.repeat(40)), false)
  const changes: number[] = []
  const unsubscribe = transport.subscribe(() => changes.push(transport.getSnapshot().version))
  await transport.switchServer(null)
  assert.equal(transport.liveAllowed(gateway), true)
  assert.equal(transport.getSnapshot().account, null)
  await transport.switchServer('https://a.test/mikka', 'a')
  assert.equal(transport.getSnapshot().account.user.id, 'a')
  assert.equal(transport.liveAllowed(live), false)
  await transport.signOut()
  assert.equal(f.calls.at(-1)!.url, 'https://a.test/mikka/api/web/revoke')
  assert.equal(transport.getSnapshot().account, null)
  assert.equal(changes.length, 3)
  unsubscribe()

  await transport.switchServer('https://b.test/mikka', 'b')
  f.respond(() => new Response(null, { status: 401 }))
  const expired = await target.fetch(`${BASE_PATH}/api/workspace`)
  assert.equal(transport(expired), true)
  assert.equal(transport.getSnapshot().expiredServer, 'https://b.test/mikka')
  assert.equal(transport.liveAllowed(gateway), false)
  const before = f.calls.length
  await transport.signOut()
  assert.equal(f.calls.length, before, 'clearing an expired remote must not sign out site cookies')
  assert.equal(transport.getSnapshot().expiredServer, 'https://b.test/mikka')
  assert.equal(transport(expired), false)
  assert.equal(changes.length, 3)
  const added = await transport.addServer('https://c.test')
  assert.equal(added.status, 'ok')
  assert.equal(transport.getServers().length, 3)
  await transport.disconnectServer(added.server.url)
  assert.equal(transport.getServers().length, 2)
})

test('Cloud analytics is limited to its own page and stops before the first custom probe', async () => {
  const f = fixture()
  for (const site of ['https://self.test/mikka', 'https://app.aspectlylabs.com/other', 'https://app.aspectlylabs.com/mikka-other']) {
    const target = { location: new URL(site) } as unknown as Window
    assert.equal(cloudAnalyticsSignal(target).aborted, true, site)
  }
  const target = { location: f.directory.app, fetch: (...args: Parameters<WebFetch>) => {
    assert.equal(cloudAnalyticsSignal(target).aborted, true)
    return f.fetch(...args)
  } } as unknown as Window
  installWebServerTransport(target)
  const transport = Reflect.get(target, Symbol.for('mikka.web.server-transport'))
  assert.equal(cloudAnalyticsSignal(target).aborted, false)
  await transport.addServer('https://a.test')
  await transport.switchServer(null)
  assert.equal(cloudAnalyticsSignal(target).aborted, true)
})

test('sign-in accepts only the exact selected popup, origin and nonce without a site session request', async () => {
  const f = fixture()
  await f.signIn('a')
  f.users.set('https://b.test', 'a')
  const before = f.calls.length
  let receive: ((event: Partial<MessageEvent>) => void) | undefined
  let closed = false
  const popup = {
    close() { closed = true },
    location: { replace(address: string) {
      const url = new URL(address)
      assert.equal(url.origin + url.pathname, 'https://b.test/mikka/sign-in')
      const state = url.searchParams.get('web_state')
      assert.ok(state)
      const data = { type: 'mikka.web.handoff', state, code }
      const proof = { data, origin: url.origin, source: popup as unknown as Window }
      assert.ok(receive)
      receive({ ...proof, origin: f.directory.app.origin })
      receive({ ...proof, origin: 'https://a.test' })
      receive({ ...proof, source: {} as Window })
      receive({ ...proof, data: { ...data, state: 'other' } })
      receive({ ...proof, data: { ...data, code: 'bad' } })
      assert.equal(f.calls.length, before + 2)
      receive(proof)
    } },
  }
  const target = {
    location: f.directory.app, fetch: f.fetch, localStorage: f.storage, sessionStorage: f.sessionStorage,
    open: () => popup,
    addEventListener: (_name: string, listener: typeof receive) => { receive = listener },
    removeEventListener: () => { receive = undefined },
  } as unknown as Window
  installWebServerTransport(target)
  const transport = Reflect.get(target, Symbol.for('mikka.web.server-transport'))
  await transport.signInToServer('https://b.test/mikka', true)
  assert.deepEqual(f.calls.slice(before).map(request => request.url), [
    'https://b.test/mikka/api/desktop/discovery', 'https://b.test/mikka/api/web/begin', 'https://b.test/mikka/api/web/exchange',
  ])
  for (const request of f.calls.slice(before)) {
    assert.equal(request.credentials, 'omit')
    assert.equal(request.headers.has('authorization'), false)
    assert.equal(request.redirect, 'error')
    assert.equal(request.referrerPolicy, 'no-referrer')
  }
  assert.equal(transport.getSnapshot().account.server, 'https://b.test/mikka')
  assert.equal(transport.getSnapshot().account.user.id, 'a')
  assert.equal(receive, undefined)
  assert.equal(closed, true)
})

test('issuer shares cannot be forwarded to a selected server or read from the site until explicitly selected', async () => {
  const f = fixture()
  await f.signIn()
  const before = f.calls.length
  const paths = ['artifacts/shared/mks_note', 'artifacts/shared/mks_note/frame', 'threads/shared/mkt_' + 'x'.repeat(32)]
  for (const path of paths) {
    const response = await f.directory.fetch('/mikka/api/' + path)
    assert.equal(f.directory.isCurrentResponse(response), true)
    assert.equal(response.status, 403)
  }
  assert.equal(f.calls.length, before)
  f.respond(() => new Response(null, { status: 401 }))
  await f.directory.fetch('/mikka/api/workspace')
  f.respond(() => Response.json({}))
  for (const path of paths) assert.equal((await f.directory.fetch('/mikka/api/' + path)).status, 401)
  assert.equal(f.calls.length, before + 1)
  await f.directory.switchServer(null)
  for (const path of paths) {
    assert.equal((await f.directory.fetch('/mikka/api/' + path)).status, 200)
    const request = f.calls.at(-1)!
    assert.equal(request.url, f.directory.app.origin + '/mikka/api/' + path)
    assert.equal(request.credentials, 'same-origin')
    assert.equal(request.headers.has('authorization'), false)
    assert.equal(request.redirect, 'error')
  }
})

test('an unreachable installation remains selected through failed logout or disconnect and reload', async () => {
  for (const action of ['signOut', 'disconnect'] as const) {
    const f = fixture()
    await f.signIn('b')
    const { server } = await f.signIn()
    const before = f.calls.length
    f.respond(() => { throw new TypeError('unreachable') })
    await assert.rejects(f.directory.fetch('/mikka/api/workspace'), /unreachable/)
    assert.equal(f.directory.getSnapshot().account?.server, server)
    if (action === 'disconnect') await assert.rejects(f.directory.disconnectServer(server), /web_connection_revoke_unconfirmed/)
    else await assert.rejects(f.directory.signOut(), /web_connection_revoke_unconfirmed/)
    assert.equal(f.directory.getSnapshot().expiredServer, server)
    assert.deepEqual(f.calls.slice(before).map(request => request.url), [server + '/api/workspace', server + '/api/web/revoke'])
    const restored = new WebServerDirectory({ appUrl: f.directory.app.href, storage: f.storage, sessionStorage: f.sessionStorage, fetch: f.fetch })
    assert.equal(restored.getSnapshot().account, null)
    assert.equal(restored.getSnapshot().expiredServer, server)
    assert.equal(restored.getServers().some(entry => entry.url === server), action === 'signOut')
    for (const path of ['/api/workspace', '/api/auth/get-session', '/api/version', '/api/desktop/config', '/api/rpc']) {
      for (const base of ['/mikka', server]) assert.equal((await restored.fetch(base + path)).status, 401)
    }
    assert.equal(f.calls.length, before + 2)
    f.respond(undefined)
    await restored.switchServer('https://b.test/mikka', 'b')
    await restored.fetch('/mikka/api/workspace')
    assert.equal(f.calls.at(-1)!.url, 'https://b.test/mikka/api/workspace')
  }
})

test('a missing directory entry on reload cannot silently select the site or authorize the stored token', async () => {
  const f = fixture()
  const { server } = await f.signIn()
  const before = f.calls.length
  f.storage.removeItem('mikka.web.servers.v1')
  const restored = new WebServerDirectory({ appUrl: f.directory.app.href, storage: f.storage, sessionStorage: f.sessionStorage, fetch: f.fetch })
  assert.equal(restored.getSnapshot().expiredServer, server)
  assert.equal(restored.getSnapshot().account, null)
  assert.equal((await restored.fetch('/mikka/api/workspace')).status, 401)
  assert.equal(f.calls.length, before)
})

test('installed asset actions read only the chosen account and retire stale frame bodies', async () => {
  const f = fixture()
  await f.signIn()
  const target = { location: f.directory.app, fetch: f.fetch, localStorage: f.storage, sessionStorage: f.sessionStorage } as unknown as Window
  installWebServerTransport(target)
  const transport = Reflect.get(target, Symbol.for('mikka.web.server-transport'))
  for (const path of ['https://foreign.test/mikka/api/file', 'javascript:alert(1)', '//foreign.test/mikka/api/file', '/mikka/sign-in']) {
    await assert.rejects(transport.readConnectedFrame(path), /web_connection_origin_refused/)
  }
  const frame = BASE_PATH + '/api/artifacts/id/versions/1/frame'
  f.respond(() => new Response('<p>remote</p>'))
  assert.equal(await transport.readConnectedFrame(frame), '<p>remote</p>')
  assert.equal(f.calls.at(-1)!.url, 'https://a.test/mikka/api/artifacts/id/versions/1/frame')
  assert.equal(f.calls.at(-1)!.headers.get('authorization'), 'Bearer ' + session('a').token)
  const ready = Promise.withResolvers<void>()
  const body = Promise.withResolvers<string>()
  f.respond(() => Object.assign(new Response(), { text() { ready.resolve(); return body.promise } }))
  const pending = transport.readConnectedFrame(frame)
  await ready.promise
  await transport.switchServer(null)
  body.resolve('stale')
  await assert.rejects(pending, /web_connection_session_changed/)
  await assert.rejects(transport.readConnectedFrame(frame), /web_connection_session_changed/)
  await transport.switchServer('https://a.test/mikka', 'a')
  f.respond(() => new Response(null, { status: 401 }))
  await assert.rejects(transport.openConnectedAsset(frame.replace('/frame', '/download'), 'download'), /web_connection_download_failed/)
  assert.equal(transport.getSnapshot().expiredServer, 'https://a.test/mikka')
  await assert.rejects(transport.readConnectedFrame(frame), /web_connection_session_changed/)
})

test('site invitations and workspace links wait for an explicit site selection before any read or acceptance', async () => {
  const token = 'a'.repeat(64)
  for (const link of ['/invite/' + token, '/en/organization-invite/' + token, '/w/acme', '/zh-CN/acme']) {
    const f = fixture()
    await f.signIn()
    f.respond(() => selected(workspaceA))
    await f.directory.fetch('/mikka/api/rpc', switching(workspaceA))
    const sessions = () => JSON.parse(f.sessionStorage.getItem('mikka.web.sessions.v1')!)
    const { credentials } = sessions()
    assert.equal(credentials[0].workspaceId, workspaceA)
    const location = new URL('/mikka' + link, f.directory.app)
    const target = { location, fetch: f.fetch, localStorage: f.storage, sessionStorage: f.sessionStorage } as unknown as Window
    installWebServerTransport(target)
    const transport = Reflect.get(target, Symbol.for('mikka.web.server-transport'))
    assert.equal(transport.getSnapshot().account.server, 'https://a.test/mikka')
    assert.equal(transport.getServers()[0].accounts[0].user.id, 'a')
    assert.deepEqual(sessions().credentials, credentials)
    f.respond(() => Response.json({}))
    const organization = link.includes('organization-invite')
    const before = f.calls.length
    const refused = await target.fetch(BASE_PATH + '/api/rpc', { method: 'POST', body: JSON.stringify({ action: 'workspace.acceptWorkspaceInvitation', args: [token] }) })
    assert.equal(refused.status, 403)
    if (link.includes('invite')) assert.equal((await target.fetch(BASE_PATH + '/api/invitations/' + token)).status, 403)
    assert.equal(f.calls.length, before)
    await transport.switchServer(null)
    if (link.includes('invite')) {
      await target.fetch(BASE_PATH + '/api/' + (organization ? 'organization-invitations/' : 'invitations/') + token)
    }
    const action = link.includes('invite') ? 'workspace.acceptWorkspaceInvitation' : 'desktop.workspaceLink'
    const response = await target.fetch(BASE_PATH + (organization ? '/api/organization-invitations/accept' : '/api/rpc'), {
      method: 'POST', body: JSON.stringify(organization ? { token } : { action, args: [link.includes('invite') ? token : 'acme'] }),
    })
    assert.equal(transport(response), true)
    for (const request of f.calls.slice(before)) {
      assert.equal(new URL(request.url).origin, location.origin)
      assert.equal(request.credentials, 'same-origin')
      assert.equal(request.headers.has('authorization'), false)
      assert.equal(request.headers.has(WORKSPACE_SELECTION_HEADER), false)
    }
    const restored = new WebServerDirectory({ appUrl: f.directory.app.href, fetch: f.fetch, storage: f.storage, sessionStorage: f.sessionStorage })
    assert.equal(restored.getSnapshot().account, null)
  }
})

test('ordinary pages and external links preserve both active and signed-out server selections', async () => {
  const f = fixture()
  await f.signIn()
  const open = (path: string) => {
    const target = { location: new URL('/mikka' + path, f.directory.app), fetch: f.fetch, localStorage: f.storage, sessionStorage: f.sessionStorage } as unknown as Window
    installWebServerTransport(target)
    return Reflect.get(target, Symbol.for('mikka.web.server-transport')).getSnapshot()
  }
  const github = '/?section=plugins&app=github&intent=ghi_' + 'g'.repeat(43)
  const settings = '/settings?section=integrations&app=slack&workspace=' + workspaceA
  const githubSettings = settings.replace('slack', 'github')
  const plugin = '/?section=plugins&app=slack&installation='
  const billing = '/settings?section=billing&workspace=' + workspaceA
  const task = '/?issue=' + workspaceB + '&workspace=' + workspaceA
  const chat = '/?bot=' + workspaceB + '&workspace=' + workspaceA
  for (const path of ['/', '/settings', '/sign-in?web=1', '/invite/invalid', '/w/x', '/a/mks_share', '/unknown/path',
    task + '&view=tasks', task + '&issue=' + workspaceA, task + '&next=/', task.replace(workspaceA, 'bad'),
    chat + '&topup=cancelled&session_id=cs_test', chat + '&topup=success',
    settings + '&workspace=' + workspaceB, settings + '&intent=other', settings + '&installation=unknown',
    settings.replace('integrations', 'account'), settings.replace(workspaceA, 'bad'), plugin + 'connected', plugin + 'failed&workspaceId=' + workspaceA,
    billing, billing + '&billing_return=0', billing + '&topup=failed', billing + '&topup=cancelled&session_id=cs_test',
    billing + '&billing_return=1&topup=success', billing + '&topup=success&next=/settings', billing + '&topup=success&topup=success',
    billing.replace(workspaceA, 'bad') + '&billing_return=1', billing.replace('billing', 'account') + '&topup=success',
    githubSettings + '&workspace=' + workspaceB, githubSettings + '&reason=cancelled', githubSettings + '&github=unknown',
    githubSettings + '&intent=ghi_' + 'g'.repeat(43), githubSettings.replace(workspaceA, 'bad'), githubSettings + '&next=/',
    github + '&app=github', github + '&unknown=1', github + 'x', github + '&reason=other']) {
    assert.equal(open(path).account.user.id, 'a', path)
  }
  f.respond(() => new Response(null, { status: 401 }))
  await f.directory.fetch('/mikka/api/workspace')
  assert.equal(open('/settings').expiredServer, 'https://a.test/mikka')
  assert.equal(open(github).expiredServer, 'https://a.test/mikka')
  assert.equal(open('/invite/' + 'b'.repeat(64)).expiredServer, 'https://a.test/mikka')
  assert.equal(open('/').expiredServer, 'https://a.test/mikka')
  await f.signIn()
  for (const path of [task, task + '&thread=' + workspaceB, task + '&artifact=' + workspaceB,
    '/?section=automations&automation=' + workspaceB + '&workspace=' + workspaceA, '/?artifact=' + workspaceB,
    chat, chat + '&topup=cancelled', chat + '&topup=success&session_id=cs_test', '/?workspace=' + workspaceA + '&topup=cancelled',
    githubSettings, githubSettings + '&github=link-failed', '/settings?section=integrations&app=github',
    githubSettings.replace('integrations', 'connections') + '&github=link-failed&reason=cancelled',
    billing + '&billing_return=1', billing + '&topup=cancelled', billing + '&topup=success',
    billing + '&topup=success&session_id=cs_test', settings, settings + '&installation=connected', settings + '&installation=cancelled',
    settings.replace('integrations', 'connections') + '&installation=failed', plugin + 'failed', plugin + 'connected&workspaceId=' + workspaceA]) {
    await f.directory.switchServer('https://a.test/mikka', 'a')
    assert.equal(open(path).account.server, 'https://a.test/mikka', path)
  }
})
