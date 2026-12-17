import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool, type PoolClient } from 'pg'
import { dbUrl, seedUser, seedWorkspace, seedBot } from '../../tests/support/workspace-admin-db'
import { scheduleDevice } from '../../tests/support/schedule-device'
import type { Definition } from './contract'
import type { ScheduleSource } from './factory-source'

test('a scheduled work goal freezes the actual occurrence and owned Thread without a Task', {skip:!dbUrl}, async t => {
  const pool = new Pool({connectionString:dbUrl})
  const [{lockScheduledWorkSource, scheduledWorkThread},{withProjectResourceLease}] = await Promise.all([import('./factory-source'),import('../project-resources/store')])
  const owner = await seedUser(pool,'occurrence-owner'), other = await seedUser(pool,'occurrence-other')
  const ws = (await seedWorkspace(pool,owner,[{userId:owner,role:'admin'},{userId:other,role:'member'}])).id
  const env = randomUUID(), bot = await seedBot(pool,ws,owner), otherBot = await seedBot(pool,ws,other)
  await pool.query('INSERT INTO workspace_environments(id,"workspaceId",name,configuration,"createdBy","updatedBy") VALUES($1,$2,$3,$4,$5,$5)',[env,ws,'Build',{},owner])
  await pool.query('UPDATE bots SET "environmentId"=$1 WHERE id=ANY($2::uuid[])',[env,[bot,otherBot]])
  t.after(async()=>{
    try { await pool.query('DELETE FROM user_schedules WHERE owner_id=$1 AND workspace_id=$2',[owner,ws]) }
    finally { await pool.end() }
  })
  const definition:Definition={title:'Weekly digest',timezone:'UTC',timing:{kind:'manual'},misfire:'skip',maxLatenessMinutes:30,task:{kind:'dispatch_task',botId:bot,prompt:'What changed?'}}
  async function schedule(def=definition){
    const id=randomUUID()
    await pool.query(`INSERT INTO user_schedules(id,owner_id,workspace_id,bot_id,source_event_id,request_id,definition,request_definition,status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$7,'active')`,[id,owner,ws,bot,randomUUID(),randomUUID(),def])
    return {id,def}
  }
  async function occurrence(s:Awaited<ReturnType<typeof schedule>>){
    const id=randomUUID(), lease=randomUUID()
    await pool.query(`INSERT INTO schedule_occurrences(id,schedule_id,version,due_at,definition,status,execution_decision,operation_id,next_retry_at,lease_token,lease_until)
      VALUES($1,$2,1,clock_timestamp(),$3,'running','execute',$4,now(),$5,now()+interval '1 minute')`,[id,s.id,s.def,randomUUID(),lease])
    return {ownerId:owner,workspaceId:ws,occurrenceId:id,scheduleId:s.id,leaseToken:lease}
  }
  async function run<T>(s:ScheduleSource, act:(tx:PoolClient, source:Awaited<ReturnType<typeof lockScheduledWorkSource>>)=>Promise<T>){
    return withProjectResourceLease(s.ownerId,s.workspaceId, async()=>{
      const tx=await pool.connect()
      try{await tx.query('BEGIN');const work=await lockScheduledWorkSource(tx,s);const output=await act(tx,work);await tx.query('COMMIT');return output}
      catch(e){await tx.query('ROLLBACK');throw e}finally{tx.release()}
    })
  }
  const first=await occurrence(await schedule())
  await assert.rejects(run(first,async(tx,s)=>{await scheduledWorkThread(tx,s); throw Error('factory declined')}),/factory declined/)
  assert.equal((await pool.query('SELECT 1 FROM threads WHERE id=$1',[first.occurrenceId])).rowCount,0)
  const [one,two]=await Promise.all([run(first,scheduledWorkThread),run(first,scheduledWorkThread)])
  assert.deepEqual(one,two); assert.deepEqual(one,{id:first.occurrenceId,issueId:null})
  const [{lockExecutionThread},{withDatabaseClient}] = await Promise.all([import('../threads/queue-device-target'),import('../db')])
  await run(first,(tx,source)=>withDatabaseClient(tx,async()=>{
    const input={userId:owner,workspaceId:ws,threadId:one.id,botId:source.botId,environmentId:source.environmentId,
      message:'read',machine:{kind:'cloud' as const}}
    await lockExecutionThread(input)
    for (const wrong of [{botId:null},{botId:otherBot},{environmentId:randomUUID()},{userId:other}]) {
      await assert.rejects(lockExecutionThread({...input,...wrong}),/threadCannotContinue/)
    }
  }))
  await t.test('production dispatch creates one Factory attempt and one runnable native-device Turn, no Issue',async t=>{
    const previousByos=process.env.MIKKA_BYOS_ENABLED
    process.env.MIKKA_BYOS_ENABLED='1'
    t.after(()=>{if(previousByos===undefined)delete process.env.MIKKA_BYOS_ENABLED;else process.env.MIKKA_BYOS_ENABLED=previousByos})
    const {deviceId,agentId}=await scheduleDevice(pool,owner,ws)
    const task={kind:'dispatch_task' as const,botId:bot,prompt:'What changed?',outcome:'answer' as const,destination:{kind:'device' as const,deviceId,agentId}}
    const occ=await occurrence(await schedule({...definition,task}))
    const {automationSeams,schedules}=await import('./runtime')
    const {coordinatorWakeTransport}=await import('../coordinator/wake-after-commit')
    const wake=coordinatorWakeTransport.wake
    coordinatorWakeTransport.wake=async()=>undefined
    t.after(()=>{coordinatorWakeTransport.wake=wake})
    const dispatch=()=>automationSeams.dispatch!({...occ,task})
    const [a,b]=await Promise.all([dispatch(),dispatch()])
    assert.equal(a.runId,b.runId); assert.equal(a.threadId,occ.occurrenceId)
    const rows=(await pool.query(`SELECT f.id, f.route->>'origin' AS "factoryOrigin",f.route->>'outcome' AS outcome, r.id AS "runId",r."issueId",r."botId",r.origin,r."originRef",r.thread_id AS "threadId"
       FROM factory_tasks f JOIN factory_attempts a ON a.id=f."attemptId" JOIN agent_runs r ON r.id=a."runId"
       WHERE f."sourceEventId"=$1 AND f."userId"=$2 AND f."workspaceId"=$3 AND f."botId"=$4`,[occ.occurrenceId,owner,ws,bot])).rows
    assert.equal(rows.length,1);assert.equal(rows[0].factoryOrigin,'schedule');assert.equal(rows[0].outcome,'answer');assert.equal(rows[0].origin,'schedule');assert.equal(rows[0].runId,a.runId);assert.equal(rows[0].threadId,a.threadId)
    assert.equal(rows[0].issueId,null);assert.equal(rows[0].botId,bot);assert.equal(rows[0].originRef.occurrenceId,occ.occurrenceId)
    assert.equal((await pool.query('SELECT id FROM issues WHERE "userId"=$1',[owner])).rowCount,0)
    const {standaloneRunBound}=await import('../tenant-data/thread-bindings')
    assert.equal(await standaloneRunBound(pool,owner,ws,a.runId!),a.threadId)
    // The actual scheduler recovers this native receipt, reports to its creator, and does not queue again.
    const claim=(await pool.query<import('./store').Occurrence>('SELECT * FROM schedule_occurrences WHERE id=$1',[occ.occurrenceId])).rows[0]
    const store=schedules()
    assert.equal(await store.execute(claim),owner)
    assert.equal((await pool.query('SELECT result FROM schedule_occurrences WHERE id=$1 AND status=$2 AND reported_at IS NOT NULL',[occ.occurrenceId,'succeeded'])).rows[0].result.runId,a.runId)
    assert.equal(await store.execute(claim),undefined)
    assert.equal((await pool.query('SELECT id FROM coordinator_messages WHERE id=$1 AND "userId"=$2 AND "botId"=$3',[claim.operation_id,owner,bot])).rowCount,1)
    await pool.query(`INSERT INTO hosted_usage(id,"workspaceId",model,state,"costMicroUsd","billingSource","usageRunId")
      VALUES($1,$2,'fixture','settled',73,'credits',$3)`,[randomUUID(),ws,a.runId])
    const {executeScheduleCommand}=await import('./runtime')
    const usage=await executeScheduleCommand(owner,bot,undefined,{action:'usage',scheduleId:occ.scheduleId},{direct:true}) as {days:{tasks:number;costMicroUsd:number}[]}
    assert.deepEqual(usage.days.map(d=>[d.tasks,d.costMicroUsd]),[[0,73]])
    // Feed the native executor's terminal result to the same reducer used in production.
    await pool.query('UPDATE agent_runs SET status=$3,"lastReply"=$2 WHERE id=$1',[a.runId,'Changes are listed in the digest.','succeeded'])
    const {settleFactoryThreadWork}=await import('../factory/thread-work')
    const {writeTransaction}=await import('../operations/write-transaction')
    assert.equal(await writeTransaction(pool,tx=>settleFactoryThreadWork(tx,owner,a.runId!)),true)
    assert.equal((await pool.query('SELECT status FROM factory_tasks WHERE id=$1',[rows[0].id])).rows[0].status,'passed')
    const requiresPr=await occurrence(await schedule({...definition,task:{...task,outcome:'pull_request'}}))
    await assert.rejects(automationSeams.dispatch!({...requiresPr,task}),/factoryRunMismatch/)
    assert.equal((await pool.query('SELECT 1 FROM threads WHERE id=$1',[requiresPr.occurrenceId])).rowCount,0)
    const denied=await occurrence(await schedule({...definition,task:{...task,destination:{kind:'device',deviceId:randomUUID()}}}))
    await assert.rejects(automationSeams.dispatch!({...denied,task}))
    for(const table of ['threads','factory_tasks','agent_runs']) {
      const column={threads:'id',factory_tasks:'"sourceEventId"',agent_runs:'thread_id'}[table]!
      assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE ${column}=$1`,[denied.occurrenceId])).rowCount,0)
    }
  })
  const standing=await schedule({...definition,eachRun:'same_task'})
  assert.equal((await run(await occurrence(standing),scheduledWorkThread)).id,(await run(await occurrence(standing),scheduledWorkThread)).id)
  const existing=await occurrence(await schedule({...definition,eachRun:'existing_thread',singleThreadId:one.id}))
  assert.equal((await run(existing,scheduledWorkThread)).id,one.id)
  const forged=await occurrence(await schedule({...definition,eachRun:'existing_thread',singleThreadId:randomUUID()}))
  await assert.rejects(run(forged,scheduledWorkThread),/scheduleThreadUnavailable/)
  await assert.rejects(run({...existing,leaseToken:randomUUID()},scheduledWorkThread),/scheduleReadAuthorityLost/)
  await assert.rejects(run({...existing,ownerId:other},scheduledWorkThread),/scheduleReadAuthorityLost/)
  const foreign=await occurrence(await schedule({...definition,task:{kind:'dispatch_task',botId:otherBot,prompt:'foreign'}}))
  await assert.rejects(run(foreign,scheduledWorkThread),/scheduleBotUnavailable/)
  await pool.query("UPDATE schedule_occurrences SET lease_until=now()-interval '1 second' WHERE id=$1",[existing.occurrenceId])
  await assert.rejects(run(existing,scheduledWorkThread),/scheduleReadAuthorityLost/)
  await pool.query("UPDATE user_schedules SET status='paused' WHERE id=$1",[first.scheduleId])
  await assert.rejects(run(first,scheduledWorkThread),/scheduleReadAuthorityLost/)
  await pool.query('UPDATE workspace_environments SET "archivedAt"=now() WHERE id=$1',[env])
  await assert.rejects(run(await occurrence(standing),scheduledWorkThread),/scheduleEnvironmentUnavailable/)
})
