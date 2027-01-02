import { randomUUID, randomBytes } from 'node:crypto'
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { Pool } from 'pg'
import { DEVICE_SESSION_HEADER, DEVICE_SESSION_VERSION, SOURCE_DAEMON_VERSION, runCommandsResponse, type DeviceForemanCommand } from '@mikka/protocol/device'
import { CLIENT_VERSION_HEADER } from '@mikka/protocol/version'
import { dbUrl, seedBoundBot, seedWorkspace } from './support/workspace-admin-db'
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
  const {GET}=await import('../app/v1/devices/[deviceId]/commands/route')
  const {authenticateDevice,issueDeviceToken,linkDeviceToken}=await import('../lib/device-link')
  const {applyDeviceSessionReport}=await import('../lib/device-session')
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
  const headers = (token: string) => ({
    [DEVICE_SESSION_HEADER]: String(DEVICE_SESSION_VERSION), [CLIENT_VERSION_HEADER]: SOURCE_DAEMON_VERSION,
    ...(token ? { authorization: 'Bearer ' + token } : {}),
  })
  const base = 'https://install.test/mikka/v1/devices/'
  async function pair(token: string, target = deviceId) {
    const caller = await authenticateDevice(new Request(base + target + '/commands', { headers: headers(token) }))
    assert.ok(caller)
    assert.equal(await linkDeviceToken(caller, target), true)
  }
  async function post(action: unknown, expected = 200, token = p.token, target = deviceId) {
    const res = await POST(new Request(base + target + '/foreman', {
      method: 'POST', headers: { ...headers(token), 'Content-Type': 'application/json' }, body: JSON.stringify(action),
    }), { params: Promise.resolve({ deviceId: target }) })
    const json = await res.json()
    assert.equal(res.status, expected, JSON.stringify(json))
    return json
  }
  async function readCommand(token = p.token, expected = 200) {
    const res = await GET(new Request(base + deviceId + '/commands', { headers: headers(token) }),
      { params: Promise.resolve({ deviceId }) })
    const json = await res.json()
    assert.equal(res.status, expected, JSON.stringify(json))
    if (expected !== 200) return null
    const { foreman } = runCommandsResponse.parse(json)
    assert.ok(foreman !== undefined)
    return foreman
  }
  async function report(state: 'connected' | 'disconnected', socketId: string) {
    assert.deepEqual(await applyDeviceSessionReport(deviceId, { state, socketId, at: new Date().toISOString() }), { applied: true })
  }
  const setup={action:'configure',model:'qwen',models:['qwen','llama']}
  await post(setup,401,'')
  await post(setup,404)
  await pair(p.token)
  const socket = randomUUID()
  await report('connected', socket)
  await post(setup,404,other.token)
  await post({...setup,ownerId:other.id},400)
  await post({...setup,model:'missing'},400)
  await post({...setup,url:'https://outside.test'},400)
  await post({ action: 'stream', attemptId: randomUUID(), chunks: [{ type: 'text-delta', delta: 'x'.repeat(1024 * 1024 + 128) }] }, 413)
  assert.equal(await registeredForemanModel(pool,p.id,deviceId),null)
  assert.deepEqual(await post(setup),{configured:true})
  assert.equal(await registeredForemanModel(pool,p.id,deviceId),'qwen')
  assert.equal(await registeredForemanModel(pool,other.id,deviceId),null)
  const menu=await deviceModelMenu(owner,botId)
  assert.equal(menu?.current.route?.source,'device')
  const id=menu!.current.id
  const otherModel=menu!.groups[0].options[1].id
  await t.test('two equally named machines offering the same model have distinct labels and keep the original selection',async () => {
    const another=randomUUID()
    await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,enabled,"sessionOpenedAt")
      SELECT $2,"ownerId",name,'local',true,now() FROM devices WHERE id=$1`,[deviceId,another])
    try {
      await pair(p.token, another)
      assert.deepEqual(await post(setup, 200, p.token, another), { configured: true })
      const paired=await deviceModelMenu(owner,botId)
      assert.equal(paired?.current.id,id)
      const same=paired!.groups.flatMap(group=>group.options).filter(option=>option.modelId==='qwen')
      assert.equal(same.length,2)
      assert.equal(new Set(same.map(option=>option.route?.label)).size,2)
      assert.equal(paired?.current.route?.label,same.find(option=>option.id===id)?.route?.label)
      for (const option of same) assert.ok(option.route?.label.endsWith(option.route.connectionId!.slice(-6)))
    } finally {
      await pool.query('DELETE FROM devices WHERE id=$1 AND "ownerId"=$2',[another,p.id])
    }
  })
  const submission={...identity,requestId:randomUUID(),botId,message:'What is in this project?',foremanModel:{id}}
  await assert.rejects(startFactoryThread(owner,{...submission,expectedOwnerId:other.id}),{code:'authRequired'})
  await assert.rejects(startFactoryThread(owner,{...submission,machine:{kind:'cloud'}}),{code:'validationGeneric'})
  await assert.rejects(startFactoryThread(owner,{...submission,foremanModel:{id:'cloud'}}),{code:'threadModelUnavailable'})
  await assert.rejects(startFactoryThread(owner,{...submission,foremanModel:{id,effort:'high'}}),{code:'threadModelUnavailable'})
  const [receipt,again]=await Promise.all([startFactoryThread(owner,submission),startFactoryThread(owner,submission)])
  assert.equal(again.threadId,receipt.threadId)
  assert.notEqual(again.duplicate,receipt.duplicate)
  const [job, repeated] = await Promise.all([readCommand(), readCommand()])
  assert.ok(job)
  assert.deepEqual(repeated, job)
  assert.partialDeepStrictEqual(job, { ...owner, botId, threadId: receipt.threadId, model: 'qwen', message: submission.message })
  const {attemptId,threadId}=job
  const scope={...owner,threadId,attemptId,botId}
  const {conversationDirectory} = await import('../lib/conversation-directory')
  const directoryEntry = async () => (await conversationDirectory(pool,p.id,workspaceId,{botId}))
    .items.find(item => item.threadId === threadId)
  assert.equal((await directoryEntry())?.state,'working')
  const finish = { action: 'finish', attemptId, result: { kind: 'answer', text: 'No files yet.' } }
  const hostedSession = randomUUID()
  await assert.rejects(readForemanTurn(scope),{code:'threadCannotContinue'})
  await assert.rejects(bindForemanSession(scope,hostedSession),{code:'threadReplaced'})
  await assert.rejects(finishForemanTurn(scope,hostedSession,{kind:'answer',text:'wrong host'}),{code:'threadReplaced'})
  await readCommand('', 401)
  await readCommand(other.token, 404)
  const secondToken = await issueDeviceToken(p.id)
  await post(finish, 404, secondToken)
  await pair(secondToken)
  assert.equal(await readCommand(secondToken), null)
  assert.deepEqual(await post(finish, 200, secondToken), { accepted: false })
  assert.deepEqual(await post({ ...finish, attemptId: randomUUID() }), { accepted: false })
  assert.deepEqual(await readCommand(), job)
  await report('disconnected', socket)
  assert.equal(await readCommand(), null)
  assert.deepEqual(await post(finish), { accepted: false })
  await report('connected', randomUUID())
  assert.equal((await deviceModelMenu(owner,botId))?.current.available, false)
  assert.equal(await readCommand(), null)
  assert.deepEqual(await post(finish), { accepted: false })
  assert.deepEqual(await post(setup), { configured: true })
  assert.deepEqual(await readCommand(), job)
  assert.deepEqual(await post(finish), { accepted: true })
  assert.deepEqual(await post(finish), { accepted: true })
  assert.equal(await readCommand(), null)
  const answeredRow = await directoryEntry()
  assert.equal(answeredRow?.state,'idle')
  assert.equal(answeredRow?.factoryStage,'completed')
  const chat=async()=>chatView(p.id,100,botId,{enabled:true})
  const outcomes=async()=> (await pool.query(`SELECT f.outcome,f.response,f.failure_code,f.worker_run_id FROM factory_thread_turns f
    WHERE f.owner_id=$1 ORDER BY f.created_at`,[p.id])).rows
  assert.deepEqual(await outcomes(),[{outcome:'answer',response:'No files yet.',failure_code:null,worker_run_id:null}])
  assert.equal((await pool.query('SELECT id FROM agent_runs WHERE "userId"=$1',[p.id])).rowCount,0)
  await replyFactoryThread(owner,{...identity,threadId,expectedTurnId:attemptId,requestId:randomUUID(),text:'Next?',foremanModel:{id:otherModel}})
  const follow=(await readCommand())!
  assert.equal(follow.model,'llama')
  assert.equal(follow.threadId,threadId)
  assert.equal((await deviceModelMenu(owner,botId))?.current.id,id)
  await stopForemanTurn(p.id,workspaceId,threadId,follow.attemptId)
  assert.equal(await readCommand(), null)
  const complete = (job: DeviceForemanCommand, kind: string, text: string) =>
    post({ action: 'finish', attemptId: job.attemptId, result: { kind, text } })
  assert.deepEqual(await complete(follow,'answer','late'),{accepted:false})
  assert.equal((await outcomes()).at(-1).outcome,'cancelled')

  await t.test('a pre-dispatch question belongs to the current turn in Inbox, Needs You and the directory',async()=>{
    const {InboxStore}=await import('../lib/inbox/store')
    const {createInboxGuard}=await import('../lib/inbox/workspace')
    const {listNeedsYou}=await import('../lib/needs-you')
    const inbox=new InboxStore(pool,createInboxGuard(),async()=>{},async()=>{})
    const opened=await startFactoryThread(owner,{...submission,requestId:randomUUID(),message:'Prepare a release'})
    const threadId=opened.threadId
    const item=async(tab:'pending'|'done'|'snoozed'='pending')=>
      (await inbox.list(p.id,workspaceId,tab,10,undefined,botId)).items.filter(row=>row.threadId===threadId)
    const count=async()=> (await inbox.pendingCounts(p.id,workspaceId,botId)).count
    const needs=async()=> (await listNeedsYou({id:p.id})).filter(row=>row.threadId===threadId)
    const reply=(expectedTurnId:string,text:string)=>replyFactoryThread(owner,{...identity,threadId,expectedTurnId,requestId:randomUUID(),text})
    const ask=async(text:string)=>{
      const job=(await readCommand())!
      assert.equal(job.threadId,threadId)
      assert.deepEqual(await complete(job,'question',text),{accepted:true})
      return job.attemptId
    }
    assert.equal(await count(),0)
    const first=await ask('Preview or stable?')
    assert.equal(await count(),1)
    const currentWork=async()=> (await conversationDirectory(pool,p.id,workspaceId,{botId,activity:true})).items
      .filter(row=>row.threadId===threadId).map(row=>row.workStatus)
    assert.deepEqual(await currentWork(),['needs_you'])
    const [question]=await item()
    assert.deepEqual([question.id,question.type,question.source,question.canReply,question.runId,question.attentionKind,question.needsYouKind],
      [first,'conversation','foreman',true,null,'question','question'])
    assert.ok(question.actions.includes('reply'))
    assert.equal(question.question,'Preview or stable?')
    assert.ok(question.title && question.title!==question.question)
    assert.deepEqual((await needs()).map(row=>row.kind),['question'])
    assert.equal((await conversationDirectory(pool,p.id,workspaceId,{botId})).items.find(row=>row.threadId===threadId)?.state,'waiting')
    const command={workspaceId,type:'conversation' as const,id:first}
    await assert.rejects(inbox.command(other.id,{...command,action:'dismiss'}),{code:'workspaceAccessDenied'})
    await inbox.command(p.id,{...command,action:'snooze',until:new Date(Date.now()+60_000).toISOString()})
    assert.equal(await count(),0)
    assert.deepEqual((await item('snoozed')).map(row=>row.id),[first])
    await inbox.command(p.id,{...command,action:'dismiss'})
    assert.deepEqual((await item('done')).map(row=>row.id),[first])
    await reply(first,'Preview')
    const activity=async()=> (await item('done')).map(row=>[row.id,row.completion?.action,row.completion?.answer,row.actions,row.canReply])
    const firstHistory=[[first,'answered','Preview',['open'],false],[first,'dismissed',undefined,[],false]]
    assert.deepEqual(await activity(),firstHistory)
    await assert.rejects(inbox.list(other.id,workspaceId,'done',10),{code:'workspaceAccessDenied'})
    assert.deepEqual(await needs(),[])
    const second=await ask('Which platform?')
    assert.notEqual(first,second)
    await assert.rejects(reply(first,'Stable'),{code:'threadReplaced'})
    await assert.rejects(inbox.command(p.id,{...command,action:'dismiss'}),{code:'inboxNotFound'})
    await assert.rejects(inbox.command(p.id,{...command,action:'reopen'}),{code:'inboxNotFound'})
    assert.deepEqual((await item()).map(row=>row.id),[second])
    assert.equal(await count(),1)
    await reply(second,'Linux\nARM64')
    const done=(await readCommand())!
    assert.equal(done.threadId,threadId)
    assert.deepEqual(await complete(done,'answer','Preview ready.'),{accepted:true})
    assert.deepEqual(await currentWork(),[])
    assert.deepEqual(await activity(),[[second,'answered','Linux\nARM64',['open'],false],...firstHistory])
    assert.deepEqual((await item('done')).map(row=>row.title),Array(3).fill(question.title))
    assert.deepEqual((await item('done')).map(row=>row.question),['Which platform?','Preview or stable?','Preview or stable?'])
    assert.deepEqual((await item('done')).map(row=>row.attentionKind),['answered_question','answered_question',null])
    const history=async()=> (await inbox.list(p.id,workspaceId,'done',10)).items.filter(row=>row.id===first||row.id===second)
    await pool.query('UPDATE threads SET hidden_at=now() WHERE id=$1',[threadId])
    assert.deepEqual(await history(),[])
    await pool.query('UPDATE threads SET hidden_at=NULL WHERE id=$1',[threadId])
    assert.equal((await history()).length,3)
    assert.equal(await count(),0)
    assert.deepEqual(await needs(),[])
    assert.deepEqual(await item(),[])
    await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1',[threadId])
    assert.deepEqual(await history(),[])
    await pool.query('UPDATE threads SET archived_at=NULL WHERE id=$1',[threadId])
    assert.equal((await history()).length,3)
    await pool.query(`UPDATE factory_tasks SET status='revoked' WHERE "threadId"=$1`,[threadId])
    assert.deepEqual(await history(),[])
  })

  const bot=async(message:string)=>startFactoryThread(owner,{...submission,surface:'bot',requestId:randomUUID(),message})
  const home=await bot('Help me prioritize')
  assert.notEqual(home.threadId,threadId)
  const before=await chat()
  assert.equal(before.working,true)
  assert.equal(before.items.at(-1)?.text,'Help me prioritize')
  await assert.rejects(bot('overlap'),{code:'threadCannotContinue'})
  const first=(await readCommand())!
  assert.equal(first.threadId,home.threadId)
  await complete(first,'question','Which user?')
  const answered=await chat()
  assert.equal(answered.working,false)
  assert.equal(answered.items.at(-1)?.text,'Which user?')
  assert.equal(answered.items.at(-1)?.modelLabel,'qwen')
  assert.equal(answered.expectedQuestionId,first.attemptId)
  const reply = (expectedQuestionId:string|null,requestId:string=randomUUID())=>
    startFactoryThread(owner,{...submission,surface:'bot',requestId,message:'For new users',expectedQuestionId})
  await assert.rejects(bot('Unbound answer'),{code:'threadReplaced'})
  await assert.rejects(reply(null),{code:'threadReplaced'})
  await assert.rejects(reply(randomUUID()),{code:'threadReplaced'})
  assert.equal(await readCommand(),null)
  assert.deepEqual((await chat()).items,answered.items)
  const acceptedId = randomUUID()
  assert.equal((await reply(first.attemptId,acceptedId)).threadId,home.threadId)
  const followup=(await readCommand())!
  await complete(followup,'question','Preview or stable?')
  assert.equal((await chat()).expectedQuestionId,followup.attemptId)
  await assert.rejects(reply(first.attemptId),{code:'threadReplaced'})
  assert.equal((await reply(first.attemptId,acceptedId)).duplicate,true)
  assert.equal(await readCommand(),null)
  assert.equal((await reply(followup.attemptId)).threadId,home.threadId)
  await complete((await readCommand())!,'answer','Start with sign-in.')
  assert.equal((await chat()).items.at(-1)?.text,'Start with sign-in.')
  assert.equal((await chat()).expectedQuestionId,null)
  await assert.rejects(reply(followup.attemptId),{code:'threadReplaced'})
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
  // The Worker explicitly uses the second account. Matching by model alone
  // would silently bill the first account, which has priority in the order.
  const chosen=await addKey(p.id,'openai',['gpt-5'])
  await pool.query('UPDATE model_api_keys SET "responsesApi"=true WHERE id=$1 AND "ownerId"=$2',[chosen.id,p.id])
  const one={place:'device',deviceId,agentId:p.agents.codex,harness:'codex',model:'gpt-5',source:{kind:'api_key',keyId:chosen.id}} as const
  const claude=await addKey(p.id,'anthropic',[{id:'key-model-b',capabilities:{effort:{supported:true,high:{supported:true}}}}])
  const two={place:'device',deviceId,agentId:p.agents.claude_code,harness:'claude_code',model:'key-model-b',effort:'high',source:{kind:'api_key',keyId:claude.id}} as const
  await changeOrder(pool,owner,{kind:'add',at:1,entries:[{harness:'claude_code',model:two.model,source:{kind:'api_key',keyId:claude.id}}]})
  const analyst=await updateWorkspaceWorker(profiles,owner,'planner',{version:1,routing:two})
  assert.equal(analyst.routing.effort,'high')
  await assert.rejects(updateWorkspaceWorker(profiles,owner,'planner',{version:1,routing:one}),{code:'agentProfileVersionConflict'})
  await assert.rejects(updateWorkspaceWorker(profiles,owner,'triager',{version:1,routing:one}),{code:'workerBuiltinImmutable'})
  assert.equal((await getWorkspaceWorker(profiles,{ownerId:other.id,workspaceId:other.workspaceId},'planner')).routing.harness,'inherit')
  const author=await createWorkspaceWorker(profiles,owner,{name:'Author',routing:one,instructions:'Write a short example.'})
  assert.deepEqual((await getWorkspaceWorker(profiles,owner,author.id)).routing.source,one.source)
  await assert.rejects(updateWorkspaceWorker(profiles,owner,'implementer',{
    version:1,routing:{...one,source:{kind:'api_key',keyId:claude.id}}
  }),{code:'agentProfileModelUnavailable'})
  const editor=await createWorkspaceWorker(profiles,owner,{name:'Editor',routing:two,instructions:'Review the style.'})
  await assert.rejects(updateWorkspaceWorker(profiles,owner,editor.id,{version:editor.version,name:editor.name,
    routing:{...two,effort:'low'}}),{code:'agentProfileModelUnavailable'})
  assert.equal((await getWorkspaceWorker(profiles,owner,editor.id)).routing.effort,'high')
  await pool.query('UPDATE bots SET "defaultProfileId"=$2 WHERE id=$1',[botId,author.id])
  await bot('Create the onboarding guide')
  const execute=(await readCommand())!
  await complete(execute,'execution','Create onboarding.md')
  const result=(await outcomes()).at(-1)
  assert.equal(result.outcome,'execution',JSON.stringify(result))
  assert.ok(result.worker_run_id)
  assert.deepEqual((await chat()).items.at(-1)?.threads,[result.worker_run_id])
  assert.equal((await chat()).items.at(-1)?.modelLabel,undefined)
  const {rows:[work]}=await pool.query('SELECT thread_id,"deviceId" FROM agent_runs WHERE id=$1',[result.worker_run_id])
  assert.equal(work.deviceId,p.deviceId)
  assert.notEqual(work.thread_id,home.threadId)
  const grant=(runId:string)=>authorizeBlueprintWorker(pool,{userId:p.id,workspaceId,runId,deviceId})
  const definition=async(runId:string)=>(await pool.query('SELECT "agentDefinition" AS definition FROM agent_runs WHERE id=$1',[runId])).rows[0].definition
  const firstWorker=await definition(result.worker_run_id)
  assert.equal(firstWorker.harness,one.harness)
  assert.equal(firstWorker.model,one.model)
  assert.equal(firstWorker.apiKey.keyId,chosen.id)
  assert.deepEqual(firstWorker.modelDispatch.entry.source,one.source)
  assert.notEqual(firstWorker.apiKey.keyId,key.id)
  assert.equal(firstWorker.agentProfile.profileId,author.id)
  assert.equal((await grant(result.worker_run_id))?.workerId,author.id)
  assert.notEqual(firstWorker.readOnly,true)
  await bot('Where are the sign-in options defined? Please inspect without editing.')
  await complete((await readCommand())!,'research','Inspect the sign-in options and cite their definitions.')
  const lookup=(await outcomes()).at(-1)
  assert.equal(lookup.outcome,'execution',JSON.stringify(lookup))
  assert.ok(lookup.worker_run_id)
  assert.deepEqual((await chat()).items.at(-1)?.threads,[lookup.worker_run_id])
  const reader=await definition(lookup.worker_run_id)
  assert.equal(reader.readOnly,true)
  assert.equal(reader.factoryExecution.outcome,'answer')
  assert.equal(reader.factoryExecution.githubWriteAllowed,false)
  assert.equal(reader.factoryExecution.readOnly,true)
  assert.equal((await grant(lookup.worker_run_id))?.workerId,author.id)
  const {rows:[investigation]}=await pool.query(`SELECT a.output->'blueprint' AS path, t.route FROM factory_attempts a
    JOIN factory_tasks t ON a."taskId"=t.id WHERE a."runId"=$1`,[lookup.worker_run_id])
  assert.equal(investigation.path.transitionIds.at(-1),'triage:1')
  assert.equal(investigation.route.outcome,'answer')
  const {claimLocalRun}=await import('../lib/computer/claim')
  const claim=(id:string)=>claimLocalRun(pool,id,deviceId,new Date(Date.now()+60_000))
  const {syncDirectTurn}=await import('../lib/factory/direct-turn-store')
  const {writeTransaction}=await import('../lib/operations/write-transaction')
  // One read-only follow-up, then a new edit. Verify the actual queue links
  // as well as the grant. No rewrite of a device or worker registration.
  async function afterLookup(runId:string,kind:'research'|'execution',text:string) {
    assert.equal(await claim(runId),'claimed')
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now(),report=$2 WHERE id=$1`,
      [runId,{factoryOutcome:'answer',summary:'Options live in settings.'}])
    await writeTransaction(pool,tx=>syncDirectTurn(tx,runId,p.id))
    const {rows:[source]}=await pool.query(`SELECT f.thread_id, f.attempt_id FROM factory_thread_turns f
      JOIN agent_runs r ON r.thread_id=f.thread_id WHERE r.id=$1 AND f.worker_run_id=r.id`,[runId])
    await replyFactoryThread(owner,{...identity,threadId:source.thread_id,expectedLatestRunId:runId,
      expectedTurnId:source.attempt_id,requestId:randomUUID(),text})
    const turn=(await readCommand())!
    await complete(turn,kind,text)
    const {rows:[work]}=await pool.query(`SELECT r.id,r.thread_id,r."continuesRunId",r."agentDefinition" AS worker,
      f.outcome,f.failure_code FROM factory_thread_turns f LEFT JOIN agent_runs r ON r.id=f.worker_run_id
      WHERE f.attempt_id=$1`,[turn.attemptId])
    assert.equal(work.outcome,'execution',work.failure_code)
    assert.equal(work.thread_id===source.thread_id,kind==='research')
    return work
  }
  const more=await afterLookup(lookup.worker_run_id,'research','Check the environment options too.')
  assert.equal(more.continuesRunId,lookup.worker_run_id)
  assert.equal(more.worker.readOnly,true)
  const edit=await afterLookup(more.id,'execution','Add a new sign-in option.')
  assert.equal(edit.continuesRunId,null)
  assert.notEqual(edit.worker.readOnly,true)
  assert.equal(edit.worker.factoryExecution.outcome,'deliverable')
  assert.equal((await definition(more.id)).readOnly,true)
  await pool.query('UPDATE bots SET "defaultProfileId"=$2 WHERE id=$1',[botId,editor.id])
  await bot('Edit the release notes')
  await complete((await readCommand())!,'execution','Edit the notes')
  const second=(await outcomes()).at(-1)
  assert.equal(second.outcome,'execution',JSON.stringify(second))
  const otherWorker=await definition(second.worker_run_id)
  assert.equal(otherWorker.harness,two.harness)
  assert.equal(otherWorker.model,two.model)
  assert.deepEqual(otherWorker.modelDispatch.entry.source,two.source)
  assert.equal(otherWorker.agentProfile.profileId,editor.id)
  assert.equal(otherWorker.modelDispatch.effort,'high')
  const allowed=await grant(second.worker_run_id)
  assert.equal(allowed?.workerId,editor.id)
  assert.deepEqual(await definition(result.worker_run_id),firstWorker)
  await pool.query(`UPDATE factory_attempts SET output=jsonb_set(output,'{blueprint,digest}','"changed"') WHERE id=$1`,[allowed!.attemptId])
  assert.equal(await grant(second.worker_run_id),null)
  await pool.query(`UPDATE factory_tasks SET status='revoked' WHERE id=$1`,[(await grant(result.worker_run_id))!.taskId])
  assert.equal(await grant(result.worker_run_id),null)
  // An unavailable saved account must fail before writing any Worker even
  // when another account still advertises the exact harness and model.
  await pool.query('UPDATE model_api_keys SET "modelsError"=\'invalid\' WHERE id=$1 AND "ownerId"=$2',[chosen.id,p.id])
  await pool.query('UPDATE bots SET "defaultProfileId"=$2 WHERE id=$1',[botId,author.id])
  await bot('Use the withdrawn account')
  await complete((await readCommand())!,'execution','Use the author')
  const withdrawn=(await outcomes()).at(-1)
  assert.equal(withdrawn.worker_run_id,null)
  assert.equal(withdrawn.failure_code,'executionAccountUnavailable')
  await pool.query('UPDATE bots SET "defaultProfileId"=$2 WHERE id=$1',[botId,editor.id])
  // The saved Claude Worker cannot fall back to the installed Codex Agent.
  await pool.query(`UPDATE devices SET harnesses=(SELECT jsonb_agg(x) FROM jsonb_array_elements(harnesses) x
    WHERE x->>'harness'='codex') WHERE id=$1`,[deviceId])
  await bot('Use the unavailable editor')
  await complete((await readCommand())!,'execution','Use the editor')
  assert.equal((await outcomes()).at(-1).failure_code,'agentHarnessMissing')
  await pool.query('UPDATE bots SET "defaultProfileId"=NULL,"defaultAgent"=NULL WHERE id=$1',[botId])
  await changeOrder(pool,owner,{kind:'preferred',harness:'claude_code'})
  const missing = await startFactoryThread(owner,{...submission,requestId:randomUUID(),message:'Write a draft'})
  await complete((await readCommand())!, 'execution', 'Write it')
  const {rows:[failedSetup]}=await pool.query('SELECT worker_run_id,failure_code FROM factory_thread_turns WHERE thread_id=$1',[missing.threadId])
  assert.equal(failedSetup?.worker_run_id,null)
  assert.equal(failedSetup?.failure_code,'workerSetupRequired')
  await updateWorkspaceWorker(profiles,owner,'implementer',{version:1,routing:{...one,source:{kind:'api_key',keyId:key.id}}})
  const replied = await startFactoryThread(owner,{...submission,requestId:randomUUID(),message:'Write a document'})
  await complete((await readCommand())!, 'execution', 'Write it')
  const {rows:[active]}=await pool.query('SELECT worker_run_id AS id FROM factory_thread_turns WHERE thread_id=$1',[replied.threadId])
  assert.ok(active.id)
  assert.equal((await definition(active.id)).harness,'codex')
  const { threadActionSession, inRequest } = await import('./support/thread-action-request')
  const { getIssueThread } = await import('../app/actions/agents')
  const { renameConversation } = await import('../app/actions/task-runs')
  const { nameThread } = await import('../lib/thread-title-server')
  const session = await threadActionSession(p.id,workspaceId)
  async function checkTitle(id:string, expected:string) {
    const detail = await session.run(() => getIssueThread(null,id,{kind:'history'}))
    assert.equal(detail.thread.detail?.name,expected)
    const directory = await conversationDirectory(pool,p.id,workspaceId,{botId})
    assert.equal(directory.items.find(row=>row.threadId===id)?.title,expected)
  }
  await checkTitle(threadId,'What is in this project')
  await checkTitle(replied.threadId,'Write a document')
  assert.equal(await nameThread(pool,active.id,p.id,'created',async () => 'Draft the guide'),'Draft the guide')
  await checkTitle(replied.threadId,'Draft the guide')
  assert.equal(await claim(second.worker_run_id),'unavailable')
  assert.equal(await claim(result.worker_run_id),'unavailable')
  assert.equal(await claim(active.id),'claimed')
  const {sendThreadMessage}=await import('../lib/thread-continue')
  const {deliverQueuedThreadReply,threadDeliveryView,cancelQueuedThreadReply,moveQueuedThreadReply}=await import('../lib/thread-delivery-queue')
  const queuedId = randomUUID()
  const followUp = randomUUID()
  const discard = randomUUID()
  const queueView = () => threadDeliveryView(pool,p.id,active.id,active.id)
  await sendThreadMessage(p.id,active.id,'Which section?','user',followUp,'queue')
  await sendThreadMessage(p.id,active.id,'Explain the document.','user',queuedId)
  await sendThreadMessage(p.id,active.id,'Explain the document.','user',queuedId)
  await sendThreadMessage(p.id,active.id,'Never mind','user',discard,'queue')
  const pending = await queueView()
  assert.deepEqual(pending.queued.map(q=>q.text),['Which section?','Explain the document.','Never mind'])
  const [,draft] = pending.queued
  assert.ok(draft?.moveUpToken)
  const moveUp = () => moveQueuedThreadReply(pool,p.id,active.id,draft.id,'moveUp',draft.moveUpToken!)
  assert.deepEqual((await Promise.all([moveUp(),moveUp()])).sort(),['moved','tooLate'])
  const reordered = (await queueView()).queued
  assert.deepEqual(reordered.map(q=>q.requestId),[queuedId,followUp,discard])
  assert.equal(await moveQueuedThreadReply(pool,p.id,active.id,draft.id,'moveDown',reordered[0]!.moveDownToken!), 'moved')
  assert.equal(await moveUp(),'tooLate', 'returning to the same order cannot revive a stale request')
  assert.equal(await moveQueuedThreadReply(pool,p.id,active.id,draft.id,'moveUp',(await queueView()).queued[1]!.moveUpToken!), 'moved')
  assert.equal(await cancelQueuedThreadReply(pool,p.id,active.id,pending.queued[2]!.id),'cancelled')
  assert.equal((await pool.query('SELECT id FROM run_messages WHERE "runId"=$1 AND text=$2',[active.id,'Explain the document.'])).rowCount,0)
  await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now(),report=$2 WHERE id=$1`,
    [active.id,{factoryOutcome:'deliverable',summary:'Wrote the document.'}])
  await writeTransaction(pool, tx=>syncDirectTurn(tx,active.id,p.id))
  await assert.rejects(sendThreadMessage(p.id,active.id,'late steer','user',randomUUID()),{code:'threadReplaced'})
  const {readThreadHistory}=await import('../lib/thread-history-read')
  const delivered = async () => (await readThreadHistory([active.id],'latest',undefined,true))
    .chunks.filter(row => row.chunk.type === 'text').map(row => row.chunk.text)
  assert.deepEqual(await delivered(), ['Wrote the document.'])
  assert.equal(await deliverQueuedThreadReply(pool,p.id,active.id),true)
  assert.deepEqual(await delivered(), ['Wrote the document.'], 'an active Foreman does not hide a Worker result')
  const explanation = (await readCommand())!
  assert.ok(explanation)
  assert.equal(explanation.threadId,replied.threadId)
  assert.equal(explanation.message,'Explain the document.')
  assert.deepEqual(explanation.previousWork,{stage:'execute',status:'succeeded',summary:'Wrote the document.'})
  assert.equal(await deliverQueuedThreadReply(pool,p.id,active.id),false)
  assert.deepEqual((await queueView()).queued.map(q=>q.status),['queued'])
  await complete(explanation,'answer','The document is ready.')
  const section = (await readCommand())!
  assert.equal(section?.message,'Which section?')
  assert.equal(section.threadId,explanation.threadId)
  assert.deepEqual((await queueView()).queued,[])
  await complete(section,'answer','The opening section.')
  assert.deepEqual(await delivered(), ['Wrote the document.'], 'answers keep earlier Worker results')
  assert.equal(await readCommand(),null)
  await sendThreadMessage(p.id,active.id,'Explain the document.','user',queuedId)
  assert.equal(await readCommand(),null)
  assert.deepEqual(await session.run(() => renameConversation({kind:'run',id:active.id},'Release guide')),{title:'Release guide'})
  await checkTitle(replied.threadId,'Release guide')
  const {rows:answerPath}=await pool.query(`SELECT stage,output#>'{blueprint,transitionIds}' AS edges FROM factory_attempts
    WHERE output->>'foremanEventId'=$1 ORDER BY position`, [explanation.attemptId])
  assert.deepEqual(answerPath,[{stage:'clarify',edges:['start','start:work','triage:0','work:2']},
    {stage:'approval',edges:['start','start:work','triage:0','work:2','handoff:1']}])
  assert.equal((await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1',[replied.threadId])).rowCount,1)
  const {rows:[sent]}=await pool.query('SELECT status,"sentRunId" FROM thread_queued_messages WHERE "userId"=$1 AND "requestId"=$2',[p.id,queuedId])
  assert.deepEqual(sent,{status:'sent',sentRunId:null})

  await t.test('new threads freeze the authorized checkout set before an answer and retain it across delegation', async t => {
    const { githubAppStub, connectGitHub } = await import('./support/github-app-stub')
    const { startupRepositories } = await import('../lib/project-resources/startup-repositories')
    const { withRunProjectExecution } = await import('../lib/project-resources/run-lease')
    const github = githubAppStub()
    t.after(() => github.restore())
    const names = ['example/client', 'example/server', 'example/docs']
    const token = await connectGitHub(github, p.id, '9100001', names)
    const [client, server, docs] = names.map(name => 'v2/github.com/' + name)
    const { rows: [env] } = await pool.query(`SELECT id,configuration,repositories FROM workspace_environments
      WHERE id=(SELECT "environmentId" FROM bots WHERE id=$1)`, [botId])
    const configure = async (branch: string, extra = false) => {
      const repositories = [{ key: client, clone: 'start', baseBranch: 'main' }, { key: server, clone: 'demand', baseBranch: branch }]
      if (extra) repositories.push({ key: docs, clone: 'start', baseBranch: 'main' })
      await pool.query(`UPDATE workspace_environments SET configuration=$2,repositories=$3,revision=revision+1 WHERE id=$1`,
        [env.id, { repositoryKeys: extra ? [client, docs] : [client] }, JSON.stringify(repositories)])
    }
    t.after(async () => {
      await pool.query('UPDATE workspace_environments SET configuration=$2,repositories=$3,revision=revision+1 WHERE id=$1',
        [env.id, env.configuration, JSON.stringify(env.repositories)])
    })
    await configure('release')
    const implicit = await startFactoryThread(owner, { ...submission, requestId: randomUUID() })
    await complete((await readCommand())!, 'answer', 'Only the startup checkout.')
    const start = { ...submission, requestId: randomUUID(), message: 'Compare these services', repositoryKeys: [client, server] }
    await assert.rejects(startFactoryThread(owner, { ...start, botId: other.botId }), { code: 'threadModelUnavailable' })
    await assert.rejects(startFactoryThread(owner, { ...start, environmentId: randomUUID() }), { code: 'botEnvironmentUnavailable' })
    await assert.rejects(startFactoryThread(owner, { ...start, repositoryKeys: [docs] }), { code: 'projectRepositoryDenied' })
    const [first, duplicate] = await Promise.all([startFactoryThread(owner, start), startFactoryThread(owner, start)])
    assert.equal(duplicate.threadId, first.threadId)
    assert.notEqual(duplicate.duplicate, first.duplicate)
    await assert.rejects(startFactoryThread(owner, { ...start, repositoryKeys: [client] }), { code: 'submissionConflict' })
    const question = (await readCommand())!
    await complete(question, 'answer', 'Ready to compare.')
    const expected = [{ key: client, baseBranch: 'main' }, { key: server, baseBranch: 'release' }]
    const settings = async (id: string) => (await pool.query('SELECT settings FROM factory_thread_turns WHERE thread_id=$1 ORDER BY created_at', [id])).rows.map(row => row.settings)
    assert.deepEqual((await settings(implicit.threadId))[0].repositories, [expected[0]])
    assert.deepEqual((await settings(first.threadId))[0].repositories, expected)
    await configure('release', true)
    assert.equal((await startFactoryThread(owner, start)).duplicate, true)
    const second = await startFactoryThread(owner, { ...start, requestId: randomUUID(), repositoryKeys: [server] })
    assert.notEqual(second.threadId, first.threadId)
    await complete((await readCommand())!, 'answer', 'Only the server.')
    assert.partialDeepStrictEqual((await settings(second.threadId))[0], { repositoryKey: server, repositories: [expected[1]] })
    await replyFactoryThread(owner, { ...identity, threadId: first.threadId, expectedTurnId: question.attemptId,
      requestId: randomUUID(), text: 'Inspect both now' })
    await complete((await readCommand())!, 'research', 'Compare them')
    const turn = (await outcomes()).at(-1)
    assert.equal(turn.outcome, 'execution', turn.failure_code)
    const frozen = (await definition(turn.worker_run_id)).projectExecution
    assert.equal(frozen.repositoryKey, null)
    assert.deepEqual(startupRepositories(frozen.environment, null), expected)
    const next = await afterLookup(turn.worker_run_id, 'research', 'Compare them again')
    assert.deepEqual(next.worker.projectExecution, frozen)
    assert.deepEqual((await settings(first.threadId)).map(row => row.repositories), [expected, expected, expected])
    const claimScope = { userId: p.id, workspaceId, issueId: null, botId, environmentId: env.id, repositoryKey: null,
      baseBranch: null, runtime: 'local' as const, harness: 'codex' }
    const check = () => withRunProjectExecution(claimScope, frozen, async () => true)
    assert.equal(await check(), true)
    await pool.query(`INSERT INTO workspace_repository_policies ("workspaceId",mode,"repositoryKeys",revision,"updatedBy")
      VALUES ($1,'restricted',$2,1,$3)`, [workspaceId, JSON.stringify([client, docs]), p.id])
    await assert.rejects(check(), { code: 'projectRepositoryDenied' })
    await pool.query('DELETE FROM workspace_repository_policies WHERE "workspaceId"=$1', [workspaceId])
    await configure('changed', true)
    await assert.rejects(check(), { code: 'projectRepositoryDenied' })
    const pending = await startFactoryThread(owner, { ...start, requestId: randomUUID(), repositoryKeys: [client, server] })
    github.authorize(token, '9100001', [names[0]])
    await complete((await readCommand())!, 'research', 'Check both repositories')
    const failed = (await outcomes()).at(-1)
    assert.equal(failed.failure_code, 'projectRepositoryDenied')
    assert.equal(failed.worker_run_id, null)
    assert.equal((await settings(pending.threadId)).length, 1)
    await assert.rejects(startFactoryThread(owner, { ...start, requestId: randomUUID(), repositoryKeys: [server] }),
      { code: 'projectRepositoryDenied' })
  })

  const { getBotModelMenu, chooseBotModel } = await import('../app/actions/execution-settings')
  const secondBot = await seedBoundBot(pool,workspaceId,p.id)
  const privateThread = await startFactoryThread(owner,{...submission,requestId:randomUUID(),botId:secondBot,foremanModel:{id:otherModel}})
  const privateTurn = (await readCommand())!
  await complete(privateTurn,'answer','Device only')
  const menuForThread = () => getBotModelMenu(secondBot,workspaceId,privateThread.threadId)
  assert.equal((await session.run(menuForThread)).current.route?.source,'device')
  await assert.rejects(inRequest(new Request('https://install.test/'),menuForThread),{code:'authRequired'})
  await assert.rejects(session.run(() => getBotModelMenu(botId,workspaceId,privateThread.threadId)),{code:'runNotFound'})
  await assert.rejects(session.run(() => getBotModelMenu(botId,workspaceId,home.threadId)),{code:'runNotFound'})

  await bot('Stop this')
  const stopped=(await readCommand())!
  assert.deepEqual(await post({action:'configure',model:null}),{configured:false})
  assert.deepEqual(await complete(stopped,'execution','should not run'),{accepted:false})
  assert.equal((await chat()).working,false)
  assert.equal((await outcomes()).at(-1).outcome,'cancelled')
  const unavailable = await deviceModelMenu(owner,botId)
  assert.deepEqual([unavailable?.current.kind, unavailable?.current.chosen, unavailable?.current.available], ['none',true,false])
  await assert.rejects(bot('No fallback'),{code:'threadModelUnavailable'})
  const { apiKeyOptionId } = await import('../lib/bot-model-menu-view')
  const hosted = { id:apiKeyOptionId(claude.id,two.model) }
  await assert.rejects(startFactoryThread(owner,{...submission,requestId:randomUUID(),foremanModel:hosted}),{code:'threadModelUnavailable'})
  // This Bot has no saved default. Its thread must still stay on the device.
  assert.deepEqual((await session.run(menuForThread)).groups,[])
  await assert.rejects(replyFactoryThread(owner,{...identity,threadId:privateThread.threadId,expectedTurnId:privateTurn.attemptId,
    requestId:randomUUID(),text:'Stay local',foremanModel:hosted}),{code:'threadModelUnavailable'})
  await assert.rejects(startFactoryThread(owner,{...submission,foremanModel:hosted}),{code:'submissionConflict'})
  await t.test('an identical device cannot replace the private Foreman or its chosen model', async t => {
    const twin = randomUUID()
    await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,enabled,"sessionOpenedAt")
      SELECT $2,"ownerId",name,'local',true,now() FROM devices WHERE id=$1`,[deviceId,twin])
    await pair(p.token, twin)
    assert.deepEqual(await post(setup, 200, p.token, twin), { configured: true })
    t.after(async () => { await post({ action: 'configure', model: null }, 200, p.token, twin) })
    const otherMenu = await session.run(() => getBotModelMenu(secondBot,workspaceId))
    assert.equal(otherMenu.current.route?.connectionId,twin)
    const replacement = otherMenu.groups.flatMap(group=>group.options).find(option=>option.modelId==='llama')!
    const unavailable = await session.run(menuForThread)
    assert.deepEqual([unavailable.current.kind,unavailable.current.chosen,unavailable.groups],['none',true,[]])
    const followUp = {...identity,threadId:privateThread.threadId,expectedTurnId:privateTurn.attemptId,
      requestId:randomUUID(),text:'Stay on the same device'}
    const move = {...followUp,foremanModel:{id:replacement.id}}
    await assert.rejects(replyFactoryThread(owner,{...move,machine:{kind:'device',deviceId:twin}}),{code:'validationGeneric'})
    await assert.rejects(replyFactoryThread(owner,move),{code:'threadModelUnavailable'})
    await post(setup)
    const restored = await session.run(menuForThread)
    assert.equal(restored.current.id,otherModel)
    assert.deepEqual(restored.groups.flatMap(group=>group.options.map(option=>option.id)),[id,otherModel])
    await assert.rejects(replyFactoryThread(owner,move),{code:'threadModelUnavailable'})
    await replyFactoryThread(owner,{...followUp,foremanModel:{id}})
    const sameDevice=(await readCommand())!
    assert.deepEqual([sameDevice.threadId,sameDevice.model],[privateThread.threadId,'qwen'])
    await complete(sameDevice,'answer','Still here')
    assert.equal((await session.run(menuForThread)).current.id,id)
  })
  assert.deepEqual(await post({ ...setup, model:'llama', models:['llama'] }),{configured:true})
  assert.equal((await deviceModelMenu(owner,botId))?.current.kind,'none')
  await assert.rejects(startFactoryThread(owner,{...submission,requestId:randomUUID(),foremanModel:undefined}),{code:'threadModelUnavailable'})
  assert.deepEqual(await session.run(() => chooseBotModel(botId,'')),{error:'threadModelUnavailable',params:undefined})
  await session.run(() => chooseBotModel(botId,otherModel))
  await post(setup)
  await assert.rejects(bot('Stale option'),{code:'threadModelUnavailable'})
  assert.equal((await deviceModelMenu(owner,botId))?.current.id,otherModel)
  const explicit = await startFactoryThread(owner,{...submission,surface:'bot',requestId:randomUUID(),foremanModel:{id:otherModel}})
  const picked = (await readCommand())!
  assert.equal(picked.model,'llama')
  assert.equal(picked.threadId,explicit.threadId)
  await complete(picked,'answer','Done')
  assert.deepEqual((await chat()).items.filter(item => item.modelLabel).map(item => [item.text,item.modelLabel]),
    [['Which user?','qwen'],['Preview or stable?','qwen'],['Start with sign-in.','qwen'],['Done','llama']])

  await t.test('page earlier answers by their real Factory turns, including the opening exchange', async () => {
    const { getOlderIssueThread } = await import('../app/actions/agents')
    const opened = await startFactoryThread(owner,{...submission,requestId:randomUUID(),foremanModel:{id:otherModel},message:'Q0'})
    const answer = async (n: number) => {
      const turn = await readCommand()
      assert.ok(turn && turn.threadId === opened.threadId)
      assert.deepEqual(await complete(turn,n===1?'question':'answer','A'+n),{accepted:true})
      return turn.attemptId
    }
    let expectedTurnId = await answer(0)
    for (let n=1;n<=100;n++) {
      await replyFactoryThread(owner,{...identity,threadId:opened.threadId,expectedTurnId,requestId:randomUUID(),text:'Q'+n,
        ...(n===1?{foremanModel:{id}}:{})})
      expectedTurnId = await answer(n)
    }
    const detail = await session.run(() => getIssueThread(null,opened.threadId,{kind:'history'}))
    assert.ok('foreman' in detail && detail.foreman?.before)
    const { turns, before } = detail.foreman
    assert.equal(turns.length,100)
    assert.equal(turns[0].message,'Q1')
    assert.deepEqual([turns[0].outcome,turns[0].modelLabel],['question','qwen'])
    assert.equal(turns.at(-1)?.modelLabel,'qwen')
    assert.equal(turns.at(-1)?.response,'A100')
    assert.equal(before,turns[0].id)
    const older = (id:string) => session.run(() => getOlderIssueThread(null,id,{turnId:before}))
    const first = await older(opened.threadId)
    assert.ok('turns' in first)
    assert.equal(first.before,null)
    assert.equal(first.threadId,opened.threadId)
    assert.deepEqual(first.turns.map(turn=>[turn.message,turn.response,turn.modelLabel]),[['Q0','A0','llama']])
    const cancelled = await session.run(() => getIssueThread(null,threadId,{kind:'history'}))
    assert.ok('foreman' in cancelled && cancelled.foreman)
    assert.deepEqual(cancelled.foreman.turns.map(turn=>[turn.outcome,turn.modelLabel]),[['answer','qwen'],['cancelled',undefined]])
    await assert.rejects(older(threadId),{code:'runNotFound'})
    const peer = await threadActionSession(other.id,other.workspaceId)
    await assert.rejects(peer.run(() => getBotModelMenu(other.botId,other.workspaceId,opened.threadId)),{code:'runNotFound'})
    await assert.rejects(peer.run(() => getOlderIssueThread(null,opened.threadId,{turnId:before})),{code:'runNotFound'})
  })

  await t.test('a suspended membership cannot block another workspace sharing the same device', async () => {
    const { id: team } = await seedWorkspace(pool,other.id,[{userId:other.id,role:'admin'},{userId:p.id,role:'member'}])
    const teamBot = await seedBoundBot(pool, team, p.id)
    const teamOwner = {ownerId:p.id,workspaceId:team}
    const teamModel = (await deviceModelMenu(teamOwner,teamBot))!.current.id
    const queued = await startFactoryThread(teamOwner,{...submission,requestId:randomUUID(),expectedWorkspaceId:team,
      botId:teamBot,foremanModel:{id:teamModel},message:'Revoked scope'})
    const personal = await startFactoryThread(owner,{...submission,requestId:randomUUID(),foremanModel:{id:otherModel}})
    const oldest = await readCommand()
    assert.ok(oldest && oldest.threadId === queued.threadId && oldest.workspaceId === team)
    assert.deepEqual(await readCommand(), oldest)
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`,[team,p.id])
    assert.deepEqual(await complete(oldest, 'answer', 'No longer allowed'), { accepted: false })
    const available = await readCommand()
    assert.equal(available?.threadId,personal.threadId)
    assert.deepEqual(await complete(available!,'answer','Still here'),{accepted:true})
    assert.equal(await readCommand(),null)
    const {rows:[excluded]} = await pool.query('SELECT session_id,outcome FROM factory_thread_turns WHERE thread_id=$1',[queued.threadId])
    assert.deepEqual(excluded,{session_id:null,outcome:null})
    await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1 AND "userId"=$2`,[team,p.id])
    assert.deepEqual(await readCommand(), oldest)
    assert.deepEqual(await complete(oldest, 'answer', 'Back in the workspace'), { accepted: true })
  })

  const { setOwnedDeviceEnabled } = await import('../lib/device-removal')
  const { writeDevicePolicy } = await import('../lib/settings/device-policy')
  const switches = {
    owner: (enabled: boolean) => setOwnedDeviceEnabled(p.id, deviceId, enabled),
    policy: (schedulingEnabled: boolean) => writeDevicePolicy({ userId: p.id }, deviceId, { schedulingEnabled }),
  }
  for (const [source, setEnabled] of Object.entries(switches)) {
    await t.test(`disabling via ${source} cancels in-flight Foreman turns without replay on re-enable`, async () => {
      const interrupted = await startFactoryThread(owner, {
        ...submission,
        requestId: randomUUID(),
        foremanModel: { id: otherModel },
        message: 'Interrupted by disable',
      })
      const active = await readCommand()
      assert.ok(active && active.threadId === interrupted.threadId)
      await setEnabled(false)
      assert.equal(await readCommand(), null)
      assert.deepEqual(await complete(active, 'answer', 'Late after disable'), { accepted: false })
      await setEnabled(true)
      assert.equal(await readCommand(), null)
      assert.deepEqual(await complete(active, 'answer', 'Late after re-enable'), { accepted: false })
      const { rows: [cancelledTurn] } = await pool.query('SELECT outcome FROM factory_thread_turns WHERE attempt_id=$1', [active.attemptId])
      assert.equal(cancelledTurn.outcome, 'cancelled')
      const resumed = await startFactoryThread(owner, {
        ...submission,
        requestId: randomUUID(),
        foremanModel: { id: otherModel },
        message: 'After re-enable',
      })
      const next = await readCommand()
      assert.ok(next && next.threadId === resumed.threadId && next.attemptId !== active.attemptId)
      assert.deepEqual(await complete(next, 'answer', 'Ready again'), { accepted: true })
    })
  }
})
