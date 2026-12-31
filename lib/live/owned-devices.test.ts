import assert from 'node:assert/strict'
import test, { after, before, beforeEach, mock } from 'node:test'
import { drizzle } from 'drizzle-orm/pg-proxy'
import { readDevicePresenceGrant } from '@mikka/protocol/device-presence'
import { PRESENCE_GRANT_MS, PRESENCE_MAX_DEVICES } from '@mikka/protocol/live-presence'
import { withActivitySession } from '../../tests/fixtures/activity-runtime.mjs'
import { liveChannelId } from './scope'

const now = 1_800_000_000_000, secret = 'local-device-presence-test'
const scope = { ownerId: 'owner', workspaceId: '19df8afd-0f8c-4c6b-bc9c-20df0b046a72' }
const device = '20000000-0000-4000-8000-000000000001'
type Machine = { id: string; opened: Date | null; closed: Date | null }
let machines: Machine[], activeHome: boolean
let pollDevices: typeof import('../../app/actions/agents').pollDevices
const read = () => withActivitySession(scope.ownerId, pollDevices)
let deviceReads = 0, membershipReads = 0
const previous = { edition: process.env.MIKKA_EDITION, url: process.env.DEVICE_GATEWAY_URL, secret: process.env.DEVICE_GATEWAY_PUSH_SECRET }

before(async () => {
  process.env.MIKKA_EDITION = 'cloud'
  process.env.DEVICE_GATEWAY_URL = 'https://gateway.test'
  process.env.DEVICE_GATEWAY_PUSH_SECRET = secret
  mock.method(Date, 'now', () => now)
  mock.method(globalThis, 'fetch', () => assert.fail('the owned device session columns determine online state'))
  const db = drizzle(async (sql, values) => {
    if (sql.includes('from "device_repos"')) {
      assert.deepEqual(values, machines.map(row => row.id))
      return { rows: [] }
    }
    deviceReads++
    assert.match(sql, /from "devices" where .*"devices"\."ownerId" = \$1/)
    assert.match(sql, /"devices"\."kind" = \$2/)
    assert.match(sql, /"devices"\."removedAt" is null/)
    assert.deepEqual(values, ['owner', 'local'])
    return { rows: machines.map(row => [
      row.id, 'Owned fixture', null, 'laptop', 'host', 'darwin', 'arm64', [], new Date(now).toISOString(), true,
      row.opened?.toISOString() ?? null, row.closed?.toISOString() ?? null,
    ]) }
  })
  const workspacePool = { query: async (_sql: string, values: unknown[]) => {
    membershipReads++
    assert.deepEqual(values, [[scope.ownerId]])
    return { rows: activeHome ? [scope] : [] }
  } }
  mock.module('@/lib/db', { namedExports: { ...await import('@/lib/db'), db, pool: { query: () => assert.fail('no extra app query') } } })
  mock.module('@/lib/workspace-db', { namedExports: { ...await import('@/lib/workspace-db'), workspacePool } })
  pollDevices = (await import('../../app/actions/agents')).pollDevices
})
beforeEach(() => {
  machines = [{ id: device, opened: null, closed: null }]
  membershipReads = deviceReads = 0
  activeHome = true
})
after(() => {
  mock.restoreAll()
  if (previous.edition === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = previous.edition
  if (previous.url === undefined) delete process.env.DEVICE_GATEWAY_URL; else process.env.DEVICE_GATEWAY_URL = previous.url
  if (previous.secret === undefined) delete process.env.DEVICE_GATEWAY_PUSH_SECRET; else process.env.DEVICE_GATEWAY_PUSH_SECRET = previous.secret
})

test('a fresh owner poll grants only the observed local devices to its active personal channel until expiry', async () => {
  machines[0].opened = new Date(now - 3_600_000)
  const result = await read()
  assert.equal(result.devices[0].online, true)
  assert.ok(result.live.presence)
  const token = result.live.presence.token
  const grant = readDevicePresenceGrant(token, liveChannelId(scope), secret, now)
  assert.deepEqual(grant?.devices, [[device, true, 0]])
  assert.equal(grant?.expiresAt, now + PRESENCE_GRANT_MS)
  assert.equal(readDevicePresenceGrant(token, liveChannelId({ ...scope, ownerId: 'peer' }), secret, now), null)
  assert.equal(readDevicePresenceGrant(token, liveChannelId(scope), secret, now + PRESENCE_GRANT_MS), null)
  machines = []
  const next = await read()
  assert.deepEqual(next.devices, [])
  assert.equal(Object.hasOwn(next.live, 'presence'), false)
  assert.deepEqual([deviceReads, membershipReads], [2, 2])
})

test('revoked membership cannot authorize the next watch and a missing session prevents all reads', async () => {
  assert.ok((await read()).live.presence)
  activeHome = false
  const fallback = await read()
  assert.equal(fallback.live.workspaceId, null)
  assert.equal(fallback.live.presence, null)
  assert.equal(fallback.devices[0].online, false)
  await assert.rejects(pollDevices(), { code: 'authRequired' })
  assert.deepEqual([deviceReads, membershipReads], [2, 2])
})

test('offline and reconnected devices use persisted sessions without a heartbeat deadline', async () => {
  machines[0] = { id: device, opened: new Date(now - 60_000), closed: new Date(now - 1_000) }
  for (const online of [false, true]) {
    if (online) machines[0].opened = new Date(now)
    const result = await read()
    assert.equal(result.devices[0].online, online)
    assert.ok(result.live.presence)
    const grant = readDevicePresenceGrant(result.live.presence.token, liveChannelId(scope), secret, now)
    assert.deepEqual(grant?.devices, [[device, online, 0]])
  }
})

test('oversized coverage stays unavailable without truncating the owned device list', async () => {
  machines = Array.from({ length: PRESENCE_MAX_DEVICES + 1 }, (_, i) => ({
    id: `20000000-0000-4000-8000-${i.toString().padStart(12, '0')}`, opened: new Date(now), closed: null,
  }))
  const result = await read()
  assert.equal(result.devices.length, machines.length)
  assert.equal(result.live.presence, null)
})
