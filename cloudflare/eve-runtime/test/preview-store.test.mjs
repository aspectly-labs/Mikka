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
      assert.equal(url,'https://'+host+'/sql');assert.equal(init.redirect,'error');assert.equal(init.headers['Neon-Connection-String'],dsn)
      assert.deepEqual(JSON.parse(init.body).params,challenge);return Response.json({rows:[['verified']]})})
    const read=(x,c=challenge)=>new EveService({}, {...env,...x}).scheduledProofStore(c)
    assert.equal(await read({}),true)
    assert.equal(await read({},[1,2,'SELECT']),false);assert.equal(f.mock.callCount(),1)
    for(const name of ['EVE_ENV_MIKKA_DATABASE_URL','EVE_ENV_DATABASE_URL','EVE_ENV_WORKFLOW_POSTGRES_URL','EVE_ENV_MIKKA_DATABASE_URL_UNPOOLED'])
      assert.equal(await read({[name]:dsn.replace(host,'ep-other.foo.neon.tech')}),false)
    assert.equal(await read({MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT:undefined}),false)
    assert.equal(await read({EVE_ENV_MIKKA_DEPLOYMENT_STAGE:'production'}),false)
    f.mock.mockImplementation(async()=>Response.json({rows:[['different']]}));assert.equal(await read({}),false)
  } finally {hooks.deregister()}
})
