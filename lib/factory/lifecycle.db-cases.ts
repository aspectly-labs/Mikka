import { resourceBoundFactoryDispatch, seedFactoryDevice } from '../../tests/helpers/factory-resource-boundary';
import { startFactoryRun } from '../../tests/helpers/start-factory-run';
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace';
import { withFixtureAppDatabase } from '../../tests/helpers/workspace-database';
import { builtinGateway } from '../builtin-gateway/runtime';
import { coordinatorWakeTransport } from '../coordinator/wake-after-commit';
import { queueFactoryRun } from '../agent-runs';
import { bindFactoryQuestionsWorkspace, factoryTaskWorkspaceBoundary } from './background-workspace';
import { queueLocalQuestionContinuation } from './questions/queue-local-continuation';
import type { RunQuestion } from '@mikka/protocol/run';
import { and, eq } from 'drizzle-orm';
import { agentRuns, runMessages } from '../db/schema';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sendOwnedRunMessage } from '../run-control';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { handleFactoryQuestion } from './questions/http';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { Pool } from 'pg';
import { FactoryError, type FactoryRoute } from './contract';
import { createFactoryStore, type FactoryAuthorize } from './store';
import { createFactoryDispatch, defaultFactoryDispatchAdapters, factoryBinding, type FactoryQueue } from './dispatch';
import { createFactoryQuestions } from './questions/store';
import { createFactoryClaim } from './claim';
import { factoryCheckAssignment } from './checks';
import { claimLocalRun } from '../computer/claim';
import { createFactoryReconciler } from './reconcile';
import { LOOPBACK_IPV4, loopbackUrl } from '@/lib/env/hosts';

export async function lifecycleCases(t: TestContext, pool: Pool, authorize: FactoryAuthorize, fixture: () => Promise<FactoryRoute>) {
  const previousWake = coordinatorWakeTransport.wake;
  coordinatorWakeTransport.wake = async () => undefined;
  try {
    await withFixtureAppDatabase(pool, async () => {
      const context = await createLifecycleFixture(pool, authorize, fixture);
      await dispatchAndClaimCases(t, context);
      await humanAnswerCases(t, context);
      await answerDeliveryCases(t, context);
      await reconciliationCases(t, context);
    });
  } finally {
    coordinatorWakeTransport.wake = previousWake;
    await builtinGateway()?.stop();
  }
}

type LifecycleFixture = Awaited<ReturnType<typeof createLifecycleFixture>>;

async function createLifecycleFixture(pool: Pool, authorize: FactoryAuthorize, fixture: () => Promise<FactoryRoute>) {
  const denies=(fn:()=>Promise<unknown>,code:string)=>assert.rejects(fn,e=>e instanceof FactoryError&&e.code===code);
  const workspaceId = await seedFixtureWorkspace(pool, 'owner');
  const { deviceId, agentId, repoId } = await seedFactoryDevice(pool, 'owner', workspaceId, { configureWorkers: true });
  const store = createFactoryStore(pool, authorize, null, {});
  const queue: FactoryQueue = async (...args) => await queueLocalQuestionContinuation(...args) ?? queueFactoryRun(...args);
  const queueDispatch = createFactoryDispatch(pool, store, queue);
  const dispatch = resourceBoundFactoryDispatch(pool, queueDispatch);
  const questions = bindFactoryQuestionsWorkspace(pool, createFactoryQuestions(pool, store, queueDispatch), null);
  const workspace = factoryTaskWorkspaceBoundary(pool, null);
  const reconcile = createFactoryReconciler(pool, store, questions, {}, null, undefined, workspace);
  const claim = createFactoryClaim(store, (tx, task, runId) => factoryCheckAssignment(tx, task.userId, runId));

  // Only the structured business question is a synthetic worker hand-in. A
  // native input request keeps its live session and never enters this store.
  const stopWithQuestion = async (runId: string, kind: RunQuestion['kind'], question: string) => {
    await startFactoryRun(pool, 'owner', deviceId, runId);
    const questionId = randomUUID();
    const [stopped] = await drizzle(pool).update(agentRuns).set({
      status: 'stopped', stopReason: 'asked_human', finishedAt: new Date(),
      report: { question: { questionId, kind, question, options: [] } },
    }).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, 'owner'), eq(agentRuns.status, 'running')))
      .returning({ sessionId: agentRuns.sessionId });
    assert.ok(stopped?.sessionId);
    return { questionId, sessionId: stopped.sessionId };
  };
  const ask = async (kind: RunQuestion['kind'], text: string, beforeStop?: (runId: string) => Promise<void>) => {
    const r = await store.route('owner', await fixture());
    const d = await dispatch('owner', { binding: factoryBinding(r.task), agentId, deviceRepoId: repoId });
    if (beforeStop) await beforeStop(d.runId);
    const { sessionId } = await stopWithQuestion(d.runId, kind, text);
    return { r, d, sessionId, q: await questions.record('owner', d.runId) };
  };
  return { pool, fixture, workspaceId, deviceId, agentId, repoId, store, queue, dispatch, questions, reconcile, claim, stopWithQuestion, ask, denies };
}

async function dispatchAndClaimCases(t: TestContext, context: LifecycleFixture) {
  const { pool, fixture, workspaceId, deviceId, agentId, repoId, store, queue, dispatch, questions, claim, stopWithQuestion, denies } = context;
  const input=await fixture();
  let state=await store.route('owner',input);
  const request={binding:factoryBinding(state.task),agentId,deviceRepoId:repoId};
  let dispatched!:Awaited<ReturnType<typeof dispatch>>;
  await t.test('transactional dispatch rollback, ten-way replay and complete payload fence',async()=>{
    const failingDispatch = resourceBoundFactoryDispatch(pool, createFactoryDispatch(pool, store, queue, {
      ...defaultFactoryDispatchAdapters,
      configure: { execute: async () => { throw new Error('configuration failed'); } },
    }));
    await assert.rejects(failingDispatch('owner',request),/configuration failed/);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1',[input.issueId])).rows[0].n,0);
    const results=await Promise.all(Array.from({length:10},()=>dispatch('owner',request)));
    assert.equal(new Set(results.map(r=>r.runId)).size,1);
    assert.equal(results.filter(r=>!r.replayed).length,1);
    dispatched=results[0];
    await denies(()=>dispatch('owner',{...request,note:'different'}),'factoryReplayMismatch');
    await denies(()=>dispatch('other',request),'factoryNotFound');
    assert.equal(dispatched.binding.revision,request.binding.revision+1);
  });
  await t.test('actual local claim and token callback commit atomically; cancellation revokes before further claim',async()=>{
    const r=await store.route('owner',await fixture());
    const d=await dispatch('owner',{binding:factoryBinding(r.task),agentId,deviceRepoId:repoId});
    const [queued] = await drizzle(pool).select({ definition: agentRuns.agentDefinition }).from(agentRuns)
      .where(and(eq(agentRuns.id, d.runId), eq(agentRuns.userId, 'owner'), eq(agentRuns.workspaceId, workspaceId)));
    const bindingId = queued.definition?.subscription?.bindingId;
    assert.ok(bindingId);
    const lease=new Date(Date.now()+60000),tokenId=randomUUID();
    const before=async(tx:import('pg').PoolClient)=>{
      try{await claim(tx,'owner',deviceId,d.runId);return true;}
      catch(error){if(error instanceof FactoryError)return false;throw error;}
    };
    const token=async(tx:import('pg').PoolClient)=>{await tx.query('INSERT INTO run_tokens(id,"runId","userId","tokenHash","expiresAt") VALUES ($1,$2,$3,$4,$5)',[tokenId,d.runId,'owner',randomUUID(),lease]);};
    await assert.rejects(claimLocalRun(pool,d.runId,deviceId,lease,bindingId,before,async tx=>{await token(tx);throw new Error('token callback interrupted');}),/interrupted/);
    assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1',[d.runId])).rows[0].status,'queued');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM run_tokens WHERE id=$1',[tokenId])).rows[0].n,0);
    assert.equal(await claimLocalRun(pool,d.runId,deviceId,lease,bindingId,before,token),'claimed');
    await store.apply('owner',d.binding,randomUUID(),{action:'cancel',reason:'Cancel before worker proceeds'});
    assert.ok((await pool.query('SELECT "revokedAt" FROM run_tokens WHERE id=$1',[tokenId])).rows[0].revokedAt);
    let issuedAgain=false;
    assert.equal(await claimLocalRun(pool,d.runId,deviceId,lease,bindingId,before,async()=>{issuedAgain=true;}),'unavailable');
    assert.equal(issuedAgain,false);
  });
  await t.test('question context facts, persisted waiting, continuation CAS and session fence',async()=>{
    const { sessionId } = await stopWithQuestion(dispatched.runId, 'context', 'Which request?');
    const q = await questions.record('owner', dispatched.runId);
    state=await store.read('owner',state.task.id);
    assert.equal(state.task.status,'waiting');
    assert.equal(q.waitingBinding.revision,q.originRevision+1);
    const answer={reference:q.reference,answerId:randomUUID(),facts:[{kind:'request' as const,sourceEventId:input.sourceEventId,quote:'Actual synthetic personal request'}]};
    await denies(()=>questions.answer({source:'orchestrator',userId:'owner'},{...answer,facts:[{...answer.facts[0],quote:'invented'}]}),'factoryQuestionFactMismatch');
    const result=await questions.answer({source:'orchestrator',userId:'owner'},answer);
    assert.equal(result.task.revision,q.waitingBinding.revision+2);
    assert.deepEqual(await drizzle(pool).select({ text: runMessages.text, origin: runMessages.origin }).from(runMessages)
      .where(and(eq(runMessages.id, answer.answerId), eq(runMessages.userId, 'owner'))), [{ text: answer.facts[0].quote, origin: 'peer' }]);
    assert.equal((await questions.answer({source:'orchestrator',userId:'owner'},answer)).continuationRunId,result.continuationRunId);
    await denies(()=>questions.answer({source:'orchestrator',userId:'owner'},{...answer,answerId:randomUUID()}),'factoryQuestionAnswerConflict');
    const tx=await pool.connect();
    try {
      await tx.query('BEGIN');
      const assignment=await claim(tx,'owner',deviceId,result.continuationRunId);
      assert.equal(assignment.resumeSessionId,sessionId);
      assert.equal(assignment.requireSessionResume,true);
      assert.equal(assignment.preserveQuestionWorktree,true);
      await tx.query('ROLLBACK');
    } finally {tx.release();}
    // A Worker that started a fresh session instead of resuming must be fenced.
    const restarted = await stopWithQuestion(result.continuationRunId, 'decision', 'Which scope?');
    assert.notEqual(restarted.sessionId, sessionId);
    await questions.settle('owner',result.continuationRunId);
    assert.equal((await store.read('owner',state.task.id)).task.status,'blocked');
  });
}

async function humanAnswerCases(t: TestContext, context: LifecycleFixture) {
  const { pool, store, questions, ask, denies } = context;
  await t.test('a decision requires a human answer and cancellation blocks a later reply',async()=>{
    const { r, q } = await ask('decision', 'Which release should this go into?');
    assert.equal(q.kind,'decision');
    await denies(()=>questions.answer({source:'orchestrator',userId:'owner'},{reference:q.reference,answerId:randomUUID(),facts:[{kind:'issue',quote:'Fixture'}]}),'factoryQuestionHumanRequired');
    const current=await store.read('owner',r.task.id);
    await store.apply('owner',factoryBinding(current.task),randomUUID(),{action:'cancel',reason:'Cancelled'});
    await denies(()=>questions.answer({source:'human',userId:'owner',sessionId:'not-a-session'},{reference:q.reference,answerId:randomUUID(),text:'yes'}),'factoryStopped');
    assert.equal((await questions.read('owner',q.id)).status,'cancelled');
  });
  await t.test('real loopback HTTP: authenticated human only, origin, strict body, duplicate and cancelled answer fences',async()=>{
    const { r, q } = await ask('decision', 'Which scope should this change cover?');
    const sessionId = randomUUID();
    await pool.query(`INSERT INTO "session"(id,"userId",token,"expiresAt","createdAt","updatedAt") VALUES ($1,'owner',$2,now()+interval '1 hour',now(),now())`,[sessionId,randomUUID()]);
    let origin='';
    const server=createServer(async(req,res)=>{
      try {
        const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
        const cookie=req.headers.cookie;
        const result=await handleFactoryQuestion(questions,{
          actor:cookie==='fixture=owner'?{userId:'owner',sessionId}:cookie==='fixture=other'?{userId:'other',sessionId}:null,
          authorization:req.headers.authorization??null,method:req.method??'GET',questionId:q.id,
          origin:req.headers.origin??null,url:origin+req.url,
          body:chunks.length?JSON.parse(Buffer.concat(chunks).toString()):undefined,
        });
        res.writeHead(result.status,{'content-type':'application/json'});res.end(JSON.stringify(result.body));
      }catch{res.writeHead(500);res.end();}
    });
    server.listen(0,LOOPBACK_IPV4);await once(server,'listening');
    origin=new URL(loopbackUrl((server.address() as import('node:net').AddressInfo).port)).origin;
    const answer={reference:q.reference,answerId:randomUUID(),text:'Continue within the already authorized scope'};
    const send=(body:unknown,headers:Record<string,string>={})=>fetch(origin+'/'+q.id,{method:'POST',headers:{'content-type':'application/json',cookie:'fixture=owner',origin,...headers},body:JSON.stringify(body)});
    try {
      assert.equal((await fetch(origin+'/'+q.id)).status,401);
      assert.equal((await fetch(origin+'/'+q.id,{headers:{cookie:'fixture=other'}})).status,404);
      assert.equal((await send(answer,{authorization:'Bearer synthetic-test'})).status,401);
      assert.equal((await send(answer,{origin:'https://foreign.invalid'})).status,403);
      assert.equal((await send({...answer,source:'human'})).status,422);
      const responses=await Promise.all(Array.from({length:10},()=>send(answer)));
      for (const response of responses) assert.equal(response.status,200);
      const results=await Promise.all(responses.map(response=>response.json() as Promise<{continuationRunId:string}>));
      assert.equal(new Set(results.map(result=>result.continuationRunId)).size,1);
      const result=results[0];
      assert.equal((await pool.query('SELECT text FROM run_messages WHERE id=$1',[answer.answerId])).rows[0].text,answer.text);
      const replay=await send(answer);assert.equal(replay.status,200);
      assert.equal((await replay.json() as {continuationRunId:string}).continuationRunId,result.continuationRunId);
      const current=await store.read('owner',r.task.id);
      await store.apply('owner',factoryBinding(current.task),randomUUID(),{action:'cancel',reason:'Stop continuation'});
      assert.equal((await send(answer)).status,409);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1',[r.task.issueId])).rows[0].n,2);
    }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
  });
}

async function answerDeliveryCases(t: TestContext, context: LifecycleFixture) {
  const { pool, fixture, deviceId, agentId, repoId, store, dispatch, questions, claim, ask, denies } = context;
  await t.test('BE-8(C) answer delivery: run_messages lands in the origin run once, continuation carries the resume contract, failure leaves nothing',async()=>{
    const messages=async(id:string)=>(await pool.query('SELECT "runId","userId","deliveredAt",text FROM run_messages WHERE id=$1',[id])).rows;
    const runs=async(issueId:string)=>(await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1',[issueId])).rows[0].n;
    // Failure path first: continuation unavailable rolls back the whole answer.
    const bad=await ask('context', 'Which branch?');
    await pool.query('UPDATE agent_runs SET "agentDefinition"=NULL WHERE id=$1',[bad.d.runId]);
    const badAnswer={reference:bad.q.reference,answerId:randomUUID(),facts:[{kind:'issue' as const,quote:'Fixture'}]};
    await denies(()=>questions.answer({source:'orchestrator',userId:'owner'},badAnswer),'factoryQuestionContinuationUnavailable');
    assert.deepEqual(await messages(badAnswer.answerId),[],'no run_messages row on a refused continuation');
    assert.equal(await runs(bad.r.task.issueId),1,'no continuation run left behind');
    const badQ=(await pool.query('SELECT status,"continuationRunId" FROM factory_questions WHERE id=$1',[bad.q.id])).rows[0];
    assert.equal(badQ.continuationRunId,null);
    assert.ok(['open','waiting_user'].includes(badQ.status));
    // Success path: ten concurrent identical answers deliver exactly once.
    const {r,d,q,sessionId}=await ask('context', 'Which branch?');
    const answer={reference:q.reference,answerId:randomUUID(),facts:[{kind:'issue' as const,quote:'Fixture'}]};
    const results=await Promise.all(Array.from({length:10},()=>questions.answer({source:'orchestrator',userId:'owner'},answer)));
    assert.equal(new Set(results.map(x=>x.continuationRunId)).size,1);
    const continuationRunId=results[0].continuationRunId;
    const delivered=await messages(answer.answerId);
    assert.equal(delivered.length,1);
    assert.equal(delivered[0].runId,d.runId,'answer is retained in the addressed (origin) run');
    assert.notEqual(delivered[0].runId,continuationRunId);
    assert.equal(delivered[0].userId,'owner');
    assert.ok(delivered[0].deliveredAt,'already delivered: the continuation carries it, no inbox wait');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM run_messages WHERE "runId"=$1',[d.runId])).rows[0].n,1);
    assert.equal(await runs(r.task.issueId),2);
    const cont=(await pool.query('SELECT status,"deviceId","agentId","deviceRepoId","questionContinuation" AS c FROM agent_runs WHERE id=$1',[continuationRunId])).rows[0];
    assert.equal(cont.status,'queued');
    assert.deepEqual([cont.deviceId,cont.agentId,cont.deviceRepoId],[deviceId,agentId,repoId]);
    assert.equal(cont.c.questionId,q.id);
    assert.equal(cont.c.originRunId,d.runId);
    assert.equal(cont.c.originSessionId,sessionId);
    assert.equal(cont.c.requireSessionResume,true);
    assert.equal(typeof cont.c.followUp,'string');
    const stored=(await pool.query('SELECT status,"continuationRunId" FROM factory_questions WHERE id=$1',[q.id])).rows[0];
    assert.deepEqual(stored,{status:'resuming',continuationRunId});
    const ordinaryId = randomUUID();
    const conflicting = await ask('context', 'Which branch?', runId =>
      sendOwnedRunMessage(drizzle(pool), 'owner', { runId, messageId: ordinaryId, text: 'Existing ordinary message' }));
    const questionState = async () => (await pool.query(
      'SELECT status,revision,"answerId","continuationRunId" FROM factory_questions WHERE id=$1', [conflicting.q.id],
    )).rows[0];
    const beforeConflict = await questionState();
    const beforeTask = await store.read('owner', conflicting.r.task.id);
    const submitConflict = (answerId: string) => questions.answer({ source: 'orchestrator', userId: 'owner' }, {
      ...answer, answerId, reference: conflicting.q.reference,
    });
    await denies(() => submitConflict(answer.answerId), 'factoryQuestionIdentityConflict');
    const existing = await messages(ordinaryId);
    await denies(() => submitConflict(ordinaryId), 'factoryQuestionIdentityConflict');
    assert.deepEqual(await messages(ordinaryId), existing);
    assert.deepEqual(await messages(answer.answerId), delivered);
    assert.deepEqual(await questionState(), beforeConflict);
    assert.deepEqual(await store.read('owner', conflicting.r.task.id), beforeTask);
    assert.equal(await runs(conflicting.r.task.issueId), 1, 'a colliding answer cannot create a continuation');
    assert.deepEqual(await questions.answer({ source: 'orchestrator', userId: 'owner' }, answer), { ...results[0], replayed: true });
    // The claim hands the worker the original session to resume.
    const tx=await pool.connect();
    try {
      await tx.query('BEGIN');
      const assignment=await claim(tx,'owner',deviceId,continuationRunId);
      assert.equal(assignment.resumeSessionId,sessionId);
      assert.equal(assignment.requireSessionResume,true);
      await tx.query('ROLLBACK');
    } finally {tx.release();}
  });
  await t.test('expired questions refuse new answers while another task progresses independently',async()=>{
    const { r, q } = await ask('context', 'Need source?');
    assert.ok(q.expiresAt);
    const other=await store.route('owner',await fixture());
    const progressing=await dispatch('owner',{binding:factoryBinding(other.task),agentId,deviceRepoId:repoId});
    assert.equal(progressing.task.status,'running');
    assert.equal((await store.read('owner',r.task.id)).task.status,'waiting');
    await pool.query(`UPDATE factory_questions SET "expiresAt"=now()-interval '1 second' WHERE id=$1`,[q.id]);
    await denies(()=>questions.answer({source:'orchestrator',userId:'owner'},{reference:q.reference,answerId:randomUUID(),facts:[{kind:'issue',quote:'Fixture'}]}),'factoryQuestionExpired');
    assert.equal((await questions.read('owner',q.id)).status,'expired');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1',[r.task.issueId])).rows[0].n,1);
  });
}

async function reconciliationCases(t: TestContext, context: LifecycleFixture) {
  const { pool, fixture, deviceId, agentId, repoId, store, dispatch, questions, reconcile, claim, stopWithQuestion, denies } = context;
  await t.test('unadopted retry and revoked issue access cannot claim',async()=>{
    const r=await store.route('owner',await fixture());
    const d=await dispatch('owner',{binding:factoryBinding(r.task),agentId,deviceRepoId:repoId});
    const child=randomUUID();
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","deviceId",status,"retryOf") VALUES ($1,'owner',$2,$3,$4,'queued',$5)`,[child,r.task.issueId,agentId,deviceId,d.runId]);
    const tx=await pool.connect();
    try {await tx.query('BEGIN');await denies(()=>claim(tx,'owner',deviceId,child),'factoryClaimStale');await tx.query('ROLLBACK');}finally{tx.release();}
    await pool.query('UPDATE issues SET "userId"=$2 WHERE id=$1',[r.task.issueId,'other']);
    await denies(()=>dispatch('owner',{binding:factoryBinding(r.task),agentId,deviceRepoId:repoId}),'factoryNotFound');
  });
  await t.test('retired tasks cannot be read, replayed, dispatched or changed',async()=>{
    const input=await fixture(),r=await store.route('owner',input),binding=factoryBinding(r.task);
    await pool.query("UPDATE factory_tasks SET stage='monitor' WHERE id=$1",[r.task.id]);
    await pool.query("UPDATE factory_attempts SET stage='monitor' WHERE id=$1",[r.task.attemptId]);
    await denies(()=>store.read('owner',r.task.id),'factoryNotFound');
    await denies(()=>store.route('owner',input),'factoryNotFound');
    await denies(()=>dispatch('owner',{binding,agentId,deviceRepoId:repoId}),'factoryNotFound');
    await denies(()=>store.apply('owner',binding,randomUUID(),{action:'bind_run',runId:randomUUID()}),'factoryNotFound');
    await denies(()=>store.apply('owner',binding,randomUUID(),{action:'retry',reason:'Retry'}),'factoryNotFound');
    assert.deepEqual((await pool.query('SELECT "runId" FROM factory_attempts WHERE "taskId"=$1',[r.task.id])).rows,[{runId:null}]);
  });
  await t.test('a retired running task cannot claim or reconcile and does not stall another question',async()=>{
    const r=await store.route('owner',await fixture());
    const d=await dispatch('owner',{binding:factoryBinding(r.task),agentId,deviceRepoId:repoId});
    await pool.query("UPDATE factory_tasks SET stage='monitor' WHERE id=$1",[r.task.id]);
    await pool.query("UPDATE factory_attempts SET stage='monitor' WHERE id=$1",[r.task.attemptId]);
    await denies(()=>dispatch('owner',{binding:factoryBinding(r.task),agentId,deviceRepoId:repoId}),'factoryNotFound');
    const tx=await pool.connect();
    try {
      await tx.query('BEGIN');
      await denies(()=>store.lockForDispatch('owner',factoryBinding(r.task),r.task.attemptId,tx),'factoryNotFound');
      await denies(()=>claim(tx,'owner',deviceId,d.runId),'factoryNotFound');
    } finally {await tx.query('ROLLBACK');tx.release();}
    await denies(()=>store.apply('owner',d.binding,randomUUID(),{action:'adopt_retry',runId:randomUUID(),reason:'Retired check'}),'factoryNotFound');
    await pool.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"sessionId"='missing-consumer' WHERE id=$1`,[d.runId]);
    const other=await store.route('owner',await fixture());
    const queued=await dispatch('owner',{binding:factoryBinding(other.task),agentId,deviceRepoId:repoId});
    await stopWithQuestion(queued.runId, 'decision', 'Need input');
    await reconcile('owner');
    assert.equal((await pool.query('SELECT status FROM factory_tasks WHERE id=$1',[r.task.id])).rows[0].status,'running');
    assert.equal((await store.read('owner',other.task.id)).task.status,'waiting');
  });
  await t.test('asked_human completion reconciles into waiting rather than cancelled',async()=>{
    const r=await store.route('owner',await fixture());
    const d=await dispatch('owner',{binding:factoryBinding(r.task),agentId,deviceRepoId:repoId});
    const { questionId } = await stopWithQuestion(d.runId, 'decision', 'Need input');
    await reconcile('owner');
    assert.equal((await store.read('owner',r.task.id)).task.status,'waiting');
    assert.equal((await questions.record('owner', d.runId)).id, questionId);
  });
  await t.test('stops without a structured question block without opening a question', async () => {
    for (const stopReason of ['asked_human', 'blocked'] as const) {
      const r = await store.route('owner', await fixture());
      const d = await dispatch('owner', { binding: factoryBinding(r.task), agentId, deviceRepoId: repoId });
      await startFactoryRun(pool, 'owner', deviceId, d.runId);
      await drizzle(pool).update(agentRuns).set({
        status: 'stopped', stopReason, finishedAt: new Date(),
        report: { openQuestions: ['Need input'], blockedOn: 'External dependency' },
      }).where(eq(agentRuns.id, d.runId));
      await denies(() => questions.record('owner', d.runId), 'factoryInvalid');
      await reconcile.run('owner', d.runId);
      const { task } = await store.read('owner', r.task.id);
      assert.equal(task.status, 'blocked');
      assert.match(task.reason, /factoryInvalid/);
      assert.equal((await pool.query('SELECT id FROM factory_questions WHERE "originRunId"=$1', [d.runId])).rowCount, 0);
    }
  });
}
