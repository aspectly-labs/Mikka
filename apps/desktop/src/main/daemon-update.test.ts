import test from 'node:test'
import assert from 'node:assert/strict'

import { ResponseError } from '@mikka/daemon/client'
import { defaultDataDir } from '@mikka/daemon/paths'

import { updateLocalDaemon, type DaemonUpdateConnect } from './daemon-update'

const env = { HOME: '/home/person', MIKKA_USER_DATA_DIR: '/tmp/mikka-dev-worktree' }
const prodDir = defaultDataDir('prod', { HOME: env.HOME })

function daemon(failure?: Error) {
  const events: string[] = []
  const connect: DaemonUpdateConnect = async dataDir => {
    events.push(dataDir)
    return {
      async request(method) {
        events.push(method)
        await Promise.resolve()
        events.push('settled')
        if (failure) throw failure
        return { state: 'current' }
      },
      close() { events.push('closed') },
    }
  }
  return { connect, events }
}

test('each flavor waits for its own daemon to answer before closing the connection', async () => {
  for (const [flavor, directory] of [['dev', env.MIKKA_USER_DATA_DIR], ['prod', prodDir]] as const) {
    const { connect, events } = daemon()
    await updateLocalDaemon(flavor, { connect, env })
    assert.deepEqual(events, [directory, 'daemon.update', 'settled', 'closed'])
  }
})

test('an older daemon or a dropped socket still closes before the caller handles the error', async () => {
  for (const failure of [new ResponseError(-32601, 'Unknown method daemon.update'), new Error('socket closed')]) {
    const { connect, events } = daemon(failure)
    await assert.rejects(updateLocalDaemon('prod', { connect, env }), failure)
    assert.deepEqual(events, [prodDir, 'daemon.update', 'settled', 'closed'])
  }
})

test('a missing or unreachable daemon rejects after one connection attempt', async () => {
  for (const code of ['ENOENT', 'ECONNREFUSED', 'ETIMEDOUT']) {
    const failure = Object.assign(new Error('daemon unavailable'), { code })
    const attempts: string[] = []
    const connect = async (dir: string) => { attempts.push(dir); throw failure }
    await assert.rejects(updateLocalDaemon('prod', { connect, env }), failure)
    assert.deepEqual(attempts, [prodDir])
  }
})
