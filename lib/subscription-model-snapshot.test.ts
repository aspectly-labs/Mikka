import assert from 'node:assert/strict'
import { before,test,mock } from 'node:test'
import { fixtureSubscriptionAccount } from '../tests/fixtures/subscription-chat'
import { SubscriptionRefusal } from '@mikka/protocol/subscription'
import { SubscriptionService } from './subscription-service'
import type { HostedRuntimeSnapshot } from './subscription-model-snapshot'
const defaults:Array<{scope:unknown;model:string;pro?:true;effort?:unknown}>=[]
mock.module(new URL('./abuse/resolve.ts',import.meta.url).href,{namedExports:{resolveDefaultHostedModel:async(scope:unknown,model:string,_tier?:unknown,effort?:unknown,pro?:true)=>{defaults.push({scope,model,pro,effort});return {modelId:model}}}})
let freezeHostedModelSelection:typeof import('./subscription-model-snapshot')['freezeHostedModelSelection'],resolveFrozenHostedModel:typeof import('./subscription-model-snapshot')['resolveFrozenHostedModel']
before(async()=>{({freezeHostedModelSelection,resolveFrozenHostedModel}=await import('./subscription-model-snapshot'))})

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12,'0')}`
const scope = { ownerId:'alice',botId:id(1),workspaceId:id(2) }
const source = { type:'subscription', bindingId:id(3) } as const
const saved = { harness:'ai_sdk', model:'fixture-model', modelSelection:{
  ...source, ownerId:'alice', consumerId:id(1), workspaceId:id(2), connectionId:id(4), connectionRevision:7, modelId:'fixture-model', route:'claude_cpa',
} } as const
function fixture() {
  const { binding, row: connection, repository } = fixtureSubscriptionAccount()
  Object.assign(binding, { id:id(3), consumerId:id(1), workspaceId:id(2), connectionId:id(4), connectionRevision:7 })
  Object.assign(connection, { id:id(4), workspaceId:id(5), epoch:'7' })
  const workspace = mock.fn(async (_owner:string, _workspace:string, _consumer?:string) => {})
  const admit = mock.fn(async (..._args: Parameters<SubscriptionService['admitModel']>) => {})
  const worker = mock.fn(() => { throw new Error('unexpected worker or transport') })
  const service = new SubscriptionService(repository, worker, { ready: () => true, nativeIsolation: 'none' }, undefined, workspace, admit, undefined, worker)
  return { binding, connection, repository, admit, worker, deps: { service: () => service, workspace } }
}
test('first selection freezes authoritative model, route, owner, consumer, workspace, connection and epoch', async () => {
  const f=fixture()
  const result=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'}, {type:'subscription',bindingId:id(3)},f.deps)
  await assert.rejects(resolveFrozenHostedModel(scope,{...result,pro:true},f.deps),/model_pro_unavailable/)
  assert.deepEqual(result,saved)
  f.deps.workspace.mock.mockImplementationOnce(async () => { f.connection.epoch = '8' })
  await assert.rejects(freezeHostedModelSelection(scope, { harness: 'ai_sdk', model: null }, source, f.deps), { code: 'binding_mismatch' })
})
test('default stays frozen and never constructs a subscription backend', async () => {
  const f=fixture();f.deps.service=() => {throw new Error('backend called')}
  const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'original-default'},undefined,f.deps)
  await assert.rejects(resolveFrozenHostedModel(scope,{...frozen,pro:true,effort:'high'},f.deps),/model_pro_unavailable/)
  await resolveFrozenHostedModel(scope,{...frozen,model:'fixture/pro',pro:true},f.deps)
  assert.deepEqual(defaults.at(-1),{scope,model:'fixture/pro',pro:true,effort:undefined})
  assert.equal((await resolveFrozenHostedModel(scope,{...frozen,effort:'high'},f.deps) as {modelId:string}).modelId,'original-default')
  assert.deepEqual(defaults.at(-1),{scope,model:'original-default',pro:undefined,effort:'high'})
})
test('internal coordinator key, foreign scope and native route cannot become a hosted subscription selection', async () => {
  for(const changed of [{...scope,botId:null,workspaceId:null},{...scope,botId:'coordinator'},{...scope,ownerId:'other'}]) {
    await assert.rejects(freezeHostedModelSelection(changed,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},fixture().deps))
  }
  await assert.rejects(freezeHostedModelSelection(scope,{harness:'codex',model:'default'},{type:'subscription',bindingId:id(3)},fixture().deps))
})
test('resolution and both cached SDK methods require the exact frozen binding and connected epoch', async () => {
  for (const [mutation, change] of Object.entries({
    id: { id: id(6) }, owner: { ownerId: 'other' }, workspace: { workspaceId: id(6) }, consumer: { consumerId: id(6) },
    model: { modelId: 'another-model' }, route: { route: 'codex_cpa' }, account: { connectionId: id(6) },
    revision: { connectionRevision: 8 }, disconnect: {}, reconnect: {},
  })) {
    const f = fixture()
    const model = await resolveFrozenHostedModel(scope, saved, f.deps)
    Object.assign(f.binding, change)
    // A replacement can be internally valid and still differ from the frozen selection.
    f.connection.id = f.binding.connectionId
    f.connection.epoch = String(f.binding.connectionRevision)
    if (mutation === 'route') { f.connection.provider = 'codex'; f.connection.quota.vendor = 'codex' }
    if (mutation === 'disconnect') f.connection.state = 'disconnected'
    if (mutation === 'reconnect') f.connection.epoch = '8'
    await assert.rejects(resolveFrozenHostedModel(scope, saved, f.deps), { code:'binding_mismatch' }, mutation)
    await assert.rejects(async () => model.doGenerate({ prompt: [] }), { code:'binding_mismatch' }, mutation)
    await assert.rejects(async () => model.doStream({ prompt: [] }), { code:'binding_mismatch' }, mutation)
    assert.equal(f.worker.mock.callCount(), 0)
  }
})
test('malformed or pre-cancelled selections never reach a backend or a paid default', async () => {
  const f=fixture(), before=defaults.length
  const backend=mock.fn(f.deps.service)
  f.deps.service=backend
  for (const input of [null, {}, {...source,ownerId:'other'}, {...source,accessToken:'synthetic'}, {...source,bindingId:'invalid'}]) {
    await assert.rejects(freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},input,f.deps),{code:'binding_mismatch'})
  }
  await assert.rejects(resolveFrozenHostedModel(scope,{...saved,modelSelection:null} as unknown as HostedRuntimeSnapshot,f.deps))
  const key = { type: 'api_key', ownerId: scope.ownerId, consumerId: scope.botId, workspaceId: scope.workspaceId, keyId: id(4), modelId: saved.model }
  for (const modelSelection of [
    { ...saved.modelSelection, afterPoints: true }, { ...key, afterPoints: true },
    { ...key, afterQuota: { subscription: 'codex', plan: null, keyProvider: 'openai', keyName: 'private' } },
  ]) {
    await assert.rejects(resolveFrozenHostedModel(scope, { ...saved, modelSelection } as HostedRuntimeSnapshot, f.deps),
      { name: 'ZodError' })
  }
  const signal=AbortSignal.abort('private cancellation reason')
  for (const runtime of [saved,{harness:'ai_sdk',model:'default'}]) {
    await assert.rejects(resolveFrozenHostedModel(scope,runtime,f.deps,signal),{name:'AbortError',message:'Model resolution cancelled'})
  }
  assert.equal(backend.mock.callCount(),0)
  assert.equal(defaults.length,before)
})
test('backend, binding, membership and route refusals stop replay without fallback', async () => {
  const before = defaults.length
  const unavailable = fixture()
  unavailable.deps.service = () => { throw new SubscriptionRefusal('backend_unavailable') }
  await assert.rejects(resolveFrozenHostedModel(scope, saved, unavailable.deps), { code: 'backend_unavailable' })
  const missing = fixture()
  missing.repository.bindingConnection = async () => { throw new SubscriptionRefusal('binding_required') }
  await assert.rejects(resolveFrozenHostedModel(scope, saved, missing.deps), { code: 'binding_required' })
  assert.equal(missing.deps.workspace.mock.callCount(), 0)
  const denied = fixture()
  denied.deps.workspace.mock.mockImplementationOnce(async () => { throw new Error('workspaceAccessDenied') })
  await assert.rejects(resolveFrozenHostedModel(scope, saved, denied.deps), /workspaceAccessDenied/)
  denied.admit.mock.mockImplementationOnce(async () => { throw new Error('modelRouteDenied') })
  await assert.rejects(resolveFrozenHostedModel(scope, saved, denied.deps), /modelRouteDenied/)
  assert.equal(denied.worker.mock.callCount(), 0)
  assert.equal(defaults.length, before)
})
test('cancellation stops resolution at each authorization step without fallback', async () => {
  const before = defaults.length
  for (const [stage, expectedReads] of [['admission', 0], ['binding', 1], ['workspace', 1], ['recheck', 2]] as const) {
    const f = fixture(), controller = new AbortController()
    if (stage === 'admission') f.admit.mock.mockImplementationOnce(async () => controller.abort('private cancellation reason'))
    if (stage === 'workspace') f.deps.workspace.mock.mockImplementationOnce(async () => controller.abort('private cancellation reason'))
    const read = f.repository.bindingConnection
    let reads = 0
    f.repository.bindingConnection = async (...args) => {
      const pair = await read(...args)
      if (stage === (++reads === 1 ? 'binding' : 'recheck')) controller.abort('private cancellation reason')
      return pair
    }
    await assert.rejects(resolveFrozenHostedModel(scope, saved, f.deps, controller.signal), { name: 'AbortError', message: 'Model resolution cancelled' }, stage)
    assert.equal(f.admit.mock.calls[0].arguments[3], controller.signal)
    assert.equal(reads, expectedReads, stage)
    assert.equal(f.worker.mock.callCount(), 0)
  }
  assert.equal(defaults.length, before)
})
test('Coordinator freezes an owned connected binding with distinct replay identity',async()=>{
  const f=fixture(),coordinatorScope={...scope,botId:null}
  const frozen=await freezeHostedModelSelection(coordinatorScope,{harness:'ai_sdk',model:null},{type:'subscription',bindingId:id(3)},f.deps)
  assert.equal(frozen.modelSelection?.coordinator,true)
  assert.notEqual(typeof await resolveFrozenHostedModel(coordinatorScope,frozen,f.deps),'string')
  await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps))
  await assert.rejects(resolveFrozenHostedModel({...coordinatorScope,workspaceId:id(99)},frozen,f.deps))
})

test('a binding mismatch retains precedence over a missing joined connection', async () => {
  const f=fixture()
  const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
  f.repository.bindingConnection=async () => ({binding:{...f.binding,modelId:'changed'},connection:null})
  await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps),{code:'binding_mismatch'})
  f.repository.bindingConnection=async () => ({binding:{...f.binding},connection:null})
  await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps),{code:'account_unavailable'})
})

test('a disconnect during the membership check stops asynchronous resolution', async () => {
  const f = fixture()
  f.deps.workspace.mock.mockImplementationOnce(async () => { f.connection.state = 'disconnected' })
  await assert.rejects(resolveFrozenHostedModel(scope, saved, f.deps), { code: 'binding_mismatch' })
  assert.equal(f.worker.mock.callCount(), 0)
})
