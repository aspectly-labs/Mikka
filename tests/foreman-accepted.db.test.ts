import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { normalizeRepository } from '@mikka/protocol/repository'
import { dbUrl } from './support/workspace-admin-db'
import { cleanLocalRunFixture, localRunFixture } from './support/local-run-fixture'
import { connectFixtureRepository } from './support/github-app-stub'
import { seedWorkerAssignments } from './support/worker-routing'

test('accepted work stays immutable when its owner sends a new instruction', {skip:!dbUrl}, async t => {
  t.mock.property(process,'env',{...process.env, MIKKA_EDITION:'community',
    MIKKA_LITELLM_URL:'http://127.0.0.1:11438/v1', MIKKA_LITELLM_MASTER_KEY:'test-only',
    WORKSPACE_SECRETS_KEY:randomBytes(32).toString('hex')})
  t.mock.method(globalThis,'fetch',async () => { throw new Error('unexpected external request') })
  const server=await import('../lib/server-runtime/server')
  t.mock.module('../lib/server-runtime/server',{namedExports:{...server,after:()=>{}}})
  const {pool:app}=await import('../lib/db')
  const {workspacePool}=await import('../lib/workspace-db')
  const {startFactoryThread,replyFactoryThread,deliverQueuedForemanMessage}=await import('../lib/threads/foreman-intake')
  const {sendThreadMessage}=await import('../lib/thread-continue')
  const {readDeviceForemanCommand,relayForeman}=await import('../lib/threads/device-relay')
  const {threadActionSession}=await import('./support/thread-action-request')
  const {getIssueThread,getOlderIssueThread}=await import('../app/actions/agents')
  const pool=new Pool({connectionString:dbUrl,max:3})
  const users:string[]=[]
  t.after(async () => {
    try {
      await pool.query('DELETE FROM mikka_workspace_entitlements WHERE "workspaceId" IN (SELECT "workspaceId" FROM bots WHERE "ownerId"=ANY($1))',[users])
      await cleanLocalRunFixture(pool,users)
    } finally { await Promise.all([pool.end(),app.end(),workspacePool.end()]) }
  })
  const {person,addKey}=await localRunFixture(pool,users,'accepted')
  const {id:ownerId,workspaceId,deviceId,botId,remote,agents}=await person('follow-up')
  const owner={ownerId,workspaceId}
  const device={ownerId,deviceId,tokenId:randomUUID()}
  const identity={expectedOwnerId:ownerId,expectedWorkspaceId:workspaceId}
  const session=await threadActionSession(ownerId,workspaceId)
  const history=(threadId:string)=>session.run(()=>getIssueThread(null,threadId,{kind:'history'}))
  await pool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud')`,[workspaceId])
  const {rows:[{environmentId}]}=await pool.query(`UPDATE workspace_environments SET scope='personal',"ownerId"=$2
    WHERE id=(SELECT "environmentId" FROM bots WHERE id=$1) RETURNING id AS "environmentId"`,[botId,ownerId])
  await connectFixtureRepository(t,pool,ownerId,remote)
  const repositoryKey=normalizeRepository(remote).key
  const foremanModel={id:'device:'+deviceId+':eve'}
  await relayForeman(device,{action:'configure',model:'eve'})
  const route=async () => {
    const key=await addKey(ownerId,'anthropic',['key-model-a'])
    return {place:'device',deviceId,agentId:agents.claude_code,harness:'claude_code',model:'key-model-a',
      source:{kind:'api_key',keyId:key.id}} as const
  }
  const first=await route()
  const {changeOrder}=await import('../lib/model-order')
  await changeOrder(pool,owner,{kind:'add',at:0,entries:[{harness:first.harness,model:first.model,source:first.source}]})
  await seedWorkerAssignments(pool,owner,first)
  async function finish(threadId:string,kind:'execution'|'answer',text:string) {
    const job=await readDeviceForemanCommand(device)
    assert.ok(job)
    assert.equal(job.threadId,threadId)
    const {attemptId}=job
    const completion={action:'finish',attemptId,result:{kind,text}} as const
    assert.deepEqual(await relayForeman(device,completion),{accepted:true})
    assert.deepEqual(await relayForeman(device,completion),{accepted:true})
    const {rows:[turn]}=await pool.query('SELECT outcome,failure_code,worker_run_id FROM factory_thread_turns WHERE attempt_id=$1',[attemptId])
    return {attemptId,...turn}
  }
  const work=async(runId:string)=>(await pool.query(`SELECT r.id,r.thread_id,r."issueId",r."continuesRunId",r."retryOf",r."agentDefinition" AS worker,
      t.id AS "taskId",t."attemptId",t."sourceEventId",t."candidateId",t.revision,t.stage,t.status,t.route,e.payload
    FROM agent_runs r JOIN factory_attempts a ON a."runId"=r.id JOIN factory_tasks t ON t.id=a."taskId"
    JOIN coordinator_events e ON t."sourceEventId"=e.id WHERE r.id=$1`,[runId])).rows[0]
  async function start(repositoryKeys?: string[]) {
    const message='Implement email sign-in'
    const {threadId}=await startFactoryThread(owner,{...identity,requestId:randomUUID(),botId,environmentId,repositoryKey,repositoryKeys,foremanModel,
      message,delivery:'pull_request'})
    const turn=await finish(threadId,'execution',message)
    assert.equal(turn.outcome,'execution',JSON.stringify(turn))
    return {turn,threadId,run:await work(turn.worker_run_id)}
  }
  // The worker and its Factory attempt above are real. Seed the durable
  // handoff facts without pushing a branch or contacting a live provider.
  async function handoff(run:Awaited<ReturnType<typeof work>>,kind:'publish'|'github'|'report'|'pending') {
    const candidate=randomUUID(),gate=randomUUID(),receipt=randomUUID(),sha='a'.repeat(40)
    const stage=kind==='publish'?'publish':'approval'
    const status=kind==='pending'||kind==='github'?'pending':'passed'
    const output={requestEpoch:run.sourceEventId,...(kind==='report'?{deliverableAcceptanceId:receipt}:kind==='publish'?{mergeId:receipt}:{})}
    await pool.query(`UPDATE agent_runs SET status='succeeded',"sessionId"=$2,"startedAt"=now()-interval '1 second',
      "finishedAt"=now(),"lastReply"='Private worker exchange',report=$3 WHERE id=$1`,
      [run.id,randomUUID(),{summary:'Email sign-in is ready. TEST_TOKEN=fixture-value',filesChanged:[]}])
    await pool.query(`INSERT INTO factory_candidates (id,"taskId","runId",kind,sha,repository,environment,scope)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'sign-in')`,[candidate,run.taskId,run.id,kind==='report'?'report':'repository',sha,repositoryKey,environmentId])
    await pool.query(`UPDATE factory_attempts SET status='passed',"candidateId"=$2,"finishedAt"=now() WHERE id=$1`,[run.attemptId,candidate])
    await pool.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"candidateId",reason,output)
      VALUES ($1,$2,$3,1,10,$4,$5,'handoff',$6)`,[gate,run.taskId,stage,status,candidate,output])
    await pool.query(`UPDATE factory_tasks SET stage=$2,status=$3,"candidateId"=$4,"attemptId"=$5,revision=revision+1 WHERE id=$1`,
      [run.taskId,stage,status,candidate,gate])
    if(kind==='report') await pool.query(`INSERT INTO factory_deliverable_acceptances (id,"taskId","candidateId","userId","sessionId","eventId")
      VALUES ($1,$2,$3,$4,$5,$6)`,[receipt,run.taskId,candidate,ownerId,session.sessionId,randomUUID()])
    if(kind==='publish'||kind==='github') await pool.query(`INSERT INTO factory_merges (id,"taskId","candidateId","userId","eventId",
        "pullRequestUrl",sha,status,source,"headSha","finishedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,'merged',$8,$7,now())`,
      [receipt,run.taskId,candidate,ownerId,randomUUID(),remote.slice(0,-4)+'/pull/1',sha,kind==='github'?'github':'mikka'])
    return {receipt,gate}
  }

  const {threadId,run,turn}=await start()
  const {receipt}=await handoff(run,'publish')
  const before=await work(run.id)
  const refuseDirectRewrite=(runId:string)=>assert.rejects(
    sendThreadMessage(ownerId,runId,'Reuse this finished task','user',randomUUID()),
    {code:'threadReplaced'})
  await refuseDirectRewrite(run.id)
  const reply={...identity,threadId,foremanModel,expectedLatestRunId:run.id,expectedTurnId:turn.attemptId}
  await replyFactoryThread(owner,{...reply,requestId:randomUUID(),text:'Why this design?'})
  const answer=await finish(threadId,'answer','It avoids a second login.')
  assert.equal(answer.outcome,'answer')
  assert.equal(answer.worker_run_id,null)
  assert.deepEqual(await work(run.id),before)
  const second=await route()
  await seedWorkerAssignments(pool,owner,second)
  const text='Add WeChat sign-in'
  const request={...reply,requestId:randomUUID(),text,expectedTurnId:answer.attemptId}
  const submitted=await replyFactoryThread(owner,request)
  assert.equal(submitted.threadId,threadId)
  const sent=await finish(threadId,'execution',text)
  assert.equal(sent.outcome,'execution',JSON.stringify(sent))
  assert.equal((await replyFactoryThread(owner,request)).duplicate,true)
  assert.deepEqual(await work(run.id),before)
  const child=await work(sent.worker_run_id)
  for(const key of ['id','thread_id','issueId','taskId','sourceEventId','attemptId']) assert.notEqual(child[key],before[key],key)
  assert.deepEqual([child.continuesRunId,child.retryOf,child.candidateId],[null,null,null])
  assert.equal(child.worker.apiKey.keyId,second.source.keyId)
  assert.equal(child.payload.previousRunId,undefined)
  assert.equal(child.payload.text,text)
  assert.deepEqual(child.payload.acceptedWork,{issueId:run.issueId,runId:run.id,title:'Pull request',
    summary:'Email sign-in is ready. TEST_TOKEN=[REDACTED]'})
  assert.equal((await pool.query('SELECT 1 FROM factory_merges WHERE id=$1 AND "taskId"=$2',[receipt,run.taskId])).rowCount,1)
  const {rows:[grant]}=await pool.query(`SELECT a.output,f.settings FROM factory_thread_turns f
    JOIN factory_attempts a ON a.id=f.attempt_id WHERE f.thread_id=$1`,[child.thread_id])
  assert.equal(grant.output.delegatedBy,sent.attemptId)
  assert.equal(grant.output.continuation,undefined)
  assert.equal(grant.output.delegation.continuation,undefined)
  assert.equal(grant.settings.workerModel,undefined)
  const page=await history(threadId)
  assert.ok('foreman' in page)
  assert.partialDeepStrictEqual(page.foreman.turns.at(-1),{message:text,childThreadId:child.thread_id,outcome:'execution'})
  assert.equal(page.foreman.turns.at(-2)?.childThreadId,undefined)
  assert.equal(page.thread.latestRunId,run.id)
  const opened=await history(child.thread_id)
  assert.ok('foreman' in opened)
  assert.equal(opened.foreman.turns[0].message,text)
  assert.equal(opened.foreman.turns[0].childThreadId,undefined)
  await deliverQueuedForemanMessage(owner,threadId,run.id,randomUUID(),'Why a separate task?')
  const queued=await finish(threadId,'answer','Email sign-in has already shipped.')
  const older=await session.run(()=>getOlderIssueThread(null,threadId,{turnId:queued.attemptId}))
  assert.ok('turns' in older)
  assert.equal(older.turns.at(-1)?.childThreadId,child.thread_id)
  const access=await pool.query(`UPDATE resource_access_policies SET visibility='quarantined' WHERE kind='task' AND id=$1`,[child.issueId])
  assert.equal(access.rowCount,1)
  const hidden=await history(threadId)
  assert.ok('foreman' in hidden)
  assert.equal(hidden.foreman.turns.at(-2)?.childThreadId,undefined)
  await pool.query(`UPDATE resource_access_policies SET visibility='private' WHERE kind='task' AND id=$1`,[child.issueId])
  await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1',[child.thread_id])
  const archived=await history(threadId)
  assert.ok('foreman' in archived)
  assert.equal(archived.foreman.turns.at(-2)?.childThreadId,undefined)

  await t.test('a report accepted in a worker-originated thread preserves the plan preference, never the prior approval',async()=>{
    const original=await start()
    await handoff(original.run,'report')
    // A Bot/automation worker may have no private Foreman transcript. Its
    // task records the original request, independent of the completed gate.
    await pool.query('DELETE FROM factory_thread_turns WHERE thread_id=$1',[original.threadId])
    await pool.query(`UPDATE factory_tasks SET route=route||$2::jsonb WHERE id=$1`,
      [original.run.taskId,{outcome:'deliverable',needsSpec:true}])
    const before=await work(original.run.id)
    await refuseDirectRewrite(original.run.id)
    const text='Plan a second sign-in method'
    await replyFactoryThread(owner,{...identity,foremanModel,threadId:original.threadId,
      text,expectedLatestRunId:original.run.id,expectedTurnId:null,requestId:randomUUID()})
    const response=await finish(original.threadId,'execution',text)
    assert.equal(response.outcome,'execution',JSON.stringify(response))
    const next=await work(response.worker_run_id)
    assert.equal(next.stage,'spec')
    assert.equal(next.route.outcome,'deliverable')
    assert.equal(next.route.needsSpec,true)
    assert.equal(next.candidateId,null)
    assert.notEqual(next.issueId,before.issueId)
    assert.deepEqual(await work(original.run.id),before)
  })

  await t.test('GitHub merges require the exact candidate even when the approval stage remains pending',async()=>{
    const original=await start()
    const {receipt}=await handoff(original.run,'github')
    await refuseDirectRewrite(original.run.id)
    const input={...identity,foremanModel,threadId:original.threadId,expectedLatestRunId:original.run.id,
      expectedTurnId:original.turn.attemptId,text:'New sign-in option',requestId:randomUUID()}
    await assert.rejects(replyFactoryThread(owner,{...input,workerModel:{model:second.model,source:second.source}}),
      {code:'threadModelUnavailable'})
    await replyFactoryThread(owner,input)
    await pool.query('UPDATE factory_merges SET "headSha"=$2 WHERE id=$1',[receipt,'b'.repeat(40)])
    const stale=await finish(original.threadId,'execution',input.text)
    assert.equal(stale.outcome,'failed')
    assert.equal(stale.worker_run_id,null)
    await pool.query('UPDATE factory_merges SET "headSha"=sha WHERE id=$1',[receipt])
    await replyFactoryThread(owner,{...input,requestId:randomUUID(),expectedTurnId:stale.attemptId})
    const next=await finish(original.threadId,'execution',input.text)
    assert.equal(next.outcome,'execution',JSON.stringify(next))
    assert.notEqual((await work(next.worker_run_id)).issueId,original.run.issueId)
  })

  await t.test('a revision before acceptance stays on its original task and run chain',async()=>{
    const excluded = 'v2/github.com/example/excluded'
    await pool.query('UPDATE workspace_environments SET configuration=$2,repositories=$3 WHERE id=$1', [environmentId,
      { repositoryKeys: [excluded] }, JSON.stringify([{ key: excluded, primary: true }, { key: repositoryKey, clone: 'demand' }])])
    const original=await start([repositoryKey])
    assert.deepEqual(original.run.worker.projectExecution.environment.repositoryKeys, [repositoryKey])
    await handoff(original.run,'pending')
    const text='Fix the sign-in error message'
    await replyFactoryThread(owner,{...identity,foremanModel,text,threadId:original.threadId,
      expectedLatestRunId:original.run.id,expectedTurnId:original.turn.attemptId,requestId:randomUUID()})
    const revision=await finish(original.threadId,'execution',text)
    assert.equal(revision.outcome,'execution',JSON.stringify(revision))
    const next=await work(revision.worker_run_id)
    assert.equal(next.thread_id,original.threadId)
    assert.equal(next.issueId,original.run.issueId)
    assert.equal(next.taskId,original.run.taskId)
    assert.equal(next.continuesRunId,original.run.id)
    assert.deepEqual(next.worker.projectExecution, original.run.worker.projectExecution)
  })
})
