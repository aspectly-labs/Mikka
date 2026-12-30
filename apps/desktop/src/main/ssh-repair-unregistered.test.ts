import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { LocalInstaller } from './ssh-install'

async function settle(t: TestContext, installer: LocalInstaller) {
  // Exercise the real async installer. Virtual time only avoids spending the
  // old thirty status sleeps before exposing its unnecessary second install.
  for (let attempt = 0; attempt < 40 && installer.state()?.status === 'running'; attempt++) {
    await setImmediate()
    t.mock.timers.tick(1000)
  }
  await setImmediate()
  assert.notEqual(installer.state()?.status, 'running', 'The installer must settle')
}

function recoveredUnregistered(options: { denied?: boolean; owned?: boolean } = {}) {
  const calls: { script: string; input?: string }[] = []
  const verified: { deviceId: string; ownerId: string }[] = []
  let serviceInstalls = 0, minted = 0, signedIn = false, statusReads = 0
  const installer = new LocalInstaller(
    ownerId => ({ ownerId, serverUrl: 'https://example.com/mikka', dataDir: '/tmp/test-profile' }),
    async () => {
      minted++
      if (options.denied) throw new Error('Sign in to register a device')
      return 'private-registration-token'
    },
    async (deviceId, ownerId) => { verified.push({ deviceId, ownerId }); return options.owned !== false },
    'dev',
    async (_command, args, input) => {
      const script = args[1]
      calls.push({ script, input })
      if (script.startsWith('mikka daemon service install')) {
        if (++serviceInstalls > 1) throw new Error('Bootstrap failed: 5: Input/output error')
      }
      if (script.startsWith('mikka daemon login')) signedIn = true
      return ''
    },
    '/home/nobody',
    undefined,
    async () => {
      statusReads++
      return signedIn
        ? { server: 'online', deviceId: 'current-device' }
        : { server: 'unregistered', deviceId: null, signedIn: false }
    },
  )
  return { installer, calls, verified, serviceInstalls: () => serviceInstalls, minted: () => minted, statusReads: () => statusReads }
}

test('repair registers an already running unregistered daemon without reinstalling it or spawning status shells', { timeout: 5_000 }, async t => {
  const flow = recoveredUnregistered()
  await flow.installer.start('current-owner', 'repair')
  await t.waitFor(() => assert.equal(flow.installer.state()?.status, 'online'))
  assert.equal(flow.installer.state()?.deviceId, 'current-device')
  assert.equal(flow.serviceInstalls(), 1)
  assert.equal(flow.minted(), 1)
  assert.equal(flow.statusReads(), 2)
  assert.deepEqual(flow.verified, [{ deviceId: 'current-device', ownerId: 'current-owner' }])
  assert.match(flow.calls[0].script, /MIKKA_NODE_BIN=/)
  assert.deepEqual(flow.calls.slice(1).map(call => call.script), [
    "mikka daemon service install --server 'https://example.com/mikka' --device-type laptop --owner-id 'current-owner' --data-dir '/tmp/test-profile' --dev",
    "mikka daemon login --server 'https://example.com/mikka' --registration-token-stdin --owner-id 'current-owner' --data-dir '/tmp/test-profile' --dev",
  ])
  assert.deepEqual(flow.calls.filter(call => call.input).map(call => call.input), ['private-registration-token\n'])
  assert.equal(JSON.stringify(flow.installer.state()).includes('private-registration-token'), false)
  assert.equal(flow.calls.some(call => call.script.includes('private-registration-token')), false)
  assert.equal(flow.calls.some(call => call.script.includes('mikka daemon status')), false)
  assert.equal(flow.installer.state()?.step, 'connect')
})

test('recovered daemon registration denial fails without another install or credential attempt', { timeout: 5_000 }, async t => {
  const flow = recoveredUnregistered({ denied: true })
  await flow.installer.start('current-owner', 'repair')
  await t.waitFor(() => assert.equal(flow.installer.state()?.status, 'failed'))
  assert.equal(flow.installer.state()?.step, 'connect')
  assert.equal(flow.installer.state()?.error?.cause, 'connection_failed')
  assert.match(flow.installer.state()?.reason ?? '', /Sign in to register a device/)
  assert.equal(flow.serviceInstalls(), 1)
  assert.equal(flow.minted(), 1)
  assert.equal(flow.calls.some(call => call.script.startsWith('npm ') || call.script.startsWith('mikka daemon login')), false)
  assert.deepEqual(flow.verified, [])
})

test('recovered daemon registration still rejects a device owned by another account', { timeout: 5_000 }, async t => {
  const flow = recoveredUnregistered({ owned: false })
  await flow.installer.start('current-owner', 'repair')
  await t.waitFor(() => assert.equal(flow.installer.state()?.status, 'failed'))
  assert.equal(flow.installer.state()?.step, 'connect')
  assert.equal(flow.installer.state()?.error?.cause, 'connection_failed')
  assert.match(flow.installer.state()?.reason ?? '', /Device does not belong to the signed-in account/)
  assert.equal(flow.serviceInstalls(), 1)
  assert.equal(flow.minted(), 1)
  assert.deepEqual(flow.verified, [{ deviceId: 'current-device', ownerId: 'current-owner' }])
  assert.equal(flow.installer.state()?.deviceId, undefined)
})

test('repair does not replace a starting or unconfirmed credential based on the initial server state', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const signedIn of [true, undefined]) {
    const scripts: string[] = []
    let reads = 0, minted = 0
    const installer = new LocalInstaller(
      ownerId => ({ ownerId, serverUrl: 'https://example.com/mikka', dataDir: '/tmp/test-profile' }),
      async () => {
        minted++; throw new Error('must not mint while a credential may exist')
      },
      async (deviceId, ownerId) => deviceId === 'current-device' && ownerId === 'current-owner',
      'dev',
      async (_command, args) => {
        scripts.push(args[1])
        return ''
      },
      '/home/nobody',
      undefined,
      async () => ++reads === 1
        ? { server: 'unregistered', signedIn, deviceId: 'current-device' }
        : { server: 'online', signedIn: true, deviceId: 'current-device' },
    )
    await installer.start('current-owner', 'repair')
    await settle(t, installer)
    assert.equal(installer.state()?.status, 'online')
    assert.equal(minted, 0)
    assert.equal(reads, 2)
    assert.equal(scripts.filter(script => script.startsWith('mikka daemon service install')).length, 1)
    assert.equal(scripts.some(script => script.startsWith('mikka daemon login') || script.startsWith('npm ') || script.startsWith('mikka daemon status')), false)
  }
})
