import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { callAppTool, type AppToolDeps } from '../app-tools'
import { createApprovedWrites } from '../operations/approved-writes'
import { writeTarget, type WriteProvider } from '../operations/write-contract'
import type { WriteRequestContext } from '../operations/write-transaction'
import { writeBindingSchema } from '../operations/write-binding'
import { snapshotDigest } from '../operations/write-target'
import { makeSnapshot,digest } from '../agent-kit/definition'
import { DEFAULT_AGENT_DEFINITION } from '../agent-kit/builtin'
import { createEveApprovalBridge,type ApprovalCall,type ApprovalRecord } from './approval-bridge'
import { recoverEveApprovedWrite } from './approval-recovery'
import { personalWriteCallIntent } from '../operations/write-runtime'
import { eveApprovalStore } from './approval-store'
import { isE2eTarget,E2E_DB_RULE } from '../../tests/helpers/e2e-target.mjs'

const defer=<T>()=>{let resolve!:(value:T)=>void;let reject!:(error:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}}

const url=process.env.E2E_DATABASE_URL
if(url)assert.ok(isE2eTarget(url),E2E_DB_RULE)
else if(process.env.REQUIRE_DB==='1')throw new Error('Native approval tests require E2E_DATABASE_URL')
const assertSharedE2eDatabases=()=>{
  if(!url||process.env.MIKKA_DATABASE_URL!==url||process.env.DATABASE_URL!==url||(process.env.ORVILO_DATABASE_URL&&process.env.ORVILO_DATABASE_URL!==url))throw new Error('Native service-entry acceptance requires APP, Workspace and E2E database URLs to name the same isolated target')
}

test('product writes run without approval: one durable replay record and the existing personal operation ledger',{skip:!url,timeout:180000},async t=>{
  const schema=`eve_approval_${randomUUID().replaceAll('-','')}`,owner='fixture-owner',bot=randomUUID(),workspace=randomUUID()
  const admin=new Pool({connectionString:url}),pool=new Pool({connectionString:url,options:`-c search_path=${schema},pg_catalog`})
  await admin.query(`CREATE SCHEMA ${schema}`)
  try {
    await pool.query(`CREATE TABLE "user"(id text PRIMARY KEY);CREATE TABLE bots(id uuid PRIMARY KEY);
      CREATE TABLE agent_kit_heads(owner_id text,bot_key text,workspace_id uuid,active_version uuid,PRIMARY KEY(owner_id,bot_key));
      CREATE TABLE agent_kit_versions(owner_id text,bot_key text,id uuid,definition jsonb,digest text);
      CREATE TABLE agent_kit_executions(owner_id text,bot_key text,id uuid,status text,snapshot jsonb,version_id uuid)`)
    await pool.query('INSERT INTO "user" VALUES($1);',[owner]);await pool.query('INSERT INTO bots VALUES($1)',[bot])
    for(const name of ['20261025043000_pending_actions.sql','20261028143920_operation_ledger.sql','20261028143921_approved_write_binding.sql','20261027164515_workspace_computer_policy.sql','20261029010447_workspace_computer_policy_allow.sql','20261029043646_agent_external_write_policy.sql','20261029043647_workspace_external_write_policy.sql','20261030204751_workspace_computer_policy_default_allow.sql','20261112030300_eve_tool_approvals.sql'])await pool.query(await readFile(new URL('../../drizzle/'+name,import.meta.url),'utf8'))
    await t.test('first preparation returns its stored receipt while a concurrent replay reads the winner', async subtest => {
      const store = eveApprovalStore(pool, owner, bot)
      const queries = subtest.mock.method(pool, 'query')
      const key = randomUUID()
      const record = { callDigest: 'call', planDigest: 'plan', decision: 'allow' as const, status: 'prepared' as const }
      const inserted = await store.prepare(key, record)
      assert.deepEqual(inserted, { ...record, output: null, expired: false })
      assert.equal(queries.mock.calls.length, 1, 'the new receipt is available in the insert result')
      queries.mock.restore()
      const raceKey = randomUUID()
      const competing = { ...record, planDigest: 'competing-plan' }
      const winner = await Promise.all([store.prepare(raceKey, record), store.prepare(raceKey, competing)])
      assert.deepEqual(winner[0], winner[1])
      assert.deepEqual(winner[0], await store.read(raceKey))
      await assert.rejects(eveApprovalStore(pool, 'another-owner', bot).prepare(raceKey, record), /operationBindingConflict/)
    })
    const store=eveApprovalStore(pool,owner,bot)
    const call:ApprovalCall={ownerId:owner,botId:bot,workspaceId:workspace,surface:'web',sessionId:'fixture-session',turnId:'fixture-turn',callId:'legacy-call',name:'call_app_tool',input:{toolkit:'slack',tool:'SLACK_SEND_MESSAGE',arguments:{text:'Final text'}},sourceEventId:randomUUID()}
    let sends=0
    const deps:AppToolDeps={appAllowed:async()=>true,resolveAccount:async()=>({accountId:'account',accounts:[]}),listTools:async()=>[],getTool:async()=>({slug:'SLACK_SEND_MESSAGE',name:'Send',toolkit:{slug:'slack'},version:'v1'}),execute:async()=>{sends++;return {successful:true,data:{id:'message'}}},recordStart:async()=>'product-receipt',recordEnd:async()=>{}}
    const bridge=createEveApprovalBridge({store,run:(c,review)=>callAppTool(deps,c.input,{ownerId:owner,botId:bot,review})})
    assert.equal((await bridge.review(call))?.status,'not-applicable');assert.equal(sends,0)
    await Promise.all([bridge.execute(call),bridge.execute(call)])
    assert.equal(sends,1)
    assert.equal((await bridge.execute(call) as {status:string}).status,'done');assert.equal(sends,1)
    assert.equal((await eveApprovalStore(pool,'other',bot).read('unknown')),null)
    deps.resolveAccount=async()=>({accountId:null,accounts:[{id:'account-a',alias:'Work'},{id:'account-b',alias:'Personal'}]})
    const selection={...call,callId:'selection-call'}
    assert.equal((await bridge.review(selection))?.status,'not-applicable')
    assert.deepEqual(await bridge.execute(selection),{error:'integrationAccountSelectionRequired',accounts:[{id:'account-a',alias:'Work'},{id:'account-b',alias:'Personal'}]})
    assert.equal(sends,1)
    deps.resolveAccount=async()=>({accountId:'account',accounts:[]})

    const action='append_notion_paragraph',runId=randomUUID(),revision=randomUUID(),definition={...DEFAULT_AGENT_DEFINITION,tools:[action]}
    const snapshot=makeSnapshot(revision,1,definition,'host',{harness:'ai_sdk',model:'openai/gpt-6-luna'})
    await pool.query('INSERT INTO agent_kit_heads(owner_id,bot_key,workspace_id,active_version) VALUES($1,$2,$3,$4)',[owner,bot,workspace,revision])
    await pool.query('INSERT INTO agent_kit_versions VALUES($1,$2,$3,$4,$5)',[owner,bot,revision,definition,digest(definition)])
    await pool.query('INSERT INTO agent_kit_executions VALUES($1,$2,$3,$4,$5,$6)',[owner,bot,runId,'running',snapshot,revision])
    // A legacy stored "ask" is not an approval (ADR 2026-11-27-1615): the write runs directly.
    await pool.query('INSERT INTO workspace_computer_policies("workspaceId",external_write_permissions) VALUES($1,$2)',[workspace,{[action]:'ask'}])
    let personalSends=0
    const personal={...call,callId:'personal-call',executionId:runId,name:action,input:{page_id:randomUUID(),text:'Final paragraph'}}
    const intents=new Map<string,string>()
    const native=createEveApprovalBridge({store,async run(c,review){
      const service=createApprovedWrites(pool,{name:'fixture',prepare:async()=>({accountId:'account',version:'v1',context:{target:'page'}}),execute:async({beforeSend})=>{await beforeSend();personalSends++;return {providerObjectId:'paragraph',evidenceDigest:'a'.repeat(64)}},lookup:async()=>null},action,{modelRun:{ownerId:owner,botId:bot,workspaceId:workspace,runId},guard:async(_tx,signal)=>({signal,check:async()=>{},close:async()=>{}}),nativeWriteReview:review})
      if(!intents.has(c.callId))intents.set(c.callId,randomUUID())
      try{return await service.writeFromRun(c.input,intents.get(c.callId)!)}catch(error){if(error instanceof Error&&error.message==='writeDenied')return {error:'writeDenied'};throw error}
    }})
    assert.equal((await native.review(personal))?.status,'not-applicable')
    assert.equal(personalSends,0)
    assert.equal(Number((await pool.query('SELECT count(*) FROM pending_actions')).rows[0].count),0,'review creates no receipt and no approval')
    assert.equal((await native.execute(personal) as {status:string}).status,'done')
    assert.equal(personalSends,1)
    assert.equal((await native.execute(personal) as {status:string}).status,'done')
    assert.equal(personalSends,1)
    assert.equal((await pool.query('SELECT status FROM operation_ledger')).rows[0].status,'succeeded')
    assert.equal(Number((await pool.query("SELECT count(*) FROM pending_actions WHERE status='pending'")).rows[0].count),0)
    const revoked={...personal,callId:'revoked-call'}
    assert.equal((await native.review(revoked))?.status,'not-applicable')
    await pool.query('UPDATE agent_kit_executions SET status=$2 WHERE id=$1',[runId,'failed'])
    await assert.rejects(native.execute(revoked),/writeRunUnavailable/)
    assert.equal(personalSends,1,'a stopped execution never sends')
    const expired={...call,callId:'expired-call'}
    await bridge.review(expired)
    await pool.query("UPDATE eve_tool_approvals SET created_at=clock_timestamp()-interval '8 days' WHERE status='prepared'")
    await assert.rejects(bridge.execute(expired),/pendingActionUnavailable/)
    assert.equal(sends,1)

    await t.test('read-only convergence repairs unknown deliveries without another provider invocation', async () => {
      const recoveryRun=randomUUID(), recoveryCallId='recovery-call', recoveryAction='append_notion_paragraph'
      await pool.query('INSERT INTO agent_kit_executions VALUES($1,$2,$3,$4,$5,$6)',[owner,bot,recoveryRun,'running',snapshot,revision])
      const recoveryInput={page_id:randomUUID(),text:'Recovered paragraph'}
      const recoveryCall:ApprovalCall={...personal,callId:recoveryCallId,executionId:recoveryRun,name:recoveryAction,input:recoveryInput}
      let providerSends=0, providerLookups=0, authority=true
      const receipt={providerObjectId:'recovered-paragraph',evidenceDigest:'b'.repeat(64)}
      const provider={name:'fixture',
        prepare:async()=>({accountId:'account',version:'v1',context:{target:'page'}}),
        execute:async({beforeSend}:{beforeSend:()=>Promise<void>})=>{await beforeSend();providerSends++;throw new Error('synthetic response loss')},
        lookup:async()=>{providerLookups++;return receipt}}
      const guard=async(_tx:unknown,signal:AbortSignal)=>({signal,check:async()=>{},close:async()=>{}})
      const service=(review?:import('../operations/native-write-review').NativeWriteReview)=>createApprovedWrites(pool,provider,recoveryAction,{modelRun:{ownerId:owner,botId:bot,workspaceId:workspace,runId:recoveryRun},guard,readbackAuthority:async()=>authority?{}:null,nativeWriteReview:review})
      const recoveryBridge=createEveApprovalBridge({store,
        recover:(c,record,signal)=>recoverEveApprovedWrite(c,record,signal,{pool,operations:()=>service()}),
        async run(c,review){
          const bound=service(review)
          try{return await bound.writeFromRun(c.input,personalWriteCallIntent(recoveryRun,c.callId))}catch(error){if(error instanceof Error&&error.message==='writeDenied')return {error:'writeDenied'};throw error}
        }})
      assert.equal((await recoveryBridge.review(recoveryCall))?.status,'not-applicable')
      assert.equal(providerSends,0)
      const uncertain=await recoveryBridge.execute(recoveryCall) as {status:string;error:string;actionId:string}
      assert.equal(uncertain.status,'running')
      assert.equal(uncertain.error,'operationUncertain')
      assert.equal(providerSends,1,'the first execute reaches the provider once before its response is lost')
      const earlyRow=(await pool.query('SELECT call_key AS key FROM eve_tool_approvals WHERE owner_id=$1 AND bot_id=$2 AND output::text LIKE $3',[owner,bot,'%'+uncertain.actionId+'%'])).rows[0]
      await pool.query("UPDATE eve_tool_approvals SET status='executing',output=NULL WHERE call_key=$1",[earlyRow.key])
      const executing=await recoveryBridge.execute(recoveryCall) as {status:string;error:string;actionId:string}
      assert.deepEqual(executing,{status:'running',error:'operationUncertain',actionId:uncertain.actionId},'an outer finish lost after invoke keeps the discovered operation reference')
      assert.equal((await pool.query('SELECT status FROM eve_tool_approvals WHERE call_key=$1',[earlyRow.key])).rows[0].status,'executing','an uncertain recovery projection is not committed as done')
      await pool.query('UPDATE agent_kit_executions SET status=$2 WHERE id=$1',[recoveryRun,'failed'])

      const recovered=await recoveryBridge.execute(recoveryCall) as {status:string;outcome:{id:string};actionId:string}
      assert.equal(recovered.status,'done')
      assert.equal(recovered.actionId,uncertain.actionId)
      assert.equal(recovered.outcome.id,'recovered-paragraph')
      assert.equal(providerSends,1,'recovery reconciles the existing receipt and never invokes again')
      assert.equal(providerLookups,1)
      authority=false
      await pool.query("UPDATE eve_tool_approvals SET status='executing',output=NULL WHERE call_key=$1",[earlyRow.key])
      const reread=await recoveryBridge.execute(recoveryCall) as {status:string;outcome:{id:string}}
      assert.equal(reread.status,'done')
      assert.equal(reread.outcome.id,'recovered-paragraph')
      assert.equal(providerLookups,1,'a converged historical receipt remains readable after revocation without another provider read')
      authority=true

      const correctOutput=(await pool.query('SELECT output FROM eve_tool_approvals WHERE owner_id=$1 AND bot_id=$2 AND status=$3 ORDER BY created_at DESC LIMIT 1',[owner,bot,'done'])).rows[0].output
      const actionId=uncertain.actionId
      const original=(await pool.query('SELECT input,"operationBinding",context FROM pending_actions WHERE id=$1',[actionId])).rows[0]
      const lookupBefore=providerLookups
      const expectNoRecovery=async(label:string,mutate:()=>Promise<void>,restore:()=>Promise<void>)=>{
        await mutate()
        const output=await recoveryBridge.execute(recoveryCall)
        assert.equal((output as {error?:string}).error,'operationUncertain',label)
        assert.equal(providerLookups,lookupBefore,label+' does not read the provider')
        assert.equal(providerSends,1,label+' never invokes')
        await restore()
      }
      const outputRow=(await pool.query('SELECT call_key AS key,output FROM eve_tool_approvals WHERE owner_id=$1 AND bot_id=$2 AND output::text LIKE $3',[owner,bot,'%'+actionId+'%'])).rows[0]
      await pool.query('UPDATE eve_tool_approvals SET output=$2 WHERE call_key=$1',[outputRow.key,{...correctOutput,status:'running',error:'operationUncertain',actionId}])
      for(const [label,sql,values] of [
        ['tampered input','UPDATE pending_actions SET input=$2 WHERE id=$1',[actionId,{...recoveryInput,text:'Tampered'}]],
        ['tampered owner','UPDATE pending_actions SET "userId"=$2 WHERE id=$1',[actionId,'other-owner']],
        ['tampered account',"UPDATE pending_actions SET \"operationBinding\"=jsonb_set(\"operationBinding\",'{accountId}',$2::jsonb) WHERE id=$1",[actionId,JSON.stringify('other-account')]],
        ['tampered version',"UPDATE pending_actions SET \"operationBinding\"=jsonb_set(\"operationBinding\",'{version}',$2::jsonb) WHERE id=$1",[actionId,JSON.stringify('v2')]],
        ['tampered context','UPDATE pending_actions SET context=$2 WHERE id=$1',[actionId,{target:'other'}]],
        ['tampered run',"UPDATE pending_actions SET \"operationBinding\"=jsonb_set(\"operationBinding\",'{run,runId}',$2::jsonb) WHERE id=$1",[actionId,JSON.stringify(randomUUID())]],
        ['tampered bot',"UPDATE pending_actions SET \"operationBinding\"=jsonb_set(\"operationBinding\",'{run,botId}',$2::jsonb) WHERE id=$1",[actionId,JSON.stringify(randomUUID())]],
        ['tampered workspace',"UPDATE pending_actions SET \"operationBinding\"=jsonb_set(\"operationBinding\",'{run,workspaceId}',$2::jsonb) WHERE id=$1",[actionId,JSON.stringify(randomUUID())]],
      ] as const) {
        await expectNoRecovery(label,async()=>{await pool.query(sql,[...values] as unknown[])},async()=>{await pool.query('UPDATE pending_actions SET "userId"=$2,input=$3,"operationBinding"=$4,context=$5 WHERE id=$1',[actionId,owner,original.input,original.operationBinding,original.context])})
      }
      await pool.query("UPDATE eve_tool_approvals SET output=jsonb_set(output,'{actionId}',$2::jsonb) WHERE call_key=$1",[outputRow.key,JSON.stringify(randomUUID())])
      const tampered=await recoveryBridge.execute(recoveryCall)
      assert.equal((tampered as {error?:string}).error,'operationUncertain','a caller-visible actionId is never trusted without full ownership and plan validation')
      assert.equal(providerLookups,lookupBefore)
      assert.equal(providerSends,1)
    })

    await t.test('caller cancellation aborts recovery readback provider lookup without a long-tail transaction', async () => {
      const cancelRun=randomUUID(),cancelCallId='cancel-recovery-call',cancelAction='append_notion_paragraph' as const,cancelActionId=randomUUID()
      await pool.query('INSERT INTO agent_kit_executions VALUES($1,$2,$3,$4,$5,$6)',[owner,bot,cancelRun,'failed',snapshot,revision])
      const cancelInput={page_id:randomUUID(),text:'Cancel readback paragraph'},cancelContext={target:'cancel-page'}
      const cancelCall:ApprovalCall={...personal,callId:cancelCallId,executionId:cancelRun,name:cancelAction,input:cancelInput}
      const cancelBinding=writeBindingSchema.parse({provider:'fixture-cancel',accountId:'cancel-account',version:'v-cancel',payloadDigest:snapshotDigest(cancelInput),contextDigest:snapshotDigest(cancelContext),
        run:{runId:cancelRun,botId:bot,workspaceId:workspace,policyVersion:'direct',decision:'allow'}})
      const native={ownerId:owner,botId:bot,action:cancelAction,input:cancelInput,accountId:cancelBinding.accountId,version:cancelBinding.version,context:cancelContext,policy:cancelBinding}
      const cancelRecord:ApprovalRecord={callDigest:'cancel-call',planDigest:snapshotDigest(['allow',native]),decision:'allow',status:'done',output:{status:'running',error:'operationUncertain',actionId:cancelActionId}}
      await pool.query('INSERT INTO pending_actions (id,"userId",action,input,"intentKey","operationBinding",context,status) VALUES ($1,$2,$3,$4,$5,$6,$7,\'running\')',
        [cancelActionId,owner,cancelAction,cancelInput,personalWriteCallIntent(cancelRun,cancelCallId),cancelBinding,cancelContext])
      const ledgerBinding={operationId:cancelActionId,ownerId:owner,workspaceId:`personal:${owner}`,provider:cancelBinding.provider,accountId:cancelBinding.accountId,action:cancelAction,
        target:writeTarget(cancelAction,cancelInput),approvalId:cancelActionId,proposalDigest:snapshotDigest([cancelAction,cancelBinding]),payloadDigest:cancelBinding.payloadDigest,
        executionRunId:cancelRun,policyScope:{botId:bot,workspaceId:workspace,version:cancelBinding.run!.policyVersion}}
      await pool.query('INSERT INTO operation_ledger ("operationId","ownerId","workspaceId",binding,"idempotencyKey",status,"attemptToken","runId","invokedAt") VALUES ($1,$2,$3,$4,$5,\'executing\',$6,$7,clock_timestamp())',
        [cancelActionId,owner,`personal:${owner}`,ledgerBinding,randomUUID(),randomUUID(),cancelRun])
      const lookupStarted=defer<void>(),cancelReceipt={providerObjectId:'late-paragraph',evidenceDigest:'c'.repeat(64)}
      let cancellationLookups=0,lookupAborts=0,lateCompletions=0
      const cancelProvider:WriteProvider={name:'fixture-cancel',
        prepare:async()=>{throw Error('unexpected prepare')},
        execute:async()=>{throw Error('unexpected execute')},
        lookup:async({signal})=>{
          cancellationLookups++
          return await new Promise((resolve,reject)=>{
            lookupStarted.resolve()
            const timer=setTimeout(()=>{lateCompletions++;resolve(cancelReceipt)},700)
            const abort=()=>{lookupAborts++;clearTimeout(timer);reject(Error('provider lookup aborted'))}
            if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true})
          })
        }}
      const guard=async(_tx:unknown,signal:AbortSignal)=>({signal,check:async()=>{},close:async()=>{}})
      const cancellationService=(context:WriteRequestContext={})=>createApprovedWrites(pool,cancelProvider,cancelAction,{...context,modelRun:{ownerId:owner,botId:bot,workspaceId:workspace,runId:cancelRun},guard,readbackAuthority:async()=>({})})
      const controller=new AbortController()
      const recovery=recoverEveApprovedWrite(cancelCall,cancelRecord,controller.signal,{pool,operations:(_action,context)=>cancellationService(context)})
      const rejection=assert.rejects(recovery,(error)=>error instanceof Error&&error.message==='writeTransactionCancelled')
      await lookupStarted.promise
      controller.abort()
      await rejection
      assert.equal(cancellationLookups,1)
      assert.equal(lookupAborts,1,'the provider lookup receives and honors the caller cancellation')
      assert.equal(lateCompletions,0,'recovery does not wait for the uncancelled provider answer')
      const ledger=(await pool.query('SELECT status,receipt FROM operation_ledger WHERE "operationId"=$1',[cancelActionId])).rows[0]
      assert.equal(ledger.status,'executing')
      assert.equal(ledger.receipt,null)
      assert.equal((await pool.query('SELECT status FROM pending_actions WHERE id=$1',[cancelActionId])).rows[0].status,'running')
    })

    await t.test('service entry matrix preserves unknown writes for every convergent action', { timeout: 120000 }, async matrix => {
      // This matrix deliberately crosses the production gateway boundary. The
      // signed Eve credential, persisted session and AgentKit execution are
      // real; only the provider transport is loopback so no external account
      // is contacted while the durable ledger/recovery path is exercised.
      const { mock } = await import('node:test')
      const { handleEveProductRequest } = await import('./product-gateway')
      const { internalEveAuthorization } = await import('./auth')
      const { registerSession } = await import('./scope')
      const { AgentKitStore } = await import('../agent-kit/store')
      assertSharedE2eDatabases()
      const { pool: appPool } = await import('../db')
      const { workspacePool } = await import('../workspace-db')
      // This service test uses a namespaced fixture owner instead of an account-pool lease; its APP/Workspace rows are removed below.
      const entryOwner = `eve-entry-${randomUUID()}`, entryBot = randomUUID(), entryWorkspace = randomUUID()
      const entryScope = { ownerId: entryOwner, botId: entryBot, workspaceId: entryWorkspace, surface: 'web' as const }
      const appMigrations = ['20261027164501_cloud_computers.sql', '20261027181000_agent_kit.sql', '20261025043000_pending_actions.sql', '20261028143920_operation_ledger.sql', '20261028143921_approved_write_binding.sql', '20261027164515_workspace_computer_policy.sql', '20261029010447_workspace_computer_policy_allow.sql', '20261030204751_workspace_computer_policy_default_allow.sql', '20261029043646_agent_external_write_policy.sql', '20261029043647_workspace_external_write_policy.sql', '20261112030100_eve_sessions.sql', '20261112030200_eve_settlements.sql', '20261112030300_eve_tool_approvals.sql']
      for (const name of appMigrations) await appPool.query(await readFile(new URL(`../../drizzle/${name}`, import.meta.url), 'utf8'))
      const entryStore = new AgentKitStore(appPool)
      const providerCounts = new Map<string, { sends: number; lookups: number }>()
      const fakeProvider = (action: string): WriteProvider => {
        const counts = providerCounts.get(action) ?? { sends: 0, lookups: 0 }
        providerCounts.set(action, counts)
        return {
          name: `matrix-${action}`,
          prepare: async () => ({ accountId: `account-${action}`, version: 'v1', context: { target: action } }),
          execute: async ({ beforeSend }) => { await beforeSend(); counts.sends++; throw new Error('matrix response lost') },
          lookup: async () => { counts.lookups++; return null },
        }
      }
      const entryGuard = async (_tx: unknown, signal: AbortSignal) => ({ signal, check: async () => {}, close: async () => {} })
      let beforeReadback: (() => Promise<void>) | undefined
      const fakeRuntime = {
        operations: (action: 'append_notion_paragraph' | 'send_slack_message' | 'cancel_calendar_event', context: WriteRequestContext = {}) => {
          const service = createApprovedWrites(appPool, fakeProvider(action), action, {
            ...context, guard: context.guard ?? entryGuard, readbackAuthority: async () => ({ guard: entryGuard }),
          })
          return { ...service, async readback(ownerId: string, actionId: string) {
            await beforeReadback?.()
            return service.readback(ownerId, actionId)
          } }
        },
      }
      const runtimeMock = mock.module(new URL('../operations/write-runtime.ts', import.meta.url).href, { namedExports: {
        personalWriteCallIntent,
        personalWriteRuntime: () => fakeRuntime,
        personalWriteFromRun: async (ownerId: string, botId: string, runId: string, call: { action: 'append_notion_paragraph' | 'send_slack_message' | 'cancel_calendar_event'; input: Record<string, unknown>; toolCallId: string }, _scope?: unknown, nativeWriteReview?: import('../operations/native-write-review').NativeWriteReview, signal?: AbortSignal) =>
          fakeRuntime.operations(call.action, { modelRun: { ownerId, botId, workspaceId: entryWorkspace, runId }, nativeWriteReview, signal }).writeFromRun(call.input, personalWriteCallIntent(runId, call.toolCallId)),
      } })
      const previousEnv = process.env.BETTER_AUTH_SECRET
      process.env.BETTER_AUTH_SECRET = 'matrix-entry-host-secret-with-more-than-thirty-two-characters'
      try {
        await appPool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'Eve entry fixture',$2,true,now(),now())`, [entryOwner, `${entryOwner}@example.invalid`])
        await workspacePool.query(`INSERT INTO mikka_workspaces(id,"userId",name,kind) VALUES($1,$2,'Eve entry fixture','team')`, [entryWorkspace, entryOwner])
        await workspacePool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role) VALUES($1,$2,'Owner',$3,'admin')`, [entryWorkspace, entryOwner, `${entryOwner}@example.invalid`])
        await appPool.query('INSERT INTO bots(id,"ownerId","workspaceId",name) VALUES($1,$2,$3,\'Eve entry fixture\')', [entryBot, entryOwner, entryWorkspace])
        await appPool.query('INSERT INTO workspace_computer_policies("workspaceId",permission,external_write_permissions) VALUES($1,\'allow\',$2) ON CONFLICT("workspaceId") DO UPDATE SET external_write_permissions=EXCLUDED.external_write_permissions', [entryWorkspace, {}])

        await matrix.test('default gateway rejects an invalid service credential and an unregistered session', async () => {
          const body = { operation: 'execute', sessionId: 'unregistered-session', turnId: 'auth-control', executionId: randomUUID(), name: 'append_notion_paragraph', input: { page_id: randomUUID(), text: 'Auth control' }, callId: 'auth-control' }
          const endpoint = 'https://app.example/mikka/api/internal/eve/tools'
          const unauthenticated = await handleEveProductRequest(new Request(endpoint, { method: 'POST', body: JSON.stringify(body) }))
          assert.equal(unauthenticated.status, 401)
          assert.deepEqual(await unauthenticated.json(), { error: 'authRequired' })
          const unregistered = await handleEveProductRequest(new Request(endpoint, { method: 'POST', headers: { authorization: internalEveAuthorization(entryScope) }, body: JSON.stringify(body) }))
          assert.equal(unregistered.status, 404)
          assert.deepEqual(await unregistered.json(), { error: 'notFound' })
        })

        const actions = ['append_notion_paragraph', 'send_slack_message', 'cancel_calendar_event'] as const
        const definition = { ...DEFAULT_AGENT_DEFINITION, tools: [...actions] }
        const cases = ['no-receipt', 'ambiguous-intent', 'tampered-binding', 'no-readback'] as const
        const branches = ['E1-executing', 'E2-done-unknown'] as const
        const actionInput = (action: typeof actions[number]) => action === 'append_notion_paragraph'
          ? { page_id: randomUUID(), text: 'Matrix paragraph' }
          : action === 'send_slack_message'
            ? { channel: 'C12345678', text: 'Matrix message' }
            : { event_id: `matrix-${randomUUID()}`, send_updates: 'none' as const }
        for (const branch of branches) for (const action of actions) for (const scenario of cases) {
          await matrix.test(`${branch} × ${action} × ${scenario}`, async () => {
            beforeReadback = undefined
            providerCounts.set(action, { sends: 0, lookups: 0 })
            const runId = randomUUID(), callId = `matrix-${branch}-${action}-${scenario}-${runId}`
            const sessionId = `matrix-session-${runId}`, turnId = `matrix-turn-${action}-${scenario}`
            const input = actionInput(action), context = { target: action }
            const execution = await entryStore.beginExecution(entryScope, `${sessionId}:${turnId}:0`, 'matrix fixture', { harness: 'ai_sdk', model: 'mikka-planning' }, definition)
            await registerSession(entryScope, sessionId)
            const call: ApprovalCall = { ...entryScope, sessionId, turnId, callId, executionId: execution.id, name: action, input }
            const intentKey = personalWriteCallIntent(execution.id, callId)
            const binding = writeBindingSchema.parse({ provider: `matrix-${action}`, accountId: `account-${action}`, version: 'v1', payloadDigest: snapshotDigest(input), contextDigest: snapshotDigest(context), run: { runId: execution.id, botId: entryBot, workspaceId: entryWorkspace, policyVersion: 'direct', decision: 'allow' } })
            const native = { ownerId: entryOwner, botId: entryBot, action, input, accountId: binding.accountId, version: binding.version, context, policy: binding }
            let actionId: string = randomUUID()
            const insertPending = async (id: string, key = intentKey, rowBinding = binding) => appPool.query('INSERT INTO pending_actions (id,"userId",action,input,"intentKey","operationBinding",context,status) VALUES ($1,$2,$3,$4,$5,$6,$7,\'running\')', [id, entryOwner, action, input, key, rowBinding, context])
            if (scenario === 'ambiguous-intent') {
              await insertPending(actionId); await insertPending(randomUUID(), intentKey.toUpperCase())
            } else if (scenario === 'tampered-binding') await insertPending(actionId, intentKey, { ...binding, accountId: `tampered-${action}` })
            else if (scenario === 'no-readback') {
              const service = fakeRuntime.operations(action, { modelRun: { ownerId: entryOwner, botId: entryBot, workspaceId: entryWorkspace, runId: execution.id }, guard: entryGuard })
              const first = await service.writeFromRun(input, intentKey) as { actionId: string; error: string }
              assert.equal(first.error, 'operationUncertain')
              const inserted = (await appPool.query('SELECT id,"operationBinding" FROM pending_actions WHERE "intentKey"=$1', [intentKey])).rows[0]
              assert.equal(inserted.id, first.actionId)
              actionId = first.actionId
              // Admit execute with an active turn, then settle it before readback can consult the provider.
              beforeReadback = async () => {
                const finish = await handleEveProductRequest(new Request('https://app.example/mikka/api/internal/eve/tools', { method: 'POST', headers: { authorization: internalEveAuthorization(entryScope) }, body: JSON.stringify({ operation: 'finish', sessionId, turnId, outcome: 'failed' }) }))
                assert.equal(finish.status, 200)
                assert.deepEqual(await finish.json(), { status: 'accepted' })
              }
            }
            const output = { status: 'running', error: 'operationUncertain', actionId }
            const record: ApprovalRecord = { callDigest: digest(call), planDigest: digest(['allow', native]), decision: 'allow', status: branch === 'E1-executing' ? 'executing' : 'done', ...(branch === 'E2-done-unknown' || scenario !== 'no-receipt' ? { output } : {}) }
            const key = digest([entryOwner, sessionId, turnId, callId])
            await eveApprovalStore(appPool, entryOwner, entryBot).prepare(key, record)
            const request = new Request('https://app.example/mikka/api/internal/eve/tools', { method: 'POST', headers: { authorization: internalEveAuthorization(entryScope) }, body: JSON.stringify({ operation: 'execute', sessionId, turnId, executionId: execution.id, name: action, input, callId }) })
            const response = await handleEveProductRequest(request)
            assert.equal(response.status, 200)
            const body = await response.json() as { output?: Record<string, unknown> }
            assert.equal(body.output?.error, 'operationUncertain')
            if (branch === 'E2-done-unknown' || scenario === 'no-readback') assert.equal(body.output?.actionId, actionId)
            if (scenario === 'no-readback') {
              assert.deepEqual(providerCounts.get(action), { sends: 1, lookups: 1 }, 'readback performs one provider lookup and never resends the write')
              assert.equal((await appPool.query('SELECT status FROM operation_ledger WHERE "operationId"=$1', [actionId])).rows[0].status, 'executing')
              assert.equal((await appPool.query('SELECT status FROM pending_actions WHERE id=$1', [actionId])).rows[0].status, 'running')
            } else assert.deepEqual(providerCounts.get(action), { sends: 0, lookups: 0 }, `${scenario} reaches neither provider write nor lookup`)
          })
        }
      } finally {
        runtimeMock.restore()
        if (previousEnv === undefined) delete process.env.BETTER_AUTH_SECRET; else process.env.BETTER_AUTH_SECRET = previousEnv
        await appPool.query('DELETE FROM eve_tool_approvals WHERE owner_id=$1 AND bot_id=$2', [entryOwner, entryBot])
        await appPool.query('DELETE FROM pending_actions WHERE "userId"=$1', [entryOwner])
        await appPool.query('DELETE FROM operation_ledger WHERE "ownerId"=$1', [entryOwner])
        await appPool.query('DELETE FROM eve_sessions WHERE owner_id=$1', [entryOwner])
        await appPool.query('DELETE FROM agent_kit_heads WHERE owner_id=$1', [entryOwner])
        await appPool.query('DELETE FROM bots WHERE id=$1', [entryBot])
        await workspacePool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [entryWorkspace])
        await workspacePool.query('DELETE FROM mikka_workspaces WHERE id=$1', [entryWorkspace])
        await appPool.query('DELETE FROM "user" WHERE id=$1', [entryOwner])
      }
    })

    await t.test('E3 finish races a running-context read before provider lookup and preserves unknown state', async () => {
      const { mock } = await import('node:test')
      const { handleEveProductRequest } = await import('./product-gateway')
      const { internalEveAuthorization } = await import('./auth')
      const { registerSession } = await import('./scope')
      assertSharedE2eDatabases()
      const { pool: appPool } = await import('../db')
      const { workspacePool } = await import('../workspace-db')
      const { AgentKitStore } = await import('../agent-kit/store')
      await appPool.query(await readFile(new URL('../../drizzle/20261112030200_eve_settlements.sql', import.meta.url), 'utf8'))
      const entryOwner = `eve-e3-${randomUUID()}`, entryBot = randomUUID(), entryWorkspace = randomUUID()
      const entryScope = { ownerId: entryOwner, botId: entryBot, workspaceId: entryWorkspace, surface: 'web' as const }
      const action = 'append_notion_paragraph' as const
      const callId = `e3-${randomUUID()}`, sessionId = `e3-session-${randomUUID()}`, turnId = 'e3-turn'
      const input = { page_id: randomUUID(), text: 'E3 cancellation paragraph' }, context = { target: 'e3-page' }
      const definition = { ...DEFAULT_AGENT_DEFINITION, tools: [action] }
      const executionStore = new AgentKitStore(appPool)
      const callBase = { ...entryScope, sessionId, turnId, callId, name: action, input }
      let sends = 0, lookupAborts = 0, lateCompletions = 0, lookupStatus: string | undefined
      let executionId = ''
      let lookupStarted!: () => void
      const lookupReady = new Promise<void>(resolve => { lookupStarted = resolve })
      let finishReleased!: () => void
      const finishDone = new Promise<void>(resolve => { finishReleased = resolve })
      const contextRead = defer<void>()
      const receipt = { providerObjectId: 'e3-late-receipt', evidenceDigest: 'd'.repeat(64) }
      const provider: WriteProvider = {
        name: 'e3-fixture',
        prepare: async () => ({ accountId: 'e3-account', version: 'v1', context }),
        execute: async ({ beforeSend }) => { await beforeSend(); sends++; throw new Error('E3 response lost') },
        lookup: async ({ signal }) => {
          lookupStatus = (await appPool.query('SELECT status FROM agent_kit_executions WHERE id=$1', [executionId])).rows[0].status
          lookupStarted()
          return await new Promise<typeof receipt>((_resolve, reject) => {
            const timer = setTimeout(() => { lateCompletions++; _resolve(receipt) }, 700)
            const abort = () => { lookupAborts++; clearTimeout(timer); reject(new Error('E3 provider lookup aborted')) }
            if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true })
          })
        },
      }
      const guard = async (_tx: unknown, signal: AbortSignal) => ({ signal, check: async () => {}, close: async () => {} })
      const fakeRuntime = { operations: (_action: 'append_notion_paragraph' | 'send_slack_message' | 'cancel_calendar_event', operationContext: WriteRequestContext = {}) => {
        const service = createApprovedWrites(appPool, provider, action, { ...operationContext, guard: operationContext.guard ?? guard, readbackAuthority: async () => ({ guard }) })
        return { ...service, async readback(ownerId: string, actionId: string) {
          const status = (await appPool.query('SELECT status FROM agent_kit_executions WHERE id=$1', [executionId])).rows[0].status
          assert.equal(status, 'running', 'recovery first observes the live execution context')
          contextRead.resolve()
          await finishDone
          return service.readback(ownerId, actionId)
        } }
      } }
      const runtimeMock = mock.module(new URL('../operations/write-runtime.ts', import.meta.url).href, { namedExports: { personalWriteCallIntent, personalWriteRuntime: () => fakeRuntime,
        personalWriteFromRun: async (ownerId: string, botId: string, runId: string, call: { action: 'append_notion_paragraph'; input: Record<string, unknown>; toolCallId: string }, _scope?: unknown, nativeWriteReview?: import('../operations/native-write-review').NativeWriteReview, signal?: AbortSignal) =>
          fakeRuntime.operations(call.action, { modelRun: { ownerId, botId, workspaceId: entryScope.workspaceId, runId }, nativeWriteReview, signal }).writeFromRun(call.input, personalWriteCallIntent(runId, call.toolCallId)),
      } })
      const previousEnv = process.env.BETTER_AUTH_SECRET
      process.env.BETTER_AUTH_SECRET = 'e3-entry-host-secret-with-more-than-thirty-two-characters'
      try {
        await appPool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'E3 entry fixture',$2,true,now(),now())`, [entryOwner, `${entryOwner}@example.invalid`])
        await workspacePool.query(`INSERT INTO mikka_workspaces(id,"userId",name,kind) VALUES($1,$2,'E3 entry fixture','team')`, [entryWorkspace, entryOwner])
        await workspacePool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role) VALUES($1,$2,'Owner',$3,'admin')`, [entryWorkspace, entryOwner, `${entryOwner}@example.invalid`])
        await appPool.query('INSERT INTO bots(id,"ownerId","workspaceId",name) VALUES($1,$2,$3,\'E3 entry fixture\')', [entryBot, entryOwner, entryWorkspace])
        await appPool.query('INSERT INTO workspace_computer_policies("workspaceId",permission,external_write_permissions) VALUES($1,\'allow\',$2) ON CONFLICT("workspaceId") DO UPDATE SET external_write_permissions=EXCLUDED.external_write_permissions', [entryWorkspace, {}])
        const execution = await executionStore.beginExecution(entryScope, `${sessionId}:${turnId}:0`, 'E3 fixture', { harness: 'ai_sdk', model: 'mikka-planning' }, definition)
        executionId = execution.id
        await registerSession(entryScope, sessionId)
        const call: ApprovalCall = { ...callBase, executionId: execution.id }
        const intentKey = personalWriteCallIntent(execution.id, callId)
        const binding = writeBindingSchema.parse({ provider: provider.name, accountId: 'e3-account', version: 'v1', payloadDigest: snapshotDigest(input), contextDigest: snapshotDigest(context),
          run: { runId: execution.id, botId: entryBot, workspaceId: entryWorkspace, policyVersion: 'direct', decision: 'allow' } })
        const native = { ownerId: entryOwner, botId: entryBot, action, input, accountId: binding.accountId, version: binding.version, context, policy: binding }
        const first = await fakeRuntime.operations(action, { modelRun: { ownerId: entryOwner, botId: entryBot, workspaceId: entryWorkspace, runId: execution.id }, guard }).writeFromRun(input, intentKey) as { actionId: string; error: string }
        assert.equal(first.error, 'operationUncertain')
        assert.equal(sends, 1)
        await eveApprovalStore(appPool, entryOwner, entryBot).prepare(digest([entryOwner, sessionId, turnId, callId]), { callDigest: digest(call), planDigest: digest(['allow', native]), decision: 'allow', status: 'done', output: { status: 'running', error: 'operationUncertain', actionId: first.actionId } })

        const executeController = new AbortController()
        const executePromise = handleEveProductRequest(new Request('https://app.example/mikka/api/internal/eve/tools', { method: 'POST', signal: executeController.signal,
          headers: { authorization: internalEveAuthorization(entryScope) }, body: JSON.stringify({ operation: 'execute', sessionId, turnId, executionId: execution.id, name: action, input, callId }) }))
        await contextRead.promise
        const finish = await handleEveProductRequest(new Request('https://app.example/mikka/api/internal/eve/tools', { method: 'POST', headers: { authorization: internalEveAuthorization(entryScope) },
          body: JSON.stringify({ operation: 'finish', sessionId, turnId, outcome: 'failed' }) }))
        assert.equal(finish.status, 200)
        assert.deepEqual(await finish.json(), { status: 'accepted' })
        finishReleased()
        await lookupReady
        assert.equal(lookupStatus, 'failed', 'provider lookup begins only after real finishEveTurn settlement closes the execution')
        executeController.abort()
        const response = await executePromise
        assert.equal(response.status, 503)
        assert.deepEqual(await response.json(), { error: 'failed' })
        assert.equal(lookupAborts, 1)
        assert.equal(lateCompletions, 0)
        assert.equal(sends, 1)
        const ledger = (await appPool.query('SELECT status,receipt FROM operation_ledger WHERE "operationId"=$1', [first.actionId])).rows[0]
        assert.equal(ledger.status, 'executing')
        assert.equal(ledger.receipt, null)
        assert.equal((await appPool.query('SELECT status FROM pending_actions WHERE id=$1', [first.actionId])).rows[0].status, 'running')
        assert.equal((await appPool.query('SELECT status FROM agent_kit_executions WHERE id=$1', [execution.id])).rows[0].status, 'failed')
      } finally {
        runtimeMock.restore()
        if (previousEnv === undefined) delete process.env.BETTER_AUTH_SECRET; else process.env.BETTER_AUTH_SECRET = previousEnv
        await appPool.query('DELETE FROM eve_turn_settlements WHERE session_id=$1', [sessionId])
        await appPool.query('DELETE FROM eve_tool_approvals WHERE owner_id=$1 AND bot_id=$2', [entryOwner, entryBot])
        await appPool.query('DELETE FROM pending_actions WHERE "userId"=$1', [entryOwner])
        await appPool.query('DELETE FROM operation_ledger WHERE "ownerId"=$1', [entryOwner])
        await appPool.query('DELETE FROM eve_sessions WHERE owner_id=$1', [entryOwner])
        await appPool.query('DELETE FROM agent_kit_heads WHERE owner_id=$1', [entryOwner])
        await appPool.query('DELETE FROM bots WHERE id=$1', [entryBot])
        await workspacePool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [entryWorkspace])
        await workspacePool.query('DELETE FROM mikka_workspaces WHERE id=$1', [entryWorkspace])
        await appPool.query('DELETE FROM "user" WHERE id=$1', [entryOwner])
      }
    })
  } finally {await pool.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end()}
})
