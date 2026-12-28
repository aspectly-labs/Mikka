import assert from 'node:assert/strict'
import test from 'node:test'

test('Cloudflare Eve private preflight covers each effective DSN and stays inert by default', async t => {
  const {registerHooks}=await import('node:module')
  const hooks=registerHooks({resolve(spec,ctx,next){
    const fixture={'cloudflare:workers':'export class WorkerEntrypoint{constructor(ctx,env){this.env=env}}',
      '@cloudflare/containers':'export class Container{}; export class ContainerProxy{}'}
    return spec in fixture ? {url:'data:text/javascript,'+encodeURIComponent(fixture[spec]),shortCircuit:true}:next(spec,ctx)
  }})
  try {
    const {EveService}=await import('../src/entry.mjs')
    const host='ep-owned.foo.neon.tech',dsn='postgresql://u:p@'+host+'/mikka_staging?sslmode=require'
    const env={EVE_ENV_MIKKA_DEPLOYMENT_STAGE:'preview',MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT:host,
      EVE_ENV_MIKKA_DATABASE_URL:dsn,EVE_ENV_DATABASE_URL:dsn,EVE_ENV_WORKFLOW_POSTGRES_URL:dsn}
    const challenge=[123,456,78],f=t.mock.method(globalThis,'fetch',async (url,init)=>{
      assert.equal(url,'https://'+host+'/sql');assert.equal(init.redirect,'manual');assert.equal(init.headers['Neon-Connection-String'],dsn)
      assert.deepEqual(JSON.parse(init.body).params,challenge);return Response.json({rows:[['verified']]})})
    const read=(x,c=challenge)=>new EveService({}, {...env,...x}).scheduledProofStore(c)
    assert.equal(await read({}),true)
    assert.equal(await read({},[1,2,'SELECT']),false);assert.equal(f.mock.callCount(),1)
    for(const name of ['EVE_ENV_MIKKA_DATABASE_URL','EVE_ENV_DATABASE_URL','EVE_ENV_WORKFLOW_POSTGRES_URL','EVE_ENV_MIKKA_DATABASE_URL_UNPOOLED'])
      assert.equal(await read({[name]:dsn.replace(host,'ep-other.foo.neon.tech')}),false)
    assert.equal(await read({MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT:undefined}),false)
    assert.equal(await read({EVE_ENV_MIKKA_DEPLOYMENT_STAGE:'production'}),false)
    f.mock.mockImplementation(async()=>Response.json({rows:[['different']]}));assert.equal(await read({}),false)
    f.mock.mockImplementation(async()=>{throw Error('synthetic fixture secret')})
    await assert.rejects(read({}),error=>error.message==='Preview database witness transport unavailable' && !error.cause)
  } finally {hooks.deregister()}
})

test('actual workerd API and Eve RPC probes can read the fixed service and refuse a redirect without a second request', {timeout:30_000}, async () => {
  const { createRequire } = await import('node:module')
  const { fileURLToPath } = await import('node:url')
  const root=createRequire(new URL('../../../package.json',import.meta.url))
  const { Miniflare, convertV4MiniflareOptions }=createRequire(root.resolve('wrangler'))('miniflare')
  const host='ep-owned.fixture.neon.tech',dsn='postgresql://fixture:private@'+host+'/mikka_staging?sslmode=require'
  const bundle=async path=>(await root('esbuild').build({entryPoints:[fileURLToPath(new URL(path,import.meta.url))],bundle:true,
    format:'esm',platform:'browser',external:['cloudflare:*','node:*'],write:false})).outputFiles[0].text
  const [api,eve]=await Promise.all([bundle('../../api/ingress/worker.mjs'),bundle('../src/entry.mjs')])
  const base={modules:true,compatibilityDate:'2026-09-01',compatibilityFlags:['nodejs_compat']}
  // The SQL fixture is a local workerd service (no external network or credentials).
  const database={...base,name:'preview-database',script:`import {WorkerEntrypoint} from 'cloudflare:workers'; let visits=0,foreign=0;
    export default class extends WorkerEntrypoint { audit(){return [visits,foreign]} async fetch(r){
    if(r.url!=='https://${host}/sql')foreign++;else visits++;
    if(r.url!=='https://${host}/sql'||r.method!=='POST'||!r.headers.has('Neon-Connection-String')) throw Error('unapproved destination');
    const {params}=await r.json(); if(params[0]===7)return Response.redirect('https://other.invalid/',307);
    if(params[0]===8)return new Response(JSON.stringify({rows:[['verified']]}),{status:201});
    return Response.json({rows:[[params[0]===1?'verified':'different']]});
  }}`}
  const common={MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT:host}
  const mf=new Miniflare(convertV4MiniflareOptions({cf:false,host:'127.0.0.1',port:0,workers:[
    {...base,name:'test-entry',script:'export default {}',serviceBindings:{API:'preview-api',DB:'preview-database'}},
    {...base,name:'preview-api',script:api,outboundService:'preview-database',serviceBindings:{EVE_SERVICE:{name:'preview-eve',entrypoint:'EveService'}},
      bindings:{...common,MIKKA_DEPLOYMENT_STAGE:'preview',DATABASE_URL:dsn,MIKKA_DATABASE_URL:dsn}},
    {...base,name:'preview-eve',script:eve,outboundService:'preview-database',bindings:{...common,EVE_ENV_MIKKA_DEPLOYMENT_STAGE:'preview',
      EVE_ENV_DATABASE_URL:dsn,EVE_ENV_MIKKA_DATABASE_URL:dsn,EVE_ENV_WORKFLOW_POSTGRES_URL:dsn}},database]}))
  try {
    const { API,DB }=await mf.getBindings()
    assert.equal(await API.scheduledProofStore([1,2,3]),true)
    assert.deepEqual(await DB.audit(),[2,0], 'Both real Worker probes read the original authority')
    for(const key of [6,7,8]) assert.equal(await API.scheduledProofStore([key,2,3]),false)
    assert.equal(await API.scheduledProofStore(),false)
    assert.deepEqual(await DB.audit(),[5,0], 'A redirected request must never receive database credentials')
  } finally { await mf.dispose() }
})
