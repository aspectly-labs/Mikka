import { randomUUID, randomBytes } from 'node:crypto'
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { Pool } from 'pg'
import { deviceForemanResponses } from '@mikka/protocol/device'
import { dbUrl } from './support/workspace-admin-db'
import { localRunFixture, cleanLocalRunFixture } from './support/local-run-fixture'

test('A signed-in paired device relays Bot and new threads through the active Factory', {skip:!dbUrl},async t=>{
  t.mock.property(process,'env',{...process.env,MIKKA_EDITION:'community',
    MIKKA_LITELLM_URL:'http://127.0.0.1:11438/v1',MIKKA_LITELLM_MASTER_KEY:'test-only',
    WORKSPACE_SECRETS_KEY:randomBytes(32).toString('hex')})
  const server=await import('../lib/server-runtime/server')
  mock.module('../lib/server-runtime/server',{namedExports:{ ...server,after:()=>{} }})
  const {pool:app}=await import('../lib/db')
  const {workspacePool}=await import('../lib/workspace-db')
  const {POST}=await import('../app/v1/devices/[deviceId]/foreman/route')
  const {startFactoryThread,replyFactoryThread}=await import('../lib/threads/foreman-intake')
  const {readForemanTurn,bindForemanSession,stopForemanTurn,finishForemanTurn}=await import('../lib/threads/foreman-runtime')
  const {deviceModelMenu,registeredForemanModel}=await import('../lib/threads/device-models')
  const {chatView}=await import('../lib/coordinator/store')
  const pool=new Pool({connectionString:dbUrl,max:3})
  const users:string[]=[]
  t.after(async()=>{
    try {
      await pool.query('DELETE FROM mikka_workspace_entitlements WHERE "workspaceId" IN (SELECT "workspaceId" FROM bots WHERE "ownerId"=ANY($1))',[users])
      await cleanLocalRunFixture(pool,users)
    } finally { await Promise.all([pool.end(),app.end(),workspacePool.end()]) }
  })
  const {person,addKey}=await localRunFixture(pool,users,'device-foreman')
  const p=await person('foreman')
  const other=await person('other')
  const {workspaceId,botId,deviceId}=p
  const owner={ownerId:p.id,workspaceId}
  const identity={expectedOwnerId:p.id,expectedWorkspaceId:workspaceId}
  await pool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud')`,[workspaceId])
  async function post(action:unknown,expected=200,token=p.token,target:string=deviceId) {
    const res=await POST(new Request('https://install.test/mikka/v1/devices/'+target+'/foreman',{
      method:'POST',headers:{'x-mikka-device-session':'1','x-mikka-client-version':'0.0.456','Content-Type':'application/json',
        ...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(action),
    }),{params:Promise.resolve({deviceId:target})})
    const json=await res.json()
    assert.equal(res.status,expected,JSON.stringify(json))
    return json
  }
  const setup={action:'configure',model:'qwen',models:['qwen','llama']}
  const next=async()=>deviceForemanResponses.next.parse(await post({action:'next'})).job
  await post(setup,401,'')
  await post(setup,404)
  await pool.query(`INSERT INTO device_token_devices("tokenId","deviceId","userId")
    SELECT id,$1,"userId" FROM device_tokens WHERE "userId"=$2`,[deviceId,p.id])
  await post(setup,404,other.token)
  await post({...setup,ownerId:other.id},400)
  await post({...setup,model:'missing'},400)
  await post({...setup,url:'https://outside.test'},400)
  assert.equal(await registeredForemanModel(pool,p.id,deviceId),null)
  assert.deepEqual(await post(setup),{configured:true})
  assert.equal(await registeredForemanModel(pool,p.id,deviceId),'qwen')
  assert.equal(await registeredForemanModel(pool,other.id,deviceId),null)
  const menu=await deviceModelMenu(owner,botId)
  assert.equal(menu?.current.route?.source,'device')
  const id=menu!.current.id
  const otherModel=menu!.groups[0].options[1].id
  const submission={...identity,requestId:randomUUID(),botId,message:'What is in this project?',foremanModel:{id}}
  await assert.rejects(startFactoryThread(owner,{...submission,expectedOwnerId:other.id}),{code:'authRequired'})
  await assert.rejects(startFactoryThread(owner,{...submission,machine:{kind:'cloud'}}),{code:'executionPlaceInvalid'})
  await assert.rejects(startFactoryThread(owner,{...submission,foremanModel:{id:'cloud'}}),{code:'threadModelUnavailable'})
  await assert.rejects(startFactoryThread(owner,{...submission,foremanModel:{id,effort:'high'}}),{code:'threadModelUnavailable'})
  const [receipt,again]=await Promise.all([startFactoryThread(owner,submission),startFactoryThread(owner,submission)])
  assert.equal(again.threadId,receipt.threadId)
  assert.notEqual(again.duplicate,receipt.duplicate)
  const claimed=await Promise.all([next(),next()])
  assert.equal(claimed.filter(Boolean).length,1)
  const job=claimed.find(item=>item!==null)!
  assert.equal(job.model,'qwen')
  assert.equal(job.message,submission.message)
  const {leaseId,attemptId,threadId}=job
  const scope={...owner,threadId,attemptId,botId}
  const check={action:'check',leaseId,attemptId}
  const finish={...check,action:'finish',result:{kind:'answer',text:'No files yet.'}}
  await assert.rejects(readForemanTurn(scope),{code:'threadCannotContinue'})
  await assert.rejects(bindForemanSession(scope,leaseId),{code:'threadReplaced'})
  await assert.rejects(finishForemanTurn(scope,leaseId,{kind:'answer',text:'wrong host'}),{code:'threadReplaced'})
  assert.deepEqual(await post(check),{active:true})
  assert.deepEqual(await post({...finish,leaseId:randomUUID()}),{accepted:false})
  await pool.query("UPDATE factory_thread_turns SET lease_until=now()-interval '1 second' WHERE attempt_id=$1",[attemptId])
  assert.deepEqual(await post(check),{active:false})
  const renewed=(await next())!
  assert.equal(renewed.attemptId,attemptId)
  assert.notEqual(renewed.leaseId,leaseId)
  assert.deepEqual(await post(finish),{accepted:false})
  for(let i=0;i<2;i++) assert.deepEqual(await post({...finish,leaseId:renewed.leaseId}),{accepted:true})
  assert.equal(await next(),null)
  const chat=async()=>chatView(p.id,100,botId,{enabled:true})
  const outcomes=async()=> (await pool.query(`SELECT f.outcome,f.response,f.failure_code,f.worker_run_id FROM factory_thread_turns f
    WHERE f.owner_id=$1 ORDER BY f.created_at`,[p.id])).rows
  assert.deepEqual(await outcomes(),[{outcome:'answer',response:'No files yet.',failure_code:null,worker_run_id:null}])
  assert.equal((await pool.query('SELECT id FROM agent_runs WHERE "userId"=$1',[p.id])).rowCount,0)
  await replyFactoryThread(owner,{...identity,threadId,expectedTurnId:attemptId,requestId:randomUUID(),text:'Next?',foremanModel:{id:otherModel}})
  const follow=(await next())!
  assert.equal(follow.model,'llama')
  assert.equal(follow.threadId,threadId)
  assert.equal((await deviceModelMenu(owner,botId))?.current.id,id)
  await stopForemanTurn(p.id,workspaceId,threadId,follow.attemptId)
  const complete=async(job:NonNullable<Awaited<ReturnType<typeof next>>>,kind:string,text:string)=>
    post({action:'finish',leaseId:job.leaseId,attemptId:job.attemptId,result:{kind,text}})
  assert.deepEqual(await complete(follow,'answer','late'),{accepted:false})
  assert.equal((await outcomes()).at(-1).outcome,'cancelled')

  const bot=async(message:string)=>startFactoryThread(owner,{...submission,surface:'bot',requestId:randomUUID(),message})
  const home=await bot('Help me prioritize')
  assert.notEqual(home.threadId,threadId)
  const before=await chat()
  assert.equal(before.working,true)
  assert.equal(before.items.at(-1)?.text,'Help me prioritize')
  await assert.rejects(bot('overlap'),{code:'threadCannotContinue'})
  const first=(await next())!
  assert.equal(first.threadId,home.threadId)
  await complete(first,'question','Which user?')
  const answered=await chat()
  assert.equal(answered.working,false)
  assert.equal(answered.items.at(-1)?.text,'Which user?')
  assert.equal((await bot('For new users')).threadId,home.threadId)
  await complete((await next())!,'answer','Start with sign-in.')
  assert.equal((await chat()).items.at(-1)?.text,'Start with sign-in.')
  assert.equal((await pool.query('SELECT id FROM agent_runs WHERE "userId"=$1',[p.id])).rowCount,0)
  // A device model handles triage, but only an independently configured
  // execution profile can run the work.
  const key=await addKey(p.id,'openai',['gpt-5'])
  await pool.query('UPDATE model_api_keys SET "responsesApi"=true WHERE id=$1 AND "ownerId"=$2',[key.id,p.id])
  const {changeOrder}=await import('../lib/model-order')
  await changeOrder(pool,owner,{kind:'add',at:0,entries:[{harness:'codex',model:'gpt-5',source:{kind:'api_key',keyId:key.id}}]})
  await pool.query(`UPDATE workspace_environments SET scope='personal',"ownerId"=$1
    WHERE id=(SELECT "environmentId" FROM bots WHERE id=$2)`,[p.id,botId])
  const {resolveModelDispatch}=await import('../lib/model-dispatch')
  const target=await resolveModelDispatch(pool,{...owner,botId},null,'local',deviceId,{agentId:p.agents.codex,harness:'codex',skipCatalogueRefresh:true})
  assert.equal(target.kind,'device',target.kind==='none'?target.reason:target.kind)
  const { AgentProfileStore }=await import('../lib/factory/agent-profile-store')
  const { createWorkspaceWorker,updateWorkspaceWorker,getWorkspaceWorker }=await import('../lib/factory/worker-service')
  const { authorizeBlueprintWorker }=await import('../lib/factory/blueprint-authority')
  const profiles=new AgentProfileStore(pool)
  const one={harness:'codex',model:'gpt-5'}
  const two={harness:'claude_code',model:'key-model-b',effort:'high'}
  const claude=await addKey(p.id,'anthropic',[{id:'key-model-b',capabilities:{effort:{supported:true,high:{supported:true}}}}])
  await changeOrder(pool,owner,{kind:'add',at:1,entries:[{harness:'claude_code',model:two.model,source:{kind:'api_key',keyId:claude.id}}]})
  const analyst=await updateWorkspaceWorker(profiles,owner,'planner',{version:1,routing:two})
  assert.equal(analyst.routing.effort,'high')
  await assert.rejects(updateWorkspaceWorker(profiles,owner,'planner',{version:1,routing:one}),{code:'agentProfileVersionConflict'})
  await assert.rejects(updateWorkspaceWorker(profiles,owner,'triager',{version:1,routing:one}),{code:'workerBuiltinImmutable'})
  assert.equal((await getWorkspaceWorker(profiles,{ownerId:other.id,workspaceId:other.workspaceId},'planner')).routing.harness,'inherit')
  const author=await createWorkspaceWorker(profiles,owner,{name:'Author',routing:one,instructions:'Write a short example.'})
  const editor=await createWorkspaceWorker(profiles,owner,{name:'Editor',routing:two,instructions:'Review the style.'})
  await assert.rejects(updateWorkspaceWorker(profiles,owner,editor.id,{version:editor.version,name:editor.name,
    routing:{...two,effort:'low'}}),{code:'agentProfileModelUnavailable'})
  assert.equal((await getWorkspaceWorker(profiles,owner,editor.id)).routing.effort,'high')
  await pool.query('UPDATE bots SET "defaultProfileId"=$2 WHERE id=$1',[botId,author.id])
  await bot('Create the onboarding guide')
  const execute=(await next())!
  await complete(execute,'execution','Create onboarding.md')
  const result=(await outcomes()).at(-1)
  assert.equal(result.outcome,'execution',JSON.stringify(result))
  assert.ok(result.worker_run_id)
  assert.deepEqual((await chat()).items.at(-1)?.threads,[result.worker_run_id])
  const {rows:[work]}=await pool.query('SELECT thread_id,"deviceId" FROM agent_runs WHERE id=$1',[result.worker_run_id])
  assert.equal(work.deviceId,p.deviceId)
  assert.notEqual(work.thread_id,home.threadId)
  const grant=(runId:string)=>authorizeBlueprintWorker(pool,{userId:p.id,workspaceId,runId,deviceId})
  const definition=async(runId:string)=>(await pool.query('SELECT "agentDefinition" AS definition FROM agent_runs WHERE id=$1',[runId])).rows[0].definition
  const firstWorker=await definition(result.worker_run_id)
  assert.equal(firstWorker.harness,one.harness)
  assert.equal(firstWorker.model,one.model)
  assert.equal(firstWorker.agentProfile.profileId,author.id)
  assert.equal((await grant(result.worker_run_id))?.workerId,author.id)
  await pool.query('UPDATE bots SET "defaultProfileId"=$2 WHERE id=$1',[botId,editor.id])
  await bot('Edit the release notes')
  await complete((await next())!,'execution','Edit the notes')
  const second=(await outcomes()).at(-1)
  assert.equal(second.outcome,'execution',JSON.stringify(second))
  const otherWorker=await definition(second.worker_run_id)
  assert.equal(otherWorker.harness,two.harness)
  assert.equal(otherWorker.model,two.model)
  assert.equal(otherWorker.agentProfile.profileId,editor.id)
  assert.equal(otherWorker.modelDispatch.effort,'high')
  const allowed=await grant(second.worker_run_id)
  assert.equal(allowed?.workerId,editor.id)
  assert.deepEqual(await definition(result.worker_run_id),firstWorker)
  await pool.query(`UPDATE factory_attempts SET output=jsonb_set(output,'{blueprint,digest}','"changed"') WHERE id=$1`,[allowed!.attemptId])
  assert.equal(await grant(second.worker_run_id),null)
  await pool.query(`UPDATE factory_tasks SET status='revoked' WHERE id=$1`,[(await grant(result.worker_run_id))!.taskId])
  assert.equal(await grant(result.worker_run_id),null)
  await bot('Stop this')
  const stopped=(await next())!
  assert.deepEqual(await post({action:'configure',model:null}),{configured:false})
  assert.deepEqual(await complete(stopped,'execution','should not run'),{accepted:false})
  assert.equal((await chat()).working,false)
  assert.equal((await outcomes()).at(-1).outcome,'cancelled')
  assert.equal(await deviceModelMenu(owner,botId),null)
  await assert.rejects(bot('No fallback'),{code:'threadModelUnavailable'})
})
