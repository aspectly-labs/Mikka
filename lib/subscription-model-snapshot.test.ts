import assert from 'node:assert/strict'
import { before,test,mock } from 'node:test'
import { MockLanguageModelV4 } from 'ai/test'
import { SubscriptionRefusal } from '@mikka/protocol/subscription'
import type { SubscriptionService } from './subscription-service'
import type { HostedRuntimeSnapshot } from './subscription-model-snapshot'
const defaults:Array<{scope:unknown;model:string;pro?:true;effort?:unknown}>=[]
const admit = mock.fn(async () => {})
mock.module(new URL('./model-admission/runtime.ts',import.meta.url).href,{namedExports:{assertSubscriptionModelTransport:admit}})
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
  const binding = { id:id(3),ownerId:'alice',consumerId:id(1),workspaceId:id(2),connectionId:id(4),connectionRevision:7,modelId:'fixture-model',route:'claude_cpa' as const }
  const connection = { id:id(4),ownerId:'alice',workspaceId:id(2),epoch:'7',state:'connected' }
  let calls = 0
  const reads = { binding: 0, connection: 0, pair: 0 }
  const model = new MockLanguageModelV4({ doGenerate:async () => { calls++; throw new Error('synthetic model invoked') } })
  const construct = mock.fn(async (..._args: Parameters<SubscriptionService['model']>) => model)
  const service = { repository:{
    binding:async (_owner:string,key:string) => { reads.binding++; assert.equal(key,id(3));return { ...binding } },
    connection:async () => { reads.connection++; return { ...connection } },
    bindingConnection:async (owner:string,key:string) => { reads.pair++; assert.equal(owner,'alice');assert.equal(key,id(3));return { binding:{ ...binding },connection:{ ...connection } } },
  },model:construct } as unknown as SubscriptionService
  const deps = { service:() => service,workspace:mock.fn(async (_owner:string,_workspace:string) => {}) }
  return { binding,connection,deps,reads,construct,model,calls:() => calls }
}
test('an unverified managed subscription transport fails before model construction without default fallback',async()=>{
  const f=fixture()
  const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
  admit.mock.mockImplementationOnce(async () => { throw new Error('modelRouteDenied') })
  await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps),/modelRouteDenied/)
  assert.equal(f.construct.mock.callCount(),0)
})
test('first selection freezes authoritative model, route, owner, consumer, workspace, connection and epoch', async () => {
  const f=fixture()
  const result=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'}, {type:'subscription',bindingId:id(3)},f.deps)
  await assert.rejects(resolveFrozenHostedModel(scope,{...result,pro:true},f.deps),/model_pro_unavailable/)
  assert.deepEqual(result,saved)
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
test('replay verifies the saved binding and refuses changed model, epoch, route, consumer or connection instead of reselecting', async () => {
  for(const mutation of ['id','ownerId','workspaceId','modelId','connectionRevision','consumerId','connectionId','route'] as const) {
    const f=fixture();const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
    Object.assign(f.binding,{[mutation]:mutation==='connectionRevision'?8:'changed'})
    await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps),{code:'binding_mismatch'})
    assert.equal(f.construct.mock.callCount(),0)
    assert.equal(f.calls(),0)
  }
})
test('each cached model call rechecks saved authority after disconnect or reconnect', async () => {
  for(const mode of ['disconnect','reconnect']) {
    const f=fixture();const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
    const model=await resolveFrozenHostedModel(scope,frozen,f.deps)
    assert.notEqual(typeof model,'string')
    if(mode==='disconnect')f.connection.state='disconnected';else f.connection.epoch='8'
    await assert.rejects(async () => (model as MockLanguageModelV4).doGenerate({prompt:[]}),{code:'binding_mismatch'})
    await assert.rejects(async () => (model as MockLanguageModelV4).doStream({prompt:[]}),{code:'binding_mismatch'})
    assert.equal(f.calls(),0)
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
  const signal=AbortSignal.abort('private cancellation reason')
  for (const runtime of [saved,{harness:'ai_sdk',model:'default'}]) {
    await assert.rejects(resolveFrozenHostedModel(scope,runtime,f.deps,signal),{name:'AbortError',message:'Model resolution cancelled'})
  }
  assert.equal(backend.mock.callCount(),0)
  assert.equal(defaults.length,before)
  assert.equal(f.calls(),0)
})
test('backend, binding and workspace refusals stop replay before construction or fallback', async () => {
  const before=defaults.length
  const unavailable=fixture()
  unavailable.deps.service=() => { throw new SubscriptionRefusal('backend_unavailable') }
  await assert.rejects(resolveFrozenHostedModel(scope,saved,unavailable.deps),{code:'backend_unavailable'})
  const missing=fixture()
  missing.deps.service().repository.bindingConnection=async () => { throw new SubscriptionRefusal('binding_required') }
  await assert.rejects(resolveFrozenHostedModel(scope,saved,missing.deps),{code:'binding_required'})
  assert.equal(missing.deps.workspace.mock.callCount(),0)
  assert.equal(missing.construct.mock.callCount(),0)
  const denied=fixture()
  denied.deps.workspace.mock.mockImplementationOnce(async () => { throw new Error('workspaceAccessDenied') })
  await assert.rejects(resolveFrozenHostedModel(scope,saved,denied.deps),/workspaceAccessDenied/)
  assert.equal(denied.construct.mock.callCount(),0)
  assert.equal(defaults.length,before)
})
test('cancellation stops resolution at each authorization and construction step without fallback', async () => {
  const before=defaults.length
  for (const [stage,pairs,workspaces,models] of [
    ['admission',0,0,0], ['binding',1,0,0], ['workspace',1,1,0], ['model',1,1,1], ['recheck',2,1,1],
  ] as const) {
    const f=fixture(), controller=new AbortController()
    const repository=f.deps.service().repository, read=repository.bindingConnection.bind(repository)
    repository.bindingConnection=async (...args) => {
      const pair=await read(...args)
      if (stage === (f.reads.pair===1 ? 'binding' : 'recheck')) controller.abort()
      return pair
    }
    if (stage==='admission') admit.mock.mockImplementationOnce(async () => controller.abort())
    if (stage==='workspace') f.deps.workspace.mock.mockImplementationOnce(async () => controller.abort())
    if (stage==='model') f.construct.mock.mockImplementationOnce(async () => { controller.abort(); return f.model })
    await assert.rejects(resolveFrozenHostedModel(scope,saved,f.deps,controller.signal),{name:'AbortError'},stage)
    assert.deepEqual([f.reads.pair,f.deps.workspace.mock.callCount(),f.construct.mock.callCount()],[pairs,workspaces,models],stage)
  }
  assert.equal(defaults.length,before)
})
test('Coordinator freezes an owned connected binding with distinct replay identity',async()=>{
  const f=fixture(),coordinatorScope={...scope,botId:null}
  const frozen=await freezeHostedModelSelection(coordinatorScope,{harness:'ai_sdk',model:null},{type:'subscription',bindingId:id(3)},f.deps)
  assert.equal(frozen.modelSelection?.coordinator,true)
  assert.notEqual(typeof await resolveFrozenHostedModel(coordinatorScope,frozen,f.deps),'string')
  await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps))
  await assert.rejects(resolveFrozenHostedModel({...coordinatorScope,workspaceId:id(99)},frozen,f.deps))
})

test('one fresh binding/connection projection is read at every existing frozen verification boundary', async () => {
  const f=fixture()
  const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
  Object.assign(f.reads,{binding:0,connection:0,pair:0})
  f.deps.workspace.mock.resetCalls()
  const signal=new AbortController().signal
  const model=await resolveFrozenHostedModel(scope,frozen,f.deps,signal)
  assert.deepEqual(f.deps.workspace.mock.calls.map(call => call.arguments),[['alice',id(2)]])
  assert.equal(f.construct.mock.callCount(),1)
  const [use,forwarded]=f.construct.mock.calls[0].arguments
  assert.deepEqual(use,{ownerId:'alice',workspaceId:id(2),consumerId:id(1),bindingId:id(3),execution:'model'})
  assert.equal(forwarded,signal)
  assert.deepEqual(f.reads,{binding:0,connection:0,pair:2},'before and after resolution each get a fresh pair')
  await assert.rejects(async () => (model as MockLanguageModelV4).doGenerate({prompt:[]}),/synthetic model invoked/)
  assert.equal(f.reads.pair,3,'the real call boundary is a third fresh read, never the resolution snapshot')
  f.connection.epoch='8'
  await assert.rejects(async () => (model as MockLanguageModelV4).doGenerate({prompt:[]}),{code:'binding_mismatch'})
  assert.equal(f.reads.pair,4)
  assert.equal(f.calls(),1,'a later revoked call never invokes the model')
})

test('a binding mismatch retains precedence over a missing joined connection', async () => {
  const f=fixture()
  const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
  f.deps.service().repository.bindingConnection=async () => ({binding:{...f.binding,modelId:'changed'},connection:null})
  await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps),{code:'binding_mismatch'})
  f.deps.service().repository.bindingConnection=async () => ({binding:{...f.binding},connection:null})
  await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps),{code:'account_unavailable'})
  assert.equal(f.calls(),0)
})

test('revocation during asynchronous model resolution is caught by the fresh post-resolution projection', async () => {
  const f=fixture()
  const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
  const service=f.deps.service(), construct=service.model.bind(service)
  service.model=async (...args) => { const model=await construct(...args);f.connection.state='disconnected';return model }
  await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps),{code:'binding_mismatch'})
  assert.equal(f.reads.pair,2)
  assert.equal(f.calls(),0)
})
