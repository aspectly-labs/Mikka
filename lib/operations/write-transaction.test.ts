import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { writeTransaction } from './write-transaction'
import { cancelMailboxBackend } from '@/lib/mailbox-pg-cancel'
import { MailboxError } from '@/lib/mailbox-error'

// This suite uses canned query results, not a PostgreSQL transport. Keep the
// real function's client/pool types without enrolling this pure suite as DB acceptance.
type TransactionPool = Parameters<typeof writeTransaction>[0]
type PoolClient = Parameters<Parameters<typeof writeTransaction>[1]>[0]

const defer = <T>() => { let resolve!: (value:T)=>void; let reject!: (error:Error)=>void; const promise=new Promise<T>((a,b)=>{resolve=a;reject=b}); return {promise,resolve,reject} }
function fixture(query: (text:string)=>Promise<unknown> = async()=>({rows:[]})) {
  const statements:string[]=[],releases:(Error|undefined)[]=[]
  const client=Object.assign(new EventEmitter(),{query:async(text:string)=>{statements.push(text);return query(text)},release:(error?:Error)=>{releases.push(error)}}) as unknown as PoolClient
  const pool={connect:async()=>client} as TransactionPool
  return {client,pool,statements,releases}
}
test('pre-abort opens no connection; a late pool checkout is discarded exactly once',async()=>{
 const c=new AbortController();c.abort();let calls=0
 await assert.rejects(writeTransaction({connect:async()=>{calls++;throw Error('forbidden')}},async()=>{}, {signal:c.signal}),/writeTransactionCancelled/)
 assert.equal(calls,0)
 const pending=defer<PoolClient>(),f=fixture(),d=new AbortController()
 const run=writeTransaction({connect:()=>pending.promise} as TransactionPool,async()=>{}, {signal:d.signal});d.abort()
 await assert.rejects(run,/writeTransactionCancelled/);pending.resolve(f.client);await Promise.resolve();await Promise.resolve()
 assert.equal(f.releases.length,1);assert.ok(f.releases[0]);assert.deepEqual(f.statements,[])
})
test('an unconfirmed pending-query cancellation is bounded and discarded; late work cannot issue SQL',async()=>{
 const pending=defer<unknown>(),started=defer<void>(),c=new AbortController();let cancels=0,tx!:PoolClient
 const f=fixture(async text=>{if(text==='SELECT pending'){started.resolve();return pending.promise}return {rows:[]}})
 const run=writeTransaction(f.pool,async client=>{tx=client;await client.query('SELECT pending');await client.query('late write')},{signal:c.signal,cancel:async client=>{assert.equal(client,f.client);cancels++;return 'timeout'}})
 const keepAlive=setTimeout(()=>{},3000)
 try { await started.promise;c.abort();await assert.rejects(run,e=>e instanceof MailboxError&&e.message==='writeTransactionCleanupUncertain'&&e.commitState===undefined) }
 finally { clearTimeout(keepAlive) }
 assert.equal(cancels,1);assert.deepEqual(f.statements,['BEGIN','SELECT pending']);assert.equal(f.releases.length,1);assert.ok(f.releases[0])
 pending.resolve({rows:[]});await Promise.resolve();assert.throws(()=>tx.query('late write'),/writeTransactionCancelled/)
})

test('control EOF cannot release APP or its WS lease before the original query and ROLLBACK settle', async () => {
 const pending=defer<unknown>(),started=defer<void>(),rollback=defer<unknown>(),rollingBack=defer<void>(),c=new AbortController()
 const order:string[]=[];let settled=false
 const f=fixture(async text=>{
  order.push(text)
  if(text==='SELECT pending'){started.resolve();return pending.promise}
  if(text==='ROLLBACK'){rollingBack.resolve();return rollback.promise}
  return {rows:[]}
 })
 const run=writeTransaction(f.pool,async()=>1,{
  signal:c.signal,cancel:async()=>{order.push('cancel EOF');return 'closed-after-send'},
  guard:async()=>({check:async()=>{},close:async()=>{order.push('WS close')}}),
  guardedWork:async(tx,value)=>{await tx.query('SELECT pending');return value},
 })
 run.then(()=>{settled=true},()=>{settled=true})
 await started.promise;c.abort();await new Promise(resolve=>setImmediate(resolve))
 assert.equal(settled,false,'a control EOF is not the original query result')
 assert.equal(f.releases.length,0);assert.equal(order.includes('WS close'),false)
 pending.reject(Object.assign(Error('canceling statement'),{code:'57014'}))
 await rollingBack.promise
 assert.equal(settled,false);assert.equal(f.releases.length,0);assert.equal(order.includes('WS close'),false)
 rollback.resolve({rows:[],command:'ROLLBACK'})
 await assert.rejects(run,/writeTransactionCancelled/)
 assert.deepEqual(order,['BEGIN','SELECT pending','cancel EOF','ROLLBACK','WS close'])
 assert.equal(f.releases.length,1);assert.ok(f.releases[0])
})

test('a rejected mailbox BEGIN is discarded without rollback and a failed rollback preserves the denial', async () => {
  for (const refusedBegin of [true, false]) {
    const original = Error(refusedBegin ? 'BEGIN rejected' : 'permission denied')
    const rollback = Error('lost rollback')
    const f = fixture(async statement => {
      if (statement === 'BEGIN' && refusedBegin) throw original
      if (statement === 'ROLLBACK') throw rollback
      return { rows: [] }
    })
    await assert.rejects(writeTransaction(f.pool, async () => { throw original }, { purpose: 'mailbox' }), error => error === original)
    assert.deepEqual(f.statements, refusedBegin ? ['BEGIN'] : ['BEGIN', 'ROLLBACK'])
    assert.deepEqual(f.releases, [refusedBegin ? original : rollback])
  }
})

test('cancellation during BEGIN observes the original result then rolls back without entering work', async () => {
 const begin=defer<unknown>(),started=defer<void>(),c=new AbortController();let work=0,settled=false
 const f=fixture(async text=>{if(text==='BEGIN'){started.resolve();return begin.promise}return {rows:[],command:'ROLLBACK'}})
 const run=writeTransaction(f.pool,async()=>{work++},{signal:c.signal,cancel:async()=> 'closed-after-send'})
 run.then(()=>{settled=true},()=>{settled=true})
 await started.promise;c.abort();await new Promise(resolve=>setImmediate(resolve))
 assert.equal(settled,false);assert.equal(f.releases.length,0)
 begin.resolve({rows:[],command:'BEGIN'})
 await assert.rejects(run,/writeTransactionCancelled/)
 assert.equal(work,0);assert.deepEqual(f.statements,['BEGIN','ROLLBACK']);assert.equal(f.releases.length,1)
})

test('cancelled COMMIT preserves a late actual ACK or unknown result and never sends ROLLBACK', async t => {
 for(const acknowledge of [true,false])await t.test(acknowledge?'late positive ACK':'lost ACK',async()=>{
  const commit=defer<unknown>(),started=defer<void>(),c=new AbortController();let settled=false,closed=0
  const f=fixture(async text=>{if(text==='COMMIT'){started.resolve();return commit.promise}return {rows:[]}})
  const run=writeTransaction(f.pool,async()=>1,{signal:c.signal,cancel:async()=> 'closed-after-send',
   guard:async()=>({check:async()=>{},close:async()=>{closed++}}),
  })
  run.then(()=>{settled=true},()=>{settled=true})
  await started.promise;c.abort();await new Promise(resolve=>setImmediate(resolve))
  assert.equal(settled,false);assert.equal(closed,0);assert.equal(f.releases.length,0)
  if(acknowledge)commit.resolve({rows:[],command:'COMMIT'});else commit.reject(Error('lost ACK'))
  await assert.rejects(run,e=>e instanceof MailboxError&&e.commitState===(acknowledge?'committed':'unconfirmed'))
  assert.deepEqual(f.statements,['BEGIN','COMMIT']);assert.equal(closed,1);assert.equal(f.releases.length,1);assert.ok(f.releases[0])
 })
})

test('a failed pre-COMMIT rollback is cleanup-unknown and discards APP before releasing WS', async () => {
 const order:string[]=[]
 const f=fixture(async text=>{order.push(text);if(text==='ROLLBACK')throw Error('lost rollback ACK');return {rows:[]}})
 const originalRelease=f.client.release.bind(f.client)
 f.client.release=(error?:Error|boolean)=>{order.push('APP discard');return originalRelease(error)}
 await assert.rejects(writeTransaction(f.pool,async()=>1,{
  guard:async()=>({check:async()=>{},close:async()=>{order.push('WS close')}}),
  guardedWork:async()=>{throw Error('refused effect')},
 }),e=>e instanceof MailboxError&&e.message==='writeTransactionCleanupUncertain'&&e.commitState===undefined)
 assert.deepEqual(order,['BEGIN','ROLLBACK','APP discard','WS close'])
 assert.equal(f.releases.length,1);assert.ok(f.releases[0])
})
test('COMMIT response loss is unconfirmed, never rollback/retry; acknowledged commit cleanup loss is committed',async()=>{
 const f=fixture(async text=>{if(text==='COMMIT')throw Error('lost response');return {rows:[]}})
 await assert.rejects(writeTransaction(f.pool,async tx=>{await tx.query('synthetic write')}),e=>e instanceof MailboxError&&e.status===409&&e.commitState==='unconfirmed')
 assert.deepEqual(f.statements,['BEGIN','synthetic write','COMMIT']);assert.ok(f.releases[0])
 const good=fixture()
 await assert.rejects(writeTransaction(good.pool,async()=>1,{guard:async()=>({check:async()=>{},close:async()=>{throw Error('lost finalize')}})}),e=>e instanceof MailboxError&&e.commitState==='committed')
 assert.deepEqual(good.statements,['BEGIN','COMMIT']);assert.ok(good.releases[0])
})
test('APP parents precede member lease, then final same-client fence immediately precedes COMMIT',async()=>{
 const order:string[]=[],f=fixture(async s=>{order.push(s);return {rows:[]}})
 const result=await writeTransaction(f.pool,async tx=>{await tx.query('APP parent/head lock');return 7},{guard:async()=>{order.push('WS FOR SHARE');return {check:async()=>{order.push('WS check')},close:async()=>{order.push('WS close')}}},authorizeCommit:async tx=>{await tx.query('APP current authority')}})
 assert.equal(result,7);assert.deepEqual(order,['BEGIN','APP parent/head lock','WS FOR SHARE','WS check','APP current authority','COMMIT','WS close']);assert.deepEqual(f.releases,[undefined])
})
test('member authorization failure or lease revocation rolls back with no COMMIT',async()=>{
 for(const mode of ['missing','revoked']){
  const f=fixture(),c=new AbortController()
  await assert.rejects(writeTransaction(f.pool,async()=>1,{guard:async()=>{
   if(mode==='missing')throw new MailboxError('denied')
   return {signal:c.signal,check:async()=>{c.abort()},close:async()=>{}}
  },cancel:async()=> 'unavailable'}))
  assert.ok(!f.statements.includes('COMMIT'));assert.equal(f.releases.length,1)
  if(mode==='revoked')assert.ok(f.releases[0])
 }
})
test('real cancellation helper uses only checked-out endpoint/PID/key and reports EOF, never ACK',async()=>{
 const events:string[]=[],wire=Object.assign(new EventEmitter(),{stream:{destroy:()=>events.push('destroy')},connect:()=>queueMicrotask(()=>wire.emit('connect')),requestSsl:()=>{throw Error('unexpected SSL')},cancel:(pid:number,key:number)=>{assert.equal(pid,12);assert.equal(key,34);events.push('sent');queueMicrotask(()=>wire.emit('end'))}})
 const client={processID:12,secretKey:34,connectionParameters:{host:'127.0.0.1',port:5432,ssl:false}} as unknown as PoolClient
 const outcome=await cancelMailboxBackend(client,options=>{assert.equal(options.user,'unused-cancel-protocol');assert.equal(options.host,'127.0.0.1');return wire})
 assert.equal(outcome,'closed-after-send');assert.deepEqual(events,['sent','destroy'])
 let created=false
 const rejected={...client,connectionParameters:{host:'127.0.0.1',port:5432,ssl:{rejectUnauthorized:false}}} as unknown as PoolClient
 assert.equal(await cancelMailboxBackend(rejected,()=>{created=true;return wire}),'unavailable');assert.equal(created,false)
})

test('checkout resolved then same-turn abort cannot fall between ownership and waiter resolution',async()=>{
 const pending=defer<PoolClient>(),f=fixture(),c=new AbortController()
 const run=writeTransaction({connect:()=>pending.promise} as TransactionPool,async()=>{throw Error('must not start')},{signal:c.signal})
 pending.resolve(f.client);queueMicrotask(()=>c.abort())
 await assert.rejects(run,/writeTransactionCancelled/);assert.equal(f.releases.length,1);assert.ok(f.releases[0]);assert.deepEqual(f.statements,[])
})
test('late guard cleanup is awaited once, including a delayed close rejection',async()=>{
 const f=fixture(),c=new AbortController(),acquired=defer<{check:()=>Promise<void>;close:()=>Promise<void>}>(),entered=defer<void>(),closed=defer<void>(),closing=defer<void>();let closes=0,settled=false
 const run=writeTransaction(f.pool,async()=>1,{signal:c.signal,cancel:async()=> 'unavailable',guard:()=>{entered.resolve();return acquired.promise}})
 run.then(()=>{settled=true},()=>{settled=true})
 await entered.promise;c.abort();acquired.resolve({check:async()=>{},close:async()=>{closes++;closing.resolve();return closed.promise}})
 await closing.promise;await Promise.resolve();assert.equal(settled,false);assert.equal(f.releases.length,0)
 closed.reject(Error('synthetic close failed'));await assert.rejects(run);assert.equal(closes,1);assert.equal(f.releases.length,1);assert.ok(f.releases[0])
})
test('guarded effect runs with membership lease held through commit', async () => {
 const order:string[]=[], f=fixture(async s=>{order.push(s);return {rows:[]}})
 const result=await writeTransaction(f.pool,async tx=>{await tx.query('APP policy lock');return 1},{
  guard:async()=>{order.push('WS lock');return {check:async()=>{order.push('WS check')},close:async()=>{order.push('WS close')}}},
  guardedWork:async (_tx,value,lease)=>{assert.ok(lease);order.push('provider effect');return value+1},
 })
 assert.equal(result,2)
 assert.deepEqual(order,['BEGIN','APP policy lock','WS lock','WS check','provider effect','WS check','COMMIT','WS close'])
 const denied=fixture();let sent=false
 await assert.rejects(writeTransaction(denied.pool,async()=>1,{guard:async()=>{throw Error('revoked')},guardedWork:async (_tx,value)=>{sent=true;return value}}),/revoked/)
 assert.equal(sent,false);assert.ok(!denied.statements.includes('COMMIT'))
})

test('both membership fences receive the same owned APP executor and a changed policy rolls back', async () => {
 for (const revoke of [false, true]) {
  const f=fixture();let owned!:PoolClient, checks=0, changed=false
  const result=writeTransaction(f.pool,async tx=>{owned=tx;await tx.query('APP parent lock');return 1},{
   guard:async()=>({check:async executor=>{
    assert.equal(executor,owned,'membership must not acquire a second APP connection')
    await executor!.query('APP current Enterprise policy');checks++
    if(changed)throw Error('synthetic policy revoked')
   },close:async()=>{}}),
   guardedWork:async(tx,value)=>{assert.equal(tx,owned);changed=revoke;return value},
  })
  if(revoke)await assert.rejects(result,/synthetic policy revoked/)
  else assert.equal(await result,1)
  assert.equal(checks,2)
  assert.deepEqual(f.statements,['BEGIN','APP parent lock','APP current Enterprise policy','APP current Enterprise policy',revoke?'ROLLBACK':'COMMIT'])
  assert.deepEqual(f.releases,[undefined])
 }
})

test('unconfirmed commit errors preserve the underlying COMMIT failure as cause', async () => {
  const commitFailure = Object.assign(new Error('synthetic connection drop during commit'), { code: '57P01' })
  const f = fixture(async statement => {
    if (statement === 'COMMIT') throw commitFailure
    return { rows: [] }
  })
  await assert.rejects(
    writeTransaction(f.pool, async tx => { await tx.query('SELECT 1'); return 'ok' }),
    (error: unknown) => error instanceof MailboxError && error.message === 'writeCommitUnconfirmed' && error.cause === commitFailure,
  )
})
