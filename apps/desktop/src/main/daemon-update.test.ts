import test from 'node:test'
import assert from 'node:assert/strict'

import { ResponseError } from '@mikka/daemon/client'
import { daemonDataDir } from './daemon-profile'

import { updateLocalDaemon, type DaemonUpdateConnect } from './daemon-update'

const scope = { serverUrl: 'https://app.aspectlylabs.com/mikka', ownerId: 'alice' }
const prodDir = daemonDataDir(scope, 'prod')
const devDir = daemonDataDir(scope, 'dev')
const active = () => true

function daemon(answer: () => Promise<unknown>) {
  const calls: Array<{ dataDir: string; method: string }> = []
  let closed = 0
  const connect: DaemonUpdateConnect = async dataDir => ({
    request: async (method: 'daemon.update') => { calls.push({ dataDir, method }); return answer() as never },
    close: () => { closed++ },
  })
  return { connect, calls, closed: () => closed }
}

test('asks the daemon on this computer to update and passes on its answer', async () => {
  for (const state of ['installing', 'waiting', 'current', 'unmanaged'] as const) {
    const local = daemon(async () => ({ state }))
    assert.equal(await updateLocalDaemon(prodDir, { connect: local.connect, active }), state)
    assert.deepEqual(local.calls.map(call => call.method), ['daemon.update'])
    assert.equal(local.closed(), 1)
  }
})

test('the dev app reaches only the dev daemon; the production app only the production one', async () => {
  const dev = daemon(async () => ({ state: 'unmanaged' }))
  await updateLocalDaemon(devDir, { connect: dev.connect, active })
  const prod = daemon(async () => ({ state: 'current' }))
  await updateLocalDaemon(prodDir, { connect: prod.connect, active })
  assert.equal(dev.calls[0]?.dataDir, devDir)
  assert.equal(prod.calls[0]?.dataDir, prodDir)
  assert.notEqual(dev.calls[0]?.dataDir, prod.calls[0]?.dataDir)
  assert.notEqual(prod.calls[0]?.dataDir, daemonDataDir({ ...scope, ownerId: 'bob' }, 'prod'))
  assert.notEqual(prod.calls[0]?.dataDir, daemonDataDir({ ...scope, serverUrl: 'https://self.example/mikka' }, 'prod'))
})

test('no daemon on this computer: nothing is asked', async () => {
  for (const code of ['ENOENT', 'ECONNREFUSED']) {
    const result = await updateLocalDaemon(prodDir, { connect: async () => { throw Object.assign(new Error('missing'), { code }) }, active })
    assert.equal(result, 'absent')
  }
})

test('an older daemon without daemon.update keeps its own hourly check', async () => {
  const local = daemon(async () => { throw new ResponseError(-32601, 'Unknown method daemon.update') })
  assert.equal(await updateLocalDaemon(prodDir, { connect: local.connect, active }), 'unsupported')
  assert.equal(local.closed(), 1)
})

test('a failed request never throws into the app launch', async () => {
  const local = daemon(async () => { throw new Error('socket closed') })
  assert.equal(await updateLocalDaemon(prodDir, { connect: local.connect, active }), 'failed')
  assert.equal(await updateLocalDaemon(prodDir, { connect: async () => { throw new Error('daemon connect timeout') }, active }), 'failed')
})
test('a pending daemon connection cannot update after account switch', async () => {
  let allowed = true
  const result = await updateLocalDaemon(prodDir, {
    active: () => allowed,
    connect: async () => {
      allowed = false
      return { request: async () => assert.fail('no update after switch'), close: () => {} }
    },
  })
  assert.equal(result, 'absent')
})
