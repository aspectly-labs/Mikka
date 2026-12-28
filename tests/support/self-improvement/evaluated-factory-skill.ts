import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { addFactoryPublicationEvidence, addFactoryVisualEvidence } from '../../helpers/factory-visual-evidence'
import { createSkillRegistry } from '../../../lib/self-improvement/registry'
import { createSkillAssignments } from '../../../lib/self-improvement/assignments'
import { createSkillComparisonCollector } from '../../../lib/self-improvement/comparison-collector'
import { createRegisteredSkillEvaluator } from '../../../lib/self-improvement/registered-evaluation'
import { syntheticDecision } from './evaluation-fixture'
import { createSkillEvaluations, type EvaluationSettings } from '../../../lib/self-improvement/evaluations'
import { assertFactoryTransaction } from '../../../lib/factory/transaction'
import { BASELINE_ARTIFACT, BASELINE_MARKDOWN } from '../../../lib/self-improvement/builtin-skill'
import { createImprovementStore } from '../../../lib/self-improvement/store'
import { digest } from '../../../lib/self-improvement/contract'
import { SCORER, SCORER_DIGEST } from '../../../lib/self-improvement/scorer'
import { SKILL_PATH } from '../../../lib/self-improvement/regression'
import { REPORT_BENCHMARK, freezeBenchmarkInstance } from '../../../lib/self-improvement/report-benchmark'

/** A disposable database is required: the comparison exercises immutable-row and rollback boundaries.
 * Harness, remote Git bytes and model decisions are synthetic; no approvals or lifecycle rows are seeded. */
export async function evaluatedFactorySkill(pool:Pool,userId:string,workspaceId:string,options:{outcome?:'improved'|'regressed';beforeAssessment?:(taskId:string)=>Promise<void>}={}){
    const issueId=randomUUID(),agentId=randomUUID(),deviceId=randomUUID(),repoId=randomUUID(),sourceRunId=randomUUID(),repository='https://github.com/example/public'
    await pool.query(`INSERT INTO issues(id,"userId","workspaceId","ownershipState",title,content,status,priority) VALUES($1,$2,$3,'bound','Evaluation boundary fixture','{}','todo','normal')`,[issueId,userId,workspaceId])
    await pool.query(`INSERT INTO devices(id,"ownerId",name,enabled) VALUES($1,$2,'Synthetic device',true)`,[deviceId,userId])
    await pool.query(`INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,$2,'Synthetic agent','codex',$3)`,[agentId,userId,deviceId])
    await pool.query(`INSERT INTO device_repos(id,"deviceId","userId","repoPath","remoteUrl") VALUES($1,$2,$3,'/synthetic/evaluation',$4)`,[repoId,deviceId,userId,repository])
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","deviceId","deviceRepoId",status) VALUES($1,$2,$3,$4,$5,$6,'queued')`,[sourceRunId,userId,issueId,agentId,deviceId,repoId])
    let allowed=true
    const authorize=async(u:string,i:string)=>allowed && u===userId && i===issueId
    let service:ReturnType<typeof createSkillEvaluations>
    const assignments=createSkillAssignments(pool,authorize,(...args)=>service.authorizeEvaluation(...args))
    await assignments.selectBaseline(userId,sourceRunId)
    const lease=new Date(Date.now()+60000).toISOString()
    await pool.query(`UPDATE agent_runs SET status='preparing',"startedAt"=now(),"leaseExpiresAt"=$2,"sessionId"='synthetic-session' WHERE id=$1`,[sourceRunId,lease])
    await assignments.recordClaim(userId,deviceId,sourceRunId,lease,true)
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now(),report=$2 WHERE id=$1`,[sourceRunId,JSON.stringify({sourceCommit:'a'.repeat(40),summary:'Synthetic source fixture'})])
    assert.equal((await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1',[sourceRunId])).rows[0].agentDefinition,null,
      'the accepted legacy source has no frozen model, so fallback selection needs the real transaction owner')
    const settings:EvaluationSettings={harness:'codex',model:'synthetic-model',policyDigest:'b'.repeat(64),fixtureDigest:'c'.repeat(64),verifyCommand:REPORT_BENCHMARK.verifyCommand}
    let queueCalls=0,failSelection=false
    const loadComparison=createSkillComparisonCollector(pool,authorize,async()=>{throw Error('No stored object in this synthetic fixture')})
    const assess=createRegisteredSkillEvaluator({loadComparison,modelEvaluationEnabled:true,invokeDecision:syntheticDecision(options.outcome??'improved')})
    service=createSkillEvaluations(pool,{authorize,assess,settings:async()=>settings,
      queue:async(tx,u,input)=>{
        assertFactoryTransaction(tx)
        queueCalls++
        assert.equal(u,userId)
        const runId=randomUUID()
        await tx.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","deviceId","deviceRepoId",status,"dispatchKey") VALUES($1,$2,$3,$4,$5,$6,'queued',$7)`,
          [runId,u,input.issueId,input.agentId,deviceId,input.deviceRepoId,input.requestKey])
        return {runId,status:'queued',replayed:false}
      },selectVersion:(...args)=>assignments.selectVersion(...args),selectBaseline:async(u,r,tx)=>{
        if(failSelection)throw Error('injected assignment failure')
        return assignments.selectBaseline(u,r,tx)
      }})
    const instance=await service.freezeBenchmark(userId,sourceRunId)
    assert.ok(!Object.hasOwn(instance,'seed'))
    assert.ok(!Object.hasOwn(instance,'cases'))
    assert.equal(instance.sourceCommit,'a'.repeat(40))
    assert.deepEqual(await service.freezeBenchmark(userId,sourceRunId),instance)
    await assert.rejects(service.freezeBenchmark('other',sourceRunId),/notFound/)
    allowed=false
    await assert.rejects(service.dispatchNext(userId,instance.id,true),/notFound/)
    allowed=true
    failSelection=true
    await assert.rejects(service.dispatchNext(userId,instance.id,true),/injected assignment failure/)
    assert.equal((await pool.query('SELECT * FROM improvement_benchmark_runs WHERE "instanceId"=$1',[instance.id])).rowCount,0)
    assert.equal((await pool.query('SELECT * FROM agent_runs WHERE "issueId"=$1',[issueId])).rowCount,1)
    failSelection=false
    const dispatched=await service.dispatchNext(userId,instance.id,true)
    assert.ok(dispatched.runId)
    const pending=await service.dispatchNext(userId,instance.id,true)
    assert.equal(pending.runId,dispatched.runId)
    assert.equal(queueCalls,2)
    const {rows:[run]}=await pool.query('SELECT * FROM agent_runs WHERE id=$1',[dispatched.runId])
    assert.equal(run.kind,'implement')
    assert.equal(run.baseBranch,instance.sourceCommit)
    const tx=await pool.connect()
    try {
      await tx.query('BEGIN')
      const assignment=await service.benchmarkAssignment(tx,userId,run.id)
      assert.equal(assignment?.benchmarkDigest,instance.instanceDigest)
      assert.equal(assignment?.caseId,REPORT_BENCHMARK.trainingCaseIds[0])
      await tx.query('ROLLBACK')
    } finally {tx.release()}
    for(const table of ['improvement_benchmark_instances','improvement_benchmark_runs']) {
      await assert.rejects(pool.query(`DELETE FROM ${table}`),/immutable/)
      await assert.rejects(pool.query(`UPDATE ${table} SET "userId"='forged'`),/immutable/)
    }
    const {rows:[binding]}=await pool.query('SELECT * FROM improvement_benchmark_runs WHERE "runId"=$1',[run.id])
    await assert.rejects(pool.query(`INSERT INTO improvement_benchmark_runs("runId","instanceId","caseId",arm,"versionId","userId") VALUES($1,$2,$3,'training',$4,$5)`,
      [randomUUID(),instance.id,binding.caseId,binding.versionId,userId]),/duplicate key/)
    async function settle(runId:string,correct:boolean) {
      const lease=new Date(Date.now()+60000).toISOString(),sessionId=randomUUID()
      await assignments.preflight(userId,runId,true)
      await pool.query(`UPDATE agent_runs SET status='preparing',"startedAt"=now(),"leaseExpiresAt"=$2,"sessionId"=$3 WHERE id=$1`,[runId,lease,sessionId])
      const claim=await assignments.recordClaim(userId,deviceId,runId,lease,true)
      assert.ok(claim.skillReceipt)
      const tx=await pool.connect()
      let context:NonNullable<Awaited<ReturnType<typeof service.benchmarkAssignment>>>
      try {
        await tx.query('BEGIN')
        context=(await service.benchmarkAssignment(tx,userId,runId))!
        assert.ok(context)
        await tx.query('ROLLBACK')
      } finally {tx.release()}
      const {rows:[storedInstance]}=await pool.query('SELECT * FROM improvement_benchmark_instances WHERE id=$1',[instance.id])
      const testCase=freezeBenchmarkInstance(storedInstance.seed).cases.find(item=>item.id===context.caseId)!
      const fields=testCase.expected
      const summary=correct ? JSON.stringify({...fields,unknowns:Object.entries(fields).filter(([,value])=>value===null || value==='unknown').map(([key])=>key)}) : '{}'
      const {model,...executionSettings}=context
      const execution={...executionSettings,requestedModel:model,observedModel:model}
      const report={sourceCommit:context.sourceCommit,summary,verify:{status:'passed',command:context.verifyCommand,exitCode:0}}
      await pool.query(`INSERT INTO improvement_skill_mounts("runId","userId","deviceId","receiptId","versionId",sha256,"sessionId","mountedAt",execution)
        VALUES($1,$2,$3,$4,$5,$6,$7,now(),$8)`,[runId,userId,deviceId,claim.skillReceipt.id,claim.skillReceipt.artifact.versionId,claim.skillReceipt.artifact.sha256,sessionId,JSON.stringify(execution)])
      await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now(),report=$2 WHERE id=$1`,[runId,JSON.stringify(report)])
      return report
    }
    // Actual SQL boundary fixtures are synthetic; this is not model acceptance.
    const trainingReport=await settle(run.id,false)
    const feedback=await createImprovementStore(pool,authorize).recordFeedback(userId,{action:'feedback',runId:run.id,eventId:randomUUID(),verdict:'negative',note:'Synthetic malformed report boundary'})
    const qualityTx=await pool.connect()
    let quality:Awaited<ReturnType<typeof service.trainingQuality>>
    try {
      await qualityTx.query('BEGIN')
      quality=await service.trainingQuality(qualityTx,userId,[{id:feedback.id,runId:run.id,reportDigest:digest(trainingReport)}])
      assert.equal(quality.instanceId,instance.id)
      assert.equal(quality.fields.command.missing,1)
      await assert.rejects(service.trainingQuality(qualityTx,userId,[{id:feedback.id,runId:run.id,reportDigest:'f'.repeat(64)}]),/sourceMismatch/)
      await qualityTx.query('ROLLBACK')
    } finally {qualityTx.release()}
    const proposalId=randomUUID(),taskId=randomUUID(),attemptId=randomUUID(),candidateId=randomUUID(),eventId=randomUUID()
    await pool.query(`INSERT INTO improvement_scorers(digest,id,version,definition) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[SCORER_DIGEST,SCORER.id,SCORER.version,JSON.stringify(SCORER)])
    const executeRunId=randomUUID(),sha='d'.repeat(40),environment='device:'+deviceId,scope='issue:'+issueId
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","deviceId","deviceRepoId","workspaceId",status,"stopReason","sessionId","startedAt","finishedAt",report)
      VALUES($1,$2,$3,$4,$5,$6,$7,'succeeded','submitted','synthetic-execute',now()-interval '1 minute',now(),$8)`,
      [executeRunId,userId,issueId,agentId,deviceId,repoId,workspaceId,JSON.stringify({sourceCommit:instance.sourceCommit,publish:{commit:sha,pushed:true},verify:{status:'passed'}})])
    await pool.query(`INSERT INTO improvement_proposals(id,"userId",bucket,fingerprint,"issueId","scorerDigest",candidate,result,status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'awaiting_model_candidate')`,[proposalId,userId,feedback.bucket,randomUUID(),issueId,SCORER_DIGEST,
      JSON.stringify({kind:'feedback_candidate_request_v1',path:SKILL_PATH,baseline:BASELINE_MARKDOWN,baselineDigest:BASELINE_ARTIFACT.sha256,baselineArtifact:BASELINE_ARTIFACT,sourceIds:[feedback.id],signals:{reportQuality:quality}}),
      JSON.stringify({kind:'not_evaluated',state:'not_evaluated',productionEligible:false})])
    await pool.query(`INSERT INTO improvement_proposal_sources("proposalId","scoreId","userId",bucket,"runId") VALUES($1,$2,$3,$4,$5)`,[proposalId,feedback.id,userId,feedback.bucket,run.id])
    await pool.query(`INSERT INTO coordinator_events(id,"userId","issueId",kind,"dedupeKey",payload) VALUES($1,$2,$3,'user_message',$1::uuid::text,'{}')`,[eventId,userId,issueId])
    const factoryTx=await pool.connect()
    try {
      await factoryTx.query('BEGIN')
      await factoryTx.query(`INSERT INTO factory_tasks(id,"userId","issueId","workspaceId","sourceEventId",route,stage,status,"attemptId",reason)
        VALUES($1,$2,$3,$4,$5,'{"flowVersion":2}','review','passed',$6,'Synthetic DB evaluation')`,[taskId,userId,issueId,workspaceId,eventId,attemptId])
      await factoryTx.query(`INSERT INTO factory_candidates(id,"taskId",sha,repository,environment,scope,"runId") VALUES($1,$2,$3,$4,$5,$6,$7)`,[candidateId,taskId,sha,repository,environment,scope,executeRunId])
      await factoryTx.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"candidateId","runId","sessionId",reason)
        VALUES($1,$2,'execute',1,1,'passed',$3,$4,'synthetic-execute','Synthetic DB fixture')`,[attemptId,taskId,candidateId,executeRunId])
      await factoryTx.query('UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1',[taskId,candidateId])
      await factoryTx.query(`INSERT INTO improvement_factory_links("proposalId","userId","issueId","taskId","attemptId","runId",request)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,[proposalId,userId,issueId,taskId,attemptId,executeRunId,JSON.stringify({agentId,deviceRepoId:repoId})])
      await factoryTx.query('COMMIT')
    } catch(error) {await factoryTx.query('ROLLBACK');throw error} finally {factoryTx.release()}
    const registry=createSkillRegistry(pool,authorize),markdown=BASELINE_MARKDOWN+'Synthetic candidate boundary fixture.\n'
    const registered=await registry.registerCandidate(userId,{proposalId,binding:{taskId,issueId,attemptId,revision:1,candidateId}},async source=>{
      assert.deepEqual(source,{repository,sha,baseSha:instance.sourceCommit,path:SKILL_PATH});return markdown
    })
    assert.equal(registered.versionId,candidateId)
    const evaluation=await service.beginEvaluation(userId,instance.id,proposalId,candidateId)
    assert.equal((await service.beginEvaluation(userId,instance.id,proposalId,candidateId)).id,evaluation.id)
    await assert.rejects(service.beginEvaluation(userId,instance.id,randomUUID(),candidateId),/sourceMismatch/)
    await assert.rejects(service.compare(userId,evaluation.id),/sourceRequired/)
    assert.equal((await pool.query('SELECT * FROM improvement_evaluation_results WHERE "evaluationId"=$1',[evaluation.id])).rowCount,0)
    // A different preexisting source can never substitute for the proposal's frozen instance.
    const otherSourceId=randomUUID()
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","deviceId","deviceRepoId",status) VALUES($1,$2,$3,$4,$5,$6,'queued')`,[otherSourceId,userId,issueId,agentId,deviceId,repoId])
    await assignments.selectBaseline(userId,otherSourceId)
    await pool.query(`UPDATE agent_runs SET status='preparing',"startedAt"=now(),"leaseExpiresAt"=$2,"sessionId"='other-source' WHERE id=$1`,[otherSourceId,lease])
    await assignments.recordClaim(userId,deviceId,otherSourceId,lease,true)
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now(),report=$2 WHERE id=$1`,[otherSourceId,JSON.stringify({sourceCommit:'a'.repeat(40),summary:'Synthetic other source'})])
    const otherInstance=await service.freezeBenchmark(userId,otherSourceId)
    await assert.rejects(service.beginEvaluation(userId,otherInstance.id,proposalId,candidateId),/sourceMismatch/)
    for(let index=0;index<REPORT_BENCHMARK.evaluationCaseIds.length*2;index++) {
      const next=await service.dispatchNext(userId,evaluation.id)
      assert.ok(next.runId)
      await settle(next.runId,index>=REPORT_BENCHMARK.evaluationCaseIds.length)
    }
    assert.equal((await service.dispatchNext(userId,evaluation.id)).complete,true)
    const reviewRunId=randomUUID(),approvalAttempt=randomUUID()
    const evidence=(runId:string,sessionId:string)=>({kind:'report',artifact:'run-report:'+runId,runId,sessionId,candidateId,sha,environment,recordedAt:new Date().toISOString()})
    await addFactoryVisualEvidence(pool,executeRunId)
    await addFactoryPublicationEvidence(pool,taskId,{url:repository+'/pull/1'})
    await pool.query(`UPDATE factory_attempts SET evidence=$2 WHERE id=$1`,[attemptId,JSON.stringify([evidence(executeRunId,'synthetic-execute')])])
    const independentAgent=randomUUID()
    await pool.query(`INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,$2,'Independent fixture reviewer','codex',$3)`,[independentAgent,userId,deviceId])
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","workspaceId","agentId","deviceId","deviceRepoId",status,"sessionId","startedAt","finishedAt","stopReason",report)
      VALUES($1,$2,$3,$4,$5,$6,$7,'succeeded','synthetic-review',now()-interval '1 minute',now(),'submitted','{"summary":"Independent synthetic review"}')`,[reviewRunId,userId,issueId,workspaceId,independentAgent,deviceId,repoId])
    await pool.query(`INSERT INTO factory_attempts(id,"taskId","candidateId",stage,ordinal,position,status,"runId","sessionId",evidence,reason)
      VALUES($1,$2,$3,'review',1,2,'passed',$4,'synthetic-review',$5,'Synthetic reviewed candidate'),($6,$2,$3,'approval',1,3,'pending',null,null,'[]','Awaiting person')`,
      [randomUUID(),taskId,candidateId,reviewRunId,JSON.stringify([evidence(reviewRunId,'synthetic-review')]),approvalAttempt])
    await pool.query(`UPDATE factory_tasks SET stage='approval',status='pending',"attemptId"=$2,revision=2 WHERE id=$1`,[taskId,approvalAttempt])
    const command={operation:'approve',input:{eventId:randomUUID(),binding:{taskId,revision:2},candidate:{sha,repository,environment,scope},action:'activate_skill',target:'mikka-builtin:run-report',targetEnvironment:'preview'}}
    await options.beforeAssessment?.(taskId)
    const result=await service.compare(userId,evaluation.id)
    assert.equal(result.passed,options.outcome!=='regressed')
    assert.deepEqual(await service.compare(userId,evaluation.id),result)
    // Reorder heap rows physically: replay identities remain ordered by immutable case identity.
    await pool.query('CREATE INDEX IF NOT EXISTS evaluation_reorder_fixture ON improvement_benchmark_runs("caseId" DESC,arm DESC)')
    await pool.query('CLUSTER improvement_benchmark_runs USING evaluation_reorder_fixture')
    assert.deepEqual(await service.compare(userId,evaluation.id),result)
    const activationTx=await pool.connect()
    try {
      await activationTx.query('BEGIN')
      const read=()=>service.passingEvaluation(activationTx,userId,proposalId,candidateId,evaluation.id)
      if(options.outcome==='regressed')await assert.rejects(read,/sourceMismatch/)
      else assert.equal((await read()).result.passed,true)
      await activationTx.query('ROLLBACK')
    } finally {activationTx.release()}
    return {command,issueId,taskId,agentId,deviceId,repoId,registered,evaluation,assignments,registry,service,authorize}
}
