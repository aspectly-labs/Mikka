import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'

let signedIn = true, owned = true
mock.module('@/lib/server-runtime/server', { namedExports: { RouteResponse: { json: Response.json } } })
mock.module(new URL('../../../../../../lib/db/device-scope.ts', import.meta.url).href, { namedExports: {
  withDeviceDatabaseAuthority: (_caller: unknown, fn: () => unknown) => fn(),
  withDeviceUnitFence: async (_caller: unknown, fn: () => Promise<unknown>) => fn(),
  isDeviceAuthorityRevoked: () => false,
  isDeviceAuthorityError: () => false,
} })
mock.module(new URL('../../../../../../lib/daemon-release.ts', import.meta.url).href, { namedExports: {
  deviceSessionSupported: () => true,
  daemonRequestTooOld: () => false,
  daemonUpgradeResponse: () => Response.json({ error: 'update_required' }, { status: 426 }),
} })
mock.module(new URL('../../../../../../lib/device-link.ts', import.meta.url).href, { namedExports: {
  authenticateDevice: async () => signedIn ? { userId: 'PRIVATE_USER', tokenId: 'PRIVATE_TOKEN' } : null,
  requireOwnedDevice: async () => owned ? { id: 'PRIVATE_DEVICE', enabled: true } : null,
  authorizeLocalDevice: async () => owned ? { ok: true, device: { id: 'PRIVATE_DEVICE', enabled: true }, actsAsLocal: true } : { ok: false, reason: 'unknown_device' },
} })

let GET: typeof import('./route')['GET']
before(async () => { ({ GET } = await import('./route')) })

test('only an authenticated owned FS poll is empty, and its logs contain no device or caller data', async () => {
  const lines: string[] = []
  const log = mock.method(console, 'log', (line: string) => { lines.push(line) })
  const warn = mock.method(console, 'warn', (line: string) => { lines.push(line) })
  const request = new Request('https://x.test/v1/devices/PRIVATE_DEVICE/fs/requests?token=SECRET', { headers: { authorization: 'Bearer SECRET' } })
  const context = { params: Promise.resolve({ deviceId: 'PRIVATE_DEVICE' }) }
  try {
    signedIn = false
    assert.equal((await GET(request, context)).status, 401)
    signedIn = true; owned = false
    assert.equal((await GET(request, context)).status, 404)
    owned = true
    assert.deepEqual(await (await GET(request, context)).json(), { requests: [] })
    const completed = lines.map(line => JSON.parse(line)).filter(entry => entry.msg === 'api_request')
    assert.deepEqual(completed.map(entry => [entry.status, entry.outcome]), [[401, undefined], [404, undefined], [200, 'empty']])
    assert.ok(completed.every(entry => entry.route === '/v1/devices/[deviceId]/fs/requests'))
    assert.ok(!lines.some(line => /PRIVATE_|SECRET/.test(line)))
  } finally { log.mock.restore(); warn.mock.restore() }
})
