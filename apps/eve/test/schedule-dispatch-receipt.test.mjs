import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import clock from '../agent/schedules/automation-clock.ts'

test('the official schedule observer exports a bounded receipt in preview only, not the lease, principal or task', async t=>{
  const output=[],log=t.mock.method(console,'info',s=>output.push(JSON.parse(s)))
  const saved=process.env.MIKKA_DEPLOYMENT_STAGE
  const previousFlag=process.env.MIKKA_EVE_SCHEDULE_OBSERVE
  const instance=process.env.CLOUDFLARE_DURABLE_OBJECT_ID
  try {
    const event={occurrence:{executionId:'owned-operation',name:'private-lease',scheduleId:'private-schedule'},
      sessionIds:[],schedule:{payload:'private-text',principal:'private-owner'}}
    const callback=clock.events['occurrence.dispatched']
    process.env.CLOUDFLARE_DURABLE_OBJECT_ID='a'.repeat(64)
    process.env.MIKKA_EVE_SCHEDULE_OBSERVE='1'
    for(const stage of ['production','preview','production']){
      process.env.MIKKA_DEPLOYMENT_STAGE=stage
      await callback(event)
    }
    process.env.MIKKA_DEPLOYMENT_STAGE='preview';delete process.env.CLOUDFLARE_DURABLE_OBJECT_ID;await callback(event)
    assert.equal(log.mock.callCount(),1)
    process.env.CLOUDFLARE_DURABLE_OBJECT_ID='a'.repeat(64);log.mock.mockImplementation(()=>{throw Error('sink unavailable')});await callback(event)
    assert.deepEqual(output,[{msg:'eve_schedule_dispatched',instanceSha256:createHash('sha256').update('a'.repeat(64)).digest('hex'),operationSha256:createHash('sha256').update('owned-operation').digest('hex'),startedSessions:0}])
  } finally {if(previousFlag===undefined)delete process.env.MIKKA_EVE_SCHEDULE_OBSERVE;else process.env.MIKKA_EVE_SCHEDULE_OBSERVE=previousFlag
    if(instance===undefined)delete process.env.CLOUDFLARE_DURABLE_OBJECT_ID;else process.env.CLOUDFLARE_DURABLE_OBJECT_ID=instance
    if(saved===undefined)delete process.env.MIKKA_DEPLOYMENT_STAGE;else process.env.MIKKA_DEPLOYMENT_STAGE=saved}
})

test('a reconciliation read outside an SDK step cannot attest native timer delivery',async t=>{
  const {observeScheduledDelivery}=await import('../../../lib/eve/scheduled-delivery-evidence.ts')
  const seen=[];t.mock.method(console,'info',s=>seen.push(JSON.parse(s)))
  await observeScheduledDelivery('owned-occurrence','private-proof')
  assert.deepEqual(seen,[{msg:'schedule_clock_delivery',cause:'no_workflow_context',occurrenceSha256:createHash('sha256').update('owned-occurrence').digest('hex'),requestSha256:createHash('sha256').update('private-proof').digest('hex')}])
})

test('a broken evidence sink leaves the real API → Eve dispatch and failure semantics alone',async t=>{
  const {forwardAutomationDelivery}=await import('../../../lib/eve/automation-events.ts')
  const input={source:'clock',occurrence:{id:'4c573af2-9c2a-4dad-9fb8-3160173de71d',lease:'34559eba-f9eb-4735-9111-5d31b615d78e'}}
  const env={MIKKA_DEPLOYMENT_STAGE:'preview',MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT:'fixture',BETTER_AUTH_SECRET:'local-fixture-only',MIKKA_EVE_ORIGIN:'http://localhost:49102'}
  const saved=Object.fromEntries(Object.keys(env).map(name=>[name,process.env[name]]))
  try{
    Object.assign(process.env,env)
    let status=200
    const requests=t.mock.method(globalThis,'fetch',async()=>Response.json(status===200?{delivered:1}:{error:'unavailable'},{status}))
    t.mock.method(console,'info',()=>{throw Error('unavailable preview diagnostics')})
    assert.deepEqual(await forwardAutomationDelivery(input),{delivered:1})
    status=503;await assert.rejects(forwardAutomationDelivery(input),/eveAutomationUnavailable/)
    assert.equal(requests.mock.callCount(),2)
  } finally {for(const [name,value] of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value}}
})
