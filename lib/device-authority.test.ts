import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
import { createHash } from 'node:crypto'
import { DEVICE_SESSION_HEADER } from '@mikka/protocol/device'
import { CLIENT_VERSION_HEADER } from '@mikka/protocol/version'

const DEVICE_A = '10000000-0000-4000-8000-000000000001'
const DEVICE_B = '10000000-0000-4000-8000-000000000002'
const WORKSPACE_ID = '10000000-0000-4000-8000-000000000003'
const TOKEN_ID = '10000000-0000-4000-8000-000000000004'
const RAW_TOKEN = 'orv_synthetic_device_authority_token'
const TOKEN_HASH = createHash('sha256').update(RAW_TOKEN).digest('hex')

class SyntheticRevoked extends Error {
  constructor() { super('Device authority revoked') }
}

let deviceRow: { id: string; enabled: boolean } | null = null
let tokenRow: {
  id: string
  userId: string
  lastUsedAt: Date | null
  boundDeviceId: string | null
  boundWorkspaceId: string | null
  expiresAt: Date | null
} | null = null
let pairedLinks = new Set<string>()
let revokedOnDbAccess = false
let dbSelectCalls = 0
let tokenSelectCalls = 0
let linkQueryCalls = 0

function makeSelectBuilder() {
  let tableKind: 'devices' | 'tokens' | 'unknown' = 'unknown'
  const builder = {
    from(table: Record<symbol, unknown>) {
      const name = String(table[Symbol.for('drizzle:Name')] ?? '')
      if (name === 'devices') tableKind = 'devices'
      else if (name === 'device_tokens') tableKind = 'tokens'
      return builder
    },
    where() { return builder },
    async limit() {
      if (tableKind === 'tokens') {
        tokenSelectCalls++
        return tokenRow ? [tokenRow] : []
      }
      if (tableKind === 'devices') {
        dbSelectCalls++
        if (revokedOnDbAccess) throw new SyntheticRevoked()
        return deviceRow ? [deviceRow] : []
      }
      return []
    },
  }
  return builder
}

const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports })

stub('./db/index.ts', {
  db: {
    select: () => makeSelectBuilder(),
    update: () => ({ set: () => ({ where: async () => [] }) }),
  },
  pool: {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM device_token_devices')) {
        linkQueryCalls++
        if (revokedOnDbAccess) throw new SyntheticRevoked()
        const key = `${params[0]}:${params[1]}:${params[2]}`
        return { rowCount: pairedLinks.has(key) ? 1 : 0, rows: pairedLinks.has(key) ? [{ '?column?': 1 }] : [] }
      }
      if (sql.includes('FROM (SELECT "deviceId","workspaceId","ownerId" FROM cloud_machines')) {
        return { rowCount: 1, rows: [{ '?column?': 1 }] }
      }
      return { rowCount: 0, rows: [] }
    },
  },
})

stub('./db/device-scope.ts', {
  withDeviceDatabaseAuthority: (_caller: unknown, fn: () => unknown) => fn(),
  withDeviceUnitFence: async (_caller: unknown, fn: () => Promise<unknown>) => fn(),
  isDeviceAuthorityRevoked: (error: unknown) => error instanceof SyntheticRevoked,
  isDeviceAuthorityError: (error: unknown) => error instanceof SyntheticRevoked,
})

let link: typeof import('./device-link')
let route: typeof import('./device-authority-route')

before(async () => {
  link = await import('./device-link')
  route = await import('./device-authority-route')
})

beforeEach(() => {
  deviceRow = { id: DEVICE_A, enabled: true }
  tokenRow = {
    id: TOKEN_ID,
    userId: 'owner-1',
    lastUsedAt: new Date(),
    boundDeviceId: null,
    boundWorkspaceId: null,
    expiresAt: null,
  }
  pairedLinks = new Set([`${TOKEN_ID}:${DEVICE_A}:owner-1`])
  revokedOnDbAccess = false
  dbSelectCalls = 0
  tokenSelectCalls = 0
  linkQueryCalls = 0
})

function deviceRequest(path = `/mikka/v1/devices/${DEVICE_A}/foreman`, withSession = true) {
  return new Request(`https://mikka.test${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${RAW_TOKEN}`,
      [CLIENT_VERSION_HEADER]: '0.0.999',
      ...(withSession ? { [DEVICE_SESSION_HEADER]: '1' } : {}),
    },
  })
}

test('callerMatchesDeviceScope enforces bound cloud scope and rejects removing tokens', () => {
  assert.equal(TOKEN_HASH.length, 64)
  assert.equal(link.callerMatchesDeviceScope({ userId: 'owner-1', tokenId: TOKEN_ID }, DEVICE_A), true)
  assert.equal(link.callerMatchesDeviceScope({ userId: 'owner-1', tokenId: TOKEN_ID, scopeDeviceId: DEVICE_A, scopeWorkspaceId: WORKSPACE_ID }, DEVICE_A), true)
  assert.equal(link.callerMatchesDeviceScope({ userId: 'owner-1', tokenId: TOKEN_ID, scopeDeviceId: DEVICE_B, scopeWorkspaceId: WORKSPACE_ID }, DEVICE_A), false)
  assert.equal(link.callerMatchesDeviceScope({ userId: 'owner-1', tokenId: TOKEN_ID, removingDeviceId: DEVICE_A }, DEVICE_A), false)
})

test('actsAsLocalDevice requires a paired local credential and rejects scoped, removing, unpaired, or non-UUID targets', async () => {
  assert.equal(await link.actsAsLocalDevice({ userId: 'owner-1', tokenId: TOKEN_ID }, DEVICE_A), true)
  assert.equal(linkQueryCalls, 1)

  // Cloud-scoped and removing tokens fail closed without querying device_token_devices.
  assert.equal(await link.actsAsLocalDevice({ userId: 'owner-1', tokenId: TOKEN_ID, scopeDeviceId: DEVICE_A, scopeWorkspaceId: WORKSPACE_ID }, DEVICE_A), false)
  assert.equal(await link.actsAsLocalDevice({ userId: 'owner-1', tokenId: TOKEN_ID, removingDeviceId: DEVICE_A }, DEVICE_A), false)
  assert.equal(linkQueryCalls, 1)

  // Unpaired sibling token on the same account is rejected.
  assert.equal(await link.actsAsLocalDevice({ userId: 'owner-1', tokenId: TOKEN_ID }, DEVICE_B), false)
  assert.equal(linkQueryCalls, 2)

  // Non-UUID deviceId is rejected cleanly.
  assert.equal(await link.actsAsLocalDevice({ userId: 'owner-1', tokenId: TOKEN_ID }, 'not-a-uuid'), false)
  assert.equal(linkQueryCalls, 2)
})

test('requireOwnedDevice queries DB first and rejects unknown, non-UUID, removing, and wrong-scope devices', async () => {
  assert.deepEqual(await link.requireOwnedDevice({ userId: 'owner-1', tokenId: TOKEN_ID }, DEVICE_A), { id: DEVICE_A, enabled: true })
  assert.equal(dbSelectCalls, 1)

  // Mismatched scopeDeviceId and removing tokens still hit DB first (preserving authority fence), then return null.
  assert.equal(await link.requireOwnedDevice({ userId: 'owner-1', tokenId: TOKEN_ID, scopeDeviceId: DEVICE_B, scopeWorkspaceId: WORKSPACE_ID }, DEVICE_A), null)
  assert.equal(dbSelectCalls, 2)
  assert.equal(await link.requireOwnedDevice({ userId: 'owner-1', tokenId: TOKEN_ID, removingDeviceId: DEVICE_A }, DEVICE_A), null)
  assert.equal(dbSelectCalls, 3)

  deviceRow = null
  assert.equal(await link.requireOwnedDevice({ userId: 'owner-1', tokenId: TOKEN_ID }, DEVICE_A), null)
  assert.equal(await link.requireOwnedDevice({ userId: 'owner-1', tokenId: TOKEN_ID }, 'not-a-uuid'), null)
})

test('authorizeLocalDevice returns narrowed union reasons and preserves fence ordering', async () => {
  const localCaller = { userId: 'owner-1', tokenId: TOKEN_ID }
  assert.deepEqual(await link.authorizeLocalDevice(localCaller, DEVICE_A), {
    ok: true, device: { id: DEVICE_A, enabled: true }, actsAsLocal: true,
  })

  // Disabled device fails closed by default and passes when requireEnabled is false.
  deviceRow = { id: DEVICE_A, enabled: false }
  assert.deepEqual(await link.authorizeLocalDevice(localCaller, DEVICE_A), { ok: false, reason: 'device_disabled' })
  assert.deepEqual(await link.authorizeLocalDevice(localCaller, DEVICE_A, { requireEnabled: false }), {
    ok: true, device: { id: DEVICE_A, enabled: false }, actsAsLocal: true,
  })

  // Cloud-scoped token: fails closed by default; accurately reports actsAsLocal: false when requireLocalIdentity is false.
  deviceRow = { id: DEVICE_A, enabled: true }
  const cloudCaller = { userId: 'owner-1', tokenId: TOKEN_ID, scopeDeviceId: DEVICE_A, scopeWorkspaceId: WORKSPACE_ID }
  assert.deepEqual(await link.authorizeLocalDevice(cloudCaller, DEVICE_A), { ok: false, reason: 'not_local_device' })
  assert.deepEqual(await link.authorizeLocalDevice(cloudCaller, DEVICE_A, { requireLocalIdentity: false }), {
    ok: true, device: { id: DEVICE_A, enabled: true }, actsAsLocal: false,
  })

  // Removing token is rejected at requireOwnedDevice (unknown_device); unpaired local token returns not_local_device.
  assert.deepEqual(await link.authorizeLocalDevice({ ...localCaller, removingDeviceId: DEVICE_A }, DEVICE_A), { ok: false, reason: 'unknown_device' })
  pairedLinks.clear()
  assert.deepEqual(await link.authorizeLocalDevice(localCaller, DEVICE_A), { ok: false, reason: 'not_local_device' })

  // Unknown device returns unknown_device without querying pairing.
  deviceRow = null
  const beforeLinks = linkQueryCalls
  assert.deepEqual(await link.authorizeLocalDevice(localCaller, DEVICE_A), { ok: false, reason: 'unknown_device' })
  assert.equal(linkQueryCalls, beforeLinks)
})

test('withOwnedDeviceRoute authenticates once, enforces session/ownership, and surfaces DB revocation as 401', async () => {
  let calls = 0
  const handler = route.withOwnedDeviceRoute(async (_request, ctx) => {
    calls++
    return Response.json({ deviceId: ctx.deviceId, enabled: ctx.device.enabled, userId: ctx.caller.userId })
  }, { cacheControl: 'private, no-store' })
  const params = { params: Promise.resolve({ deviceId: DEVICE_A }) }

  const ok = await handler(deviceRequest(), params)
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { deviceId: DEVICE_A, enabled: true, userId: 'owner-1' })
  assert.equal(calls, 1)
  assert.equal(tokenSelectCalls, 1, 'authenticateDevice runs exactly once per request')

  const missingSession = await handler(deviceRequest(undefined, false), params)
  assert.equal(missingSession.status, 426)

  tokenRow = null
  const unauthenticated = await handler(deviceRequest(), params)
  assert.equal(unauthenticated.status, 401)
  assert.equal(unauthenticated.headers.get('cache-control'), 'no-store')

  tokenRow = { id: TOKEN_ID, userId: 'owner-1', lastUsedAt: new Date(), boundDeviceId: null, boundWorkspaceId: null, expiresAt: null }
  deviceRow = null
  const missing = await handler(deviceRequest(), params)
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await missing.json(), { error: 'Unknown device.' })

  // Revoked token hitting DB fence inside requireOwnedDevice answers 401 (never 404).
  deviceRow = { id: DEVICE_A, enabled: true }
  revokedOnDbAccess = true
  const revoked = await handler(deviceRequest(), params)
  assert.equal(revoked.status, 401)
  assert.equal(calls, 1)
})

test('withLocalDeviceRoute rejects scoped/unpaired/disabled devices and surfaces revoked cloud token as 401', async () => {
  let seenEnabled: boolean | null = null
  const strictHandler = route.withLocalDeviceRoute(async (_request, ctx) => {
    seenEnabled = ctx.device.enabled
    return Response.json({ ok: true, actsAsLocal: ctx.actsAsLocal })
  }, { cacheControl: 'private, no-store' })
  const allowDisabledHandler = route.withLocalDeviceRoute(async (_request, ctx) => {
    seenEnabled = ctx.device.enabled
    return Response.json({ enabled: ctx.device.enabled })
  }, { requireEnabled: false, cacheControl: 'private, no-store' })
  const forbiddenDisabledHandler = route.withLocalDeviceRoute(async () => Response.json({ ok: true }), { disabledStatus: 403 })
  const params = { params: Promise.resolve({ deviceId: DEVICE_A }) }

  const ok = await strictHandler(deviceRequest(), params)
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, actsAsLocal: true })
  assert.equal(seenEnabled, true)

  // Disabled local device: 409 default, 403 when configured, allowed when requireEnabled: false.
  deviceRow = { id: DEVICE_A, enabled: false }
  const conflict = await strictHandler(deviceRequest(), params)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await conflict.json(), { error: 'Device disabled.' })
  assert.equal((await forbiddenDisabledHandler(deviceRequest(), params)).status, 403)
  const allowedDisabled = await allowDisabledHandler(deviceRequest(), params)
  assert.equal(allowedDisabled.status, 200)
  assert.deepEqual(await allowedDisabled.json(), { enabled: false })

  // Unpaired token gets 404.
  deviceRow = { id: DEVICE_A, enabled: true }
  pairedLinks.clear()
  const unpaired = await strictHandler(deviceRequest(), params)
  assert.equal(unpaired.status, 404)
  assert.equal(unpaired.headers.get('cache-control'), 'private, no-store')

  // Cloud-scoped token on local-only route gets 404 when active, and 401 when revoked (DB fence runs before scope check).
  tokenRow = {
    id: TOKEN_ID,
    userId: 'owner-1',
    lastUsedAt: new Date(),
    boundDeviceId: DEVICE_A,
    boundWorkspaceId: WORKSPACE_ID,
    expiresAt: new Date(Date.now() + 60_000),
  }
  const cloudActive = await strictHandler(deviceRequest(`/mikka/v1/devices/${DEVICE_A}/commands`), params)
  assert.equal(cloudActive.status, 404)
  revokedOnDbAccess = true
  const cloudRevoked = await strictHandler(deviceRequest(`/mikka/v1/devices/${DEVICE_A}/commands`), params)
  assert.equal(cloudRevoked.status, 401)
})
