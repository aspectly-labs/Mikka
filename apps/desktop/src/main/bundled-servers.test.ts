import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BundledAuth } from './bundled-auth'
import { BundledServers } from './bundled-servers'
import { ServerDirectory } from './server-directory'
import { SessionVault, storedSession, type EncryptedStorage, type StoredSession } from './session-vault'

const cloud = 'https://app.aspectlylabs.com/mikka'
const self = 'https://self.test/mikka'
const person = (id: string, server?: string): StoredSession => ({ token: `${id}-private-session-0123456789`, identity: { user: { id, email: `${id}@example.invalid`, name: id, image: null }, session: { id: `session-${id}` } }, ...(server ? { server } : {}) })
const discovery = { name: 'Acme Mikka', version: '2026.11.6', edition: 'community', basePath: '/mikka', desktopProtocol: { min: 0, max: 1 }, signIn: { google: false, github: false, email: true } }

function encryption(): EncryptedStorage {
  const key = randomBytes(32)
  return {
    available: async () => true,
    async encrypt(value) { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), body]) },
    async decrypt(value) { const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12)); decipher.setAuthTag(value.subarray(12, 28)); return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8') },
  }
}
async function folder(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'mikka-servers-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return root
}
type Call = { url: string; token: string | null; origin: string | null }
function setup(root: string, respond: (call: Call, init?: RequestInit) => Response | Promise<Response>, retire?: (scope: { serverUrl: string; ownerId: string }) => Promise<void>) {
  const calls: Call[] = []
  let changed = 0
  const vault = new SessionVault(root, cloud, encryption())
  const directory = new ServerDirectory(join(root, 'servers.json'), cloud)
  const auth = new BundledAuth({ serverUrl: cloud, version: '0.1.2', vault, openExternal: async () => {}, returned: () => {}, changed: () => { changed++ },
    target: directory.restored, targetChanged: url => directory.follow(url), retire,
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers)
      const call = { url, token: headers.get('authorization'), origin: headers.get('origin') }
      calls.push(call)
      return respond(call, init)
    } })
  const servers = new BundledServers(auth, directory, { appVersion: '0.1.2', enforceMinimum: false, fetch: async url => url === `${self}/api/desktop/discovery` ? Response.json(discovery) : new Response('no', { status: 404 }) })
  return { vault, directory, auth, servers, calls, changes: () => changed }
}

test('the vault keeps each account\'s exact server and refuses a widened or plain-HTTP one', () => {
  assert.equal(storedSession(person('a', self))?.server, self)
  assert.equal(storedSession(person('a'))?.server, undefined)
  for (const server of ['http://self.test/mikka', 'https://self.test/mikka/', 'https://self.test/mikka?x=1', 'https://*.test/mikka', 7]) assert.equal(storedSession({ ...person('a'), server }), null, String(server))
  assert.equal(storedSession({ ...person('a'), server: 'http://127.0.0.1:3100/mikka' })?.server, 'http://127.0.0.1:3100/mikka')
})

test('each account\'s bearer goes only to its own server; the switcher does not contact retained servers', async t => {
  const root = await folder(t)
  const { vault, auth, calls } = setup(root, call => {
    if (call.url.endsWith('/api/workspace/switcher')) {
      const id = call.token?.includes('home') ? 'home' : 'away'
      return Response.json({ workspace: { id: '096db4ab-6bf3-4bcc-ad4b-dcfc521bb007' }, live: {}, accounts: [{ id, email: `${id}@example.invalid`, choices: [] }] })
    }
    return Response.json({})
  })
  await vault.saveAccounts({ activeUserId: 'away', accounts: [person('home'), person('away', self)] })
  await auth.restore()
  assert.equal(auth.serverUrl(), self)
  const response = await auth.request('/api/workspace/switcher')
  const body = await response.json() as { accounts: { id: string; server?: { url: string; cloud: boolean } }[] }
  assert.deepEqual(body.accounts.map(account => [account.id, account.server?.url, account.server?.cloud]), [['away', undefined, undefined]])
  for (const call of calls) {
    const expected = call.token?.includes('away') ? 'https://self.test' : new URL(cloud).origin
    assert.equal(new URL(call.url).origin, expected, call.url)
    assert.equal(call.origin, expected)
  }
  assert.deepEqual(new Set(calls.map(call => call.url)), new Set([`${self}/api/workspace/switcher`]))
})

test('an account switch RPC cannot contact a different server', async t => {
  const root = await folder(t)
  const { vault, auth, directory, calls } = setup(root, () => Response.json({ version: 1, ok: true, result: { ok: true } }))
  await vault.saveAccounts({ activeUserId: 'home', accounts: [person('home'), person('away', self)] })
  await auth.restore()
  const switched = await auth.request('/api/desktop/rpc', { method: 'POST', body: JSON.stringify({ version: 1, action: 'workspace.switchWorkspace', args: [{ accountId: 'away' }] }) })
  assert.equal(switched.status, 403)
  assert.equal(calls.length, 0)
  assert.equal(auth.serverUrl(), cloud)
  assert.equal(directory.target(), cloud)
  await auth.request('/api/desktop/rpc', { method: 'POST', body: JSON.stringify({ version: 1, action: 'desktop.bootstrap', args: [] }) })
  assert.equal(calls.at(-1)?.url, `${cloud}/api/desktop/rpc`)
})

test('only a probed server can be chosen; signed out, requests and sign-in then go there', async t => {
  const root = await folder(t)
  const { auth, servers, calls, changes } = setup(root, () => Response.json({ googleEnabled: false, githubEnabled: false, emailEnabled: true }))
  await auth.restore()
  await assert.rejects(servers.select(self), /desktop_server_not_probed/)
  assert.equal((await servers.probe('self.test')).status, 'ok')
  const state = await servers.select(self)
  assert.equal(state.target.url, self)
  assert.equal(state.current.name, 'Acme Mikka')
  assert.equal(changes(), 1)
  await auth.request('/api/desktop/config')
  assert.equal(calls.at(-1)?.url, `${self}/api/desktop/config`)
  assert.equal(calls.at(-1)?.token, null)
  const saved = JSON.parse(await readFile(join(root, 'servers.json'), 'utf8'))
  assert.equal(saved.target, self)
  assert.equal(JSON.stringify(saved).includes('token'), false)
  assert.equal(new ServerDirectory(join(root, 'servers.json'), cloud).target(), self)
  assert.equal((await servers.select(null)).target.cloud, true)
})

test('an email sign-in on a self-hosted server stores that server with the account', async t => {
  const root = await folder(t)
  const token = 'self-hosted-private-session-0123456789'
  const { auth, servers, vault, calls } = setup(root, call => call.url.endsWith('/sign-in/email') ? Response.json({ token }) : Response.json(person('member').identity))
  await auth.restore()
  await servers.probe(self)
  await servers.select(self)
  assert.equal(await auth.signInEmail({ email: 'member@example.invalid', password: randomBytes(12).toString('hex') }), null)
  assert.equal((await vault.loadAccounts())?.accounts[0]?.server, self)
  assert.ok(calls.every(call => call.url.startsWith(`${self}/`)))
})

test('a second factor requires browser sign-in and never installs a partial session', async t => {
  const { auth, calls } = setup(await folder(t), () => Response.json({ twoFactorRedirect: true, twoFactorMethods: ['totp'] }))
  await auth.restore()
  const result = await auth.signInEmail({ email: 'member@example.invalid', password: randomBytes(12).toString('hex') })
  assert.deepEqual(result, { code: 'TWO_FACTOR_REQUIRED', status: 403 })
  assert.equal(calls.length, 1)
  assert.equal(auth.session(), null)
})

test('the same account id is independent on each server and restores the exact issuer', async t => {
  const root = await folder(t)
  const { auth, servers, vault } = setup(root, call => call.url.endsWith('/sign-in/email') ? Response.json({ token: 'collision-private-session-0123456789' }) : Response.json(person('home').identity))
  await vault.saveAccounts({ activeUserId: 'home', accounts: [person('home')] })
  await auth.restore()
  await servers.probe(self)
  await servers.select(self)
  assert.equal(auth.session(), null)
  assert.equal(await auth.signInEmail({ email: 'home@example.invalid', password: randomBytes(12).toString('hex') }), null)
  const snapshot = await vault.loadAccounts()
  assert.equal(snapshot?.activeServer, self)
  assert.deepEqual(snapshot?.accounts.map(a => [a.server, a.token]), [[undefined, person('home').token], [self, 'collision-private-session-0123456789']])
  const restored = new BundledAuth({ serverUrl: cloud, target: new ServerDirectory(join(root, 'servers.json'), cloud).restored, vault, version: '1',
    fetch: async (url, init) => {
      assert.equal(url, `${self}/api/workspace/switcher`)
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer collision-private-session-0123456789')
      return Response.json({})
    }, openExternal: async () => {}, returned: () => {}, changed: () => {} })
  await restored.request('/api/workspace/switcher')
  assert.equal(restored.session()?.user.id, 'home')
})

test('disconnecting the current server signs out there and keeps its sign-in address', async t => {
  const root = await folder(t)
  const { vault, auth, servers, calls, directory } = setup(root, () => Response.json({ success: true }))
  await vault.saveAccounts({ activeUserId: 'away', accounts: [person('home'), person('away', self), person('other', self)] })
  await auth.restore()
  assert.equal(directory.target(), self)
  const state = await servers.disconnect(self)
  assert.deepEqual(calls.map(call => call.url), [`${self}/api/auth/sign-out`, `${self}/api/auth/sign-out`])
  assert.equal(auth.session(), null)
  assert.equal(state.current.cloud, false)
  assert.deepEqual(state.servers.map(server => [server.url, server.accounts]), [[cloud, 1], [self, 0]])
  assert.deepEqual((await vault.loadAccounts())?.accounts.map(account => account.identity.user.id), ['home'])
  assert.equal(directory.target(), self)
  assert.equal(new ServerDirectory(join(root, 'servers.json'), cloud).restored, self)
})

test('a broken selection blocks requests until a server is explicitly chosen', async t => {
  for (const invalid of ['{"version":1,"target":"https://unknown.test","servers":[]}', 'not json']) {
    const root = await folder(t)
    await writeFile(join(root, 'servers.json'), invalid)
    const { vault, auth, servers, calls } = setup(root, () => Response.json({}))
    await vault.saveAccounts({ activeUserId: 'home', accounts: [person('home')] })
    await assert.rejects(auth.request('/api/desktop/config'), /desktop_server_not_selected/)
    assert.equal(auth.session(), null)
    assert.equal(calls.length, 0)
    await assert.rejects(servers.select(undefined))
    await servers.select(null)
    assert.equal(auth.session(), null)
    await auth.request('/api/desktop/config')
    assert.equal(calls.at(-1)?.url, `${cloud}/api/desktop/config`)
  }
})

test('the saved server wins over an old active account, including on network failure', async t => {
  const root = await folder(t)
  const first = setup(root, () => Response.json({}))
  await first.servers.probe(self)
  await first.servers.select(self)
  const { vault, auth, calls } = setup(root, () => { throw new Error('offline') })
  await vault.saveAccounts({ activeUserId: 'home', accounts: [person('home')] })
  await assert.rejects(auth.request('/api/desktop/config'), /offline/)
  assert.equal(auth.session(), null)
  assert.deepEqual(calls, [{ url: `${self}/api/desktop/config`, token: null, origin: new URL(self).origin }])
})

test('sign-out, expiry and removing inactive accounts never contact a retained cloud account', async t => {
  for (const action of ['logout', 'expire', 'remove']) {
    const root = await folder(t)
    const { auth, vault, servers, calls } = setup(root, () => new Response(null, { status: 401 }))
    await vault.saveAccounts({ activeUserId: 'away', accounts: [person('home'), person('away', self)] })
    await auth.restore()
    if (action === 'logout') await auth.signOut()
    if (action === 'expire') await auth.request('/api/auth/get-session')
    if (action === 'remove') await servers.disconnect(cloud)
    assert.equal(auth.session()?.user.id, action === 'remove' ? 'away' : undefined)
    await auth.request('/api/desktop/config')
    assert.equal(calls.every(call => call.url.startsWith(`${self}/`)), true)
    assert.equal(auth.serverUrl(), self)
    assert.equal(new ServerDirectory(join(root, 'servers.json'), cloud).restored, self)
  }
})
test('a switch or logout cannot activate a new target until the previous daemon is disconnected', async t => {
  for (const action of ['switch', 'logout', 'expire']) {
    const root = await folder(t)
    let release!: () => void
    const { vault, auth, servers, directory } = setup(root, () => new Response(null, { status: 401 }), async scope => {
      assert.deepEqual(scope, { serverUrl: self, ownerId: 'alice' })
      return new Promise<void>(resolve => { release = resolve })
    })
    await vault.saveAccounts({ activeUserId: 'alice', accounts: [person('alice', self)] })
    await auth.restore()
    assert.equal(auth.account()?.ownerId, 'alice')
    const operation = action === 'switch' ? servers.select(null) : action === 'logout' ? auth.signOut() : auth.request('/api/auth/get-session')
    await t.waitFor(() => assert.ok(release))
    assert.equal(auth.account(), null, 'no installer access while disconnecting')
    await assert.rejects(auth.request('/api/desktop/config'), /desktop_server_not_selected/)
    assert.equal(directory.target(), self)
    assert.equal(new ServerDirectory(join(root, 'servers.json'), cloud).restored, self)
    release()
    await operation
    assert.equal(auth.account(), null)
    assert.equal(auth.serverUrl(), action === 'switch' ? cloud : self)
  }
})

test('a failed daemon disconnect cannot persist a different target or deliver a pending response there', async t => {
  const root = await folder(t)
  let signal: AbortSignal | undefined
  const { vault, auth, servers, calls } = setup(root, (_call, init) => {
    signal = init?.signal ?? undefined
    return Response.json({})
  }, async () => { throw new Error('daemon unavailable') })
  await vault.saveAccounts({ activeUserId: 'alice', accounts: [person('alice', self)] })
  await auth.request('/api/workspace/switcher')
  await assert.rejects(servers.select(null), /daemon unavailable/)
  assert.equal(signal?.aborted, true)
  assert.equal(auth.account()?.serverUrl, self)
  assert.equal(new ServerDirectory(join(root, 'servers.json'), cloud).restored, self)
  assert.equal(calls.length, 1)
})
test('a custom deployment is a distinct server even as the compiled default', async t => {
  const root = await folder(t)
  const directory = new ServerDirectory(join(root, 'servers.json'), self)
  const vault = new SessionVault(root, self, encryption())
  const auth = new BundledAuth({ serverUrl: self, vault, version: '1', target: directory.restored, targetChanged: url => directory.follow(url),
    fetch: async () => assert.fail('server selection must be local'), openExternal: async () => {}, changed: () => {}, returned: () => {} })
  const servers = new BundledServers(auth, directory, { appVersion: '1', enforceMinimum: true, fetch: async () => assert.fail('known server') })
  const state = await servers.state()
  assert.equal(state.current.url, self)
  assert.equal(state.current.cloud, false)
  assert.deepEqual(state.servers.map(item => [item.url, item.cloud]), [[cloud, true], [self, false]])
  assert.equal((await servers.select(null)).current.url, cloud)
  assert.equal((await servers.select(self)).current.url, self)
  assert.equal(new ServerDirectory(join(root, 'servers.json'), cloud).restored, self)
})

test('disconnecting an inactive saved server removes only its credentials without disturbing active session, requests or tray', async t => {
  const root = await folder(t)
  const retired: string[] = []
  let releaseRequest!: (response: Response) => void
  const inFlight = new Promise<Response>(resolve => { releaseRequest = resolve })
  const { vault, auth, servers, calls, changes } = setup(
    root,
    call => call.url.endsWith('/api/inbox') ? inFlight : Response.json({ ok: true }),
    async scope => { retired.push(scope.serverUrl) },
  )
  await vault.saveAccounts({ activeUserId: 'away', accounts: [person('home'), person('away', self)] })
  await auth.restore()
  assert.equal(auth.serverUrl(), self)
  const activeRead = auth.request('/api/inbox')
  const state = await servers.disconnect(cloud)
  assert.equal(changes(), 0, 'disconnecting an inactive server must not fire changed() or reset active windows/tray')
  assert.deepEqual(retired, [], 'disconnecting an inactive server must not retire the active scope')
  assert.equal(auth.session()?.user.id, 'away')
  assert.equal(auth.account()?.serverUrl, self)
  assert.deepEqual((await vault.loadAccounts())?.accounts.map(a => a.identity.user.id), ['away'])
  assert.deepEqual(state.servers.map(s => [s.url, s.accounts]), [[cloud, 0], [self, 1]])
  releaseRequest(Response.json({ ok: true }))
  assert.equal((await activeRead).status, 200, 'in-flight request on the active server must finish undisturbed')
  assert.equal(calls.every(call => call.url.startsWith(`${self}/`)), true)
  // Disconnecting the active server still retires and notifies.
  await servers.disconnect(self)
  assert.deepEqual(retired, [self])
  assert.equal(changes(), 1)
  assert.equal(auth.session(), null)
})
