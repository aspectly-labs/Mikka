import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
import { NativeCoordinatorError } from '../lib/coordinator/native-store'
import type { RunDetail } from '../lib/agent-runs'
import { workspaceRunView } from '../lib/run-visibility'
import { FactoryError } from '../lib/factory/contract'
import { actingContext } from '../lib/activity-actor'
import { makeSnapshot } from '../lib/agent-kit/definition'
import { DEFAULT_AGENT_DEFINITION } from '../lib/agent-kit/builtin'
import { WRITE_PLANNING_MODEL } from '../lib/operations/write-planning-model'
import { appWriteExamples } from './support/app-write-examples'

const WORKSPACE = '40100000-0000-4000-8000-000000000001'

let appAllowed = true
const policyChecks = mock.fn(async () => appAllowed)
let revoked = false
let uncertain = false
const checks = mock.fn(async () => { if (revoked) throw new NativeCoordinatorError(409,'coordinatorExpiredOrLeaseLost') })
const effect = mock.fn(async () => { if (uncertain) throw new Error('retryable transport failure'); return {ok:true} })
let runDetail: RunDetail | null = null
const readRunResult = mock.fn(async (userId: string, _runId: string) => {
  assert.equal(actingContext.getStore()?.userId, userId)
  assert.equal(actingContext.getStore()?.tokenWorkspaceId, WORKSPACE)
  return runDetail
})
const publicTaskView = { contractVersion: 2, task: { version: 2, id: 'task', revision: 99, stage: 'handoff', needsYou: { kind: 'pr_review', since: '2026-11-05T00:00:00Z' } },
  binding: { taskId: 'task', issueId: 'issue', attemptId: 'attempt', candidateId: 'candidate', revision: 99 }, attempts: [], candidates: [] }
const readPublicTask = mock.fn(async (..._args: unknown[]) => publicTaskView)
const scopedFactoryStore = { read: async () => assert.fail('scoped Coordinator must use the public reader'), listPublicForIssue: async () => [] }
const issueBody = 'a'.repeat(8000) + '只提交草稿，不要发布。'
const issueForUser = mock.fn(async () => ({ id: 'issue', title: 'Draft',
  content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: issueBody }] }] } }))
const visibleRuns = mock.fn(async () => [])
const factoryForBot = mock.fn((_botId: string | null) => scopedFactoryStore)
const hostQuestionReference = {
  questionId:'question',questionRevision:4,
  binding:{taskId:'task',issueId:'issue',attemptId:'original-attempt',revision:6,candidateId:null as string | null},
  originRunId:'original-run',originSessionId:'original-session',
}
const questionView = () => ({id:'question',kind:'context',question:'Which source?',reference:structuredClone(hostQuestionReference)})
const questions = {
  list: mock.fn(async (_user: string, _task: string) => [questionView()]),
  answer: mock.fn(async (_actor: unknown, _input: unknown) => questionView()),
  escalate: mock.fn(async (_user: string, _input: unknown) => questionView()),
}
const factoryRuntimeForBot = mock.fn((_bot: string | null) => ({ questions }))
const stub = (path: string, namedExports: Record<string,unknown>) => mock.module(new URL(path,import.meta.url).href,{namedExports})
stub('../lib/auth.ts', { auth: { api: { getSession: () => assert.fail('native tools use the host principal') } } })
stub('../lib/coordinator/native.ts',{nativeCoordinatorStore:{assertToolActive:checks}})
stub('../lib/coordinator/store.ts',{editMemory:effect})
stub('../lib/coordinator/issue-create.ts',{createIssueFromRequest:effect})
stub('../lib/coordinator/issue-team.ts', { coordinatorTaskWorkspace: async (ownerId: string, botId: string) => {
  assert.equal(ownerId, user); assert.equal(botId, COORDINATOR_BOT)
  return { id: WORKSPACE, kind: 'team' }
} })
stub('../lib/issue-visibility.ts',{issueVisibility:effect})
stub('../lib/factory/queue-local.ts',{queueTaskRun:effect})
stub('../lib/factory/queue-cloud.ts',{queueFactoryCloudRun:effect})
stub('../lib/agent-runs.ts',{addRunMessage:effect,queueRun:effect,readRun:readRunResult,requestRunStop:effect,visibleRuns})
stub('../lib/db/index.ts', { db: {}, pool: null })
stub('../lib/mcp/actions.ts',{listAgents:effect})
stub('../lib/search/index.ts',{webSearch:effect})
stub('../lib/device-link.ts',{DEVICE_ONLINE_WINDOW_MS:60_000})
stub('../lib/composio.ts',{runComposioAction:effect})
stub('../lib/app-policy/store.ts',{botMayUseApp:policyChecks})
stub('../workflows/coordinator/agent-kit-steps.ts', { beforeAgentTool: async () => {}, afterAgentTool: async () => {} })
stub('../lib/operations/write-runtime.ts',{personalWriteFromRun:effect})
stub('../lib/pending-action-store.ts',{writeAccountAction:effect,proposeRepositoryPush:effect})
stub('../lib/issue-access.ts',{issueForUser})
stub('../lib/thread-dispatch.ts',{latestTaskRun:async()=>null})
stub('../lib/telegram/client.ts',{postTelegramText:effect})
stub('../lib/attention/store.ts',{recordDecision:effect})
stub('../lib/factory/server.ts', { factoryForBot, factoryRequestSource: effect })
stub('../lib/factory/runtime.ts', { factoryRuntimeForBot })
stub('../lib/factory/public-task.ts', { readFactoryTaskView: readPublicTask })
const projectDecisionWrite = mock.fn(async (..._args: unknown[]) => ({ decisionId: 'recorded-decision', duplicate: false }))
let projectExecutionActive = true
let projectExecutionMissing = false
stub('../lib/agent-kit/service.ts', {
  agentKitDefaults: () => assert.fail('search must not allocate an execution'),
  agentKitEnabled: () => false,
  agentScopeWithBotMetadata: async () => assert.fail('search must not allocate an execution'),
  agentScope: async (ownerId: string, botId: string) => ({ ownerId, botId, workspaceId: 'host-workspace' }),
  agentKitStore: { readExecution: async () => projectExecutionMissing ? null : ({ status: projectExecutionActive ? 'running' : 'completed', snapshot: { effectiveTools: ['record_decision'], runtime: { harness: 'codex', model: 'host-model' } } }) },
})
stub('../lib/project-map/decisions.ts', { recordProjectDecision: projectDecisionWrite })
let steps: typeof import('../workflows/coordinator/steps')
before(async()=>{steps=await import('../workflows/coordinator/steps')})
const scope={holder:'holder',turnId:'turn',callId:'call'}
/** The person's Coordinator: an ordinary bot row. */
const COORDINATOR_BOT='40000000-0000-4000-8000-0000000c0de1'
const user='host-owned-user'

beforeEach(()=>{
  appAllowed=true;policyChecks.mock.resetCalls()
  projectExecutionActive=true;projectExecutionMissing=false;projectDecisionWrite.mock.resetCalls()
  revoked=false;uncertain=false;runDetail=null
  for (const fn of [checks,effect,issueForUser,visibleRuns,readRunResult,readPublicTask,factoryForBot,factoryRuntimeForBot,...Object.values(questions)]) fn.mock.resetCalls()
})

test('an unavailable interactive Eve search returns without calling the legacy search provider', async () => {
  const { coordinatorTools } = await import('../workflows/coordinator/tools')
  const context = { toolCallId: 'eve-search-call', messages: [], context: {} }
  const unavailable = coordinatorTools(user, COORDINATOR_BOT, undefined, { webSearchRuntime: null })
  assert.deepEqual(await unavailable.web_search!.execute!({ query: 'fixture' }, context), {
    ok: false, error: 'searchUnavailable', outcome: 'error',
  })
  assert.equal(effect.mock.callCount(), 0)
  const authorized = coordinatorTools(user, COORDINATOR_BOT, undefined, {
    webSearchRuntime: { harness: 'ai_sdk', model: null },
  })
  assert.deepEqual(await authorized.web_search!.execute!({ query: 'fixture' }, context), { ok: true })
  assert.equal(effect.mock.callCount(), 1)
})

test('the computer Bot tool requires an explicit Environment before execution', async () => {
  const { coordinatorTools } = await import('../workflows/coordinator/tools')
  const { z } = await import('zod')
  const schema = coordinatorTools(user, COORDINATOR_BOT, scope, { computerEnabled: true }).create_computer_bot!.inputSchema
  assert.ok(schema instanceof z.ZodType)
  const input = { workspaceId: WORKSPACE, name: 'Bot' }
  assert.equal(schema.safeParse(input).success, false)
  const selected = { ...input, environmentId: '40100000-0000-4000-8000-000000000002' }
  assert.deepEqual(schema.parse(selected), selected)
})

const factoryTools = [
  'dispatch_factory_task', 'recover_factory_check', 'list_factory_questions',
  'answer_factory_context', 'escalate_factory_question', 'list_factory_requests',
  'intake_factory_request', 'stop_factory_task', 'get_factory_task', 'resolve_factory_task',
]
for (const name of factoryTools) {
  test(`${name} checks the host lease before obtaining a Factory store`, async () => {
    const { coordinatorTools } = await import('../workflows/coordinator/tools')
    const tools = coordinatorTools(user, COORDINATOR_BOT, scope, {
      switches: { issueTools: true, factoryRouting: true, factoryLifecycle: true },
    })
    revoked = true
    const execute = tools[name].execute!
    await assert.rejects(async () => execute({ taskId: 'task' }, { toolCallId: 'sdk-call', messages: [], context: {} }), /coordinatorExpiredOrLeaseLost/)
    assert.deepEqual(checks.mock.calls.map(call => call.arguments), [[user, scope.holder, scope.turnId, scope.callId]])
    assert.equal(factoryForBot.mock.callCount(), 0)
    assert.equal(factoryRuntimeForBot.mock.callCount(), 0)
    assert.equal(effect.mock.callCount(), 0)
  })
}

const calls = {
  recordProjectDecision:()=>steps.recordProjectDecisionStep(user,COORDINATOR_BOT,'host-execution',{kind:'confirm',title:'Keep route',summary:'Use the existing route',reason:'Meets the constraints',idempotencyKey:'decision-1'},scope),
  remember:()=>steps.remember(user,{note:'preference'},scope,COORDINATOR_BOT),
  forget:()=>steps.forget(user,{text:'preference'},scope,COORDINATOR_BOT),
  composioAction:()=>steps.composioAction(user,'fetch_recent_gmail',{query:'is:unread'},scope),
  accountWrite:()=>steps.accountWrite(user,'send_email',{},scope),
  listIssues:()=>steps.listIssues(user,{},scope,COORDINATOR_BOT),
  getIssue:()=>steps.getIssue(user,{issueId:'issue'},scope,COORDINATOR_BOT),
  createIssue:()=>steps.createIssue(user,{title:'Task'},'tool-call',scope,COORDINATOR_BOT),
  updateIssue:()=>steps.updateIssue(user,{issueId:'issue',title:'Updated'},'tool-call',scope,COORDINATOR_BOT),
  listAgents:()=>steps.listAgents(user,scope),
  findRepository:()=>steps.findRepository(user,{name:'repo'},scope),
  githubTools:()=>steps.githubMcp(user,{},scope),
  githubCall:()=>steps.githubMcp(user,{name:'get_me',arguments:{}},scope),
  dispatchRun:()=>steps.dispatchRun(user,{issueId:'issue',repo:'owner/repo'},scope,COORDINATOR_BOT),
  listComputerWorkspaces:()=>steps.listComputerWorkspaces(user,scope),
  createComputerBot:()=>steps.createComputerBot(user,{workspaceId:'workspace',environmentId:'environment',name:'Bot'},'tool-call',scope),
  listComputerBots:()=>steps.listComputerBots(user,scope),
  wakeComputerBot:()=>steps.wakeComputerBot(user,{botId:'bot'},scope),
  listBotSubscriptions:()=>steps.listBotSubscriptions(user,{botId:'bot'},scope),

  dispatchComputerTask:()=>steps.dispatchComputerTask(user,{botId:'bot',issueId:'issue',harness:'codex',model:'model'},'tool-call',scope),
  listRuns:()=>steps.listRuns(user,{},scope,COORDINATOR_BOT),
  getRun:()=>steps.getRun(user,{runId:'run'},scope,COORDINATOR_BOT),
  sendToRun:()=>steps.sendToRun(user,{runId:'run',text:'message'},scope,COORDINATOR_BOT),
  stopRun:()=>steps.stopRun(user,{runId:'run'},scope,COORDINATOR_BOT),
  webSearchStep:()=>steps.webSearchStep(user,{query:'query'},scope),
  recordAttention:()=>steps.recordAttention(user,{matterId:'matter',decision:'notify'},scope),
}
for (const [name,call] of Object.entries(calls)) {
  test(`${name} checks current native authorization inside the business step`,async()=>{
    revoked=true
    await assert.rejects(call(),/coordinatorExpiredOrLeaseLost/)
    assert.deepEqual(checks.mock.calls.map(call=>call.arguments),[[user,scope.holder,scope.turnId,scope.callId]])
    assert.equal(effect.mock.callCount(),0)
    assert.equal(issueForUser.mock.callCount(),0)
    assert.equal(visibleRuns.mock.callCount(),0)
    assert.equal(readRunResult.mock.callCount(),0)
    assert.equal(readPublicTask.mock.callCount(),0)
  })
}

test('Factory reads use the public reader for the host-selected Bot', async () => {
  assert.deepEqual(await steps.readFactoryTask(user, 'task', scope, COORDINATOR_BOT), publicTaskView)
  assert.deepEqual(readPublicTask.mock.calls.map(call => call.arguments), [[null, scopedFactoryStore, user, 'task']])
  assert.deepEqual(factoryForBot.mock.calls.map(call => call.arguments), [[COORDINATOR_BOT]])
  assert.equal(checks.mock.callCount(), 1)
})

test('question tools carry the host actor, Bot and complete versioned reference', async () => {
  const reference = hostQuestionReference
  const answer = { reference, answerId: 'answer', facts: [{ kind: 'issue' as const, quote: 'fact' }] }
  const escalation = { reference, eventId: 'event', reason: 'question' }
  assert.deepEqual(await steps.listFactoryQuestionsScoped(user, 'task', scope, COORDINATOR_BOT), [questionView()])
  assert.deepEqual(await steps.answerFactoryContextScoped(user, answer, scope, COORDINATOR_BOT), questionView())
  assert.deepEqual(await steps.escalateFactoryQuestionScoped(user, escalation, scope, COORDINATOR_BOT), questionView())
  assert.deepEqual(questions.list.mock.calls[0].arguments, [user, 'task'])
  assert.deepEqual(questions.answer.mock.calls[0].arguments, [{ source: 'orchestrator', userId: user }, answer])
  assert.deepEqual(questions.escalate.mock.calls[0].arguments, [user, escalation])
  assert.deepEqual(factoryRuntimeForBot.mock.calls.map(call => call.arguments), Array(3).fill([COORDINATOR_BOT]))
  assert.equal(checks.mock.callCount(), 3)
})

test('a scoped Factory refusal does not retry a question under another Bot', async () => {
  questions.answer.mock.mockImplementationOnce(async () => { throw new FactoryError('factoryNotFound') })
  const answer = { reference: hostQuestionReference, answerId: 'answer', facts: [{ kind: 'issue' as const, quote: 'fact' }] }
  assert.deepEqual(await steps.answerFactoryContextScoped(user, answer, scope, COORDINATOR_BOT), { error: 'factoryNotFound' })
  assert.equal(questions.answer.mock.callCount(), 1)
  assert.equal(factoryRuntimeForBot.mock.callCount(), 1)
})

test('a retried business step rechecks authorization rather than reusing a prior successful guard',async()=>{
  uncertain=true
  await assert.rejects(steps.remember(user,{note:'preference'},scope,COORDINATOR_BOT),/retryable/)
  revoked=true
  await assert.rejects(steps.remember(user,{note:'preference'},scope,COORDINATOR_BOT),/coordinatorExpiredOrLeaseLost/)
  assert.equal(checks.mock.callCount(),2)
  assert.equal(effect.mock.callCount(),1)
})
test('unscoped AI SDK calls keep the existing business callbacks and account writes',async()=>{
  revoked=true
  await steps.remember(user,{note:'preference'},undefined,COORDINATOR_BOT)
  await steps.accountWrite(user,'send_email',{subject:'proposal'})
  assert.equal(checks.mock.callCount(),0)
  assert.equal(effect.mock.callCount(),2)
  assert.deepEqual(effect.mock.calls[1].arguments,[user,'send_email',{subject:'proposal'},undefined,null])
})

const stoppedRun: RunDetail['run'] = {
  id:'run',issueId:'issue',agentId:'agent',agentName:'Agent',harness:'codex',status:'stopped',kind:'implement',
  stopReason:'turn_ended',error:null,report:null,createdAt:new Date('2026-10-26T12:00:00Z'),startedAt:null,finishedAt:null,
}
const hostReport = {
  summary:'The model claims another source and model; use the recorded host fields.',
  sourceCommit:'a'.repeat(40),
  skillMount:{receiptId:'receipt',versionId:'version',sha256:'b'.repeat(64),sessionId:'session',mountedAt:'2026-10-26T12:00:00Z'},
  runtime:{harness:'codex',requestedModel:'requested-model',observedModel:null,policyDigest:'c'.repeat(64),sourceCommit:'a'.repeat(40)},
  verify:{status:'not_run',command:'node verify.mjs',exitCode:null},
  privateExtra:'do not expose the whole report',
}

test('getIssue preserves the final constraint in a long task description',async()=>{
  const result=await steps.getIssue(user,{issueId:'issue'},scope,COORDINATOR_BOT)
  assert.ok('body' in result)
  assert.equal(result.body,issueBody)
})

test('getRun exposes exact persisted host evidence for a stopped owned run',async()=>{
  const chunks=[{type:'text-delta',id:'text-1',delta:'a'.repeat(1000)+'\nBuild failed'},
    {type:'tool-output-available',toolCallId:'build',output:{exitCode:1}}]
  runDetail={run:{...stoppedRun,report:hostReport},chunks,messages:[]}
  const result=await steps.getRun(user,{runId:'run'},scope,COORDINATOR_BOT)
  assert.ok('id' in result)
  assert.deepEqual({sourceCommit:result.sourceCommit,skillMount:result.skillMount,runtime:result.runtime,verify:result.verify},
    {sourceCommit:hostReport.sourceCommit,skillMount:hostReport.skillMount,runtime:hostReport.runtime,verify:hostReport.verify})
  assert.equal(result.status,'stopped')
  assert.equal(result.summary,hostReport.summary)
  assert.deepEqual(result.recentEvents,chunks)
  assert.equal('privateExtra' in result,false)
  assert.deepEqual(readRunResult.mock.calls.map(call=>call.arguments),[[user,'run','latest-events']])
})

test('getRun leaves missing host evidence null instead of inferring it from a summary',async()=>{
  for (const report of [null,{summary:JSON.stringify(hostReport)}]) {
    runDetail={run:{...stoppedRun,report},chunks:[],messages:[]}
    const result=await steps.getRun(user,{runId:'run'},undefined,COORDINATOR_BOT)
    assert.ok('id' in result)
    assert.deepEqual([result.sourceCommit,result.skillMount,result.runtime,result.verify],[null,null,null,null])
  }
})

test('getRun preserves the restricted teammate projection with no host evidence',async()=>{
  runDetail={run:workspaceRunView({...stoppedRun,report:hostReport}),chunks:[],messages:[]}
  const result=await steps.getRun(user,{runId:'run'},undefined,COORDINATOR_BOT)
  assert.ok('id' in result)
  assert.deepEqual([result.summary,result.sourceCommit,result.skillMount,result.runtime,result.verify],[null,null,null,null,null])
  assert.deepEqual(result.recentEvents,[])
  assert.equal(JSON.stringify(result).includes('requested-model'),false)
})


test('workspace app denies block reads, account writes and personal writes before provider effects', async () => {
  const { coordinatorTools } = await import('../workflows/coordinator/tools')
  const cases = { search_gmail: { app: 'gmail', input: { query: 'is:unread' } }, ...appWriteExamples }
  const snapshot = makeSnapshot('revision', 1, { ...DEFAULT_AGENT_DEFINITION, tools: Object.keys(cases) },
    'host', { harness: 'ai_sdk', model: WRITE_PLANNING_MODEL })
  const tools = coordinatorTools(user, 'owned-bot', scope, { execution: { id: 'execution', status: 'running', snapshot }, writeEnabled: true })
  for (const [name, { app, input }] of Object.entries(cases)) {
    for (const allowed of [false, true]) {
      appAllowed = allowed
      for (const fn of [effect, checks, policyChecks]) fn.mock.resetCalls()
      const result = await tools[name].execute!(input, { toolCallId: name, messages: [], context: {} })
      assert.deepEqual(result, allowed ? { ok: true } : { error: 'integrationBlockedByWorkspace' }, name)
      assert.deepEqual(policyChecks.mock.calls.map(call => call.arguments), [['owned-bot', app, user]], name)
      assert.equal(checks.mock.callCount(), 1, name)
      assert.equal(effect.mock.callCount(), allowed ? 1 : 0, name)
    }
  }
})

// The Coordinator's own exemption is botMayUseApp's (tests/coordinator-bot.db.test.ts); here, work with no bot.
test('work with no bot of its own stays outside workspace app policy and revoked native calls never check policy', async () => {
  appAllowed=false
  await steps.composioAction(user,'fetch_recent_gmail',{query:'is:unread'},scope,undefined,undefined)
  assert.equal(effect.mock.callCount(),1)
  assert.equal(policyChecks.mock.callCount(),0)
  revoked=true
  await assert.rejects(steps.composioAction(user,'fetch_recent_gmail',{},scope,undefined,'owned-bot'),/coordinatorExpiredOrLeaseLost/)
  assert.equal(policyChecks.mock.callCount(),0)
  assert.equal(effect.mock.callCount(),1)
})


test('project decisions derive Bot, workspace and model from the host and refuse a closed execution', async () => {
  const input = { kind: 'confirm' as const, title: 'Keep route', summary: 'Use the existing route', reason: 'Meets the constraints', idempotencyKey: 'decision-1' }
  await steps.recordProjectDecisionStep(user, COORDINATOR_BOT, 'host-execution', input, scope)
  assert.deepEqual(projectDecisionWrite.mock.calls[0].arguments, [
    { kind: 'bot', userId: user, workspaceId: 'host-workspace', botId: COORDINATOR_BOT, sessionId: 'host-execution', modelId: 'host-model', harness: 'codex' }, input,
  ])
  assert.equal(checks.mock.callCount(), 2, 'native scope is checked again immediately before the write')
  projectExecutionActive = false
  assert.deepEqual(await steps.recordProjectDecisionStep(user, COORDINATOR_BOT, 'host-execution', input, scope), { error: 'agentExecutionClosed' })
  projectExecutionActive = true
  projectExecutionMissing = true
  assert.deepEqual(await steps.recordProjectDecisionStep(user, COORDINATOR_BOT, 'missing-execution', input, scope), { error: 'agentExecutionClosed' })
  assert.equal(projectDecisionWrite.mock.callCount(), 1)
})
