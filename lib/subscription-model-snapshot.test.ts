import assert from 'node:assert/strict'
import { before,test,mock } from 'node:test'
import { MockLanguageModelV4 } from 'ai/test'
import type { SubscriptionService } from './subscription-service'
import type { HostedRuntimeSnapshot } from './subscription-model-snapshot'
const defaults:Array<{scope:unknown;model:string;pro?:true;effort?:unknown}>=[]
let managedSubscriptionDenied = false
mock.module(new URL('./model-admission/runtime.ts',import.meta.url).href,{namedExports:{assertSubscriptionModelTransport:async()=>{if(managedSubscriptionDenied)throw new Error('modelRouteDenied')}}})
mock.module(new URL('./abuse/resolve.ts',import.meta.url).href,{namedExports:{resolveDefaultHostedModel:async(scope:unknown,model:string,_tier?:unknown,effort?:unknown,pro?:true)=>{defaults.push({scope,model,pro,effort});return {modelId:model}}}})
let freezeHostedModelSelection:typeof import('./subscription-model-snapshot')['freezeHostedModelSelection'],resolveFrozenHostedModel:typeof import('./subscription-model-snapshot')['resolveFrozenHostedModel']
before(async()=>{({freezeHostedModelSelection,resolveFrozenHostedModel}=await import('./subscription-model-snapshot'))})

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12,'0')}`
const scope = { ownerId:'alice',botId:id(1),workspaceId:id(2) }
function fixture() {
  managedSubscriptionDenied = false
  const binding = { id:id(3),ownerId:'alice',consumerId:id(1),workspaceId:id(2),connectionId:id(4),connectionRevision:7,modelId:'fixture-model',route:'claude_cpa' as const }
  const connection = { id:id(4),ownerId:'alice',workspaceId:id(2),epoch:'7',state:'connected' }
  let calls = 0
  const reads = { binding: 0, connection: 0, pair: 0 }
  const model = new MockLanguageModelV4({ doGenerate:async () => { calls++; throw new Error('synthetic model invoked') } })
  const service = { repository:{
    binding:async (_owner:string,key:string) => { reads.binding++; assert.equal(key,id(3));return { ...binding } },
    connection:async () => { reads.connection++; return { ...connection } },
    bindingConnection:async (_owner:string,key:string) => { reads.pair++; assert.equal(key,id(3));return { binding:{ ...binding },connection:{ ...connection } } },
  },model:async () => model } as unknown as SubscriptionService
  const deps = { service:() => service,workspace:async () => {} }
  return { binding,connection,deps,reads,calls:() => calls }
}
test('an unverified managed subscription transport fails before model construction without default fallback',async()=>{
  const f=fixture()
  const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
  const service=f.deps.service()
  let models=0
  f.deps.service=()=>({...service,model:async()=>{models++;throw new Error('must not construct')}} as unknown as SubscriptionService)
  managedSubscriptionDenied=true
  await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps),/modelRouteDenied/)
  assert.equal(models,0)
})
test('first selection freezes authoritative model, route, owner, consumer, workspace, connection and epoch', async () => {
  const f=fixture()
  const result=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'}, {type:'subscription',bindingId:id(3)},f.deps)
  await assert.rejects(resolveFrozenHostedModel(scope,{...result,pro:true},f.deps),/model_pro_unavailable/)
  assert.deepEqual(result,{harness:'ai_sdk',model:'fixture-model',modelSelection:{type:'subscription',bindingId:id(3),ownerId:'alice',consumerId:id(1),workspaceId:id(2),connectionId:id(4),connectionRevision:7,modelId:'fixture-model',route:'claude_cpa'}})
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
  for(const mutation of ['modelId','connectionRevision','consumerId','connectionId','route'] as const) {
    const f=fixture();const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
    Object.assign(f.binding,{[mutation]:mutation==='connectionRevision'?8:'changed'})
    await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps))
    assert.equal(f.calls(),0)
  }
})
test('each cached model call rechecks saved authority after disconnect or reconnect', async () => {
  for(const mode of ['disconnect','reconnect']) {
    const f=fixture();const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
    const model=await resolveFrozenHostedModel(scope,frozen,f.deps)
    assert.notEqual(typeof model,'string')
    if(mode==='disconnect')f.connection.state='disconnected';else f.connection.epoch='8'
    await assert.rejects(async () => (model as MockLanguageModelV4).doGenerate({prompt:[]}))
    assert.equal(f.calls(),0)
  }
})
test('abort and malformed explicit snapshot fail closed without provider calls', async () => {
  const f=fixture();const frozen=await freezeHostedModelSelection(scope,{harness:'ai_sdk',model:'default'},{type:'subscription',bindingId:id(3)},f.deps)
  const controller=new AbortController();controller.abort()
  await assert.rejects(resolveFrozenHostedModel(scope,frozen,f.deps,controller.signal),{name:'AbortError'})
  await assert.rejects(resolveFrozenHostedModel(scope,{...frozen,modelSelection:null} as unknown as HostedRuntimeSnapshot,f.deps))
  assert.equal(f.calls(),0)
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
  const model=await resolveFrozenHostedModel(scope,frozen,f.deps)
  assert.deepEqual(f.reads,{binding:1,connection:0,pair:2},'before and after resolution each get a fresh pair; ordinary model resolution retains its binding guard')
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
