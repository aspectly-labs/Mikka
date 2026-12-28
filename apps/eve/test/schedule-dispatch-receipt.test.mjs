import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import clock from '../agent/schedules/automation-clock.ts'

test('the official schedule observer exports a bounded receipt in preview only, not the lease, principal or task', async t=>{
  const output=[],log=t.mock.method(console,'info',s=>output.push(JSON.parse(s)))
  const saved=process.env.MIKKA_DEPLOYMENT_STAGE
  const instance=process.env.CLOUDFLARE_DURABLE_OBJECT_ID
  try {
    const event={occurrence:{executionId:'owned-operation',name:'private-lease',scheduleId:'private-schedule'},
      sessionIds:[],schedule:{payload:'private-text',principal:'private-owner'}}
    const callback=clock.events['occurrence.dispatched']
    process.env.CLOUDFLARE_DURABLE_OBJECT_ID='a'.repeat(64)
    for(const stage of ['production','preview','production']){
      process.env.MIKKA_DEPLOYMENT_STAGE=stage
      await callback(event)
    }
    process.env.MIKKA_DEPLOYMENT_STAGE='preview';delete process.env.CLOUDFLARE_DURABLE_OBJECT_ID;await callback(event)
    assert.equal(log.mock.callCount(),1)
    assert.deepEqual(output,[{msg:'eve_schedule_dispatched',instanceSha256:createHash('sha256').update('a'.repeat(64)).digest('hex'),operationSha256:createHash('sha256').update('owned-operation').digest('hex'),startedSessions:0}])
  } finally {if(instance===undefined)delete process.env.CLOUDFLARE_DURABLE_OBJECT_ID;else process.env.CLOUDFLARE_DURABLE_OBJECT_ID=instance
    if(saved===undefined)delete process.env.MIKKA_DEPLOYMENT_STAGE;else process.env.MIKKA_DEPLOYMENT_STAGE=saved}
})
