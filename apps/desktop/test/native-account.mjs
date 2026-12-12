import assert from 'node:assert/strict'
import { randomBytes, webcrypto } from 'node:crypto'
import { once } from 'node:events'
import { join } from 'node:path'
import { BundledAuth } from '../src/main/bundled-auth.ts'
import { bundledProtocol } from '../src/main/bundled-protocol.ts'
import { SessionVault } from '../src/main/session-vault.ts'

/** Sign in a leased account through the bundled client and return its protocol transport. */
export async function nativeAccount({ origin, directory, role, cookie, userId, clients }) {
  const key = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const encryption = {
    available: async () => true,
    async encrypt(value) {
      const iv = randomBytes(12)
      const encrypted = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, Buffer.from(value))
      return Buffer.concat([iv, Buffer.from(encrypted)])
    },
    async decrypt(bytes) {
      const clear = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12))
      return Buffer.from(clear).toString('utf8')
    },
  }
  const completed = Promise.withResolvers()
  const serverUrl = origin + '/mikka'
  const auth = new BundledAuth({
    serverUrl, version: '1.0.0', vault: new SessionVault(join(directory, role), serverUrl, encryption),
    fetch: (url, init) => { assert.equal(new URL(url).origin, origin); return fetch(url, init) },
    changed() {}, returned: completed.resolve,
    async openExternal(location) {
      const login = new URL(location)
      assert.equal(login.origin, origin)
      const state = login.searchParams.get('desktop_state')
      const callback = new URL(login.searchParams.get('desktop_callback'))
      assert.equal(callback.hostname, '127.0.0.1')
      const query = new URLSearchParams({ state, callback: callback.href })
      const response = await fetch(serverUrl + '/api/desktop/return?' + query, { headers: { cookie }, redirect: 'manual' })
      assert.equal(response.status, 303)
      const destination = new URL(response.headers.get('location'))
      assert.equal(destination.origin + destination.pathname, callback.href)
      const returned = await fetch(destination, { redirect: 'manual' })
      assert.equal(returned.status, 200)
      await returned.body?.cancel()
    },
  })
  clients.push(auth)
  await auth.signIn({})
  const deadline = AbortSignal.timeout(15_000)
  await Promise.race([completed.promise, once(deadline, 'abort').then(() => { throw new Error('Desktop PKCE return timed out') })])
  const session = await auth.request('/api/auth/get-session')
  assert.equal(session.status, 200)
  assert.equal((await session.json()).user.id, userId)
  const protocol = bundledProtocol(directory, auth)
  return (path, init) => {
    const address = new URL(path, origin)
    return protocol(new Request('mikka://app/mikka' + address.pathname.replace(/^\/mikka(?=\/)/, '') + address.search, init))
  }
}
