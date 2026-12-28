import assert from 'node:assert/strict'
import test from 'node:test'

test('Cloudflare Eve private preflight covers each effective DSN and stays inert by default', async () => {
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
    const read=x=>new EveService({}, {...env,...x}).scheduledProofStore()
    assert.equal(read({}),true)
    for(const name of ['EVE_ENV_MIKKA_DATABASE_URL','EVE_ENV_DATABASE_URL','EVE_ENV_WORKFLOW_POSTGRES_URL','EVE_ENV_MIKKA_DATABASE_URL_UNPOOLED'])
      assert.equal(read({[name]:dsn.replace(host,'ep-other.foo.neon.tech')}),false)
    assert.equal(read({MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT:undefined}),false)
    assert.equal(read({EVE_ENV_MIKKA_DEPLOYMENT_STAGE:'production'}),false)
  } finally {hooks.deregister()}
})
