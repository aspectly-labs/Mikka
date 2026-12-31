import test from 'node:test'
import assert from 'node:assert/strict'

import type { DaemonStatus } from '@mikka/protocol/daemon'

import { OFFLINE_DEVICE, daemonBelongsTo, toLocalDevice } from './daemon-map'
import { deviceEnrollment, localSetupController } from './local-setup'
import { OFFICIAL_SERVER } from './server-policy'
import { LocalInstaller } from './ssh-install'

const status = (overrides: Partial<DaemonStatus> = {}): DaemonStatus => ({
  daemonVersion: '0.0.1',
  protocolVersion: 3,
  pid: 1,
  dataDir: '/tmp/mikka',
  deviceId: 'device-1',
  workspaceId: 'workspace-1',
  signedIn: true,
  server: 'online',
  harnesses: [],
  runs: [],
  worktreeDiskBytes: 0,
  pendingUploads: 0,
  draining: false,
  quotas: [],
  ...overrides,
})

test('maps a running daemon to the local device the UI shows', () => {
  assert.deepEqual(toLocalDevice(status()), {
    status: 'online',
    deviceId: 'device-1',
    workspaceId: 'workspace-1',
    signedIn: true,
    server: 'online',
  })
})

test('keeps an unregistered daemon online but without an identity', () => {
  assert.deepEqual(toLocalDevice(status({ deviceId: null, workspaceId: null, signedIn: false, server: 'unregistered' })), {
    status: 'online',
    deviceId: null,
    workspaceId: null,
    signedIn: false,
    server: 'unregistered',
  })
})

test('the offline device carries no identity at all', () => {
  assert.deepEqual(OFFLINE_DEVICE, {
    status: 'offline',
    deviceId: null,
    workspaceId: null,
    signedIn: false,
    server: null,
  })
})

test('device and quota require the live daemon owner and exact selected server', () => {
  const scope = { ownerId: 'alice', serverUrl: 'https://server.test/mikka' }
  const bound = { ...status(), ...scope }
  assert.equal(daemonBelongsTo(bound, scope), true)
  assert.equal(daemonBelongsTo(status(), scope), false)
  assert.equal(daemonBelongsTo({ ...bound, ownerId: 'bob' }, scope), false)
  assert.equal(daemonBelongsTo({ ...bound, serverUrl: 'https://server.test/other' }, scope), false)
  assert.equal(daemonBelongsTo({ ...bound, serverUrl: 'https://cloud.test/mikka' }, scope), false)
  assert.equal(daemonBelongsTo({ ...bound, signedIn: false }, scope), false)
  assert.equal(daemonBelongsTo({ ...bound, deviceId: null }, scope), false)
  assert.equal('ownerId' in toLocalDevice(bound), false)
  assert.equal('serverUrl' in toLocalDevice(bound), false)
})

test('main reads the current authenticated device account without caching or following a redirect', async () => {
  let owner = 'a', signedIn = true
  const { localAccount: read } = deviceEnrollment(async (url, init) => {
    assert.equal(url, '/api/devices/enrollment')
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'error')
    return signedIn ? Response.json({ ownerId: owner, deviceIds: [`device-${owner}`] }) : new Response(null, { status: 401 })
  }, 'https://example.com')
  assert.equal((await read()).ownerId, 'a')
  owner = 'b'
  assert.equal((await read()).ownerId, 'b')
  signedIn = false
  await assert.rejects(read(), /Sign in/)
})

test('setup admission reads only the fresh owner while daemon verification still reads devices', async () => {
  let owner: string | null = 'owner-a'
  const requests: string[] = []
  const fetcher = async (url: string, init: RequestInit) => {
    requests.push(new URL(url, app).search)
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'error')
    if (owner === null) return new Response(null, { status: 401 })
    return Response.json(new URL(url, app).search === '?view=owner' ? { ownerId: owner } : { ownerId: owner, deviceIds: ['owned-device'] })
  }
  const app = 'https://example.com'
  const { localOwner, localAccount } = deviceEnrollment(fetcher, app)
  assert.deepEqual(await localOwner(), { ownerId: 'owner-a' })
  owner = 'owner-b'
  assert.deepEqual(await localOwner(), { ownerId: 'owner-b' })
  assert.deepEqual(await localAccount(), { ownerId: 'owner-b', deviceIds: ['owned-device'] })
  owner = null
  await assert.rejects(localOwner(), /Sign in/)
  assert.deepEqual(requests, ['?view=owner', '?view=owner', '', '?view=owner'])
  await assert.rejects(deviceEnrollment(async () => Response.json({ deviceIds: [] }), app).localOwner())
})

test('the bridge setup follows A→B→A in one process, preserves a workspace switch, and only reports owned devices online', async t => {
  let owner = 'a', daemonDevice = 'device-a', minted = 0
  const devices = new Map([['a', ['device-a']], ['b', [] as string[]]])
  const scripts: string[] = []
  const account = async () => ({ ownerId: owner, deviceIds: devices.get(owner)! })
  let offline = true
  const localDevice = async () => offline ? OFFLINE_DEVICE : toLocalDevice(status({ deviceId: daemonDevice }))
  const installer = new LocalInstaller(
    ownerId => ({ ownerId, serverUrl: OFFICIAL_SERVER, dataDir: '/tmp/test-profile' }),
    async () => { minted++; return `private-${owner}` },
    async (id, expectedOwner) => {
      const current = await account()
      return current.ownerId === expectedOwner && current.deviceIds.includes(id)
    },
    'prod',
    async (_command, args) => {
      const script = args[1]
      scripts.push(script)
      if (script.startsWith('mikka daemon login')) { daemonDevice = `device-${owner}`; devices.set(owner, [daemonDevice]) }
      return ''
    },
    '/home/nobody',
    undefined,
    async () => {
      offline = false
      return { server: 'online', deviceId: daemonDevice }
    },
  )
  const setup = localSetupController(installer, { localDevice, localAccount: account, localOwner: account })
  const initial = await setup()
  await t.waitFor(() => assert.equal(installer.state()?.status, 'online'))
  assert.equal(installer.state()?.deviceId, 'device-a')
  assert.equal(minted, 0, 'repairing this account does not register it twice')
  const beforeWorkspaceSwitch = scripts.length
  assert.deepEqual(await Promise.all([setup(), setup()]), [null, null])
  assert.equal(scripts.length, beforeWorkspaceSwitch, 'the same account in another workspace is deduplicated')
  offline = true
  const repaired = await setup()
  assert.equal(repaired?.step, 'service')
  assert.notEqual(repaired?.id, initial?.id, 'offline after success must repair this computer')
  await t.waitFor(() => assert.equal(installer.state()?.status, 'online'))
  assert.equal(minted, 0)
  owner = 'b'
  // Restart uncovers A's identity. Main must verify it before declaring success.
  offline = true
  await setup()
  await t.waitFor(() => assert.equal(installer.state()?.status, 'online'))
  assert.equal(installer.state()?.deviceId, 'device-b')
  assert.equal(minted, 1)
  assert.equal(await setup(), null)
  owner = 'a'
  await setup()
  await t.waitFor(() => assert.equal(installer.state()?.status, 'online'))
  assert.equal(installer.state()?.deviceId, 'device-a')
  assert.equal(minted, 2, 'returning to A is a new account context, not the first launch latch')
  devices.set('a', [])
  await setup()
  await t.waitFor(() => assert.equal(installer.state()?.status, 'online'))
  assert.equal(minted, 3, 'a removed device requires a new registration')
})

test('switching to the daemon owner aborts a pending enrollment before login', async t => {
  let ownerId = 'a'
  let request: RequestInit | undefined
  const enrollment = deviceEnrollment(async (_path, init) => {
    if (init.method !== 'POST') return Response.json({ ownerId, deviceIds: ownerId === 'a' ? [] : ['device-1'] })
    request = init
    return new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    })
  }, 'https://example.com')
  const commands: string[] = []
  const installer = new LocalInstaller(
    ownerId => ({ ownerId, serverUrl: OFFICIAL_SERVER, dataDir: '/tmp/test-profile' }),
    enrollment.mintEnrollment,
    async () => true,
    'prod',
    async (_command, args) => {
      commands.push(args[1])
      return ''
    },
  )
  const setup = localSetupController(installer, { ...enrollment, localDevice: async () => toLocalDevice(status()) })
  await setup()
  await t.waitFor(() => assert.equal(request?.method, 'POST'))
  ownerId = 'b'
  const switching = setup()
  await t.waitFor(() => assert.equal(request?.signal?.aborted, true))
  assert.equal(await switching, null)
  assert.equal(installer.state(), null, 'the current owner sees a healthy daemon, with no previous account failure')
  assert.equal(commands.some(command => command.includes('daemon login')), false)
})
