import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import test from 'node:test'
import {getTableColumns,is,SQL} from 'drizzle-orm'
import {PgDialect} from 'drizzle-orm/pg-core'
import {escapeIdentifier,escapeLiteral,Pool} from 'pg'
import {agentRuns} from '../db/schema'
import {blueprintDigest,CORE_FACTORY_BLUEPRINT} from '../factory/blueprint-spec'
import {resolveBlueprintIntake} from '../factory/blueprint-engine'
import {bindFixtureWorkspaceDatabase,createFixtureWorkspaceTables} from '../../tests/helpers/workspace-database'
import {seedFixtureWorkspace} from '../../tests/helpers/task-workspace'
import {claimCloudRun,claimLocalRun} from '../computer/claim'
import {createExecutionClaimGuard} from '../../tests/helpers/factory-execution-claim'
import {projectionTestTarget} from '../../tests/support/self-improvement/projection-target'

/** Actual SQL composition in fresh retained fixtures. No historical migrations,
 * provider or cleanup; only own locks/transactions/connections are released. */
test('retained PG claim composition: Factory terminal/lineage fence and native binding share the CAS transaction',{timeout:30000},async t=>{
 const target=projectionTestTarget(process.env),schema=`skill_claim_composition_${randomUUID().replaceAll('-','')}`
 const admin=new Pool({connectionString:target.toString(),max:1}),pools:Pool[]=[]
 let closeWorkspace:(()=>Promise<void>)|undefined
 t.after(async()=>{await closeWorkspace?.();await Promise.all(pools.map(pool=>pool.end()));await admin.end()})
 await admin.query(`CREATE SCHEMA "${schema}"`)
 console.info(JSON.stringify({retainedSchema:schema,phase:'created',historicalSqlReplay:false,realProviderCalls:0}))
 target.searchParams.set('options',`-c search_path=${schema}`)
 const applicationName=`skill-claim-${randomUUID()}`
 const pool=new Pool({connectionString:target.toString(),max:3,application_name:applicationName});pools.push(pool)
 closeWorkspace=await bindFixtureWorkspaceDatabase(pool)
 await createFixtureWorkspaceTables(pool)
 for(const sql of [
  'CREATE TABLE devices(id uuid PRIMARY KEY,"ownerId" text NOT NULL,"maxConcurrentRuns" integer not null default 3)',
  'CREATE TABLE bots(id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid,"archivedAt" timestamptz)',
  'CREATE TABLE threads(id uuid PRIMARY KEY,owner_id text,workspace_id uuid,bot_id uuid,kind text,archived_at timestamptz)',
  'CREATE TABLE agent_runs(id uuid PRIMARY KEY)',
  'CREATE TABLE factory_tasks(id uuid PRIMARY KEY,"userId" text,"workspaceId" uuid,"botId" uuid,"issueId" uuid,"threadId" uuid,"sourceEventId" uuid,status text,stage text,"attemptId" uuid,"candidateId" uuid,reason text)',
  'CREATE TABLE factory_attempts(id uuid PRIMARY KEY,"taskId" uuid,"runId" uuid,stage text,status text,"candidateId" uuid,output jsonb,position integer)',
  'CREATE TABLE computer_run_bindings("runId" uuid PRIMARY KEY,"botId" uuid,"workspaceId" uuid,"ownerId" text)',
  'CREATE TABLE byos_native_runs("runId" uuid PRIMARY KEY,"bindingId" uuid)',
  'CREATE TABLE workspace_computer_policies("workspaceId" text PRIMARY KEY,permission text,version integer)',
 ])await pool.query(sql)
 const dialect=new PgDialect()
 const missing=Object.values(getTableColumns(agentRuns)).filter(column=>column.name!=='id')
 await pool.query(`ALTER TABLE agent_runs ${missing.map(column=>{
  const value=column.default
  const provision=value===undefined?'':` DEFAULT ${is(value,SQL)?dialect.sqlToQuery(value).sql:typeof value==='string'?escapeLiteral(value):typeof value==='object'&&value!==null?escapeLiteral(JSON.stringify(value)):String(value)}`
  return `ADD COLUMN ${escapeIdentifier(column.name)} ${column.getSQLType()}${provision}`
 }).join(', ')}`)
 const owner='synthetic-owner',device=randomUUID(),issue=randomUUID(),binding=randomUUID(),workspace=randomUUID()
 const {stage,transitionIds}=resolveBlueprintIntake(CORE_FACTORY_BLUEPRINT,{needsSpec:false})
 const blueprintReceipt={digest:blueprintDigest(CORE_FACTORY_BLUEPRINT),transitionIds}
 await seedFixtureWorkspace(pool,owner,'team',workspace)
 await pool.query('INSERT INTO devices(id,"ownerId") VALUES($1,$2)',[device,owner])
 async function run(mode:'ordinary'|'current'|'cancelled'|'retry-unadopted'|'stopped'|'computer'){
  const id=randomUUID(),parent=mode==='retry-unadopted'?randomUUID():null
  const definition={harness:'codex',subscription:{bindingId:binding,modelId:'fixture-model',route:'codex_cli'}}
  await pool.query('INSERT INTO agent_runs(id,"userId","deviceId","issueId","agentId","agentDefinition",kind,"retryOf",status,"stopRequestedAt","workspaceId") VALUES($1,$2,$3,$4,$5,$6,\'implement\',$7,\'queued\',$8,$9)',
   [id,owner,device,issue,randomUUID(),definition,parent,mode==='stopped'?new Date():null,workspace])
  if(parent)await pool.query('INSERT INTO agent_runs(id,"userId","deviceId","issueId",kind,status,"workspaceId") VALUES($1,$2,$3,$4,\'implement\',\'failed\',$5)',[parent,owner,device,issue,workspace])
  if(['current','cancelled','retry-unadopted','stopped','computer'].includes(mode)){
   const task=randomUUID(),attempt=randomUUID(),sourceEventId=randomUUID()
   await pool.query('INSERT INTO factory_tasks(id,"userId","workspaceId","issueId","sourceEventId",status,stage,"attemptId") VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [task,owner,workspace,issue,sourceEventId,mode==='cancelled'?'cancelled':'running',stage,attempt])
   await pool.query('INSERT INTO factory_attempts(id,"taskId","runId",stage,status,output,position) VALUES($1,$2,$3,$4,\'running\',$5,1)',
    [attempt,task,parent??id,stage,{requestEpoch:sourceEventId,blueprint:blueprintReceipt}])
  }
  if(mode==='computer')await pool.query('INSERT INTO computer_run_bindings("runId","workspaceId","ownerId") VALUES($1,$2,$3)',[id,workspace,owner])
  return id
 }
 const guard=createExecutionClaimGuard(async(user,requested)=>user===owner&&requested===issue)
 const lease=new Date(Date.now()+60000)
 for(const mode of ['ordinary','current','cancelled','retry-unadopted','stopped','computer'] as const){
  const id=await run(mode),claim=()=>claimLocalRun(pool,id,device,lease,binding,tx=>guard(tx,owner,id))
  assert.equal(await claim(),mode==='current'?'claimed':mode==='computer'?'cloud-required':'unavailable',mode)
  const {rows:[record]}=await pool.query('SELECT status FROM agent_runs WHERE id=$1',[id])
  const {rowCount}=await pool.query('SELECT 1 FROM byos_native_runs WHERE "runId"=$1',[id])
  const claimed=mode==='current'
  assert.equal(record.status,claimed?'preparing':'queued');assert.equal(rowCount,claimed?1:0)
 }
 // The new Workspace boundary is the real database guard, not a test callback.
 const revokedId=await run('current')
 await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2',[workspace,owner])
 try {
  assert.equal(await claimLocalRun(pool,revokedId,device,lease,binding,tx=>guard(tx,owner,revokedId)),'unavailable')
  assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1',[revokedId])).rows[0].status,'queued')
  assert.equal((await pool.query('SELECT 1 FROM byos_native_runs WHERE "runId"=$1',[revokedId])).rowCount,0)
 }finally {await pool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2',[workspace,owner])}
 // Callback failure after real row locking must not commit a CAS/native binding.
 const rollbackId=await run('current')
 await assert.rejects(claimLocalRun(pool,rollbackId,device,lease,binding,async tx=>{await guard(tx,owner,rollbackId);throw Error('Synthetic fenced failure')}),/Synthetic fenced failure/)
 assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1',[rollbackId])).rows[0].status,'queued')
 assert.equal((await pool.query('SELECT 1 FROM byos_native_runs WHERE "runId"=$1',[rollbackId])).rowCount,0)
 // Reproduce policy->run binding concurrency. The cloud claim must wait on
 // policy before its Factory guard locks run; the reversed order deadlocks.
 const cloudId=await run('current')
 await pool.query('INSERT INTO workspace_computer_policies("workspaceId",permission,version) VALUES($1,\'deny\',1)',[workspace])
 const binder=await pool.connect();let cloud:Promise<unknown>|undefined
 try {
  await binder.query('BEGIN')
  await binder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`computer-policy:${workspace}`])
  cloud=claimCloudRun(pool,{userId:owner,workspaceId:workspace},cloudId,device,lease,binding,tx=>guard(tx,owner,cloudId))
  let waiting=false
  const until=Date.now()+5000
  while(Date.now()<until){
   const {rowCount}=await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event='advisory'",[applicationName])
   if(rowCount){waiting=true;break}
   await new Promise(resolve=>setTimeout(resolve,20))
  }
  assert.equal(waiting,true,'Cloud claim actually waits on the held policy lock')
  await binder.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE',[cloudId])
  await binder.query('COMMIT')
  assert.equal(await cloud,null,'Existing deny policy remains authoritative')
 }finally {await binder.query('ROLLBACK');binder.release();await cloud?.catch(()=>null)}
 assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1',[cloudId])).rows[0].status,'queued')
 console.info(JSON.stringify({retainedSchema:schema,phase:'verified',realProviderCalls:0,tokenIssued:false,productionAcceptance:false}))
})
