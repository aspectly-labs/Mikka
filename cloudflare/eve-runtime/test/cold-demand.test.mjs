import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {withColdDemand,observeColdDemand} from '../runtime/cold-demand.mjs'
const digest=value=>createHash('sha256').update(value).digest('hex')
test('an unrelated request ahead of the signed clock is attributable even on the same stopped actor',async t=>{
  const records=[],stage={EVE_ENV_MIKKA_DEPLOYMENT_STAGE:'preview',MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT:'synthetic'}, id='b'.repeat(64)
  t.mock.method(console,'info',row=>records.push(row))
  const ctx={id,container:{running:false}},proof='1700000000000.'+'a'.repeat(64)
  const request=new Request('https://eve.internal/eve/v1/mikka/automation-event',{method:'POST',headers:{'x-mikka-automation-proof':proof}})
  const other=new Request('https://eve.internal/other')
  await Promise.all([request,other].map(r=>withColdDemand(stage,r,async()=>{await Promise.resolve();observeColdDemand(stage,ctx)})))
  assert.deepEqual(records.map(r=>r.requestSha256).sort(),[digest(proof),null].sort())
  for(const r of records){assert.equal(r.instanceSha256,digest(id));assert.equal(Object.keys(r).length,3)}
  observeColdDemand({...stage,EVE_ENV_MIKKA_DEPLOYMENT_STAGE:'production'},ctx)
  observeColdDemand({...stage,MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT:undefined},ctx)
  observeColdDemand(stage,{...ctx,container:{running:true}});assert.equal(records.length,2)
})

test('bad context and unavailable log sink never suppress or duplicate an SDK fetch or start',async t=>{
  const env={EVE_ENV_MIKKA_DEPLOYMENT_STAGE:'preview',MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT:'synthetic'}
  t.mock.method(console,'info',()=>{throw Error('sink failure')})
  const ctx={container:{running:false},id:'f'.repeat(64)}, malformed={method:'POST',get url(){throw Error('diagnostic failure')}}
  let calls=0
  await assert.doesNotReject(withColdDemand(env,malformed,async()=>{calls++;observeColdDemand(env,ctx)}))
  await assert.rejects(withColdDemand(env,new Request('https://eve.internal/x'),async()=>{calls++;throw Error('SDK failure')}),/SDK failure/)
  assert.equal(calls,2)
})
