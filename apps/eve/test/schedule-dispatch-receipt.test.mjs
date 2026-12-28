import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import clock from '../agent/schedules/automation-clock.ts'

test('the official schedule observer exports a bounded receipt in preview only, not the lease, principal or task', async t=>{
  const output=[],log=t.mock.method(console,'info',s=>output.push(JSON.parse(s)))
  const saved=process.env.MIKKA_DEPLOYMENT_STAGE
  try {
    const event={occurrence:{executionId:'owned-operation',name:'private-lease',scheduleId:'private-schedule'},
      sessionIds:[],schedule:{payload:'private-text',principal:'private-owner'}}
    const callback=clock.events['occurrence.dispatched']
    for(const stage of ['production','preview','production']){
      process.env.MIKKA_DEPLOYMENT_STAGE=stage
      await callback(event)
    }
    assert.equal(log.mock.callCount(),1)
    assert.deepEqual(output,[{msg:'eve_schedule_dispatched',operationSha256:createHash('sha256').update('owned-operation').digest('hex'),startedSessions:0}])
  } finally {if(saved===undefined)delete process.env.MIKKA_DEPLOYMENT_STAGE;else process.env.MIKKA_DEPLOYMENT_STAGE=saved}
})
