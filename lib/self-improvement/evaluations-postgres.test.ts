import { evaluatedFactorySkill } from '../../tests/support/self-improvement/evaluated-factory-skill'
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace'
import { isolatedPostgresURL } from '../../tests/helpers/isolated-postgres.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import { Pool } from 'pg'
import { orderMigrations } from '../../scripts/migration-order.mjs'
import { improvementTestDatabase } from './test-database'
import { createFactoryApprovalGates, createFactoryApprovals } from '../factory/approval'
import { handleFactoryApproval } from '../factory/approval-http'
import { createFactoryStore } from '../factory/store'
import { createSkillActivation } from './activation'
import { bindFixtureWorkspaceDatabase, withFixtureAppDatabase } from '../../tests/helpers/workspace-database'

const databaseURL=improvementTestDatabase(process.env)
test('PG frozen benchmark queues actual owned assignments atomically and keeps seeds internal',
  {skip:!databaseURL,timeout:120000},async t=>{
    const target=new URL(await isolatedPostgresURL(databaseURL!)),schema=`skill_evaluation_${randomUUID().replaceAll('-','')}`
    const admin=new Pool({connectionString:target.toString(),max:1})
    await admin.query(`CREATE SCHEMA "${schema}"`)
    target.searchParams.set('options',`-c search_path=${schema}`)
    const pool=new Pool({connectionString:target.toString(),max:5})
    t.after(async () => (await import('../builtin-gateway/runtime')).builtinGateway()?.stop())
    t.after(async()=>{await pool.end();await admin.end()})
    const dir=new URL('../../drizzle/',import.meta.url)
    for(const name of orderMigrations((await readdir(dir)).filter(n=>n.endsWith('.sql'))))
      await pool.query(await readFile(new URL(name,dir),'utf8'))
    const userId='synthetic-'+randomUUID(),workspaceId=await seedFixtureWorkspace(pool,userId)
    const {command,issueId,taskId,agentId,deviceId,repoId,registered,evaluation,assignments,registry,service,authorize}=await evaluatedFactorySkill(pool,userId,workspaceId)
    // Exercise the browser command, native registry, complete comparison and stage owner in
    // the same real transaction. Only the Harness/GitHub/model and user identity are fixtures.
    t.after(await bindFixtureWorkspaceDatabase(pool))
    const actor={userId,sessionId:randomUUID()}
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,'Test',$2,true,now(),now())`,[userId,userId+'@example.invalid'])
    await pool.query(`INSERT INTO "session"(id,"userId",token,"expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval '1 hour',now(),now())`,[actor.sessionId,userId,randomUUID()])
    const factory=createFactoryStore(pool,authorize,null,{gates:createFactoryApprovalGates()})
    const activation=createSkillActivation({readRegisteredCandidate:registry.readRegisteredCandidate,passingEvaluation:service.passingEvaluation})
    let injectFailure=true
    const approvals=createFactoryApprovals(pool,authorize,factory,async(tx,operation,readOnly)=>{
      const receipt=await activation(tx,operation,readOnly)
      if(injectFailure)throw Error('injected post-activation failure')
      return receipt
    })
    const origin='https://fixture.invalid',url=origin+'/api/factory/tasks/'+taskId+'/approval'
    const req={actor,authorization:null,origin,url,taskId,method:'POST',body:command}
    const approve=()=>withFixtureAppDatabase(pool,()=>handleFactoryApproval(approvals,req))
    await assert.rejects(approve(),/injected post-activation failure/)
    for(const table of ['factory_approvals','factory_publications','improvement_skill_lifecycle'])
      assert.equal((await pool.query('SELECT * FROM '+table)).rowCount,0,table+' must roll back')
    injectFailure=false
    const done=await approve()
    assert.equal(done.status,200,JSON.stringify(done.body));assert.deepEqual(await approve(),done)
    const life=(await pool.query('SELECT * FROM improvement_skill_lifecycle')).rows
    const pubs=(await pool.query('SELECT * FROM factory_publications')).rows
    assert.equal(life.length,1);assert.equal(pubs.length,1);assert.equal(pubs[0].status,'succeeded')
    assert.equal(life[0].versionId,registered.versionId);assert.equal(life[0].publicationId,pubs[0].id)
    assert.equal(pubs[0].receipt.verifiedTarget.skill.evaluationId,evaluation.id)
    assert.equal(pubs[0].receipt.verifiedTarget.skill.sha256,registered.artifact.sha256)
    const {rows:[terminal]}=await pool.query('SELECT stage,status FROM factory_tasks WHERE id=$1',[taskId])
    assert.deepEqual(terminal,{stage:'publish',status:'passed'})
    const ledger=await withFixtureAppDatabase(pool,()=>handleFactoryApproval(approvals,{...req,method:'GET',url:url+'?view=ledger'}))
    assert.equal(ledger.status,200);assert.match(JSON.stringify(ledger.body),new RegExp(pubs[0].id))
    const ordinaryRunId=randomUUID()
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","workspaceId","agentId","deviceId","deviceRepoId",status)
      VALUES($1,$2,$3,$4,$5,$6,$7,'queued')`,[ordinaryRunId,userId,issueId,workspaceId,agentId,deviceId,repoId])
    await assignments.selectActive(userId,ordinaryRunId)
    const {rows:[active]}=await pool.query('SELECT "versionId" FROM improvement_skill_selections WHERE "runId"=$1',[ordinaryRunId])
    assert.equal(active.versionId,registered.versionId)
    await pool.query(`UPDATE factory_tasks SET status='revoked' WHERE id=$1`,[taskId])
    await assert.rejects(service.compare(userId,evaluation.id),/runUnavailable/)
    await pool.query(`UPDATE factory_tasks SET status='passed' WHERE id=$1`,[taskId])
    await pool.query(`UPDATE devices SET enabled=false WHERE id=$1`,[deviceId])
    await assert.rejects(service.compare(userId,evaluation.id),/runUnavailable/)
    for(const table of ['improvement_skill_evaluations','improvement_evaluation_results']) {
      await assert.rejects(pool.query(`DELETE FROM ${table}`),/immutable/)
      const column=table==='improvement_evaluation_results'?'digest':'userId'
      await assert.rejects(pool.query(`UPDATE ${table} SET "${column}"='forged'`),/immutable/)
    }
    console.log(JSON.stringify({layer:'PG-evaluation-assignment-boundary',sessions:'synthetic',realModelCalls:0,decisionTransport:'synthetic',retainedSchema:schema}))
  })
