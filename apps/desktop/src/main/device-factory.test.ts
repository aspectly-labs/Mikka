import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deviceModels, configureDeviceFactory } from './device-factory'

const selected = { id: 'qwen:7b', url: 'http://127.0.0.1:11434/v1' }
const profile = { deviceId: 'device', ownerId: 'owner', serverUrl: 'https://team.test/mikka', dataDir: 'scoped' }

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

type Config = Parameters<typeof configureDeviceFactory>[0]
function fixture(state = 'stopped') {
  const commands: string[][] = []
  const options: Config = {
    verify: async () => profile, locale: 'zh-CN', discover: async () => [selected],
    ask: async () => ({response:0}),
    run: async (args, io, scope) => {
      assert.deepEqual(scope, profile)
      commands.push(args)
      io.out(JSON.stringify({ ...scope, state: args[0] === 'status' ? state : args[0] === 'start' ? 'running' : 'stopped',
        model: selected.id }))
      return 0
    },
  }
  return { options, commands }
}

test('anonymous, expired, wrong-account or unavailable devices cannot trigger model discovery', async () => {
  const {options,commands}=fixture()
  let scans=0
  options.discover=async()=>{scans++; return []}
  assert.equal(await configureDeviceFactory({...options,verify:async()=>null}), false)
  assert.deepEqual(commands,[])
  for(const other of [{ownerId:'other'}, {serverUrl: 'https://other.test'}, {deviceId: 'other'}, {state:'unavailable'}]) {
    const run:Config['run']=async (_args,io)=>{
      io.out(JSON.stringify({...profile,state:'stopped',...other}))
      return 0
    }
    assert.equal(await configureDeviceFactory({...options,run}),false)
  }
  assert.equal(scans,0)
})

test('a server switch with the same user id while the native chooser is open cancels startup', async () => {
  const {options,commands}=fixture()
  let active=profile
  options.verify=async()=>active
  options.ask=async()=>{
    active={...profile,serverUrl:'https://new.test/mikka'}
    return {response:0}
  }
  assert.equal(await configureDeviceFactory(options),false)
  assert.deepEqual(commands,[['status','--json']])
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
