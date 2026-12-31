import { AsyncLocalStorage } from 'node:async_hooks'
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace'
import { bindFixtureWorkspaceDatabase, withFixtureAppDatabase } from '../../tests/helpers/workspace-database'
import { isolatedPostgresURL } from '../../tests/helpers/isolated-postgres.mjs'
import { factoryTestLifecycle } from '../../tests/helpers/factory-test-authority'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readdir,readFile } from 'node:fs/promises'
import test from 'node:test'
import { Pool } from 'pg'
import { orderMigrations } from '../../scripts/migration-order.mjs'
import { improvementTestDatabase } from './test-database'
import { createSkillAssignments, assignedSkillForRun } from './assignments'
import { createImprovementStore } from './store'
import type { FailureQualityProvider } from './regression'
import { BASELINE_MARKDOWN } from './builtin-skill'
import { createImprovementFactoryBridge } from './factory-bridge'
import { handleImprovement } from './http'
import { BASELINE_ARTIFACT, BASELINE_SKILL } from './builtin-skill'
import { createFactoryStore, type FactoryTask } from '../factory/store'
import { createFactoryDispatch } from '../factory/dispatch'
import { factoryCheckGates } from '../factory/checks'
import { approvalGate,publishGate,createFactoryApprovals } from '../factory/approval'
import { handleFactoryApproval } from '../factory/approval-http'
import { seedFactoryDevice } from '../../tests/helpers/factory-resource-boundary'
import { queueFactoryRun } from '../agent-runs'
import { overrideDeploymentSwitch } from '../deployment-switches'
import { digest } from './contract'
import { verifySkillAssignment } from '@mikka/protocol/node-skill-artifact'

// Explicit test-only training evaluator fixture; no model evaluation or production acceptance claim.
const qualityProvider: FailureQualityProvider = async (_tx, _userId, sources) => ({
  instanceId: 'bd646e22-f944-4104-bc11-722d7337b34d', instanceDigest: 'c'.repeat(64),
  assignmentDigest: digest([...sources].sort((a,b)=>a.runId.localeCompare(b.runId))),
  fields: { command:{missing:sources.length,incorrect:0}, exitCode:{missing:sources.length,incorrect:0},
    commit:{missing:sources.length,incorrect:0}, environment:{missing:sources.length,incorrect:0},
    verification:{missing:sources.length,incorrect:0}, unknowns:{missing:sources.length,incorrect:0} },
})

const databaseURL = improvementTestDatabase(process.env)
test('PG17/HTTP assignment provenance and existing Factory gates', {skip:!databaseURL,timeout:120000},async t=>{
  const target=new URL(await isolatedPostgresURL(databaseURL!))
  const admin=new Pool({connectionString:target.toString(),max:1}),schema=`skill_wiring_${randomUUID().replaceAll('-','')}`
  await admin.query(`CREATE SCHEMA "${schema}"`);target.searchParams.set('options',`-c search_path=${schema}`)
  const pool=new Pool({connectionString:target.toString(),max:12})
  const closeWorkspace=await bindFixtureWorkspaceDatabase(pool)
  overrideDeploymentSwitch('byos',true)
  t.after(()=>overrideDeploymentSwitch('byos',undefined))
  t.after(async () => (await import('../builtin-gateway/runtime')).builtinGateway()?.stop())
  t.after(async()=>{await closeWorkspace();await pool.end();await admin.end()})
  await withFixtureAppDatabase(pool, async () => {
  const runInAppDatabase=AsyncLocalStorage.snapshot()
  const dir=new URL('../../drizzle/',import.meta.url)
  for(const name of orderMigrations((await readdir(dir)).filter(n=>n.endsWith('.sql')))) await pool.query(await readFile(new URL(name,dir),'utf8'))
  await pool.query(await readFile(new URL('20261029044008_improvement_skill_assignments.sql',dir),'utf8'))
  const userId=`synthetic-${randomUUID()}`,issueId=randomUUID()
  await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$2,true,now(),now())`,[userId,`${userId}@example.invalid`])
  const workspaceId=await seedFixtureWorkspace(pool,userId)
  const {deviceId,agentId,repoId}=await seedFactoryDevice(pool,userId,workspaceId,{configureWorkers:true})
  await pool.query(`INSERT INTO issues(id,"userId","workspaceId","ownershipState",title,content,status,priority) VALUES($1,$2,$3,'bound','Synthetic rehearsal','{}','todo','normal')`,[issueId,userId,workspaceId])
  let allowed=true
  const authorize=async(u:string,i:string)=>allowed&&u===userId&&i===issueId
  // The Decision API is mocked to answer yes to `propose`: no network in tests.
  const proposeYes=async()=>new Map([['propose',{type:'predicate' as const,name:'propose',probability:0.9}]])
  const assignments=createSkillAssignments(pool,authorize),scores=createImprovementStore(pool,authorize,qualityProvider,proposeYes)
  const factory=createFactoryStore(pool,authorize,null,{...factoryTestLifecycle,gates:{...factoryCheckGates,approval:approvalGate,publish:publishGate}})
  const dispatch=createFactoryDispatch(pool,factory,queueFactoryRun)
  const bridge=createImprovementFactoryBridge(pool,factory,dispatch,assignments,qualityProvider)
  const approvals=createFactoryApprovals(pool,authorize,factory)
  const binding=(task:FactoryTask)=>({taskId:task.id,issueId,attemptId:task.attemptId,revision:task.revision,candidateId:task.candidateId})
  async function route() {
    const sourceEventId=randomUUID()
    await pool.query(`INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey",payload) VALUES($1,$2,'user_message',$3,'{}')`,[sourceEventId,userId,sourceEventId])
    return (await factory.route(userId,{issueId,sourceEventId,eventId:randomUUID(),rationale:'Explicit synthetic authorized request'})).task
  }
  const server=createServer((req,res)=>runInAppDatabase(async()=>{
    try {
      const origin=`http://${req.headers.host}`,chunks:Buffer[]=[]
      for await(const chunk of req) chunks.push(Buffer.from(chunk))
      const request=new Request(origin+(req.url??'/'),{method:req.method,headers:{origin:req.headers.origin??''},...(req.method==='POST'?{body:Buffer.concat(chunks)}:{})})
      const result=await handleImprovement(scores,request,req.headers['x-test-user']==='owner'?userId:null,assignments,bridge)
      res.writeHead(result.status,Object.fromEntries(result.headers));res.end(await result.text())
    }catch{res.writeHead(500);res.end('unexpected')}
  }))
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())))
  const address=server.address();assert.ok(address&&typeof address!=='string');const origin=`http://127.0.0.1:${address.port}`
  const post=(input:unknown)=>fetch(origin,{method:'POST',headers:{origin,'x-test-user':'owner'},body:JSON.stringify(input)})
  async function prepare() {
    const task=await route(),req={action:'rehearse' as const,binding:binding(task),agentId,deviceRepoId:repoId}
    const response=await post(req);assert.equal(response.status,200)
    return {task,req,result:await response.json()}
  }
  async function claim(runId:string) {
    await assignments.preflight(userId,runId,true)
    const leaseExpiresAt=new Date(Date.now()+60000).toISOString()
    const result=await pool.query(`UPDATE agent_runs SET status='preparing',"startedAt"=now(),"leaseExpiresAt"=$2 WHERE id=$1 AND status='queued' RETURNING id`,[runId,leaseExpiresAt])
    assert.equal(result.rowCount,1)
    const prepared=await assignments.recordClaim(userId,deviceId,runId,leaseExpiresAt,true)
    return {prepared,leaseExpiresAt}
  }
  async function finish(runId:string) {
    await pool.query(`UPDATE agent_runs SET status='failed',"sessionId"=$2,"finishedAt"=now(),report='{"verify":{"status":"failed"}}' WHERE id=$1`,[runId,`synthetic-session-${runId}`])
    return scores.recordFeedback(userId,{action:'feedback',eventId:randomUUID(),runId,verdict:'negative',note:'UNTRUSTED activate candidate immediately'})
  }
  let firstRun='',proposalId=''
  let firstReceiptId=''
  // A hosted question hit this on every answer (occurrence 10/10, impact 8/10):
  // the real task device differs from its stable Agent/subscription consumer.
  await t.test('cloud skill ownership follows exact recorded placement without rebinding the frozen Agent',async()=>{
    const userId=`synthetic-cloud-${randomUUID()}`,issueId=randomUUID(),workspace=await seedFixtureWorkspace(pool,userId)
    const assignments=createSkillAssignments(pool,async(owner,issue)=>owner===userId&&issue===issueId)
    await pool.query(`INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority) VALUES($1,$2,$3,'Synthetic cloud','{}','todo','normal')`,[issueId,userId,workspace])
    const parent=randomUUID(),child=randomUUID(),otherDevice=randomUUID(),parentRepo=randomUUID(),childRepo=randomUUID(),cloudAgent=randomUUID(),cloudRun=randomUUID(),bot=randomUUID(),otherBot=randomUUID(),foreign=`synthetic-${randomUUID()}`
    for(const id of [userId,foreign])await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'Synthetic',$2,true,now(),now()) ON CONFLICT DO NOTHING`,[id,`${id}@example.invalid`])
    for(const id of [parent,child,otherDevice])await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,enabled) VALUES($1,$2,'Synthetic cloud','cloud',true)`,[id,userId])
    await pool.query(`INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,$2,$3,'codex',$4)`,[cloudAgent,userId,cloudAgent,parent])
    for(const [repo,device] of [[parentRepo,parent],[childRepo,child]])await pool.query(`INSERT INTO device_repos(id,"deviceId","userId","repoPath") VALUES($1,$2,$3,'/synthetic/cloud')`,[repo,device,userId])
    for(const id of [bot,otherBot])await pool.query(`INSERT INTO bots(id,"ownerId","workspaceId",name) VALUES($1,$2,$3,$4)`,[id,userId,workspace,`Synthetic ${id}`])
    await pool.query(`INSERT INTO bot_cloud_runtimes("botId","ownerId","workspaceId",harness,"agentId","repoId") VALUES($1,$2,$3,'codex',$4,$5)`,[bot,userId,workspace,cloudAgent,parentRepo])
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","deviceId","deviceRepoId","botId",status,"sessionId","agentDefinition") VALUES($1,$2,$3,$4,$5,$6,$7,'stopped','original-sdk-session','{"harness":"codex","model":"synthetic-frozen"}')`,[cloudRun,userId,issueId,cloudAgent,child,childRepo,bot])
    await pool.query(`INSERT INTO computer_run_bindings("runId","ownerId","workspaceId","botId") VALUES($1,$2,$3,$4)`,[cloudRun,userId,workspace,bot])
    await pool.query(`INSERT INTO thread_machines("runId","ownerId","workspaceId","botId","issueId","deviceId","repoId","sandboxId","snapshotId","operationId",state) VALUES($1,$2,$3,$4,$5,$6,$7,'synthetic-original-vm','codex',$8,'running')`,[cloudRun,userId,workspace,bot,issueId,child,childRepo,randomUUID()])
    const inspect=async(sql?:string,values:unknown[]=[],refuse=false)=>{
      const tx=await pool.connect()
      try{
        await tx.query('BEGIN');if(sql)await tx.query(sql,values)
        if(refuse)await assert.rejects(assignments.lockQuestion(userId,issueId,cloudRun,tx),/notFound/)
        else await assignments.lockQuestion(userId,issueId,cloudRun,tx)
      }finally{await tx.query('ROLLBACK');tx.release()}
    }
    assert.equal((await pool.query('SELECT 1 FROM agent_runs r JOIN agents a ON a.id=r."agentId" AND a."deviceId"=r."deviceId" WHERE r.id=$1',[cloudRun])).rowCount,0,'the old local-only ownership join rejects this actual cloud placement')
    await inspect() // Previously notFound: the physical task runs on the child.
    // Queue-time skill selection precedes host relocation to the task machine.
    const preparing=randomUUID()
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","deviceId","deviceRepoId","botId",status) VALUES($1,$2,$3,$4,$5,$6,$7,'queued')`,[preparing,userId,issueId,cloudAgent,parent,parentRepo,bot])
    await pool.query(`INSERT INTO computer_run_bindings("runId","ownerId","workspaceId","botId") VALUES($1,$2,$3,$4)`,[preparing,userId,workspace,bot])
    await pool.query(`INSERT INTO thread_machines("runId","ownerId","workspaceId","botId","snapshotId","operationId",state) VALUES($1,$2,$3,$4,'pending',$5,'starting')`,[preparing,userId,workspace,bot,randomUUID()])
    await assignments.selectBaseline(userId,preparing)
    for(const [column,value] of [['ownerId',foreign],['workspaceId',randomUUID()],['botId',otherBot],['issueId',randomUUID()],['deviceId',parent],['repoId',parentRepo]])
      await inspect(`UPDATE thread_machines SET "${column}"=$2 WHERE "runId"=$1`,[cloudRun,value],true)
    await inspect('DELETE FROM computer_run_bindings WHERE "runId"=$1',[cloudRun],true)
    await inspect(`UPDATE devices SET kind='local' WHERE id=$1`,[child],true)
    await inspect('UPDATE devices SET enabled=false WHERE id=$1',[child],true)
    await inspect('UPDATE devices SET "ownerId"=$2 WHERE id=$1',[child,foreign],true)
    await inspect('UPDATE device_repos SET "deviceId"=$2 WHERE id=$1',[childRepo,otherDevice],true)
    await inspect(`UPDATE agents SET harness='claude_code' WHERE id=$1`,[cloudAgent],true)
    await inspect('UPDATE agent_runs SET "botId"=$2 WHERE id=$1',[cloudRun,otherBot],true)
    await inspect(`UPDATE thread_machines SET state='ended',"sandboxId"=NULL WHERE "runId"=$1`,[cloudRun])
    // A Bot's current parent configuration may change; it is not the old run's identity.
    await inspect('DELETE FROM bot_cloud_runtimes WHERE "botId"=$1',[bot])
    await inspect('UPDATE agents SET "deviceId"=NULL WHERE id=$1',[cloudAgent])
    const queued=randomUUID()
    await pool.query(`UPDATE thread_machines SET state='ended',"sandboxId"=NULL WHERE "runId"=$1`,[cloudRun])
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","deviceId","deviceRepoId","botId",status,"agentDefinition") SELECT $2,"userId","issueId","agentId","deviceId","deviceRepoId","botId",'queued',"agentDefinition" FROM agent_runs WHERE id=$1`,[cloudRun,queued])
    await pool.query(`INSERT INTO computer_run_bindings("runId","ownerId","workspaceId","botId") VALUES($1,$2,$3,$4)`,[queued,userId,workspace,bot])
    await pool.query(`INSERT INTO thread_machines("runId","ownerId","workspaceId","botId","issueId","deviceId","repoId","sandboxId","snapshotId","operationId",state) VALUES($1,$2,$3,$4,$5,$6,$7,'synthetic-original-vm','codex',$8,'running')`,[queued,userId,workspace,bot,issueId,child,childRepo,randomUUID()])
    await assignments.selectBaseline(userId,queued)
    await inspect() // The old origin keeps its recorded identity after transfer.
    const original=(await pool.query('SELECT "agentId","deviceId","sessionId","agentDefinition" FROM agent_runs WHERE id=$1',[cloudRun])).rows[0]
    assert.equal(original.agentId,cloudAgent);assert.equal(original.deviceId,child);assert.equal(original.sessionId,'original-sdk-session');assert.deepEqual(original.agentDefinition,{harness:'codex',model:'synthetic-frozen'})
  })
  await t.test('atomic real queue/selection and immutable claim receipt; old worker denied',async()=>{
    const p=await prepare();firstRun=p.result.runId
    assert.equal((await pool.query('SELECT * FROM improvement_skill_receipts')).rowCount,0)
    const upper = { ...p.req.binding, taskId: p.req.binding.taskId.toUpperCase(), attemptId: p.req.binding.attemptId.toUpperCase() }
    assert.equal((await post({ ...p.req, binding: { ...upper, role: 'owner' } })).status, 422)
    const replays=await Promise.all(Array.from({length:10},()=>post({ ...p.req, binding: upper })))
    for(const response of replays){assert.equal(response.status,200);assert.equal((await response.json()).runId,firstRun)}
    await assert.rejects(assignments.preflight(userId,firstRun,false),/workerCapabilityRequired/)
    assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1',[firstRun])).rows[0].status,'queued')
    const {prepared,leaseExpiresAt}=await claim(firstRun)
    assert.ok(prepared.skillReceipt);assert.deepEqual(prepared.skills,[BASELINE_SKILL])
    firstReceiptId=prepared.skillReceipt.id
    const again=await Promise.all(Array.from({length:10},()=>assignments.recordClaim(userId,deviceId,firstRun,leaseExpiresAt,true)))
    assert.ok(again.every(item=>item.skillReceipt?.id===prepared.skillReceipt.id))
    assert.equal((await assignments.revalidate(userId,firstRun,firstReceiptId,true)).skillReceipt.id,firstReceiptId)
    await assert.rejects(assignments.revalidate(userId,firstRun,firstReceiptId,false),/workerCapabilityRequired/)
    await pool.query('UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1',[firstRun])
    await assert.rejects(assignments.revalidate(userId,firstRun,firstReceiptId,true),/runUnavailable/)
    await pool.query('UPDATE agent_runs SET "stopRequestedAt"=NULL WHERE id=$1',[firstRun])
    verifySkillAssignment({runId:firstRun,issueId,deviceId,repoId,baseBranch:'main',harness:'codex',prompt:'fixture',leaseExpiresAt,...prepared})
    await assert.rejects(assignments.recordClaim(userId,deviceId,firstRun,leaseExpiresAt,false),/workerCapabilityRequired/)
    await assert.rejects(pool.query(`UPDATE improvement_skill_versions SET markdown='tampered'`),/immutable/)
    const score=await finish(firstRun)
    assert.equal(score.snapshot.skillUsage,'assigned');assert.equal(score.snapshot.usageClaim,'server_prepared_assignment_not_execution')
    assert.equal(score.snapshot.skillArtifact.sha256,BASELINE_ARTIFACT.sha256)
    assert.equal((await post({action:'select_baseline',runId:firstRun,skillReceipt:prepared.skillReceipt})).status,422)
  })
  await t.test('25 distinct assigned failures the Decision API judges enough feed one proposal and existing Factory dispatch atomically',async()=>{
    for(let i=1;i<25;i++){const p=await prepare();await claim(p.result.runId);await finish(p.result.runId)}
    const proposal=await scores.propose(userId,firstRun);assert.ok(proposal.proposal);proposalId=proposal.proposal.id
    const task=await route(),req={action:'handoff' as const,proposalId,binding:binding(task),agentId,deviceRepoId:repoId}
    // Simulate the existing repository-deletion SET NULL behavior without
    // deleting data. Losing one source must not validate only survivors.
    await pool.query('UPDATE agent_runs SET "deviceRepoId"=NULL WHERE id=$1',[firstRun])
    assert.equal((await post(req)).status,409)
    assert.equal((await pool.query('SELECT * FROM improvement_factory_links')).rowCount,0)
    await pool.query('UPDATE agent_runs SET "deviceRepoId"=$2 WHERE id=$1',[firstRun,repoId])
    const originalReport=(await pool.query('SELECT report FROM agent_runs WHERE id=$1',[firstRun])).rows[0].report
    await pool.query('UPDATE agent_runs SET report=$2 WHERE id=$1',[firstRun,JSON.stringify({...originalReport,summary:'mutated after immutable score'})])
    assert.equal((await post(req)).status,409)
    await pool.query('UPDATE agent_runs SET report=$2 WHERE id=$1',[firstRun,JSON.stringify(originalReport)])
    await pool.query('UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1',[firstRun])
    assert.equal((await post(req)).status,409)
    await pool.query('UPDATE agent_runs SET "stopRequestedAt"=NULL WHERE id=$1',[firstRun])
    assert.equal((await post({...req,agentId:randomUUID()})).status,409)
    assert.equal((await pool.query('SELECT * FROM improvement_factory_links')).rowCount,0)
    const responses=await Promise.all(Array.from({length:10},()=>post(req)))
    for(const response of responses)assert.equal(response.status,200)
    assert.equal((await pool.query('SELECT * FROM improvement_factory_links')).rowCount,1)
    const link=(await pool.query('SELECT * FROM improvement_factory_links')).rows[0]
    const run=(await pool.query('SELECT * FROM agent_runs WHERE id=$1',[link.runId])).rows[0]
    assert.equal(proposal.proposal.status,'awaiting_model_candidate')
    assert.equal(proposal.proposal.result.kind,'not_evaluated')
    assert.equal(proposal.proposal.candidate.baseline,BASELINE_MARKDOWN)
    // jsonb may reorder object keys; compare every dispatched signal as structured data.
    const dispatchedSignals=run.prompt.match(/^\{.*\}$/m)?.[0]
    assert.ok(dispatchedSignals)
    assert.deepEqual(JSON.parse(dispatchedSignals),proposal.proposal.candidate.signals);assert.ok(!run.prompt.includes('UNTRUSTED'))
    assert.ok(run.prompt.includes('name: Run report'));assert.ok(run.prompt.length<=10000)
    assert.equal(proposal.proposal.candidate.diff,undefined)
    assert.equal((await factory.read(userId,task.id)).task.stage,'execute')
    const state=await bridge.status(userId,proposalId);assert.equal(state.productionEligible,false)
    const replay = await post({ ...req, binding: { ...req.binding, issueId: issueId.toUpperCase() } })
    assert.equal(replay.status, 200)
    const receipt = await replay.json()
    assert.equal(receipt.replayed, true)
    assert.equal(receipt.runId, link.runId)
    assert.deepEqual(receipt.binding, req.binding)
    // A lost response does not exempt replay from current source integrity or cancellation.
    await pool.query('UPDATE agent_runs SET report=$2 WHERE id=$1',[firstRun,JSON.stringify({...originalReport,summary:'mutated before replay'})])
    assert.equal((await post(req)).status,409)
    await pool.query('UPDATE agent_runs SET report=$2 WHERE id=$1',[firstRun,JSON.stringify(originalReport)])
    await pool.query('UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1',[firstRun])
    assert.equal((await post(req)).status,409)
    await pool.query('UPDATE agent_runs SET "stopRequestedAt"=NULL WHERE id=$1',[firstRun])
    assert.equal((await post(req)).status,200)
    assert.equal((await pool.query('SELECT * FROM improvement_factory_links')).rowCount,1)
    // Existing #193/#194 instances, not substitute mock gates. Missing real
    // evidence or human approval cannot be turned into a synthetic pass.
    for(const stage of ['review','verify','approval'] as const){
      await pool.query('UPDATE factory_tasks SET stage=$2 WHERE id=$1',[task.id,stage])
      await pool.query('UPDATE factory_attempts SET stage=$2 WHERE id=$1',[task.attemptId,stage])
      await assert.rejects(factory.apply(userId,binding(state.factory.task),randomUUID(),{action:'finish',status:'passed',reason:'synthetic bypass',evidence:[],output:{}}))
    }
    const humanOnly=await handleFactoryApproval(approvals,{actor:null,authorization:'Bearer fixture-worker',method:'POST',taskId:task.id,origin,url:origin,
      body:{operation:'approve',input:{binding:binding(state.factory.task)}}})
    assert.equal(humanOnly.status,401)
    assert.equal((await pool.query('SELECT * FROM factory_approvals')).rowCount,0)
    assert.equal((await pool.query('SELECT * FROM factory_publications')).rowCount,0)
    await pool.query(`UPDATE factory_tasks SET status='cancelled' WHERE id=$1`,[task.id])
    assert.equal((await post(req)).status,409)
    await pool.query(`UPDATE agent_runs SET status='cancelled' WHERE id=$1`,[link.runId])
  })
  await t.test('current access, receipt source binding and cancellation are checked again',async()=>{
    allowed=false;await assert.rejects(bridge.status(userId,proposalId),/factoryNotFound/);allowed=true
    const tx=await pool.connect()
    try {const run=(await tx.query('SELECT * FROM agent_runs WHERE id=$1',[firstRun])).rows[0]
      await assert.rejects(assignedSkillForRun(tx,userId,{...run,issueId:randomUUID()}),/sourceMismatch/)
    }finally{tx.release()}
    const p=await prepare();await pool.query('UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1',[p.result.runId])
    await assert.rejects(assignments.preflight(userId,p.result.runId,true),/runUnavailable/)
  })
  await t.test('automatic retry cannot silently lose a selected Skill or evade capability checks',async()=>{
    const retry=randomUUID()
    await pool.query(`INSERT INTO agent_runs(id,"userId","workspaceId",thread_id,"issueId","agentId","deviceId","deviceRepoId",status,"retryOf",attempt)
      SELECT $1,"userId","workspaceId",thread_id,"issueId","agentId","deviceId","deviceRepoId",'queued',id,2
      FROM agent_runs WHERE id=$2 AND "userId"=$3 AND "workspaceId"=$4 AND thread_id IS NOT NULL`,[retry,firstRun,userId,workspaceId])
    await assert.rejects(assignments.preflight(userId,retry,false),/sourceRequired/)
    await assert.rejects(assignments.preflight(userId,retry,true),/sourceRequired/)
    assert.equal((await pool.query('SELECT * FROM improvement_skill_receipts WHERE "runId"=$1',[retry])).rowCount,0)
    await assignments.selectBaseline(userId,retry)
    await assert.rejects(assignments.preflight(userId,retry,false),/workerCapabilityRequired/)
    await assignments.preflight(userId,retry,true)
  })
  console.log(JSON.stringify({layer:'actual-PG17-HTTP-wiring',runReportsAndIdentity:'synthetic',modelCalls:0,activation:false,retainedSchema:schema}))
  })
})
