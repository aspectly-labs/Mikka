import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runLocalCli } from '@mikka/daemon/local-cli'
import { createLogger } from '@mikka/daemon/log'
import { daemonPaths } from '@mikka/daemon/paths'
import { RpcServer, type RpcHandlers } from '@mikka/daemon/rpc-server'
import { DAEMON_PROTOCOL_VERSION, type DaemonRpcParams } from '@mikka/protocol'
import { deviceModels, configureDeviceFactory, localModelBaseUrl } from './device-factory'

const selected = { id: 'qwen:7b', url: 'http://127.0.0.1:11434/v1' }
const binding = { deviceId: 'device', ownerId: 'owner', serverUrl: 'https://team.test/mikka' }
const profile = { ...binding, dataDir: 'scoped' }
const offline = { ...binding, state: 'unavailable' as const, model: selected.id, error: 'localModelUnavailable' }

test('native discovery only reads direct loopback model lists, with no redirects or credentials', async () => {
  const calls: string[] = []
  assert.deepEqual(await deviceModels(async (url, init) => {
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.headers, undefined)
    calls.push(String(url))
    if (String(url).includes(':1234/')) return new Response(null, { status: 503 })
    return Response.json({ data: [{ id: selected.id }, { id: '--server' }, { id: selected.id }, { id: 'foo\nbar' }] })
  }), [selected])
  assert.deepEqual(calls, ['http://127.0.0.1:11434/v1/models', 'http://127.0.0.1:1234/v1/models'])
})

test('loopback model URLs accept any 127.0.0.1/localhost/[::1] port > 1023 at /v1 and reject everything else', async () => {
  assert.equal(localModelBaseUrl('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1')
  assert.equal(localModelBaseUrl('http://localhost:8000/v1/'), 'http://localhost:8000/v1')
  assert.equal(localModelBaseUrl('http://[::1]:65535/v1'), 'http://[::1]:65535/v1')
  assert.equal(localModelBaseUrl('http://127.0.0.1:1024/v1'), 'http://127.0.0.1:1024/v1')
  for (const invalid of [
    'http://127.0.0.1:1023/v1',
    'http://127.0.0.1:80/v1',
    'http://127.0.0.1/v1',
    'http://127.0.0.1:70000/v1',
    'https://127.0.0.1:8080/v1',
    'http://192.168.1.2:8080/v1',
    'http://example.com:8080/v1',
    'http://127.0.0.1:8080/v2',
    'http://127.0.0.1:8080/',
    'http://user:pass@127.0.0.1:8080/v1',
    'http://127.0.0.1:8080/v1?key=1',
    'http://127.0.0.1:8080/v1#frag',
    'not-a-url',
  ]) assert.equal(localModelBaseUrl(invalid), null, invalid)

  const calls: string[] = []
  const models = await deviceModels(async url => {
    calls.push(String(url))
    return Response.json({ data: [{ id: 'custom-model' }] })
  }, [
    'http://localhost:8080/v1/',
    'http://[::1]:9000/v1',
    'http://192.168.1.9:8080/v1',
    'http://127.0.0.1:80/v1',
  ])
  assert.deepEqual(calls, ['http://localhost:8080/v1/models', 'http://[::1]:9000/v1/models'])
  assert.deepEqual(models, [
    { id: 'custom-model', url: 'http://localhost:8080/v1' },
    { id: 'custom-model', url: 'http://[::1]:9000/v1' },
  ])
})

type Config = Parameters<typeof configureDeviceFactory>[0]
function fixture(state = 'stopped') {
  const commands: string[][] = []
  const options: Config = {
    verify: async () => profile, locale: 'zh-CN', discover: async () => [selected],
    ask: async () => ({response:0}),
    run: async (args, io, scope) => {
      assert.deepEqual(scope, profile)
      commands.push(args)
      const current = args[0] === 'status' ? state : args[0] === 'start' ? 'running' : 'stopped'
      if (current === 'unavailable') { io.out(JSON.stringify(offline)); return 1 }
      io.out(JSON.stringify({ ...binding, state: current, model: current === 'stopped' ? null : selected.id }))
      return 0
    },
  }
  return { options, commands }
}

test('unverified devices cannot offer recovery or trigger model discovery', async () => {
  const { options, commands } = fixture()
  options.ask = async box => { assert.equal(box.type, 'warning'); return { response: 0 } }
  options.discover = async () => assert.fail('unexpected model discovery')
  assert.equal(await configureDeviceFactory({ ...options, verify: async () => null }), false)
  assert.deepEqual(commands, [])
  for (const other of [{ ownerId: 'other' }, { serverUrl: 'https://team.test/other' }, { deviceId: 'other' }]) {
    for (const [result, code] of [[{ ...binding, state: 'stopped', model: null }, 0], [offline, 1]] as const) {
      const run: Config['run'] = async (_args, io) => {
        io.out(JSON.stringify({ ...result, ...other }))
        return code
      }
      assert.equal(await configureDeviceFactory({ ...options, run }), false)
    }
  }
  for (const failure of [
    { ...offline, model: null }, { ...offline, error: 'localServiceUnavailable' },
    { state: 'unavailable', ownerId: null, deviceId: null, serverUrl: null, model: null, error: 'localSignInRequired' },
  ]) {
    const run: Config['run'] = async (_args, io) => { io.out(JSON.stringify(failure)); return 1 }
    assert.equal(await configureDeviceFactory({ ...options, run }), false)
  }
})

test('an offline or missing local model can be stopped or replaced through the signed-in daemon', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mikka-model-'))
  const paths = daemonPaths(dataDir)
  const secret = 'fixture-device-factory-secret'
  const requests: DaemonRpcParams<'device.foreman'>[] = []
  let error = offline.error
  const foreman: RpcHandlers['device.foreman'] = request => {
    requests.push(request)
    if (request.action === 'status') return { ...offline, error }
    if (request.action === 'stop') return { ...binding, state: 'stopped', model: null }
    return { ...binding, state: 'running', model: request.model ?? null }
  }
  const daemon = new RpcServer({
    socketPath: paths.socket, secret, log: createLogger(),
    hello: () => ({ protocolVersion: DAEMON_PROTOCOL_VERSION, daemonVersion: '0.0.0-fixture', pid: process.pid }),
    handlers: { 'device.foreman': foreman } as RpcHandlers,
  })
  t.after(async () => { await daemon.close(); rmSync(dataDir, { recursive: true, force: true }) })
  writeFileSync(paths.secret, secret, { mode: 0o600 })
  await daemon.listen()

  const options: Config = {
    verify: async () => ({ ...binding, dataDir }), locale: 'en', run: runLocalCli,
    discover: async () => assert.fail('stop must work with all local model servers offline'),
    ask: async box => {
      assert.deepEqual(box.buttons, ['Change model', 'Stop on this device', 'Cancel'])
      assert.equal(box.detail, selected.id + ' · ' + binding.serverUrl)
      assert.equal(box.message, 'Local model unavailable')
      return { response: 1 }
    },
  }
  assert.equal(await configureDeviceFactory(options), true)
  assert.deepEqual(requests.splice(0), [{ action: 'status', expected: binding }, { action: 'stop', expected: binding }])

  error = 'localModelNotListed'
  const replacement = { id: 'other:2', url: 'http://127.0.0.1:1234/v1' }
  options.discover = async () => [replacement]
  options.ask = async () => ({ response: 0 })
  assert.equal(await configureDeviceFactory(options), true)
  assert.deepEqual(requests, [{ action: 'status', expected: binding },
    { action: 'start', expected: binding, model: replacement.id, modelUrl: replacement.url }])
})

test('a server switch with the same user id cancels startup and offline recovery', async () => {
  for (const [state, response] of [['stopped', 0], ['unavailable', 0], ['unavailable', 1]] as const) {
    const { options, commands } = fixture(state)
    let active = profile
    options.verify = async () => active
    if (state === 'unavailable') options.discover = async () => assert.fail('server already changed')
    options.ask = async box => {
      assert.equal(box.type, 'question')
      active = { ...profile, serverUrl: 'https://team.test/other' }
      return { response }
    }
    assert.equal(await configureDeviceFactory(options), false)
    assert.deepEqual(commands, [['status', '--json']])
  }
})

test('an empty local catalogue leaves the configured model untouched', async () => {
  const { options, commands } = fixture('unavailable')
  options.discover = async () => []
  const messages: string[] = []
  options.ask = async box => { messages.push(box.message); return { response: 0 } }
  assert.equal(await configureDeviceFactory(options), false)
  assert.deepEqual(messages, ['本机模型不可用', '无法在本机运行'])
  assert.deepEqual(commands, [['status', '--json']])
})

test('enable, change and stop are bound to the live signed-in device', async () => {
  for(const initial of ['stopped','running']) {
    const {options,commands}=fixture(initial)
    assert.equal(await configureDeviceFactory(options),true)
    assert.deepEqual(commands,[['status','--json'],['start','--model',selected.id,'--model-url',selected.url,'--json']])
  }
  const {options,commands}=fixture('running')
  options.ask=async()=>({response:1})
  options.discover=async()=>assert.fail('stop does not probe any models')
  assert.equal(await configureDeviceFactory(options),true)
  assert.deepEqual(commands,[['status','--json'],['stop','--json']])
})

test('configureDeviceFactory accepts arbitrary loopback ports > 1023 and refuses invalid model URLs', async () => {
  const custom = { id: 'llama3.2:latest', url: 'http://localhost:8080/v1/' }
  const { options, commands } = fixture('stopped')
  options.discover = async () => [custom]
  options.run = async (args, io) => {
    commands.push(args)
    const state = args[0] === 'start' ? 'running' : 'stopped'
    io.out(JSON.stringify({ ...binding, state, model: state === 'running' ? custom.id : null }))
    return 0
  }
  assert.equal(await configureDeviceFactory(options), true)
  assert.deepEqual(commands, [['status', '--json'], ['start', '--model', custom.id, '--model-url', 'http://localhost:8080/v1', '--json']])

  const rejected = fixture('stopped')
  rejected.options.discover = async () => [{ id: 'bad', url: 'http://192.168.1.10:8080/v1' }]
  const warnings: string[] = []
  rejected.options.ask = async box => {
    if (box.type === 'warning') warnings.push(box.message)
    return { response: 0 }
  }
  assert.equal(await configureDeviceFactory(rejected.options), false)
  assert.deepEqual(rejected.commands, [['status', '--json']])
  assert.deepEqual(warnings, ['无法在本机运行'])
})
