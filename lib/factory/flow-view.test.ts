import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { handleFactoryFlow } from './flow-http';
import { acceptanceMarkdown } from './acceptance-report';
import { factoryWorkStatus, publicFactoryStage, publicFactoryState, publicReviewSummary } from './public-flow';
import { AgentProfileError } from './agent-profile-definition';
import { publicFactoryReceipt } from './public-receipt';

test('browser flow approval rejects delegated credentials, cross-origin writes and forged actions before touching SQL', async () => {
  const noDatabase = new Proxy({}, { get() { assert.fail('must not touch the database'); } }) as never;
  const taskId: string = randomUUID(), req = { actor: { userId:'owner',sessionId:'browser' }, authorization:null, method:'POST', taskId,
    origin:'https://app.invalid',url:`https://app.invalid/api/factory/tasks/${taskId}/flow`,body:{operation:'approve_spec',input:{specificationDigest:'a'.repeat(64),binding:{taskId,revision:1},eventId:randomUUID()}} };
  const call = (patch: Partial<typeof req>) => handleFactoryFlow(noDatabase,noDatabase,noDatabase,{...req,...patch});
  assert.equal((await call({actor:null as never})).status,401);
  assert.equal((await call({authorization:'Bearer delegated' as never})).status,401);
  for (const origin of ['https://other.invalid','null','']) assert.equal((await call({origin})).status,403);
  assert.equal((await call({taskId:'not-a-task'})).status,404);
  assert.equal((await call({method:'DELETE'})).status,405);
  assert.equal((await call({body:{...req.body,operation:'advance'}})).status,422);
  assert.equal((await call({body:{...req.body,input:{...req.body.input,binding:{taskId:randomUUID(),revision:1}}}})).status,422);
});

test('public stages require merge evidence and keep cancellation distinct', () => {
  assert.equal(publicFactoryStage('approval','passed',false),'handoff');
  assert.equal(publicFactoryStage('publish','passed',false),'handoff');
  assert.equal(publicFactoryStage('publish','passed',true),'completed');
  assert.equal(publicFactoryStage('execute','cancelled',false),'cancelled');
});

test('review summary is a cache projection: no PR is empty and historical fields stay unknown', () => {
  assert.equal(publicReviewSummary(null, 'mikka/mik-1'), null);
  assert.equal(publicReviewSummary({ url: 'https://other.invalid/pull/1' }, null), null);
  const url = 'https://github.com/o/r/pull/1', headSha = 'a'.repeat(40), updatedAt = '2026-11-09T14:00:00Z';
  assert.deepEqual(publicReviewSummary({ url }, 'mikka/mik-1'), { branch: 'mikka/mik-1', additions: null, deletions: null,
    changedFiles: null, headSha: null, checks: null, checksUpdatedAt: null });
  const reviewChecks = { headSha, complete: true, updatedAt, entries: { CI: { id: 1, state: 'passed', at: updatedAt } } };
  assert.deepEqual(publicReviewSummary({ url, branch: 'mikka/mik-2', headSha, additions: 8, deletions: 0, changedFiles: 2, reviewChecks }, null),
    { branch: 'mikka/mik-2', headSha, additions: 8, deletions: 0, changedFiles: 2, checks: { passed: 1, failed: 0, pending: 0, skipped: 0 }, checksUpdatedAt: updatedAt });
  assert.equal(publicReviewSummary({ url, headSha: 'b'.repeat(40), reviewChecks }, null)?.checks, null);
});

test('Public action receipts keep exact fences and replay metadata without a second task state or a post-commit read', () => {
  const task = { id: randomUUID(), issueId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(), revision: 7, route: {}, stage: 'execute', status: 'running' };
  const snapshot = { contractVersion: 1, task, attempts: [{ stage: 'review', runId: null }], candidates: [{ id: task.candidateId }] };
  const receipt = publicFactoryReceipt(snapshot);
  assert.deepEqual(receipt, { contractVersion: 2, binding: { taskId: task.id, issueId: task.issueId, attemptId: task.attemptId, candidateId: task.candidateId, revision: 7 },
    readTask: { tool: 'get_factory_task', input: { taskId: task.id } } });
  assert.deepEqual(publicFactoryReceipt(structuredClone(snapshot)), receipt, 'an exact action retry presents the same durable receipt');
  const runId = randomUUID();
  for (const replayed of [false, true]) {
    const dispatched = publicFactoryReceipt({ ...snapshot, runId, replayed });
    assert.deepEqual(dispatched, { ...receipt, runId, replayed });
    for (const key of ['task','attempts','candidates','status','route','stage']) assert.equal(key in dispatched, false);
  }
  for (const result of [{ error: 'factoryReplayMismatch' }, { pending: true, reason: 'Evidence unavailable', binding: { taskId: task.id, revision: 7 } }, { proposalId: 'proposal', binding: { taskId: task.id, revision: 7 }, replayed: true, productionEligible: false }])
    assert.equal(publicFactoryReceipt(result), result, 'non-snapshot outcomes keep their original semantics');
});

test('acceptance Markdown keeps unverified reasons first, records resolutions without inventing a pass and stays below the artifact byte limit', () => {
  const source={id:randomUUID(),candidateId:randomUUID(),sha:'a'.repeat(40),author:'Agent',title:'Fixture',locale:'en',pullRequest:{url:'https://github.com/example/fixture/pull/1',additions:2,deletions:1},
    report:{summary:'Actual implementation report',filesChanged:['README.md'],verify:{status:'not_run'},criteria:[
      {text:'Observed criterion',passed:true,status:'passed' as const,evidence:'Observed output',resolution:'Updated the described route.'},
      {text:'Missing criterion',passed:false,status:'unverified' as const,reason:'No executable command exists.'},
    ]}};
  const rendered=acceptanceMarkdown(source,{candidateId:randomUUID(),report:{...source.report,summary:'One earlier review',criteria:[{text:'Observed criterion',passed:false,evidence:'Earlier issue'}]}},[]);
  assert.deepEqual(rendered.counts,{passed:1,failed:0,unverified:1});
  assert.ok(rendered.content.indexOf('Missing criterion') < rendered.content.indexOf('Observed criterion'));
  assert.match(rendered.content,/No executable command exists/); assert.match(rendered.content,/Updated the described route/);
  assert.match(rendered.content,/has not received a second review/); assert.match(rendered.content,/pull\/1\/files/); assert.match(rendered.content,/\+2 \/ −1/);
  const large={...source,report:{...source.report,criteria:Array.from({length:200},(_,index)=>({text:`${index} `+'界'.repeat(1990),passed:false,status:'unverified' as const,
    reason:'界'.repeat(2000),evidence:'界'.repeat(10000),resolution:'界'.repeat(2000),command:'界'.repeat(2000)}))}};
  const largest=acceptanceMarkdown(large,{candidateId:randomUUID(),report:large.report},[]);
  assert.equal(largest.counts.unverified,200);
  assert.ok(Buffer.byteLength(largest.content)<1000000);
  const criterionId=randomUUID(), captureId=randomUUID();
  const escaped={...source,report:{...source.report,criteria:Array.from({length:200},()=>({criterionId,text:'\\'.repeat(2000),passed:false,status:'unverified' as const,
    reason:'\\'.repeat(2000),evidence:'~'.repeat(5000)+'`'.repeat(5000),resolution:'\\'.repeat(2000),command:'~'.repeat(1000)+'`'.repeat(1000)}))}};
  const hostile=acceptanceMarkdown(escaped,{candidateId:randomUUID(),report:escaped.report},[{captureId,kind:'image',url:`https://app.invalid/api/captures/${captureId}`,title:'\\'.repeat(200),criterion:criterionId,runId:source.id}]);
  assert.ok(Buffer.byteLength(hostile.content)<1000000);
  assert.equal(hostile.content.split(`/api/captures/${captureId}`).length-1,1,'duplicate criterion identifiers cannot multiply one capture');
  const approvedCriteria = [{ criterionId, text: escaped.report.criteria[0].text },
    ...Array.from({ length: 199 }, (_, i) => ({ criterionId: randomUUID(), text: `Requirement ${i + 2}` }))];
  const repeated = acceptanceMarkdown({ ...escaped, approvedCriteria }, { candidateId: source.candidateId, report: escaped.report }, []);
  assert.deepEqual(repeated.counts, { passed: 0, failed: 0, unverified: 200 });
  assert.match(repeated.content, /200\. Requirement 200 · Unverified/);
  assert.ok(Buffer.byteLength(repeated.content) < 1_000_000, '400 observations on one approved criterion remain bounded');
});

test('only the current review can add or change negative observations in the current report', () => {
  const criterionId=randomUUID(),candidateId=randomUUID();
  const source={id:randomUUID(),candidateId,sha:'a'.repeat(40),author:'Agent',title:'Fixture',locale:'en',pullRequest:null,
    report:{summary:'Implemented',filesChanged:[],verify:{status:'passed'},criteria:[{criterionId,text:'End-to-end behavior',passed:true,evidence:'Implementation observed a successful fixture.'}]}};
  const report={...source.report,summary:'One review',criteria:[{criterionId,text:'End-to-end behavior',passed:false,status:'unverified' as const,reason:'Independent observation unavailable.'},
    {text:'Fresh review-only observation',passed:false,status:'unverified' as const,reason:'No environment for the second check.'}]};
  const current=acceptanceMarkdown(source,{candidateId,report},[]);
  assert.deepEqual(current.counts,{passed:0,failed:0,unverified:2});
  assert.ok(current.content.includes('Independent observation unavailable')&&current.content.indexOf('Independent observation unavailable')<current.content.indexOf('## Review'));
  assert.ok(current.content.includes('No environment for the second check')&&current.content.indexOf('No environment for the second check')<current.content.indexOf('## Review'));
  assert.match(current.content,/Implementation reported: Verified/);
  assert.match(current.content,/Implementation observed a successful fixture/);
  const historical=acceptanceMarkdown(source,{candidateId:randomUUID(),report},[]);
  assert.deepEqual(historical.counts,{passed:1,failed:0,unverified:0});
  assert.match(historical.content,/earlier candidate/);
  const judgment=acceptanceMarkdown(source,{candidateId,report:{...report,criteria:[{criterionId,text:'End-to-end behavior',passed:false,status:'failed',evidence:'Observed a mismatch requiring product judgment.'}]}},[]);
  assert.deepEqual(judgment.counts,{passed:0,failed:1,unverified:0});
  assert.match(judgment.content,/Review observation: Failed/);
  const maximum=acceptanceMarkdown({...source,report:{...source.report,criteria:Array.from({length:200},(_,i)=>({text:`Implemented ${i}`,passed:true,evidence:'~'.repeat(5000)+'`'.repeat(5000)}))}},
    {candidateId,report:{...report,criteria:Array.from({length:200},(_,i)=>({text:`Reviewed ${i}`,passed:false,status:'unverified',reason:'\\'.repeat(2000),evidence:'~'.repeat(5000)+'`'.repeat(5000)}))}},[]);
  assert.equal(maximum.counts.unverified,200); assert.equal(maximum.counts.passed,200);
  assert.ok(Buffer.byteLength(maximum.content)<1000000);
});

test('approved criteria require implementation observations and coverage by any review of this candidate', () => {
  const candidateId = randomUUID(), captureId = randomUUID();
  const approvedCriteria = ['Saved', 'Restored', 'Deleted', 'Synced'].map(text => ({ criterionId: randomUUID(), text }));
  const [saved, restored, deleted, synced] = approvedCriteria;
  const report = { summary: 'Implemented', filesChanged: [], verify: { status: 'passed' }, criteria: [
    { criterionId: saved.criterionId, passed: true, evidence: 'Save response' },
    { ...restored, passed: true, evidence: 'Restore response', resolution: 'Repaired restore' },
    { text: 'Additional boundary', passed: true, evidence: 'Boundary response' },
  ] };
  const source = { id: randomUUID(), candidateId, sha: null, author: 'Agent', title: 'Fixture', locale: 'en', pullRequest: null, approvedCriteria, report };
  const review = { candidateId, report: { ...report, summary: 'Reviewed', criteria: [
    { text: saved.text, passed: true, evidence: `Independent save ${captureId}` },
    { ...deleted, passed: true, evidence: 'Independent delete' },
    { text: 'Independent finding', passed: false, evidence: 'Observed mismatch' },
  ] } };
  const current = acceptanceMarkdown(source, review, [{ captureId, runId: randomUUID(), criterion: null,
    kind: 'image', url: `https://app.invalid/api/captures/${captureId}`, title: 'Saved state' }]);
  assert.deepEqual(current.counts, { passed: 2, failed: 1, unverified: 3 });
  assert.equal(current.media[0].criterion, saved.criterionId);
  assert.match(current.content, /Saved · Verified/);
  for (const { text } of [restored, deleted, synced]) assert.ok(current.content.includes(`${text} · Unverified`));
  for (const text of ['Review observation: unrecorded', 'Implementation reported: Verified', 'Independent save',
    'Independent delete', 'Restore response', 'Repaired restore', 'Observed mismatch']) assert.ok(current.content.includes(text), text);
  const prior = acceptanceMarkdown(source, { ...review, candidateId: randomUUID() }, []);
  assert.deepEqual(prior.counts, { passed: 3, failed: 0, unverified: 2 });
  assert.match(prior.content, /Restored · Verified/);
  assert.match(prior.content, /earlier candidate/);
  assert.deepEqual(acceptanceMarkdown({ ...source, report: { ...report, criteria: [] } }, null, []).counts, { passed: 0, failed: 0, unverified: 4 });
});

test('a repeated observation, a conflicting ID or ambiguous text cannot stand in for another approved criterion', () => {
  const prefix = 'x'.repeat(550);
  const approvedCriteria = ['Shared', 'Shared', 'Stable', prefix + 'Portable'].map(text => ({ criterionId: randomUUID(), text }));
  const [first, , stable, portable] = approvedCriteria;
  const criteria = [
    { ...first, passed: true, evidence: 'Original observation' },
    { ...first, passed: true, evidence: 'Repeated observation' },
    { text: first.text, passed: true, evidence: 'Ambiguous' },
    { ...stable, passed: true, evidence: 'Stable fixture' },
    { ...portable, passed: true, evidence: 'Portable fixture' },
  ];
  const report = { summary: 'Implemented', filesChanged: [], verify: {}, criteria };
  const source = { id: randomUUID(), candidateId: randomUUID(), sha: null, author: 'Agent', title: 'Fixture', locale: 'en', pullRequest: null, approvedCriteria, report };
  const review = { candidateId: source.candidateId, report: { ...report, criteria: [
    { ...first, passed: false, status: 'failed' as const, evidence: 'Independent mismatch' },
    { ...first, passed: false, status: 'unverified' as const, reason: 'Device unavailable' },
    { ...first, passed: true, evidence: 'Another pass' },
    { ...stable, criterionId: randomUUID(), passed: true, evidence: 'Unrelated ID' },
    { ...portable, text: prefix + 'Different', passed: true, evidence: 'Unrelated text' },
  ] } };
  const current = acceptanceMarkdown(source, review, []);
  assert.deepEqual(current.counts, { passed: 0, failed: 1, unverified: 3 });
  assert.match(current.content, /1\. Shared · Failed/);
  assert.match(current.content, /2\. Shared · Unverified/);
  assert.match(current.content, /Stable · Unverified/);
  assert.match(current.content, /Portable · Unverified/);
  for (const text of ['Original observation', 'Repeated observation', 'Device unavailable', 'Independent mismatch', 'Ambiguous', 'Unrelated ID', 'Unrelated text'])
    assert.ok(current.content.includes(text), text);
});

test('browser spec approval preserves known profile refusal status/code/detail and unknown causes', async () => {
  const noDatabase = new Proxy({}, {get(){assert.fail('must not touch the database');}}) as never;
  const taskId=randomUUID(),cause=new Error('synthetic provider refusal');
  const req={actor:{userId:'owner',sessionId:'browser'},authorization:null,method:'POST',taskId,origin:'https://app.invalid',url:`https://app.invalid/api/factory/tasks/${taskId}/flow`,
    body:{operation:'approve_spec',input:{specificationDigest:'a'.repeat(64),binding:{taskId,revision:2},eventId:randomUUID()}}};
  const refusal=new AgentProfileError('agentProfileModelUnavailable',409,{detail:'quota',cause});
  assert.deepEqual(await handleFactoryFlow(noDatabase,noDatabase,async()=>{throw refusal;},req),{status:409,body:{error:'agentProfileModelUnavailable',detail:'quota'}});
  assert.equal(refusal.cause,cause);
  const unknown=new Error('original unexpected failure',{cause});
  await assert.rejects(handleFactoryFlow(noDatabase,noDatabase,async()=>{throw unknown;},req),error=>error instanceof Error&&error===unknown&&error.cause===cause);
});


test('acceptance presentation uses the selected locale and retains original observation reasons', () => {
  const candidateId=randomUUID();
  const source={id:randomUUID(),candidateId,sha:null,author:'Agent',title:'Locale fixture',locale:'en',pullRequest:null,
    report:{summary:'Original summary',filesChanged:[],verify:{status:'not_run'},criteria:[]}};
  for (const [locale,expected] of [['en', ['Acceptance observations','The implementation did not record per-criterion observations.','Line counts were not recorded.']],
    ['zh-CN', ['验收观察','实现未记录逐项验收观察。','未记录行数统计。']]] as const) {
    const empty=acceptanceMarkdown({...source,locale},null,[]);
    assert.deepEqual(empty.counts,{passed:0,failed:0,unverified:1});
    for (const text of expected) assert.ok(empty.content.includes(text));
    assert.ok(!empty.content.includes('{status}'));
    const reason='Original observation $& {status}: needs an external environment.';
    const criterion={text:'Observed boundary',passed:false,status:'unverified' as const,reason};
    const observed=acceptanceMarkdown({...source,locale,report:{...source.report,criteria:[criterion]}},{candidateId,report:{...source.report,criteria:[criterion]}},[]);
    assert.ok(observed.content.includes(String.raw`Original observation $& \{status\}: needs an external environment.`));
    assert.deepEqual(observed.counts,{passed:0,failed:0,unverified:1});
  }
});

test('publicFactoryState fast-completes passed answer outcomes with completion=answered, zero needsYou, and canonical workStatus', () => {
  const now = '2026-12-25T06:00:00.000Z';

  // Passed answer via explicit evidence.answered or evidence.outcome or task.route.outcome -> completed/answered/done
  const viaEvidence = publicFactoryState({ stage: 'execute', status: 'passed' }, { answered: true, finishedAt: now });
  assert.deepEqual(viaEvidence, { stage: 'completed', completion: 'answered', workStatus: 'done' });

  const viaOutcome = publicFactoryState({ stage: 'execute', status: 'passed' }, { outcome: 'answer', finishedAt: now });
  assert.deepEqual(viaOutcome, { stage: 'completed', completion: 'answered', workStatus: 'done' });

  const viaRoute = publicFactoryState({ stage: 'execute', status: 'passed', route: { outcome: 'answer' } }, { finishedAt: now });
  assert.deepEqual(viaRoute, { stage: 'completed', completion: 'answered', workStatus: 'done' });

  // Invalid states: failed, blocked, running, or cancelled answer tasks must NEVER report completed/answered.
  const failedAnswer = publicFactoryState({ stage: 'execute', status: 'failed' }, { answered: true, outcome: 'answer', finishedAt: now });
  assert.equal(failedAnswer.stage, 'implement');
  assert.equal(failedAnswer.completion, undefined);
  assert.equal(failedAnswer.needsYou?.kind, 'failed');
  assert.equal(failedAnswer.workStatus, 'blocked');

  const runningAnswer = publicFactoryState({ stage: 'execute', status: 'running' }, { answered: true, outcome: 'answer', createdAt: now });
  assert.equal(runningAnswer.stage, 'implement');
  assert.equal(runningAnswer.completion, undefined);
  assert.equal(runningAnswer.needsYou, undefined);
  assert.equal(runningAnswer.workStatus, 'working');

  const blocked = publicFactoryState({ stage: 'execute', status: 'blocked', route: { outcome: 'answer' } }, { finishedAt: now });
  assert.deepEqual(blocked, { stage: 'implement', needsYou: { kind: 'blocked', since: now }, workStatus: 'blocked' });
  for (const outcome of ['pull_request', 'deliverable', 'detect'] as const) {
    assert.deepEqual(publicFactoryState({ stage: 'execute', status: 'running' }, { outcome }), { stage: 'implement', workStatus: 'working' });
  }

  const cancelledAnswer = publicFactoryState({ stage: 'execute', status: 'cancelled' }, { answered: true, outcome: 'answer', finishedAt: now });
  assert.equal(cancelledAnswer.stage, 'cancelled');
  assert.equal(cancelledAnswer.completion, undefined);
  assert.equal(cancelledAnswer.workStatus, 'done');

  // Pull request outcome still requires review/merge and surfaces needs_you at handoff.
  const prHandoff = publicFactoryState({ stage: 'approval', status: 'pending' }, { outcome: 'pull_request', createdAt: now });
  assert.equal(prHandoff.stage, 'handoff');
  assert.equal(prHandoff.completion, undefined);
  assert.equal(prHandoff.needsYou?.kind, 'pr_review');
  assert.equal(prHandoff.workStatus, 'needs_you');

  for (const stage of ['approval', 'publish'] as const) {
    const postDecision = publicFactoryState({ stage, status: 'passed' }, { outcome: 'pull_request', createdAt: now });
    assert.deepEqual(postDecision, { stage: 'handoff', workStatus: 'waiting' }, 'a decision is no longer possible, but completion still requires a receipt');
  }
  assert.equal(publicFactoryState({ stage: 'approval', status: 'waiting' }).needsYou?.kind, 'pr_review');
  assert.deepEqual(publicFactoryState({ stage: 'publish', status: 'running' }), { stage: 'handoff', workStatus: 'working' });
  assert.equal(publicFactoryState({ stage: 'publish', status: 'failed' }).needsYou?.kind, 'failed');
  const prMerged = publicFactoryState({ stage: 'publish', status: 'passed' }, { outcome: 'pull_request', merged: true, finishedAt: now });
  assert.deepEqual(prMerged, { stage: 'completed', completion: 'merged', workStatus: 'done' });

  const deliverableAccepted = publicFactoryState({ stage: 'approval', status: 'passed' }, { outcome: 'deliverable', accepted: true, finishedAt: now });
  assert.deepEqual(deliverableAccepted, { stage: 'completed', completion: 'accepted', workStatus: 'done' });

  // Pending task without needsYou maps to waiting; question maps to needs_you.
  assert.equal(factoryWorkStatus({ stage: 'execute', status: 'pending' }, { stage: 'implement' }), 'waiting');
  const question = publicFactoryState({ stage: 'clarify', status: 'waiting' }, { createdAt: now });
  assert.equal(question.needsYou?.kind, 'question');
  assert.equal(question.workStatus, 'needs_you');

  // Regression: external GitHub PR merge where Factory attempt status is still 'pending' MUST project workStatus='done'.
  assert.equal(factoryWorkStatus({ stage: 'approval', status: 'pending' }, { stage: 'completed', completion: 'merged' }), 'done');
  const externallyMerged = publicFactoryState({ stage: 'approval', status: 'pending' }, { merged: true, finishedAt: now });
  assert.deepEqual(externallyMerged, { stage: 'completed', completion: 'merged', workStatus: 'done' });

  // Thread-only deliverable (factoryExecution.entrypoint === 'thread', issueId === null, passed) completes without Task acceptance.
  assert.deepEqual(
    publicFactoryState({ stage: 'execute', status: 'passed', issueId: null, route: { outcome: 'deliverable', factoryExecution: { entrypoint: 'thread' } } }, { finishedAt: now }),
    { stage: 'completed', completion: 'delivered', workStatus: 'done' },
  );
  // Missing canonical factoryExecution.entrypoint or non-null issueId does not auto-complete.
  assert.equal(
    publicFactoryState({ stage: 'execute', status: 'passed', issueId: null, route: { outcome: 'deliverable' } }, { finishedAt: now }).stage,
    'implement',
  );
  const issueDeliverable = publicFactoryState({ stage: 'execute', status: 'passed', issueId: randomUUID(), route: { outcome: 'deliverable', factoryExecution: { entrypoint: 'thread' } } }, { finishedAt: now });
  assert.equal(issueDeliverable.stage, 'implement');
});

test('syncFactoryPresentation returns immediately for thread-only tasks without touching Postgres', async () => {
  const { syncFactoryPresentation } = await import('./stage-progress');
  const noDatabase = new Proxy({}, { get() { assert.fail('thread-only presentation sync must not touch SQL'); } }) as never;
  await syncFactoryPresentation(noDatabase, {
    id: randomUUID(), userId: 'owner', botId: null, issueId: null, threadId: randomUUID(),
    scopeVersion: null, sourceEventId: null, route: {},
    stage: 'execute', status: 'running', revision: 1, attemptId: randomUUID(), candidateId: null, reason: 'Direct thread',
  });
});

test('Factory work status gives completion then attention precedence over an active attempt', () => {
  const active = { stage: 'execute', status: 'running' } as const;
  const since = '2026-12-25T06:00:00.000Z';
  for (const kind of ['question', 'spec_review', 'pr_review', 'blocked', 'failed'] as const) {
    const needsYou = { kind, since };
    assert.equal(factoryWorkStatus(active, { stage: 'completed', needsYou, completion: 'merged' }), 'done');
    assert.equal(factoryWorkStatus(active, { stage: 'cancelled', needsYou }), 'done');
    assert.equal(factoryWorkStatus(active, { stage: 'implement', needsYou }),
      kind === 'blocked' || kind === 'failed' ? 'blocked' : 'needs_you');
  }
  assert.equal(factoryWorkStatus(active, { stage: 'implement', completion: 'merged' }), 'working');
  assert.equal(factoryWorkStatus({ stage: 'execute', status: 'failed' }, { stage: 'implement' }), 'waiting');
});
