import assert from 'node:assert/strict'
import { seedBoundBot } from '../../tests/support/workspace-admin-db'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'

const valid = disposableDatabase() && process.env.E2E_DATABASE_URL === process.env.MIKKA_DATABASE_URL && process.env.E2E_DATABASE_URL === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !valid) throw new Error('Eve settlement tests require matching isolated loopback _e2e databases')

test('host settlement receipts preserve product publication across native RPC retries', {skip:!valid}, async t => {
  const {pool} = await import('../db')
  for (const migration of ['20261112030100_eve_sessions.sql','20261112030200_eve_settlements.sql','20261112030500_eve_outcome_deliveries.sql']) await pool.query(await readFile(new URL('../../drizzle/'+migration,import.meta.url),'utf8'))
  const {finishEveTurn} = await import('./settlement')
  const {registerSession} = await import('./scope')
  const ownerId='eve-settlement-'+randomUUID(),botId=randomUUID(),workspaceId=randomUUID()
  const scope={ownerId,botId,workspaceId,surface:'web' as const}
  const scheduleIds:string[]=[]
  const nativeSession = async () => {const id='wrun_'+randomUUID();await registerSession(scope,id);return id}
  async function scheduled() {
    const eventId=randomUUID(),scheduleId=randomUUID(),occurrenceId=randomUUID(),lease=randomUUID(),sessionId=await nativeSession()
    scheduleIds.push(scheduleId)
    const definition={title:'Read task fixture',timezone:'UTC',timing:{kind:'once',at:new Date().toISOString()},task:{kind:'agent_read',prompt:'Read tasks and summarize',allowedActions:['list_issues']},misfire:'catch_up_once',maxLatenessMinutes:5}
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload,tier)VALUES($1,$2,$3,'run_report',($1::uuid)::text,$4,'attention')`,[eventId,ownerId,botId,{source:'schedule_due'}])
    await pool.query(`INSERT INTO user_schedules(id,owner_id,workspace_id,bot_id,source_event_id,request_id,definition,request_definition,status)VALUES($1,$2,$3,$4,$5,($1::uuid)::text,$6,$6,'active')`,[scheduleId,ownerId,workspaceId,botId,eventId,definition])
    await pool.query(`INSERT INTO schedule_occurrences(id,schedule_id,version,due_at,definition,status,execution_decision,operation_id,event_id,attempts,next_retry_at,lease_token,lease_until)VALUES($1,$2,1,now(),$3,'running','execute',$4,$5,1,now(),$6,now()+interval '5 minutes')`,[occurrenceId,scheduleId,definition,randomUUID(),eventId,lease])
    await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id)VALUES($1,$2,$3)',[sessionId,'turn_0',eventId])
    return {sessionId,occurrenceId,eventId}
  }
  try {
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt")VALUES($1,'Eve settlement fixture',$2,true,now(),now())`,[ownerId,ownerId+'@example.invalid'])
    await pool.query(`INSERT INTO mikka_workspaces(id,"userId",name)VALUES($1,$2,'Eve settlement fixture')`,[workspaceId,ownerId])
    await pool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role)VALUES($1,$2,'Owner',$3,'admin')`,[workspaceId,ownerId,ownerId+'@example.invalid'])
    await seedBoundBot(pool, workspaceId, ownerId, { id: botId, name: 'Eve settlement fixture' })
    await t.test('a native finish without an Agent Kit execution does not initialize its prepare workflow', async () => {
      const { handleEveProductRequest } = await import('./product-gateway')
      const { internalEveAuthorization } = await import('./auth')
      const sessionId = await nativeSession()
      const imports: string[] = []
      const loader = registerHooks({ load(url, context, next) {
        if (url.includes('/workflows/coordinator/agent-kit-steps.')) imports.push(url)
        return next(url, context)
      } })
      try {
        const response = await handleEveProductRequest(new Request('https://app.example/mikka/api/internal/eve/tools', {
          method: 'POST', headers: { authorization: internalEveAuthorization(scope) },
          body: JSON.stringify({ operation: 'finish', sessionId, turnId: 'child_without_execution', outcome: 'completed' }),
        }))
        assert.equal(response.status, 200)
        assert.deepEqual(await response.json(), { status: 'accepted' })
        assert.deepEqual(imports, [])
        const { beginProductAction } = await import('./product-execution')
        await assert.rejects(beginProductAction(scope, { sessionId, turnId: 'child_without_execution' }), /agentExecutionClosed/)
        assert.equal((await pool.query('SELECT count(*)::int count FROM agent_kit_executions WHERE owner_id=$1 AND bot_key=$2 AND execution_key=$3',
          [ownerId, botId, `${sessionId}:child_without_execution:0`])).rows[0].count, 0)
      } finally { loader.deregister() }
    })
    await t.test('an HTTP finish preserves a rejected receipt and exports only its safe database reason', async t => {
      const { createServer } = await import('node:http')
      const { serve } = await import('srvx/node')
      const { context, propagation, trace } = await import('@opentelemetry/api')
      const { AlwaysOnSampler, InMemorySpanExporter, SimpleSpanProcessor } = await import('@opentelemetry/sdk-trace-base')
      const { NodeTracerProvider } = await import('@opentelemetry/sdk-trace-node')
      const { InMemoryLogRecordExporter } = await import('@opentelemetry/sdk-logs')
      const { createLogProvider, StageLogProcessor } = await import('../tracing/logs')
      const { SafeExporter } = await import('../tracing/node')
      const { RouteAttributesProcessor } = await import('../tracing/spans')
      const { createApiHandler } = await import('../../apps/api/src/application')
      const { beginRequestTrace } = await import('../../apps/api/runtime/request-trace')
      const { internalEveAuthorization } = await import('./auth')
      const { userMessageEvent } = await import('../coordinator-events')
      const { db } = await import('../db')
      const { coordinatorEvents, telegramLinks, telegramConversations } = await import('../db/schema')
      const { seedCoordinator } = await import('../../tests/support/coordinator-bot')
      const sessionId = 'wrun_' + randomUUID(), eventId = randomUUID(), turnId = 'receipt_failure'
      const canary = 'private_receipt_' + randomUUID().replaceAll('-', '')
      const constraint = 'private_constraint_' + randomUUID().replaceAll('-', '')
      // Only a linked owner in a personal workspace gets a Telegram receipt.
      const telegramUserId = 'tg-' + randomUUID(), threadId = 'telegram:' + telegramUserId
      const personal = { ...scope, ...await seedCoordinator(ownerId) }
      t.after(async () => {
        await pool.query('DELETE FROM telegram_conversations WHERE "threadId"=$1', [threadId])
        await pool.query('DELETE FROM telegram_links WHERE "userId"=$1', [ownerId])
        await pool.query('DELETE FROM bots WHERE id=$1', [personal.botId])
        await pool.query('DELETE FROM mikka_workspaces WHERE id=$1', [personal.workspaceId])
      })
      await registerSession(personal, sessionId)
      await db.insert(telegramLinks).values({ userId: ownerId, telegramUserId })
      await db.insert(telegramConversations).values({ userId: ownerId, threadId })
      const event = userMessageEvent(ownerId, canary, { botId: personal.botId, telegram: { threadId, telegramUserId, messageId: 1 } })
      await db.insert(coordinatorEvents).values({ id: eventId, ...event })
      await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id)VALUES($1,$2,$3)', [sessionId,turnId,eventId])
      // A genuine PostgreSQL CHECK rejection, confined to this fixture's session.
      // Its arbitrary constraint identifier must not become exported metadata.
      await pool.query(`ALTER TABLE eve_outcome_deliveries ADD CONSTRAINT ${constraint} CHECK(session_id <> '${sessionId}') NOT VALID`)
      const memory = new InMemorySpanExporter(), logMemory = new InMemoryLogRecordExporter()
      const logs = createLogProvider({endpoint:'https://unused.test/i/v1/traces',token:'unused',environment:'dev',exporter:logMemory})
      const provider = new NodeTracerProvider({sampler:new AlwaysOnSampler(),spanProcessors:[
        new RouteAttributesProcessor(), new StageLogProcessor(logs.getLogger('receipt-fixture'),new SimpleSpanProcessor(new SafeExporter(memory))),
      ]})
      provider.register()
      let disposed = Promise.withResolvers<void>()
      const app = createApiHandler([{
        path:'/mikka/api/internal/eve/tools',template:'/api/internal/eve/tools',source:'receipt-fixture',methods:['POST'],
        load:() => import('../../app/api/internal/eve/tools/route'),
      }],(request,route) => {
        const current = beginRequestTrace(request,route)
        return {...current,finish(status,error) {current.finish(status,error);disposed.resolve()}}
      })
      const runtime = serve({manual:true,gracefulShutdown:false,silent:true,trustProxy:false,hostname:'127.0.0.1',port:0,fetch:request=>app.fetch(request)})
      const server = createServer(runtime.node!.handler)
      const queries = t.mock.method(pool,'query')
      try {
        await new Promise<void>((resolve,reject) => {server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
        const address = server.address()
        assert.ok(address && typeof address !== 'string')
        for (const sqlstate of ['23514','P0001']) {
          if (sqlstate === 'P0001') {
            await pool.query(`ALTER TABLE eve_outcome_deliveries DROP CONSTRAINT ${constraint};
              CREATE FUNCTION ${constraint}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
                IF NEW.session_id='${sessionId}' THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='${canary}',DETAIL='${canary}',CONSTRAINT='${constraint}'; END IF;
                RETURN NEW; END $$;
              CREATE TRIGGER ${constraint} BEFORE INSERT ON eve_outcome_deliveries FOR EACH ROW EXECUTE FUNCTION ${constraint}()`)
          }
          disposed = Promise.withResolvers<void>()
          memory.reset();logMemory.reset()
          const response:Response = await fetch(`http://127.0.0.1:${address.port}/mikka/api/internal/eve/tools`, {
            method:'POST',headers:{authorization:internalEveAuthorization(personal)},
            body:JSON.stringify({operation:'finish',sessionId,turnId,outcome:'completed',messages:[{role:'assistant',content:canary,mikkaStreamId:`eve:${sessionId}:${turnId}`}]}),
          })
          assert.equal(response.status,503)
          assert.deepEqual(await response.json(),{error:'failed'})
          await disposed.promise
          const insert = queries.mock.calls.findLast(call => String(call.arguments[0]).includes('INSERT INTO eve_outcome_deliveries'))
          assert.ok(insert, 'the authorized HTTP request reached the real receipt INSERT')
          await assert.rejects(insert.result as unknown as Promise<unknown>,{code:sqlstate,constraint})
          assert.equal((await pool.query('SELECT count(*)::int n FROM eve_outcome_deliveries WHERE session_id=$1',[sessionId])).rows[0].n,0)
          assert.equal((await pool.query('SELECT count(*)::int n FROM eve_projection_receipts WHERE session_id=$1 AND event_key=$2',[sessionId,turnId])).rows[0].n,1)
          assert.equal((await pool.query('SELECT completed_at FROM eve_turn_settlements WHERE session_id=$1 AND turn_id=$2',[sessionId,turnId])).rows[0].completed_at,null)
          await provider.forceFlush();await logs.forceFlush()
          const span = memory.getFinishedSpans().find(row => row.name === 'POST /api/internal/eve/tools')
          assert.ok(span)
          assert.equal(span.attributes['http.response.status_code'],503)
          assert.equal(span.attributes['mikka.error.code'],sqlstate)
          assert.equal(span.attributes['mikka.eve.receipt_phase'],'claim')
          assert.equal(span.attributes['mikka.error.detail'],undefined, 'only known schema constraints may be exported, never raw PG DETAIL')
          const record = logMemory.getFinishedLogRecords().find(row => row.spanContext?.spanId === span.spanContext().spanId)
          assert.ok(record)
          assert.equal(record.body,'mikka.stage.failed')
          assert.equal(record.attributes['mikka.error.code'],sqlstate)
          assert.equal(record.attributes['mikka.eve.receipt_phase'],'claim')
          const exported = JSON.stringify({span:{attributes:span.attributes,events:span.events,status:span.status},log:{body:record.body,attributes:record.attributes}})
          for (const privateValue of [canary,constraint,sessionId,ownerId,personal.botId,personal.workspaceId,telegramUserId,threadId]) assert.ok(!exported.includes(privateValue))
        }
      } finally {
        queries.mock.restore()
        server.closeAllConnections()
        await new Promise<void>((resolve,reject) => server.close(error=>error?reject(error):resolve()))
        await runtime.close()
        await provider.shutdown();await logs.shutdown()
        trace.disable();context.disable();propagation.disable()
        await pool.query(`ALTER TABLE eve_outcome_deliveries DROP CONSTRAINT IF EXISTS ${constraint};
          DROP TRIGGER IF EXISTS ${constraint} ON eve_outcome_deliveries; DROP FUNCTION IF EXISTS ${constraint}()`)
      }
    })
    await t.test('native admission stays pending until its own root projection, including queued and quiet turns',async()=>{
      const {markEventAccepted}=await import('./submission')
      const {chatView,chatVersion}=await import('../coordinator/store')
      const {chatFailure}=await import('../chat-failure')
      const {eveStreamId}=await import('./projection')
      const sessionId=await nativeSession(),sources=[randomUUID(),randomUUID(),randomUUID()]
      const publish=async(index:number)=>{
        await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload)VALUES($1,$2,$3,'user_message',($1::uuid)::text,$4)`,[sources[index],ownerId,botId,{source:'person',text:'Native queue '+index}])
        await markEventAccepted(scope,sources[index])
      }
      const bind=async(index:number)=>{
        await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id)VALUES($1,$2,$3)',[sessionId,'queued_'+index,sources[index]])
        await (await import('./projection')).projectTurnState(scope,sessionId,'queued_'+index,true)
      }
      await publish(0)
      let chat=await chatView(ownerId,200,botId)
      assert.equal(chat.working,true,'a durably admitted message is not a failed legacy wake')
      assert.equal(chatFailure(chat),null)
      assert.equal((await chatVersion(ownerId,200,botId)).working,true)
      await publish(1);await bind(0)
      await finishEveTurn(scope,{sessionId,turnId:'queued_0',outcome:'completed',messages:[{role:'assistant',content:'First native reply',mikkaStreamId:eveStreamId(sessionId,'queued_0')}]})
      assert.equal((await chatView(ownerId,200,botId)).working,true,'a later queued input remains native work after the earlier reply')
      await bind(1)
      await finishEveTurn(scope,{sessionId,turnId:'queued_1',outcome:'failed',messages:[{role:'assistant',content:[],mikkaFailure:'turn_failed',mikkaStreamId:eveStreamId(sessionId,'queued_1')}]})
      chat=await chatView(ownerId,200,botId)
      assert.equal(chat.working,false);assert.equal(chatFailure(chat)?.kind,'failed')
      await publish(2);await bind(2)
      await finishEveTurn(scope,{sessionId,turnId:'queued_2',outcome:'completed',messages:[{role:'assistant',content:[],mikkaStreamId:eveStreamId(sessionId,'queued_2')}]})
      chat=await chatView(ownerId,200,botId)
      assert.equal(chat.working,false);assert.equal(chatFailure(chat),null,'a successful quiet native outcome is not inferred to have crashed')
    })
    await t.test('admission claims its scoped event once and rolls back with the transcript', async t => {
      const { Client } = await import('pg')
      const { db, withDatabaseTransaction } = await import('../db')
      const { markEventAccepted } = await import('./submission')
      const eventId = randomUUID()
      await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload)
        VALUES($1,$2,$3,'user_message',($1::uuid)::text,$4)`, [eventId, ownerId, botId, {text:'Claimed once'}])
      const delivered = async () => (await pool.query('SELECT "deliveredAt" FROM coordinator_events WHERE id=$1', [eventId])).rows[0].deliveredAt
      const projectionCount = async () => Number((await pool.query(`SELECT count(*) FROM coordinator_messages
        WHERE "userId"=$1 AND "botId"=$2 AND message#>>'{mikkaUserEvent,id}'=$3`, [ownerId, botId, eventId])).rows[0].count)
      await markEventAccepted({...scope, ownerId:ownerId+'-other'}, eventId)
      await markEventAccepted({...scope, botId:randomUUID()}, eventId)
      assert.equal(await delivered(), null)
      await assert.rejects(db.transaction(tx => withDatabaseTransaction(tx, async () => {
        await markEventAccepted(scope, eventId)
        throw new Error('rollback admission')
      })), /rollback admission/)
      assert.equal(await delivered(), null)
      assert.equal(await projectionCount(), 0)

      const queries = t.mock.method(Client.prototype, 'query')
      const { createRequestDatabaseScope } = await import('../db')
      const routed = createRequestDatabaseScope(process.env.E2E_DATABASE_URL!)
      try {
        await routed.run(() => Promise.all([markEventAccepted(scope, eventId), markEventAccepted(scope, eventId)]))
      } finally {
        await routed.close()
      }
      const sourceStatements = queries.mock.calls.filter(call => {
        const query = call.arguments[0] as unknown
        const text = typeof query === 'string' ? query : (query as {text?:string})?.text
        return /(?:from|update)\s+coordinator_events\b/i.test(text ?? '')
      })
      assert.equal(sourceStatements.length, 2, 'one scoped event claim for each of two competing admissions')
      assert.ok(await delivered())
      assert.equal(await projectionCount(), 1)
    })
    await t.test('completed root survives concurrent finish and effect committed before receipt acknowledgement',async()=>{
      const {sessionId,occurrenceId}=await scheduled()
      const input={sessionId,turnId:'turn_0',outcome:'completed' as const,messages:[{role:'assistant',content:[{type:'text',text:'Combined root result'}]}]}
      await Promise.all([finishEveTurn(scope,input),finishEveTurn(scope,input)])
      await pool.query('UPDATE eve_turn_settlements SET completed_at=NULL WHERE session_id=$1',[sessionId])
      assert.deepEqual(await finishEveTurn(scope,input),{status:'accepted'})
      const row=(await pool.query('SELECT status FROM schedule_occurrences WHERE id=$1',[occurrenceId])).rows[0]
      assert.equal(row.status,'succeeded')
      const reports=(await pool.query('SELECT message FROM coordinator_messages WHERE "userId"=$1 AND message->>\'mikkaStreamId\'=$2',[ownerId,`eve:${sessionId}:turn_0`])).rows
      assert.equal(reports.length,1)
      assert.equal(reports[0].message.content,'Combined root result')
      await assert.rejects(finishEveTurn(scope,{...input,messages:[]}),/operationBindingConflict/)
    })
    await t.test('root failure uses the host schedule timer and cannot fail a later occurrence claim on replay',async()=>{
      const {wakeTransport}=await import('../workflow-wake')
      const {dueTimerTransport}=await import('../due-timer')
      const priorResume=wakeTransport.resume,priorStart=dueTimerTransport.start
      const timer=Promise.withResolvers<string>()
      wakeTransport.resume=async()=>{throw new Error('no running fixture timer')}
      dueTimerTransport.start=async kind=>{timer.resolve(kind)}
      try {
        const {sessionId,occurrenceId}=await scheduled()
        const input={sessionId,turnId:'turn_0',outcome:'failed' as const,messages:[]}
        await finishEveTurn(scope,input)
        const timeout=setTimeout(()=>timer.reject(new Error('Host schedule timer was not armed')),5000)
        try {assert.equal(await timer.promise,'schedules')}finally{clearTimeout(timeout)}
        assert.equal((await pool.query('SELECT status FROM schedule_occurrences WHERE id=$1',[occurrenceId])).rows[0].status,'pending')
        // Simulate a lost finish acknowledgement, then a new product claim.
        await pool.query('UPDATE eve_turn_settlements SET completed_at=NULL WHERE session_id=$1',[sessionId])
        const newLease=randomUUID()
        await pool.query(`UPDATE schedule_occurrences SET status='running',lease_token=$2,lease_until=now()+interval '5 minutes' WHERE id=$1`,[occurrenceId,newLease])
        await finishEveTurn(scope,input)
        assert.equal((await pool.query('SELECT lease_token FROM schedule_occurrences WHERE id=$1',[occurrenceId])).rows[0].lease_token,newLease)
      } finally {wakeTransport.resume=priorResume;dueTimerTransport.start=priorStart}
    })
    await t.test('native settlement replay without an execution selector reads its completed receipt once', async t => {
      const { Client } = await import('pg')
      const { handleEveProductRequest } = await import('./product-gateway')
      const { internalEveAuthorization } = await import('./auth')
      const sessionId = await nativeSession()
      const finish = (extra = {}) => handleEveProductRequest(new Request('https://app.example/mikka/api/internal/eve/tools', {
        method: 'POST', headers: { authorization: internalEveAuthorization(scope) },
        body: JSON.stringify({ operation: 'finish', sessionId, turnId: 'native_replay', outcome: 'completed', ...extra }),
      }))
      assert.equal((await finish()).status, 200)
      const { createRequestDatabaseScope } = await import('../db')
      const replay = createRequestDatabaseScope(process.env.E2E_DATABASE_URL!)
      try {
        const queries = t.mock.method(Client.prototype, 'query')
        assert.equal((await replay.run(() => finish())).status, 200)
        const reads = queries.mock.calls.map(call => String(call.arguments[0]))
        assert.equal(reads.filter(sql => /FROM eve_turn_settlements/i.test(sql)).length, 1)
        assert.equal(reads.filter(sql => /FROM agent_kit_executions/i.test(sql)).length, 0)
        assert.equal((await replay.run(() => finish({ executionId: randomUUID() }))).status, 404)
      } finally { await replay.close() }
    })
    await t.test('compatibility reply and ended product execution finish once with exact session binding',async()=>{
      const {AgentKitStore}=await import('../agent-kit/store')
      const {DEFAULT_AGENT_DEFINITION}=await import('../agent-kit/builtin')
      const store=new AgentKitStore(pool),sessionId=await nativeSession()
      const execution=await store.beginExecution(scope,`${sessionId}:turn_0:0`,'Fixture product policy',{harness:'codex',model:null},DEFAULT_AGENT_DEFINITION)
      const input={sessionId,turnId:'turn_0',executionId:execution.id,outcome:'completed' as const,messages:[{role:'assistant',content:'Native compatibility reply',mikkaStreamId:`eve:${sessionId}:turn_0`}]}
      await finishEveTurn(scope,input)
      await pool.query('UPDATE eve_turn_settlements SET completed_at=NULL WHERE session_id=$1',[sessionId])
      await finishEveTurn(scope,input)
      assert.equal((await store.readExecution(scope,execution.id)).status,'completed')
      assert.equal((await pool.query('SELECT 1 FROM coordinator_messages WHERE "userId"=$1 AND message->>\'content\'=\'Native compatibility reply\'',[ownerId])).rowCount,1)
      await assert.rejects(finishEveTurn(scope,{...input,executionId:randomUUID()}),/agentExecutionClosed/)
      await assert.rejects(finishEveTurn({...scope,ownerId:'other-owner'},input))
    })
    await t.test('the product catalogue skips only inapplicable Eve approval reviews', async t => {
      const { AgentKitStore } = await import('../agent-kit/store')
      const { DEFAULT_AGENT_DEFINITION } = await import('../agent-kit/builtin')
      const { handleEveProductRequest } = await import('./product-gateway')
      const { productCatalogueResult } = await import('./catalogue-operation')
      const { createProductTool } = await import('./product-tool')
      const { scopeAuth } = await import('./scope')
      const store = new AgentKitStore(pool)
      const sessionId = await nativeSession()
      const turnId = 'turn_tool'
      const execution = await store.beginExecution(scope, `${sessionId}:${turnId}:0`, 'Fixture policy', {harness:'codex',model:null}, DEFAULT_AGENT_DEFINITION)
      const binding = { sessionId, turnId, executionId: execution.id }
      const calls: string[] = []
      t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
        const request = new Request(url, init)
        calls.push((await request.clone().json()).operation)
        return handleEveProductRequest(request)
      })
      const { internalEveAuthorization } = await import('./auth')
      const { snapshotMailboxTools } = await import('../personal-mailbox-capability')
      const catalogue = await handleEveProductRequest(new Request('https://app.example/mikka/api/internal/eve/tools', {
        method: 'POST', headers: { authorization: internalEveAuthorization(scope) },
        body: JSON.stringify({
          operation: 'catalogue', version: 1, sessionId, turnId,
          policy: { effectiveTools: execution.snapshot.effectiveTools, mailboxTools: snapshotMailboxTools(execution.snapshot) },
          runtime: { harness: 'codex', model: null, managed: true },
        }),
      }))
      assert.equal(catalogue.status, 200)
      const { entries: tools } = productCatalogueResult.parse(await catalogue.json())
      const read = tools.find(tool => tool.name === 'list_issues')!
      const write = tools.find(tool => tool.name === 'send_email')!
      const input = {}
      const context = {session:{id:sessionId,turn:{id:turnId},auth:{current:scopeAuth(scope)}},callId:'read_1',toolInput:input,abortSignal:new AbortController().signal}
      const tool = createProductTool(scope,binding,read)
      const approval = tool.approval as import('eve/tools/approval').ApprovalConfiguration<unknown>
      const foreign = {...context,session:{...context.session,auth:{current:scopeAuth({...scope,ownerId:'another-owner'})}}}
      assert.equal(await approval.request(foreign as never), 'denied')
      await assert.rejects(async () => approval.request({...context,abortSignal:AbortSignal.abort()} as never), {name:'AbortError'})
      assert.equal(await approval.request(context as never), 'not-applicable')
      assert.deepEqual(await tool.execute!(input as never, context as never), [])
      assert.deepEqual(calls, ['execute'])
      assert.equal(read.needsApprovalReview, false)
      assert.equal(write.needsApprovalReview, true)
      const legacy = createProductTool(scope,binding,{...read,needsApprovalReview:undefined})
      assert.equal(await (legacy.approval as typeof approval).request(context as never), 'not-applicable')
      assert.deepEqual(calls, ['execute','approval'])
      // If the host adds this tool to approval review after discovery, execution
      // still requires a matching durable review before any provider dispatch.
      const priorCatalogue = createProductTool(scope,binding,{...write,needsApprovalReview:false})
      const mail = {to:['fixture@example.invalid'],subject:'Fixture',body:'No delivery'}
      await assert.rejects(async () => priorCatalogue.execute!(mail as never, {...context,callId:'changed_policy'} as never), /agentToolUnavailable/)
      await store.finishExecution(scope, execution.id, 'completed')
      await assert.rejects(async () => tool.execute!(input as never, context as never), /agentToolUnavailable/)
    })
    await t.test('Eve checks live mailbox revocation only when the frozen execution grants mailbox tools', async t => {
      const { AgentKitStore } = await import('../agent-kit/store')
      const { DEFAULT_AGENT_DEFINITION } = await import('../agent-kit/builtin')
      const { mailboxInputs } = await import('@mikka/protocol/mailbox')
      const { asProductPrincipal, productContext, productTools } = await import('./product-definitions')
      const { createRequestDatabaseScope } = await import('../db')
      const { Client } = await import('pg')
      const store = new AgentKitStore(pool)
      const sessionId = await nativeSession()
      const start = (turnId: string) => store.beginExecution(scope, `${sessionId}:${turnId}:0`, 'Mailbox fixture', {harness:'codex',model:null}, DEFAULT_AGENT_DEFINITION)
      const original = await start('with_mailbox')
      const queries = t.mock.method(Client.prototype,'query')
      async function catalogue(turnId: string, executionId: string) {
        const before = queries.mock.callCount()
        const conn = createRequestDatabaseScope(process.env.E2E_DATABASE_URL!)
        const tools = await conn.run(() => asProductPrincipal(scope, async () => {
          const current = await productContext(scope, { sessionId, turnId, executionId })
          return productTools(scope, current)
        })).finally(() => conn.close())
        const grants = queries.mock.calls.slice(before).filter(call => /select active_version,workspace_id from agent_kit_heads|select snapshot,status,version_id from agent_kit_executions|select definition,digest from agent_kit_versions/i.test(String(call.arguments[0])))
        return {mail:Object.keys(tools).some(name=>Object.hasOwn(mailboxInputs,name)),liveChecks:grants.length}
      }
      assert.deepEqual(await catalogue('with_mailbox',original.id), {mail:true,liveChecks:3})
      const narrowed = {...DEFAULT_AGENT_DEFINITION,tools:DEFAULT_AGENT_DEFINITION.tools.filter(name=>!Object.hasOwn(mailboxInputs,name))}
      const saved = await store.save(scope,narrowed,original.snapshot.revision,randomUUID(),DEFAULT_AGENT_DEFINITION)
      try {
        assert.deepEqual(await catalogue('with_mailbox',original.id), {mail:false,liveChecks:3})
        const restricted = await start('without_mailbox')
        assert.deepEqual(await catalogue('without_mailbox',restricted.id), {mail:false,liveChecks:0})
      } finally {
        await store.save(scope,DEFAULT_AGENT_DEFINITION,saved.version,randomUUID(),DEFAULT_AGENT_DEFINITION)
      }
    })
    await t.test('failed native turn marks only its owned source and never overwrites a newer session',async()=>{
      const {projectEveTurn,projectTurnState}=await import('./projection')
      const {emptySessionView,foldEvents}=await import('eve/events')
      const {chatItems}=await import('../coordinator/context')
      const sessionId=await nativeSession(),source=randomUUID(),newerSource=randomUUID()
      for(const id of [source,newerSource])await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload,"deliveredAt")VALUES($1,$2,$3,'user_message',($1::uuid)::text,$4,now())`,[id,ownerId,botId,{text:id===source?'Failed request':'Newer queued request',source:'person'}])
      await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id)VALUES($1,$2,$3)',[sessionId,'turn_0',source])
      const position=Number((await pool.query('SELECT coalesce(max(position),0) last FROM coordinator_messages WHERE "userId"=$1 AND "botId"=$2',[ownerId,botId])).rows[0].last)
      for(const [index,id]of [source,newerSource].entries())await pool.query('INSERT INTO coordinator_messages(id,"userId","botId",position,message)VALUES($1,$2,$3,$4,$5)',[randomUUID(),ownerId,botId,position+index+1,{role:'user',content:id===source?'Failed request':'Newer queued request',mikkaUserEvent:{id}}])
      await projectTurnState(scope,sessionId,'turn_0',true)
      const view=foldEvents(emptySessionView(),[
        {type:'turn.started',data:{turnId:'turn_0',cause:{deliveryId:'delivery_0'},follows:null},meta:{position:{line:0,index:0},at:'2026-11-11T00:00:00Z',endOfLine:true}},
        {type:'turn.settled',data:{turnId:'turn_0',outcome:'failed',error:{code:'rate_limit_exceeded',message:'Do not show raw provider diagnostic'}},meta:{position:{line:1,index:0},at:'2026-11-11T00:00:01Z',endOfLine:true}},
      ])
      await finishEveTurn(scope,{sessionId,turnId:'turn_0',outcome:'failed',messages:projectEveTurn(view,sessionId,'turn_0','failed')})
      const rows=(await pool.query('SELECT position,message,"createdAt" FROM coordinator_messages WHERE "userId"=$1 AND "botId"=$2 ORDER BY position',[ownerId,botId])).rows
      const items=chatItems(rows)
      assert.equal(items.find(item=>item.text==='Failed request')?.failure?.raw,'rate_limit_exceeded')
      assert.equal(items.find(item=>item.text==='Newer queued request')?.failure,undefined)
      assert.equal(await (await import('./retry-source')).latestEveRetryPosition(scope),undefined,'a newer user message prevents retrying an older failure')
      assert.equal((await pool.query('SELECT "lastError" FROM coordinator_sessions WHERE "userId"=$1 AND "botId"=$2',[ownerId,botId])).rows[0].lastError,'rate_limit_exceeded')
      const fresh=await nativeSession()
      await projectTurnState(scope,fresh,'turn_0',true)
      const stale=await nativeSession()
      await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id)VALUES($1,$2,$3)',[stale,'turn_0',source])
      await finishEveTurn(scope,{sessionId:stale,turnId:'turn_0',outcome:'failed',messages:projectEveTurn(view,stale,'turn_0','failed')})
      const state=(await pool.query('SELECT "lastError","leaseHolder" FROM coordinator_sessions WHERE "userId"=$1 AND "botId"=$2',[ownerId,botId])).rows[0]
      assert.equal(state.lastError,null);assert.equal(state.leaseHolder,fresh)
      const newer=(await pool.query('SELECT message FROM coordinator_messages WHERE "userId"=$1 AND message#>>\'{mikkaUserEvent,id}\'=$2',[ownerId,newerSource])).rows[0]
      assert.equal(newer.message.mikkaFailure,undefined)
    })
    await t.test('unknown hook references survive settlement on the original request, history and session', async () => {
      const { projectEveTurn, projectTurnState } = await import('./projection')
      const { emptySessionView, foldEvents } = await import('eve/events')
      const { chatItems } = await import('../coordinator/context')
      const sessionId = await nativeSession(), source = randomUUID(), reference = randomUUID()
      const text = 'Start a cloud machine and print the Node.js version.'
      await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload)VALUES($1,$2,$3,'user_message',($1::uuid)::text,$4)`, [source, ownerId, botId, { text, source: 'person' }])
      await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id)VALUES($1,$2,$3)', [sessionId, 'turn_0', source])
      await projectTurnState(scope, sessionId, 'turn_0', true)
      const view = foldEvents(emptySessionView(), [
        { type: 'turn.started', data: { turnId: 'turn_0', cause: { deliveryId: 'request' }, follows: null }, meta: { position: { line: 0, index: 0 }, at: '2026-11-11T00:00:00Z', endOfLine: true } },
        { type: 'turn.settled', data: { turnId: 'turn_0', outcome: 'failed', error: { code: 'HOOK_FAILED', message: 'private provider diagnostic', id: reference } }, meta: { position: { line: 1, index: 0 }, at: '2026-11-11T00:00:01Z', endOfLine: true } },
      ])
      await finishEveTurn(scope, { sessionId, turnId: 'turn_0', outcome: 'failed', messages: projectEveTurn(view, sessionId, 'turn_0', 'failed') })
      const rows = (await pool.query('SELECT position,message,"createdAt" FROM coordinator_messages WHERE "userId"=$1 AND "botId"=$2 ORDER BY position', [ownerId, botId])).rows
      const request = chatItems(rows).find(item => item.text === text)!
      assert.deepEqual(request.failure, { kind: 'failed', raw: `HOOK_FAILED · ref ${reference}` })
      assert.equal(rows.find(row => row.message.mikkaUserEvent?.id === source)?.message.content, text)
      assert.equal((await pool.query('SELECT "lastError" FROM coordinator_sessions WHERE "userId"=$1 AND "botId"=$2', [ownerId, botId])).rows[0].lastError, `HOOK_FAILED · ref ${reference}`)
      assert.doesNotMatch(JSON.stringify(rows), /private provider diagnostic/)
    })
    await t.test('native resend marks an owned failed row and recovers only the original submission receipt',async()=>{
      const {acceptEveMessage,commitEveIngress}=await import('./submission')
      const {chatItems}=await import('../coordinator/context')
      const position=Number((await pool.query('SELECT coalesce(max(position),0) last FROM coordinator_messages WHERE "userId"=$1 AND "botId"=$2',[ownerId,botId])).rows[0].last)+1
      const original=randomUUID()
      await pool.query('INSERT INTO coordinator_messages(id,"userId","botId",position,message)VALUES($1,$2,$3,$4,$5)',[original,ownerId,botId,position,{role:'user',content:'Original failed resend',mikkaFailure:'turn_failed'}])
      const submissionId=randomUUID()
      const request=(id:string)=>new Request('https://app.test/eve/v1/session/wrun_fixture',{method:'POST',headers:{'x-mikka-submission-id':id}})
      const firstRequest=request(submissionId)
      const first=await acceptEveMessage(scope,'Retry replacement',{retryOf:position},firstRequest)
      await commitEveIngress(firstRequest)
      const repeated=request(submissionId)
      assert.equal((await acceptEveMessage(scope,'Retry replacement',{retryOf:position},repeated)).eventId,first.eventId)
      await commitEveIngress(repeated)
      await assert.rejects(acceptEveMessage(scope,'Retry replacement',{retryOf:position},request(randomUUID())),/submissionConflict/)
      await assert.rejects(acceptEveMessage(scope,'Changed replacement',{retryOf:position},request(submissionId)),/submissionConflict/)
      const prior=(await pool.query('SELECT message FROM coordinator_messages WHERE id=$1',[original])).rows[0]
      assert.equal(prior.message.mikkaRetried,true)
      const rows=(await pool.query('SELECT position,message,"createdAt" FROM coordinator_messages WHERE "userId"=$1 AND "botId"=$2 ORDER BY position',[ownerId,botId])).rows
      assert.equal(chatItems(rows).filter(item=>item.text==='Original failed resend').length,0)
      assert.equal(chatItems(rows).filter(item=>item.text==='Retry replacement').length,1)
      assert.equal((await pool.query('SELECT payload->>\'retryOf\' retry FROM coordinator_events WHERE id=$1',[first.eventId])).rows[0].retry,String(position))
    })
    await t.test('a native failure before HTTP acknowledgement still follows its original user message',async()=>{
      const {projectTurnState}=await import('./projection')
      const sessionId=await nativeSession(),source=randomUUID()
      await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload)VALUES($1,$2,$3,'user_message',($1::uuid)::text,$4)`,[source,ownerId,botId,{text:'Fast failed request',source:'person'}])
      await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id)VALUES($1,$2,$3)',[sessionId,'turn_0',source])
      await projectTurnState(scope,sessionId,'turn_0',true)
      await finishEveTurn(scope,{sessionId,turnId:'turn_0',outcome:'failed',messages:[{role:'assistant',content:[],mikkaFailure:'turn_failed',mikkaStreamId:`eve:${sessionId}:turn_0`}]})
      const rows=(await pool.query('SELECT position,message FROM coordinator_messages WHERE "userId"=$1 AND (message#>>\'{mikkaUserEvent,id}\'=$2 OR message->>\'mikkaStreamId\'=$3) ORDER BY position',[ownerId,source,`eve:${sessionId}:turn_0`])).rows
      assert.equal(rows.length,2)
      assert.equal(rows[0].message.role,'user');assert.equal(rows[0].message.content,'Fast failed request')
      assert.equal(rows[0].message.mikkaFailure,'turn_failed');assert.equal(rows[1].message.role,'assistant')
    })
    await t.test('retry forwards caller credentials and supplies only a missing Origin', async t => {
      const {retryEveTurn} = await import('./retry')
      t.mock.property(process, 'env', {...process.env, BETTER_AUTH_URL:'https://app.test/mikka'})
      const opened = new Error('reached session transport')
      const seen: Readonly<Record<string, string>>[] = []
      const services: import('./retry').EveRetryServices = {async open(_, headers) {
        seen.push(headers)
        throw opened
      }}
      const retry = (headers: Headers) => retryEveTurn(ownerId, botId, headers, services)
      await assert.rejects(retry(new Headers()), /authRequired/)
      const crossSite = {authorization:'Bearer current', origin:'https://untrusted.test', 'sec-fetch-site':'cross-site'}
      const empty = {cookie:'current=session', origin:''}
      await assert.rejects(retry(new Headers({cookie:'current=session', 'content-length':'42'})), opened)
      await assert.rejects(retry(new Headers(crossSite)), opened)
      await assert.rejects(retry(new Headers(empty)), opened)
      assert.deepEqual(seen, [{cookie:'current=session', origin:'https://app.test'}, crossSite, empty])
    })
    await t.test('user retry preserves credentials, task payload and request identity across a same-Bot Thread reply',async()=>{
      const {retryEveTurn,eveRetrySubmission}=await import('./retry')
      const {loadEveRetrySource,eveTaskRequestSource,latestEveRetryPosition}=await import('./retry-source')
      const {projectTurnState,projectEveTurn}=await import('./projection')
      const {markEventAccepted,acceptEveMessage,commitEveIngress}=await import('./submission')
      const {recordPersonalSubmission}=await import('../coordinator-submission')
      const {db}=await import('../db')
      const sessionId=await nativeSession(),text='Original task'
      const quote={artifactId:randomUUID(),version:1,kind:'text' as const,text:'Original selection'}
      const notes=[{n:1,kind:'element' as const,url:'https://example.test',label:'Report',note:'Check this table'}]
      const images=[{dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg=='}]
      const threadRunSettings={model:{id:'fixture-model',effort:'high' as const},environmentId:randomUUID(),pin:true as const}
      const taskCommand={version:1 as const,intent:'create_and_dispatch' as const,description:text}
      const first=await recordPersonalSubmission(db,ownerId,text,{botId,submissionId:randomUUID(),taskCommand,images,quote,notes,threadRunSettings,taskDestination:{kind:'cloud'},profileId:'default',taskTitle:'Original task title',humanSessionId:'original-fixture-session'})
      await markEventAccepted(scope,first.eventId)
      await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id)VALUES($1,$2,$3)',[sessionId,'turn_retry',first.eventId])
      const events=[
        {type:'turn.started',data:{turnId:'turn_retry',cause:{deliveryId:'delivery_retry'},follows:null},meta:{position:{line:0,index:0},at:'2026-11-11T00:00:00Z',endOfLine:true}},
        {type:'turn.settled',data:{turnId:'turn_retry',outcome:'failed',error:{code:'turn_failed'}},meta:{position:{line:1,index:0},at:'2026-11-11T00:00:01Z',endOfLine:true}},
      ]
      const {emptySessionView,foldEvents}=await import('eve/events')
      const view=foldEvents(emptySessionView(),events)
      await projectTurnState(scope,sessionId,'turn_retry',true)
      await finishEveTurn(scope,{sessionId,turnId:'turn_retry',outcome:'failed',messages:projectEveTurn(view,sessionId,'turn_retry','failed')})
      const position=Number((await pool.query('SELECT position FROM coordinator_messages WHERE "userId"=$1 AND message#>>\'{mikkaUserEvent,id}\'=$2',[ownerId,first.eventId])).rows[0].position)
      const {submitThreadOnce}=await import('../thread-submission')
      const runId=randomUUID()
      await submitThreadOnce(pool,{userId:ownerId,botId,issueId:null,requestId:randomUUID(),rootRunId:runId,
        requestedRunId:runId,previousRunId:runId,mode:'message',text:'Follow up in the Thread'},async()=>({runId,continued:false}))
      const source=await loadEveRetrySource(scope,position);assert.ok(source)
      assert.deepEqual(await latestEveRetryPosition(scope),{position,sessionId,turnId:'turn_retry'})
      assert.equal(await latestEveRetryPosition({...scope,workspaceId:randomUUID()}),undefined)
      const sent:Array<ReturnType<typeof eveRetrySubmission>>=[]
      const services:import('./retry').EveRetryServices={async open(actual,headers){
        assert.deepEqual(actual,scope)
        assert.deepEqual(headers,{cookie:'current-fixture=session',origin:'https://app.test','x-mikka-workspace-id':workspaceId})
        return {id:sessionId,snapshot:async()=>({events:events as never,session:{sessionId,streamIndex:0}}),send:async(message,options)=>{sent.push({message,options} as ReturnType<typeof eveRetrySubmission>);return {} as never}}
      }}
      const credentials=new Headers({cookie:'current-fixture=session',origin:'https://app.test','x-mikka-workspace-id':workspaceId,'content-length':'999'})
      for(let i=0;i<2;i++)assert.deepEqual(await retryEveTurn(ownerId,botId,credentials,services),{queued:true})
      assert.equal(sent.length,2);assert.deepEqual(sent[0],sent[1])
      assert.deepEqual(sent[0],eveRetrySubmission(sessionId,'turn_retry',source))
      const replacement=await nativeSession()
      assert.deepEqual(await retryEveTurn(ownerId,botId,credentials,{async open(){
        return {id:replacement,snapshot:async()=>({events:[],session:{sessionId:replacement,streamIndex:0}}),
          send:async(message,options)=>{sent.push({message,options} as ReturnType<typeof eveRetrySubmission>);return {} as never}}
      }}),{queued:true})
      assert.deepEqual(sent[2],sent[0],'a replaced native session reuses the original identity')
      const request=new Request('https://app.test/eve/v1/session/'+sessionId,{method:'POST',headers:sent[0].options.headers})
      assert.equal(Object.hasOwn(sent[0].options.clientContext,'taskCommand'),false)
      await assert.rejects(acceptEveMessage(scope,text,{...sent[0].options.clientContext,taskCommand},request),/validationGeneric/)
      await assert.rejects(acceptEveMessage(scope,text+' changed',sent[0].options.clientContext,request),/submissionConflict/)
      const accepted=await acceptEveMessage(scope,sent[0].message,sent[0].options.clientContext,request)
      await commitEveIngress(request)
      assert.ok(accepted.context.some(text=>text.includes('completed tool receipts')))
      assert.deepEqual(JSON.parse(accepted.context[0]),{quote})
      assert.deepEqual(JSON.parse(accepted.context[1]),{notes})
      const { rows:[{payload}] }=await pool.query(`SELECT e.payload FROM coordinator_events e JOIN factory_tasks t USING("userId","botId")
        WHERE e.id=$1 AND t."attemptId"=e.id AND t.stage='clarify' AND t.status='running'`,[accepted.eventId])
      assert.deepEqual(payload.taskCommand,taskCommand,'retry restores the command only on its own Bot intake')
      assert.deepEqual([payload.quote,payload.notes],[quote,notes])
      assert.equal(payload.text,text);assert.equal(payload.profileId,'default');assert.equal(payload.taskTitle,'Original task title')
      assert.deepEqual(payload.taskDestination,{kind:'cloud'});assert.equal(payload.images[0].dataUrl,images[0].dataUrl)
      assert.deepEqual(payload.threadRunSettings,threadRunSettings)
      assert.equal(payload.humanSessionId,undefined,'original human session is never impersonated by the adapter')
      assert.equal(await eveTaskRequestSource(scope,accepted.eventId,payload),first.eventId)
      assert.notEqual(accepted.eventId,first.eventId,'a resend has fresh immutable user provenance and retains its original task intent')
      await acceptEveMessage(scope,'A later ordinary request',{},new Request(request.url,{method:'POST'}))
      const repeated=new Request(request.url,{method:'POST',headers:sent[0].options.headers})
      assert.equal((await acceptEveMessage(scope,sent[0].message,sent[0].options.clientContext,repeated)).eventId,accepted.eventId)
      await commitEveIngress(repeated)
      assert.equal((await pool.query('SELECT count(*)::int count FROM coordinator_events WHERE "userId"=$1 AND payload->>\'taskRequestSourceEventId\'=$2',[ownerId,first.eventId])).rows[0].count,1)
    })
    for(const competingAction of ['unprojected submission','edit'] as const)await t.test(`a competing ${competingAction} invalidates an in-flight replacement retry`,async()=>{
      const {retryEveTurn}=await import('./retry')
      const {markEventAccepted,acceptEveMessage}=await import('./submission')
      const {projectTurnState}=await import('./projection')
      const ended=await nativeSession(),replacement=await nativeSession(),source=randomUUID()
      await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload)
        VALUES($1,$2,$3,'user_message',($1::uuid)::text,$4)`,[source,ownerId,botId,{text:'An older failed request',source:'person'}])
      await markEventAccepted(scope,source)
      await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id) VALUES($1,$2,$3)',[ended,'turn_0',source])
      await projectTurnState(scope,ended,'turn_0',true)
      await finishEveTurn(scope,{sessionId:ended,turnId:'turn_0',outcome:'failed',
        messages:[{role:'assistant',content:[],mikkaStreamId:`eve:${ended}:turn_0`,mikkaFailure:'turn_failed'}]})
      const selected=Promise.withResolvers<void>(),later=Promise.withResolvers<void>()
      const url='https://app.test/eve/v1/session/'+replacement
      const rejected=assert.rejects(retryEveTurn(ownerId,botId,new Headers({cookie:'current-fixture=session',origin:'https://app.test'}),{
        async open(){return {id:replacement,snapshot:async()=>({events:[],session:{sessionId:replacement,streamIndex:0}}),
          async send(message,options){
            selected.resolve()
            await later.promise
            await acceptEveMessage(scope,message!,options?.clientContext,new Request(url,{method:'POST',headers:options?.headers}))
            throw new Error('The stale retry should not reach Eve')
          }}},
      }),/submissionConflict/)
      await selected.promise
      try {
        const { latestEveRetryPosition } = await import('./retry-source')
        assert.equal((await latestEveRetryPosition(scope))?.sessionId,ended,'an in-flight retry has no committed marker')
        if(competingAction==='edit'){
          // At this point an Edit has removed the transcript row and has not
          // yet submitted its replacement. The old event is still latest.
          await pool.query(`UPDATE coordinator_messages SET message=message||jsonb_build_object('mikkaSuperseded',$4::text)
            WHERE "userId"=$1 AND "botId"=$2 AND message#>>'{mikkaUserEvent,id}'=$3`,[ownerId,botId,source,randomUUID()])
        }else{
          const newer=await acceptEveMessage(scope,'A newer request',{expectedOwnerId:ownerId},new Request(url,{method:'POST'}))
          assert.notEqual(newer.eventId,source)
        }
      } finally { later.resolve() }
      await rejected
      const previous=(await pool.query(`SELECT message ? 'mikkaRetried' AS retried FROM coordinator_messages
        WHERE "userId"=$1 AND "botId"=$2 AND message#>>'{mikkaUserEvent,id}'=$3`,[ownerId,botId,source])).rows[0]
      assert.equal(previous.retried,false)
      assert.equal((await pool.query(`SELECT 1 FROM coordinator_events WHERE "userId"=$1 AND "botId"=$2
        AND payload->>'taskRequestSourceEventId'=$3`,[ownerId,botId,source])).rowCount,0)
    })
    await t.test('user retry on a borrowed subscription refuses before a turn queues',async()=>{
      const {retryEveTurn}=await import('./retry')
      const payer='eve-payer-'+randomUUID(),payerWs=randomUUID(),connection=randomUUID(),binding=randomUUID()
      await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt")VALUES($1,'Eve payer fixture',$2,true,now(),now())`,[payer,payer+'@example.invalid'])
      await pool.query(`INSERT INTO mikka_workspaces(id,"userId",name)VALUES($1,$2,'Eve payer fixture')`,[payerWs,payer])
      await pool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role)VALUES($1,$2,'Payer',$3,'admin')`,[payerWs,payer,payer+'@example.invalid'])
      await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota) VALUES ($1,$2,$3,'codex','connected',1,$4,$5,'payer-subject',$6,$7)`,
        [connection,payer,payerWs,`payer-${connection}`,'b'.repeat(64),JSON.stringify({revision:'1',models:['gpt-5']}),JSON.stringify({vendor:'codex',source:'official',status:'ok',plan:'Pro',observedAt:new Date().toISOString(),windows:[{kind:'five_hour',used:.1,resetsAt:null}]})])
      await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5')`,[binding,payer,payerWs,connection])
      await pool.query(`INSERT INTO bot_model_choices("ownerId","workspaceId","botKey","bindingId") VALUES($1,$2,$3,$4)`,[ownerId,workspaceId,botId,binding])
      const services:import('./retry').EveRetryServices={async open(){throw new Error('retry must refuse before a session opens')}}
      const credentials=new Headers({cookie:'current-fixture=session',origin:'https://app.test'})
      assert.deepEqual(await retryEveTurn(ownerId,botId,credentials,services),{queued:false,reason:'accountUnavailable'})
    })
  } finally {
    await pool.query('DELETE FROM user_schedules WHERE id=ANY($1::uuid[])',[scheduleIds])
    await pool.query('DELETE FROM bots WHERE id=$1',[botId])
    await pool.query('DELETE FROM mikka_workspaces WHERE id=$1',[workspaceId])
    await pool.query('DELETE FROM "user" WHERE id=$1',[ownerId])
  }
})
