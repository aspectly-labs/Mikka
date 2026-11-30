import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEveApprovalBridge, type ApprovalCall, type ApprovalRecord, type ApprovalRecoveryResult } from './approval-bridge'
import type { NativeWriteDecision } from '../operations/native-write-review'

const call: ApprovalCall = { ownerId:'owner',botId:'bot',workspaceId:'workspace',surface:'web',sessionId:'session',turnId:'turn',callId:'call',name:'send_email',input:{to:['person@example.invalid'],body:'Final text'},sourceEventId:'event' }
function fixture(decision:NativeWriteDecision='allow',early?:unknown,recover?:()=>Promise<ApprovalRecoveryResult|undefined>,convergeFails=false) {
  const records = new Map<string,ApprovalRecord>()
  let sends = 0
  const audits:string[]=[]
  let version = '2026-11-11', uncertain = false
  const bridge = createEveApprovalBridge({
    beforeExecute:async()=>{audits.push('before')},
    afterExecute:async(_c,_output,failed)=>{audits.push(failed?'error':'after')},
    store: {
      async read(key) { return records.get(key) ?? null },
      async prepare(key,record) { const old=records.get(key); if(old) return old; records.set(key,record); return record },
      async claim(key) { const row=records.get(key)!; if(row.status!=='prepared') return false; row.status='executing'; return true },
      async finish(key,output) { Object.assign(records.get(key)!,{status:'done',output}) },
      async converge(key,output,expectedStatus) { const row=records.get(key)!; if(row.status!==expectedStatus||convergeFails)return false; Object.assign(row,{status:'done',output}); return true },
    },
    ...(recover?{recover}:{}),
    async run(_call,review) {
      if(early!==undefined)return early
      const result=await review(decision,{ownerId:call.ownerId,botId:call.botId,action:call.name,input:call.input,accountId:'account',version})
      if(result!=='allow') return {error:'integrationActionDenied'}
      sends++
      if(uncertain)throw new Error('synthetic lost response')
      return {status:'done',actionId:'receipt'}
    },
  })
  return {bridge,records,audits,sends:()=>sends,setDecision:(value:NativeWriteDecision)=>{decision=value},setVersion:(value:string)=>{version=value},loseResponse:()=>{uncertain=true}}
}

test('review records the exact plan without executing or prompting; execution sends once and replays',async()=>{
  const f=fixture()
  assert.equal((await f.bridge.review(call))?.status,'not-applicable')
  const [[, record]] = [...f.records]
  assert.equal(record.decision,'allow'); assert.equal(record.status,'prepared')
  assert.equal(f.sends(),0)
  assert.deepEqual(f.audits,[])
  const output=await f.bridge.execute(call)
  assert.deepEqual(output,{status:'done',actionId:'receipt'})
  assert.deepEqual(await f.bridge.execute(call),output)
  assert.equal(f.sends(),1)
  assert.deepEqual(f.audits,['before','after'])
})

test('a deny never acquires an execution receipt',async()=>{
  const denied=fixture('deny')
  assert.equal((await denied.bridge.review(call))?.status,'denied')
  await assert.rejects(denied.bridge.execute(call),/integrationActionDenied/)
  assert.equal(denied.sends(),0)
})

test('a record stored as "ask" before ADR 2026-11-27-1615 is never run: nothing approves it now',async()=>{
  const f=fixture()
  await f.bridge.review(call)
  const [[key, record]] = [...f.records]
  f.records.set(key,{...record,decision:'ask' as unknown as NativeWriteDecision})
  assert.equal((await f.bridge.review(call))?.status,'denied')
  await assert.rejects(f.bridge.execute(call),/integrationActionDenied/)
  assert.equal(f.sends(),0)
})

test('the replay record is bound to exact tool, input, execution and source event',async()=>{
  const f=fixture();await f.bridge.review(call)
  for(const changed of [
    {...call,name:'create_calendar_event'}, {...call,input:{...call.input as object,body:'Changed'}},
    {...call,sourceEventId:'other'}, {...call,executionId:'other'},
  ])await assert.rejects(f.bridge.execute(changed),/operationBindingConflict/)
  await assert.rejects(f.bridge.execute({...call,callId:'other'}),/writeApprovalRequired/)
  assert.equal(f.sends(),0)
})

test('changed resolved account version or current policy refuses dispatch',async()=>{
  for(const change of ['version','policy']) {
    const f=fixture();await f.bridge.review(call)
    if(change==='version')f.setVersion('changed');else f.setDecision('deny')
    await assert.rejects(f.bridge.execute(call),/writePolicyChanged/)
    assert.equal(f.sends(),0)
  }
})

test('simultaneous executions and an uncertain provider outcome never resend',async()=>{
  const f=fixture();await f.bridge.review(call)
  const result=await Promise.all([f.bridge.execute(call),f.bridge.execute(call)])
  assert.equal(f.sends(),1)
  assert.ok(result.some(output=>(output as {error?:string}).error==='operationUncertain'))
  const lost=fixture();await lost.bridge.review(call);lost.loseResponse()
  await assert.rejects(lost.bridge.execute(call),/synthetic lost response/)
  assert.deepEqual(await lost.bridge.execute(call),{error:'operationUncertain'})
  assert.equal(lost.sends(),1)
  assert.deepEqual(lost.audits,['before','error'])
})

test('an aborted execution cannot claim or dispatch the write',async()=>{
  const f=fixture();await f.bridge.review(call)
  await assert.rejects(f.bridge.execute(call,AbortSignal.abort()))
  assert.equal(f.sends(),0);assert.deepEqual(f.audits,[])
  await f.bridge.execute(call)
  assert.equal(f.sends(),1)
})

test('account selection and connection errors survive preflight without a send',async()=>{
  for(const output of [{error:'integrationAccountSelectionRequired',accounts:[{id:'account-a',alias:'Work'},{id:'account-b',alias:'Personal'}]},{error:'integrationNotConnected'}]) {
    const f=fixture('allow',output)
    assert.equal((await f.bridge.review(call))?.status,'not-applicable')
    assert.deepEqual(await f.bridge.execute(call),output)
    assert.equal(f.sends(),0);assert.deepEqual(f.audits,[])
  }
})

test('an executing or unknown done projection converges only through the supplied read-only receipt',async()=>{
  const recovered={status:'done',actionId:'receipt',outcome:{id:'provider-object'}}
  for(const state of ['executing','done'] as const) {
    const f=fixture('allow',undefined,async()=>({kind:'converged',output:recovered}))
    await f.bridge.review(call)
    const [[key,record]]=[...f.records]
    f.records.set(key,{...record,status:state,output:state==='done'?{status:'running',error:'operationUncertain',actionId:'receipt'}:undefined})
    assert.deepEqual(await f.bridge.execute(call),recovered)
    assert.equal(f.sends(),0)
    assert.deepEqual(f.records.get(key)!.output,recovered)
  }
  const unresolved=fixture('allow',undefined,async()=>undefined)
  await unresolved.bridge.review(call)
  const [[key,record]]=[...unresolved.records]
  unresolved.records.set(key,{...record,status:'executing'})
  assert.deepEqual(await unresolved.bridge.execute(call),{error:'operationUncertain'})
  assert.equal(unresolved.records.get(key)!.status,'executing')
  assert.equal(unresolved.sends(),0)
})

test('an unresolved executing recovery preserves its discovered operation reference without converging',async()=>{
  const projection={status:'running',error:'operationUncertain',actionId:'receipt'}
  const f=fixture('allow',undefined,async()=>({kind:'uncertain',output:projection}))
  await f.bridge.review(call)
  const [[key,record]]=[...f.records]
  f.records.set(key,{...record,status:'executing'})
  assert.deepEqual(await f.bridge.execute(call),projection)
  assert.equal(f.records.get(key)!.status,'executing')
  assert.equal(f.records.get(key)!.output,undefined)
  assert.equal(f.sends(),0)
})


test('a lost convergence commit keeps the safe unknown projection for a later read',async()=>{
  const recovered={status:'done',actionId:'receipt',outcome:{id:'provider-object'}}
  const f=fixture('allow',undefined,async()=>({kind:'converged',output:recovered}),true)
  await f.bridge.review(call)
  const [[key,record]]=[...f.records]
  f.records.set(key,{...record,status:'executing'})
  assert.deepEqual(await f.bridge.execute(call),{error:'operationUncertain'})
  assert.equal(f.records.get(key)!.status,'executing')
  assert.equal(f.sends(),0)
})
