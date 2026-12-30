import assert from 'node:assert/strict'
import test from 'node:test'
import { BundledLive } from './bundled-live'

const channel = 'a'.repeat(64)
function fixture(url: string, serverUrl = 'https://self.example/mikka') {
  const auth = {
    account: () => ({ serverUrl, ownerId: 'owner' }),
    request: async () => Response.json({ url, protocol: 'test-ticket', expiresAt: Date.now() + 30_000 }),
  }
  return new BundledLive(auth as unknown as ConstructorParameters<typeof BundledLive>[0], () => {})
}

test('accepts the actual community ticket base path and the existing Worker ticket path', async () => {
  for (const url of [`ws://localhost:3000/mikka/v1/live/${channel}/socket`,
    `wss://self.example/mikka/v1/live/${channel}/socket`, `wss://gateway.example/v1/live/${channel}/socket`]) {
    const live = fixture(url, url.includes('gateway') ? 'https://app.aspectlylabs.com/mikka' : url.startsWith('ws:') ? 'http://localhost:3000/mikka' : 'https://self.example/mikka')
    const ticket = await live.prepare(1, 'workspace')
    assert.ok(ticket && 'id' in ticket)
    live.close(1, ticket.id)
  }
})

test('retains exact channel paths, TLS and ticket URL boundaries', async () => {
  for (const url of [`wss://gateway.example/v1/live/${channel}/socket`, `wss://self.example/v1/live/${channel}/socket`, `wss://self.example:8443/mikka/v1/live/${channel}/socket`,
    `ws://self.example/mikka/v1/live/${channel}/socket`,
    `wss://self.example/other/v1/live/${channel}/socket`, `wss://self.example/mikka/v1/live/other/socket`,
    `wss://self.example/mikka/v1/live/${channel}/socket?token=private`,
    `wss://user:private@self.example/mikka/v1/live/${channel}/socket`,
    `wss://self.example/mikka/v1/live/${channel}/socket#fragment`]) {
    await assert.rejects(fixture(url).prepare(1, 'workspace'), /Invalid live ticket/)
  }
})

test('returns 401/403 revocation status, rejects on 5xx/network errors, and returns null only when signed out or live is disabled', async () => {
  const make = (request: () => Promise<Response>, account: (() => unknown) = () => ({ serverUrl: 'https://self.example/mikka', ownerId: 'owner' })) => new BundledLive(
    { account, request } as unknown as ConstructorParameters<typeof BundledLive>[0], () => {},
  )
  for (const status of [401, 403] as const) assert.deepEqual(await make(async () => new Response(null, { status })).prepare(1, 'workspace'), { status })
  await assert.rejects(make(async () => new Response(null, { status: 500 })).prepare(1, 'workspace'), /Live ticket request failed \(500\)/)
  await assert.rejects(make(async () => new Response(null, { status: 503 })).prepare(1, 'workspace'), /Live ticket request failed \(503\)/)
  await assert.rejects(make(async () => { throw new Error('offline') }).prepare(1, 'workspace'), /offline/)
  let called = false
  assert.equal(await make(async () => { called = true; return Response.json({ url: null }) }, () => null).prepare(1, 'workspace'), null)
  assert.equal(called, false)
  assert.equal(await make(async () => Response.json({ url: null })).prepare(1, 'workspace'), null)
  assert.equal(await make(async () => Response.json({ url: null, protocol: null, expiresAt: null })).prepare(1, 'workspace'), null)
})

test('discards stale 401/403 revocation when owner or session closes while ticket request is in flight', async () => {
  for (const close of ['owner', 'all'] as const) {
    for (const status of [401, 403] as const) {
      let release!: (response: Response) => void
      const live = new BundledLive(
        {
          account: () => ({ serverUrl: 'https://self.example/mikka', ownerId: 'owner' }),
          request: () => new Promise<Response>(resolve => { release = resolve }),
        } as unknown as ConstructorParameters<typeof BundledLive>[0],
        () => {},
      )
      const pending = live.prepare(1, 'workspace')
      if (close === 'owner') live.closeOwner(1)
      else live.closeAll()
      release(new Response(null, { status }))
      assert.equal(await pending, null)
    }
  }
})
