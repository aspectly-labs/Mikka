import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool, type PoolClient } from 'pg'
import { dbUrl, seedUser, seedWorkspace, seedBot } from '../../tests/support/workspace-admin-db'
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
  t.after(async()=>{await pool.end()})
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
