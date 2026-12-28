import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { before, after, test } from 'node:test'
import { Pool } from 'pg'
import { DEFAULT_AGENT_DEFINITION, builtinAgentDefinition } from './builtin'
import { digest } from './definition'
import { DECISION_MODEL } from '../coordinator/decision'
import { AgentKitStore, type AgentScope } from './store'
import { CORE_EVAL_CASES, EVAL_RUNNER_VERSION, bindSemanticEvidence, type EvalReport } from './evals'
import { createAgentDefinitionHandler } from './http'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'

// Explicitly isolated cloud sandbox OR a disposable loopback *_e2e database.
// Never falls back to an application's DATABASE_URL or a cloud database.
const explicit=process.env.AGENT_KIT_TEST_DATABASE_URL
const connectionString=explicit ?? process.env.E2E_DATABASE_URL
if(!connectionString) throw new Error('Agent Kit database tests require an explicit isolated database')
const target=new URL(connectionString)
const loopback=['127.0.0.1','localhost'].includes(target.hostname) && !target.search && !target.hash && ['postgres:','postgresql:'].includes(target.protocol)
const dedicated=explicit && process.env.MIKKA_AGENT_KIT_ISOLATED==='1' && /^\/mikka_agent_kit_[a-z0-9_]+$/.test(target.pathname)
const actions=!explicit && disposableDatabase() && process.env.DATABASE_URL===connectionString && process.env.MIKKA_DATABASE_URL===connectionString
if(!loopback || (!dedicated && !actions)) throw new Error('Refusing non-isolated Agent Kit test database')
const pool=new Pool({connectionString,max:12})
const store=new AgentKitStore(pool)
const defaults=DEFAULT_AGENT_DEFINITION
const kitTables=['agent_kit_heads','agent_kit_versions','agent_kit_executions','agent_kit_events','agent_kit_proposals','agent_kit_evaluations','agent_kit_activations']
function fixedMigration(){
  const migration=readFileSync(new URL('../../drizzle/20261027181000_agent_kit.sql',import.meta.url),'utf8')
  assert.equal(createHash('sha256').update(migration).digest('hex'),'365230faab874af93a8f696a1f83f1b3276a83bb6ea933b3939a6b654dea1be2')
  return migration
}
async function relationExists(name:string){
  const {rows}=await pool.query("select to_regclass(format('%I.%I',current_schema(),$1::text)) as relation",[name])
  return Boolean(rows[0]?.relation)
}
before(async()=>{
  for(const name of ['user','bots','agent_runs'])assert.ok(await relationExists(name),`Existing isolated parent schema required: ${name}`)
  const present=await Promise.all(kitTables.map(relationExists))
  if(actions && present.every(value=>!value)){
    // The CI ORM bootstrap does not create these raw-SQL tables. Initialize
    // only this job's newly owned service, never an old dedicated target or
    // partially present schema. Existing Kit tables are never replayed here.
    const {rows:[objects]}=await pool.query("select to_regprocedure('agent_kit_immutable_row()') as immutable,to_regprocedure('agent_kit_snapshot_guard()') as guard,exists(select 1 from pg_constraint where conname='agent_kit_active_version_fk') as constraint_present")
    assert.ok(!objects.immutable && !objects.guard && !objects.constraint_present,'Refusing partial Agent Kit objects in the fresh CI fixture')
    await pool.query(fixedMigration())
    console.info(JSON.stringify({event:'agent_kit_fresh_ci_schema_initialized',database:'mikka_e2e',tables:kitTables,sqlSha256:'365230faab874af93a8f696a1f83f1b3276a83bb6ea933b3939a6b654dea1be2'}))
  }
  for(const name of kitTables)assert.ok(await relationExists(name),`Existing isolated Agent Kit schema required: ${name}; partial or old targets are not automatically rebuilt`)
})
after(async()=>{await pool.end()})
async function owner(bot=true):Promise<AgentScope>{
  const ownerId=`test-agent-kit-${randomUUID()}`
  const botId=bot ? randomUUID() : null
  const workspaceId=bot ? randomUUID() : null
  await pool.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$2,$3,false,now(),now())',[ownerId,'Synthetic Agent Kit',`${ownerId}@example.com`])
  console.info(JSON.stringify({event:'agent_kit_fixture_owner_retained',ownerId,botId,workspaceId}))
  if(botId) await pool.query('insert into bots(id,"ownerId","workspaceId",name) values($1,$2,$3,$4)',[botId,ownerId,workspaceId,'Synthetic bot'])
  return {ownerId,botId,workspaceId}
}
async function failures(scope:AgentScope){
  const current=await store.active(scope,defaults)
  for(let index=0;index<3;index++){
    const execution=await store.beginExecution(scope,`failure-${index}`,'immutable host',{harness:'codex',model:null},defaults)
    await store.recordTool(scope,execution.id,`call-${index}`,'web_search','start')
    await store.recordTool(scope,execution.id,`call-${index}`,'web_search','finish','error')
    await store.finishExecution(scope,execution.id,'failed','tool_error')
  }
  return store.propose(scope,current.version,randomUUID(),defaults)
}
// Synthetic DB activation contract only; no model is invoked by this fixture.
function report(definitionDigest:string,passed:boolean,mode:'fixture'|'live'):EvalReport {
  const suiteDigest=digest(CORE_EVAL_CASES),hostInstructions='synthetic test host policy',hostInstructionsDigest=digest(hostInstructions)
  const results=CORE_EVAL_CASES.map(item=>{
    const result={caseId:item.id,passed,failures:passed?[]:['testFailure']}
    if(mode!=='live') return result
    const semantic=bindSemanticEvidence({
      testCase:item,trace:{text:'synthetic contract',outcome:item.expectedOutcome,tools:[]},
      definitionDigest,hostInstructionsDigest,hostInstructions,suiteDigest,
    },{
      decision:passed?'pass':'fail',execution:{
        executionId:randomUUID(),modelId:DECISION_MODEL,providerGenerationId:'synthetic-database-contract',
        startedAt:'2026-10-28T20:00:00Z',completedAt:'2026-10-28T20:00:00Z',
        requestDigest:digest('synthetic-database-contract'),imageDigests:[],vision:'no-image-input',
      },
    })
    return {...result,semantic}
  })
  return {runnerVersion:EVAL_RUNNER_VERSION,suiteDigest,definitionDigest,hostInstructionsDigest,
    mode,model:mode==='live'?'synthetic-test-model':null,results,
    passed:passed?CORE_EVAL_CASES.length:0,total:CORE_EVAL_CASES.length,errors:0}
}

test('the unchanged Agent Kit migration replays only in a newly created CI-owned database and retains historical rows',async t=>{
  // The newer user authorization covers this run's NEW managed CI resources.
  // It does not permit replay against a prior dedicated retained database.
  assert.ok(actions,'Migration replay requires this Actions job\'s owned temporary PostgreSQL service')
  const migration=fixedMigration()
  const database=`mikka_agent_kit_replay_${randomUUID().replaceAll('-','')}`
  assert.match(database,/^mikka_agent_kit_replay_[a-f0-9]{32}$/)
  await pool.query(`create database "${database}"`)
  t.diagnostic(JSON.stringify({event:'agent_kit_replay_database_created',database,retention:'retain',syntheticRowsMaximum:1}))
  const isolatedTarget=new URL(connectionString)
  isolatedTarget.pathname='/'+database
  const isolated=new Pool({connectionString:isolatedTarget.href,max:1})
  try{
    const actual=await isolated.query('select current_database() as database')
    assert.equal(actual.rows[0].database,database)
    await isolated.query(`
      create table "user"(id text primary key);
      create table bots(id uuid primary key,"ownerId" text not null references "user"(id),"workspaceId" uuid not null,unique(id,"workspaceId","ownerId"));
      create table agent_runs(id uuid primary key);
    `)
    const historicalId=randomUUID()
    await isolated.query('insert into agent_runs(id) values($1)',[historicalId])
    await isolated.query(migration)
    await isolated.query(migration)
    const rows=await isolated.query('select "agentDefinition" from agent_runs where id=$1',[historicalId])
    assert.deepEqual(rows.rows,[{agentDefinition:null}],'migration replay does not invent or delete historical execution evidence')
    assert.equal((await isolated.query('select count(*)::int as count from agent_runs')).rows[0].count,1,'the new replay database retains exactly its one synthetic historical run')
    const triggers=await isolated.query("select tgname from pg_trigger where tgrelid in ('agent_kit_versions'::regclass,'agent_kit_events'::regclass,'agent_kit_activations'::regclass,'agent_kit_executions'::regclass) and not tgisinternal order by tgname")
    assert.deepEqual(triggers.rows.map(row=>row.tgname),['agent_kit_activations_immutable','agent_kit_events_immutable','agent_kit_execution_guard','agent_kit_versions_immutable'])
    const constraint=await isolated.query("select count(*)::int as count from pg_constraint where conrelid='agent_kit_heads'::regclass and conname='agent_kit_active_version_fk'")
    assert.equal(constraint.rows[0].count,1)
  }finally{
    await isolated.end()
    t.diagnostic(JSON.stringify({event:'agent_kit_replay_database_retained',database}))
  }
})

test('existing migrated schema leaves historical runs unrecorded',async()=>{
  const id=randomUUID();await pool.query('insert into agent_runs(id) values($1)',[id]).catch(async()=>{
    // A full app schema has required run identity; its nullable column is checked directly instead.
    const column=await pool.query("select is_nullable,column_default from information_schema.columns where table_name='agent_runs' and column_name='agentDefinition'")
    assert.equal(column.rows[0].is_nullable,'YES');assert.equal(column.rows[0].column_default,null)
  })
  const rows=await pool.query('select "agentDefinition" from agent_runs where id=$1',[id])
  if(rows.rowCount) assert.equal(rows.rows[0].agentDefinition,null)
})
test('concurrent first reads seed exactly one immutable default version',async()=>{
  const scope=await owner()
  const versions=await Promise.all(Array.from({length:8},()=>store.active(scope,defaults)))
  assert.equal(new Set(versions.map(item=>item.id)).size,1)
  assert.equal((await store.history(scope)).length,1)
  await assert.rejects(pool.query('update agent_kit_versions set definition=$2 where id=$1',[versions[0].id,JSON.stringify({...defaults,instructions:'tampered'})]),/agentKitImmutableRecord/)
})
test('optimistic concurrent edits have one winner and replay cannot overwrite a newer head',async()=>{
  const scope=await owner();const initial=await store.active(scope,defaults)
  const requests=[randomUUID(),randomUUID()]
  const results=await Promise.allSettled(requests.map((request,index)=>store.save(scope,{...defaults,instructions:`revision ${index}`},initial.version,request,defaults)))
  assert.equal(results.filter(item=>item.status==='fulfilled').length,1)
  const winner=results.findIndex(item=>item.status==='fulfilled')
  const version=(results[winner] as PromiseFulfilledResult<Awaited<ReturnType<typeof store.save>>>).value
  const replay=await store.save(scope,{...defaults,instructions:`revision ${winner}`},initial.version,requests[winner],defaults)
  assert.equal(replay.id,version.id)
  await assert.rejects(store.save(scope,{...defaults,instructions:'different'},initial.version,requests[winner],defaults),/agentRequestConflict/)
  assert.equal((await store.active(scope,defaults)).id,version.id)
})
test('definition reads, histories and snapshots cannot cross owners or bot scopes',async()=>{
  const one=await owner();const two=await owner()
  const version=await store.active(one,defaults)
  await store.active(two,defaults)
  await assert.rejects(store.active({...one,ownerId:two.ownerId},defaults),/agentScopeNotFound/)
  await assert.rejects(store.active({...one,workspaceId:two.workspaceId},defaults),/agentScopeNotFound/)
  await assert.rejects(store.rollback(two,version.id,1,randomUUID(),defaults),/agentVersionNotFound/)
  const execution=await store.beginExecution(one,'one','host',{harness:'codex',model:null},defaults)
  await assert.rejects(store.readExecution(two,execution.id),/agentExecutionNotFound/)
  const coordinator={ownerId:one.ownerId,botId:null,workspaceId:null}
  assert.notEqual((await store.active(coordinator,defaults)).id,version.id)
})
test('an execution pins exact definitions and host policy across edits and replay',async()=>{
  const scope=await owner()
  const legacy={...defaults,tools:defaults.tools.filter(name=>name!=='read_gmail_message')}
  const initial=await store.beginExecution(scope,'turn-1','HOST ONE',{harness:'codex',model:null},legacy)
  await store.save(scope,{...defaults,instructions:'new behavior'},1,randomUUID(),defaults)
  const hostDefaults=builtinAgentDefinition({computerEnabled:true})
  const stored=await store.active(scope,hostDefaults)
  assert.deepEqual(stored.definition,{...defaults,instructions:'new behavior'})
  assert.equal(stored.definition.tools.includes('list_computer_bots'),false)
  const replay=await store.beginExecution(scope,'turn-1','HOST TWO',{harness:'ai_sdk',model:'different'},defaults)
  assert.deepEqual(replay.snapshot,initial.snapshot)
  assert.equal(replay.snapshot.hostInstructions,'HOST ONE')
  assert.equal(replay.snapshot.revision,1)
  assert.equal(replay.snapshot.effectiveTools.includes('read_gmail_message'),false)
  const next=await store.beginExecution(scope,'turn-2','HOST TWO',{harness:'ai_sdk',model:'different'},hostDefaults)
  assert.equal(next.snapshot.revision,2)
  assert.equal(next.snapshot.effectiveTools.includes('read_gmail_message'),true)
  assert.equal(next.snapshot.effectiveTools.includes('list_computer_bots'),false)
  await assert.rejects(pool.query('update agent_kit_executions set snapshot=$2 where id=$1',[initial.id,'{}']),/agentKitImmutableSnapshot/)
})
// Stored versions from before a platform tool joined, inserted with their original creation time.
async function storedVersions(scope:AgentScope,rows:{source:'builtin'|'user'|'improvement';createdAt:string;tools:readonly string[];base?:number}[]){
  const botKey=scope.botId ?? 'coordinator',ids=rows.map(()=>randomUUID())
  await pool.query('insert into agent_kit_heads(owner_id,bot_key,bot_id,workspace_id,next_version) values($1,$2,$3,$4,$5)',[scope.ownerId,botKey,scope.botId,scope.workspaceId,rows.length+1])
  for(const [index,row] of rows.entries()){
    const definition={...defaults,tools:row.tools}
    await pool.query('insert into agent_kit_versions(id,owner_id,bot_key,version,definition,digest,source,request_key,base_version,created_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[ids[index],scope.ownerId,botKey,index+1,JSON.stringify(definition),digest(definition),row.source,`fixture:${index}`,row.base===undefined?null:ids[row.base],row.createdAt])
  }
  return async(index:number,key:string)=>{
    await pool.query('update agent_kit_heads set active_version=$3 where owner_id=$1 and bot_key=$2',[scope.ownerId,botKey,ids[index]])
    const execution=await store.beginExecution(scope,key,'host',{harness:'codex',model:null},defaults)
    const {rows:[stored]}=await pool.query('select definition from agent_kit_versions where id=$1',[ids[index]])
    assert.deepEqual(execution.snapshot.definition,stored.definition)
    assert.equal(execution.snapshot.definitionDigest,digest(stored.definition))
    return execution.snapshot.effectiveTools
  }
}
const github=['github_tools','github_call']
test('已保存的旧定义也能拿到新的平台工具',async()=>{
  const old=defaults.tools.filter(name=>!github.includes(name))
  const activate=await storedVersions(await owner(),[
    {source:'builtin',createdAt:'2026-11-02T16:42:00Z',tools:old},
    {source:'user',createdAt:'2026-11-02T17:00:00Z',tools:old.filter(name=>name!=='web_search'),base:0},
    {source:'improvement',createdAt:'2026-11-02T20:00:00Z',tools:old,base:0},
  ])
  const builtin=await activate(0,'builtin')
  assert.deepEqual(builtin,[...defaults.tools])
  const edited=await activate(1,'edited')
  for(const name of github) assert.ok(edited.includes(name),name)
  assert.equal(edited.includes('web_search'),false)
  // An improvement cannot change tools; its tools were chosen by the old builtin base.
  const improved=await activate(2,'improved')
  for(const name of github) assert.ok(improved.includes(name),name)
})
test('主人有意去掉的工具不会被加回来',async()=>{
  const activate=await storedVersions(await owner(),[
    {source:'builtin',createdAt:'2026-11-02T10:00:00Z',tools:defaults.tools.filter(name=>!github.includes(name)&&name!=='find_repository')},
    {source:'user',createdAt:'2026-11-02T19:00:00Z',tools:defaults.tools.filter(name=>!github.includes(name)),base:0},
    {source:'user',createdAt:'2026-11-02T12:00:00Z',tools:defaults.tools.filter(name=>!github.includes(name)&&name!=='find_repository'&&name!=='web_search'),base:0},
  ])
  const after=await activate(1,'after')
  for(const name of github) assert.equal(after.includes(name),false,name)
  const before=await activate(2,'before')
  assert.equal(before.includes('web_search'),false)
  for(const name of [...github,'find_repository']) assert.ok(before.includes(name),name)
})
test('audit events are idempotent, immutable, redacted and closed to unassigned tools',async()=>{
  const scope=await owner();const execution=await store.beginExecution(scope,'audit','host',{harness:'codex',model:null},defaults)
  await store.recordTool(scope,execution.id,'call','web_search','start')
  await store.recordTool(scope,execution.id,'call','web_search','start')
  await store.recordTool(scope,execution.id,'call','web_search','finish','error')
  await store.recordTool(scope,execution.id,'call','web_search','finish','error')
  await assert.rejects(store.recordTool(scope,execution.id,'call','web_search','finish','ok'),/agentEventConflict/)
  await assert.rejects(store.recordTool(scope,execution.id,'unknown','shell','start'),/agentToolNotAllowed/)
  const events=await pool.query('select kind,payload from agent_kit_events where execution_id=$1',[execution.id])
  assert.equal(events.rowCount,3)
  assert.equal((await store.dataset(scope)).length,1)
  assert.doesNotMatch(JSON.stringify(events.rows),/password|arguments|access_token/)
  await assert.rejects(pool.query("update agent_kit_events set payload='{}' where execution_id=$1",[execution.id]),/agentKitImmutableRecord/)
  await store.finishExecution(scope,execution.id,'failed','tool_error')
  await assert.rejects(store.recordTool(scope,execution.id,'new-call','web_search','start'),/agentExecutionClosed/)
})

test('a stopped execution closes only its already-started tool audits, without inventing failure cases',async()=>{
  const scope=await owner()
  for(const outcome of ['stopped','ok'] as const){
    const execution=await store.beginExecution(scope,`stopped-audit-${outcome}`,'host',{harness:'ai_sdk',model:'fixture'},defaults)
    await store.recordTool(scope,execution.id,'already-started','web_search','start')
    await store.finishExecution(scope,execution.id,'completed')
    await assert.rejects(store.recordTool(scope,execution.id,'already-started','get_issue','finish',outcome),/agentExecutionClosed/)
    await store.recordTool(scope,execution.id,'already-started','web_search','finish',outcome)
    await store.recordTool(scope,execution.id,'already-started','web_search','finish',outcome)
    const events=await pool.query('select kind,payload from agent_kit_events where execution_id=$1 and kind=$2',[execution.id,'tool_finished'])
    assert.deepEqual(events.rows,[{kind:'tool_finished',payload:{toolName:'web_search',outcome}}])
    await assert.rejects(store.recordTool(scope,execution.id,'never-started','web_search','finish',outcome),/agentExecutionClosed/)
    await assert.rejects(store.recordTool(scope,execution.id,'already-started','get_issue','finish',outcome),/agentEventConflict|agentExecutionClosed/)
    await assert.rejects(store.recordTool(scope,execution.id,'new-call','web_search','start'),/agentExecutionClosed/)
  }
  const unrelated=await store.beginExecution(scope,'unrelated-execution','host',{harness:'ai_sdk',model:'fixture'},defaults)
  await store.finishExecution(scope,unrelated.id,'completed')
  await assert.rejects(store.recordTool(scope,unrelated.id,'already-started','web_search','finish','stopped'),/agentExecutionClosed/)
  const failed=await store.beginExecution(scope,'failed-audit','host',{harness:'ai_sdk',model:'fixture'},defaults)
  await store.recordTool(scope,failed.id,'started-before-failure','web_search','start')
  await store.finishExecution(scope,failed.id,'failed')
  await assert.rejects(store.recordTool(scope,failed.id,'started-before-failure','web_search','finish','stopped'),/agentExecutionClosed/)
  assert.equal((await store.dataset(scope)).length,0,'a user stop is not a tool failure')
})
test('three distinct failure cases generate an inactive capability-preserving candidate',async()=>{
  const scope=await owner();const proposal=await failures(scope)
  assert.equal(proposal.evidence.length,3)
  assert.equal((await store.active(scope,defaults)).id,proposal.baseline_id)
  const version=(await pool.query('select definition from agent_kit_versions where id=$1',[proposal.candidate_id])).rows[0]
  assert.deepEqual(version.definition.tools,defaults.tools)
  assert.match(version.definition.instructions,/tool or runtime fails/)
  await assert.rejects(store.rollback(scope,proposal.candidate_id,1,randomUUID(),defaults),/agentCandidateNotApproved/)
})
test('fixture scores are never eligible for activation and candidates cannot overwrite a newer edit',async()=>{
  const scope=await owner();const proposal=await failures(scope)
  const job=await store.beginEvaluation(scope,proposal.id,randomUUID(),'fixture',null)
  assert.equal(job.replayed,false);if(job.replayed) return
  await store.finishEvaluation(scope,job.evaluation.id,{baseline:report(job.baseline.digest,false,'fixture'),candidate:report(job.candidate.digest,true,'fixture')})
  await assert.rejects(store.approve(scope,proposal.id,job.evaluation.id,1,randomUUID(),defaults),/agentEvaluationNotEligible/)
  await store.save(scope,{...defaults,instructions:'new user decision'},1,randomUUID(),defaults)
  await assert.rejects(store.approve(scope,proposal.id,job.evaluation.id,2,randomUUID(),defaults),/agentVersionConflict/)
})
test('evaluation reservation deduplicates requests and never accepts model or proposal substitution',async()=>{
  const scope=await owner();const proposal=await failures(scope);const request=randomUUID()
  const first=await store.beginEvaluation(scope,proposal.id,request,'fixture',null)
  const second=await store.beginEvaluation(scope,proposal.id,request,'fixture',null)
  assert.equal(second.replayed,true);assert.equal(first.evaluation.id,second.evaluation.id)
  await assert.rejects(store.beginEvaluation(scope,proposal.id,request,'live','other-model'),/agentRequestConflict/)
})
test('approval and rollback bind exact candidate, baseline and scoped evidence (synthetic report contract)',async()=>{
  const scope=await owner();const proposal=await failures(scope)
  const job=await store.beginEvaluation(scope,proposal.id,randomUUID(),'live','synthetic-test-model')
  assert.equal(job.replayed,false);if(job.replayed) return
  // These synthetic report rows validate the gate, not real model quality or provider acceptance.
  await store.finishEvaluation(scope,job.evaluation.id,{baseline:report(job.baseline.digest,false,'live'),candidate:report(job.candidate.digest,true,'live')})
  const approvalRequest=randomUUID()
  const candidate=await store.approve(scope,proposal.id,job.evaluation.id,1,approvalRequest,defaults)
  assert.equal((await store.approve(scope,proposal.id,job.evaluation.id,1,approvalRequest,defaults)).id,candidate.id)
  assert.equal(candidate.id,proposal.candidate_id)
  assert.equal((await store.active(scope,defaults)).id,candidate.id)
  const request=randomUUID()
  const rolled=await store.rollback(scope,proposal.baseline_id,candidate.version,request,defaults)
  assert.equal(rolled.id,proposal.baseline_id)
  assert.equal((await store.rollback(scope,proposal.baseline_id,candidate.version,request,defaults)).id,rolled.id)
  assert.equal((await store.active(scope,defaults)).id,rolled.id)
})
test('authenticated HTTP commands use the actual PostgreSQL store with optimistic versions',async()=>{
  const scope=await owner();const origin='https://example.test'
  const handler=createAgentDefinitionHandler({enabled:()=>true,scope:async()=>scope,store,defaults,evaluate:async()=>{throw new Error('not invoked')}})
    .bind(null, { user: { id:scope.ownerId,name:'Owner',email:'owner@example.test' },session: { id:randomUUID() } })
  const url=`${origin}/api/bots/${scope.botId}/definition`
  assert.equal((await handler(new Request(url),scope.botId!)).status,200)
  const command={action:'save',definition:{...defaults,instructions:'HTTP version'},expectedVersion:1,requestId:randomUUID()}
  const request=()=>new Request(url,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(command)})
  assert.equal((await handler(request(),scope.botId!)).status,200)
  assert.equal((await handler(request(),scope.botId!)).status,200)
  command.requestId=randomUUID()
  assert.equal((await handler(request(),scope.botId!)).status,409)
  assert.equal((await store.active(scope,defaults)).definition.instructions,'HTTP version')
})

/** Bytes each statement returns, the same estimate as the db_sample log (lib/db/egress-sample.ts), by the table it reads. */
function measuredStore(){
  const read={agent_kit_executions:0,coordinator_messages:0,statements:0}
  const queries:string[]=[]
  const count=(sql:string,rows:unknown[])=>{
    queries.push(sql)
    const table=/^\s*select\b[\s\S]*?\bfrom (agent_kit_executions|coordinator_messages)\b/i.exec(sql)?.[1] as 'agent_kit_executions'|'coordinator_messages'|undefined
    if(table){read[table]+=Buffer.byteLength(JSON.stringify(rows));read.statements++}
  }
  const measured=new Proxy(pool,{get(target,prop){
    if(prop==='connect') return async()=>{
      const client=await target.connect()
      return new Proxy(client,{get(c,p){
        if(p!=='query') return Reflect.get(c,p)
        return async(sql:string,values?:unknown[])=>{const result=await c.query(sql,values);count(sql,result.rows??[]);return result}
      }})
    }
    if(prop==='query') return async(sql:string,values?:unknown[])=>{const result=await target.query(sql,values);count(sql,result.rows??[]);return result}
    return Reflect.get(target,prop)
  }}) as Pool
  return {store:new AgentKitStore(measured),pool:measured,read,queries}
}

test('one Coordinator turn with five tool calls reads the execution row without its snapshot (bytes per turn)',async t=>{
  const scope=await owner()
  // About the production size: the hosted instructions and catalog make a ~30 KB snapshot.
  const hostInstructions='Synthetic host policy. '.repeat(1300)
  const execution=await store.beginExecution(scope,`turn-bytes-${randomUUID()}`,hostInstructions,{harness:'ai_sdk',model:null} as never,defaults)
  const snapshotBytes=Buffer.byteLength(JSON.stringify(execution.snapshot))
  assert.ok(snapshotBytes>25_000,'the fixture snapshot is production sized')
  // Seed a synthetic transcript to measure the cost of a single history read.
  for(let position=1;position<=40;position++) await pool.query('insert into coordinator_messages(id,"userId","botId",position,message) values($1,$2,$3,$4,$5)',[randomUUID(),scope.ownerId,scope.botId,position,{role:position%2?'user':'assistant',content:'synthetic history '.repeat(500)}])
  const historyBytes=(await pool.query('select position,message from coordinator_messages where "userId"=$1 and "botId"=$2',[scope.ownerId,scope.botId])).rows.reduce((sum,row)=>sum+Buffer.byteLength(JSON.stringify(row)),0)
  const measured=measuredStore()
  // Include one history read in the budget before recording each tool call and finishing the execution.
  await measured.pool.query('select "position","message" from coordinator_messages where ("userId"=$1 and "botId"=$2 and "position">$3) order by "position" asc',[scope.ownerId,scope.botId,0])
  const tools=execution.snapshot.effectiveTools.slice(0,5)
  assert.equal(tools.length,5)
  for(const [index,tool] of tools.entries()){
    await measured.store.recordTool(scope,execution.id,`call-${index}`,tool,'start')
    await measured.store.recordTool(scope,execution.id,`call-${index}`,tool,'finish',index===4?'error':'ok')
  }
  const finished=await measured.store.finishExecution(scope,execution.id,'completed')
  assert.deepEqual(finished,{failureCases:execution.snapshot.definition.hooks.includes('failure_cases'),revision:execution.snapshot.revision,revisionId:execution.snapshot.revisionId})
  t.diagnostic(JSON.stringify({event:'coordinator_turn_bytes',tools:5,snapshotBytes,agentKitExecutionsBytes:measured.read.agent_kit_executions,coordinatorMessagesBytes:measured.read.coordinator_messages,historyBytes,statements:measured.read.statements}))
  // Before: every hook and the finish read the whole snapshot (12 × ~30 KB per five-tool turn).
  assert.ok(measured.read.agent_kit_executions<=4_096,`agent_kit_executions bytes per turn: ${measured.read.agent_kit_executions}`)
  assert.ok(measured.read.coordinator_messages<=historyBytes*1.1,`coordinator_messages bytes per turn: ${measured.read.coordinator_messages}`)
  assert.equal(await measured.store.executionStatus(scope,execution.id),'completed')
})

test('the narrow execution read still refuses a tool outside the grant and a closed execution',async()=>{
  const scope=await owner()
  const execution=await store.beginExecution(scope,`narrow-${randomUUID()}`,'host',{harness:'codex',model:null},defaults)
  const tool=execution.snapshot.effectiveTools[0]
  await assert.rejects(store.recordTool(scope,execution.id,'call-1','not_a_tool','start'),/agentToolNotAllowed/)
  await store.recordTool(scope,execution.id,'call-1',tool,'start')
  assert.equal(await store.executionStatus(scope,execution.id),'running')
  await store.finishExecution(scope,execution.id,'failed','turn_failed')
  // A replayed start of an already recorded call is idempotent; a new call on the ended execution is refused.
  await store.recordTool(scope,execution.id,'call-1',tool,'start')
  await assert.rejects(store.recordTool(scope,execution.id,'call-2',tool,'start'),/agentExecutionClosed/)
  await assert.rejects(store.executionStatus({...scope,botId:randomUUID()},execution.id),/agentScopeNotFound/)
})

test('a failed execution preserves the snapshot and replays its failure events once',async()=>{
  const scope=await owner(),executionKey=`preparation:${randomUUID()}:0`
  const execution=await store.beginExecution(scope,executionKey,'frozen host policy',{harness:'ai_sdk',model:'fixture'},defaults)
  assert.ok(execution.snapshot.definition.hooks.includes('failure_cases'))
  const result=await store.finishExecution(scope,execution.id,'failed','turn_failed')
  assert.deepEqual(await store.finishExecution(scope,execution.id,'failed','turn_failed'),result)
  const saved=await store.readExecution(scope,execution.id)
  assert.equal(saved.status,'failed')
  assert.deepEqual(saved.snapshot,execution.snapshot)
  const events=await pool.query('select event_key,kind,payload from agent_kit_events where execution_id=$1 order by event_key',[execution.id])
  assert.deepEqual(events.rows.map(row=>[row.event_key,row.kind]),[['failure','failure_case'],['finished','run_finished']])
  assert.deepEqual(events.rows.find(row=>row.event_key==='finished')?.payload,{status:'failed',failure:'turn_failed'})
})

test('a shared turn key cannot authorize finishing another owner or Bot execution',async()=>{
  const one=await owner(),two=await owner(),third={...one,botId:randomUUID()}
  await pool.query('insert into bots(id,"ownerId","workspaceId",name) values($1,$2,$3,$4)',[third.botId,third.ownerId,third.workspaceId,'Synthetic second bot'])
  const executionKey=`shared-preparation:${randomUUID()}:0`
  const executions=await Promise.all([one,two,third].map(scope=>store.beginExecution(scope,executionKey,'host',{harness:'ai_sdk',model:'fixture'},defaults)))
  for (const other of executions.slice(1)) {
    await assert.rejects(store.finishExecution(one, other.id, 'failed', 'turn_failed'), /agentExecutionNotFound/)
  }
  await store.finishExecution(one, executions[0].id, 'failed', 'turn_failed')
  assert.equal((await store.readExecution(one,executions[0].id)).status,'failed')
  assert.equal((await store.readExecution(two,executions[1].id)).status,'running')
  assert.equal((await store.readExecution(third,executions[2].id)).status,'running')
  await assert.rejects(store.finishExecution({...one,botId:two.botId},executions[0].id,'failed','turn_failed'),/agentScopeNotFound/)
  await assert.rejects(store.finishExecution({...one,workspaceId:two.workspaceId},executions[0].id,'failed','turn_failed'),/agentScopeNotFound/)
})

test('finishing a nonexistent execution allocates no rows or events',async()=>{
  const scope=await owner()
  await assert.rejects(store.finishExecution(scope,randomUUID(),'failed','turn_failed'),/agentExecutionNotFound/)
  const rows=await pool.query('select count(*)::int as count from agent_kit_executions where owner_id=$1 and bot_key=$2',[scope.ownerId,scope.botId])
  assert.equal(rows.rows[0].count,0)
  const events=await pool.query('select count(*)::int as count from agent_kit_events where owner_id=$1 and bot_key=$2',[scope.ownerId,scope.botId])
  assert.equal(events.rows[0].count,0)
})

test('a later failure cannot rewrite an already completed execution or its immutable finished event',async()=>{
  const scope=await owner(),executionKey=`completed-preparation:${randomUUID()}:0`
  const execution=await store.beginExecution(scope,executionKey,'host',{harness:'ai_sdk',model:'fixture'},defaults)
  await store.finishExecution(scope,execution.id,'completed')
  await assert.rejects(store.finishExecution(scope,execution.id,'failed','turn_failed'),/agentEventConflict/)
  assert.equal((await store.readExecution(scope,execution.id)).status,'completed')
  const events=await pool.query('select payload from agent_kit_events where execution_id=$1 and event_key=$2',[execution.id,'finished'])
  assert.deepEqual(events.rows,[{payload:{status:'completed',failure:null}}])
})

test('concurrent failures lock one execution and record one terminal failure',async()=>{
  const scope=await owner(),executionKey=`concurrent-preparation:${randomUUID()}:0`
  const execution=await store.beginExecution(scope,executionKey,'host',{harness:'ai_sdk',model:'fixture'},defaults)
  const results=await Promise.all([store.finishExecution(scope,execution.id,'failed','turn_failed'),store.finishExecution(scope,execution.id,'failed','turn_failed')])
  assert.deepEqual(results[0],results[1])
  assert.equal((await store.readExecution(scope,execution.id)).status,'failed')
  const events=await pool.query('select event_key,count(*)::int as count from agent_kit_events where execution_id=$1 group by event_key order by event_key',[execution.id])
  assert.deepEqual(events.rows,[{event_key:'failure',count:1},{event_key:'finished',count:1}])
})

test('finish and replay each read only the narrow execution state once', async () => {
  const scope = await owner()
  const execution = await store.beginExecution(scope, randomUUID(), 'Frozen host policy. '.repeat(2000), { harness: 'ai_sdk', model: 'fixture' }, defaults)
  for (const attempt of ['finish', 'replay']) {
    const measured = measuredStore()
    const result = await measured.store.finishExecution(scope, execution.id, 'failed', 'turn_failed')
    assert.equal(result.revisionId, execution.snapshot.revisionId, attempt)
    assert.equal(measured.read.statements, 1)
    const stateReads = measured.queries.filter(query => /from agent_kit_executions\b/.test(query))
    assert.equal(stateReads.length, 1)
    assert.doesNotMatch(stateReads[0].split(/\bfrom\b/i)[0], /\bsnapshot\s*(?:,|$)|select\s+\*/i)
    assert.ok(measured.read.agent_kit_executions <= 512, 'only narrow state facts cross this read')
  }
})
