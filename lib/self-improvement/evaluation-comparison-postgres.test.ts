import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { projectionTestTarget } from '../../tests/support/self-improvement/projection-target'
import { activateSkill, type SkillActivationDependencies } from './activation'
import { checkedSkillReceipt } from '../factory/publication-receipt'
import { digest } from './contract'
import { resolveSkillVersion } from './registry'
import { BASELINE } from './regression'
import { REPORT_BENCHMARK } from './report-benchmark'
import { createConfiguredSkillEvaluator } from './registered-evaluation'
import { createSkillEvaluations } from './evaluations'
import { handleImprovement } from './http'
import { activationInput, registeredComparisonFixture } from '../../tests/support/self-improvement/registered-comparison-fixture'
import { syntheticDecision } from '../../tests/support/self-improvement/evaluation-fixture'

// New retained synthetic projection only. No historical SQL, migration runner,
// app server, model/provider, existing-row mutation or teardown deletion.
const DDL = [
  'CREATE TABLE issues(id uuid PRIMARY KEY)',
  'CREATE TABLE improvement_evaluation_results("evaluationId" uuid PRIMARY KEY,result jsonb,digest text)',
  'CREATE TABLE improvement_skill_evaluations(id uuid PRIMARY KEY,"instanceId" uuid,"userId" text,"proposalId" uuid,"candidateVersionId" uuid,scope jsonb,"createdAt" timestamptz DEFAULT clock_timestamp())',
  'CREATE TABLE improvement_benchmark_instances(id uuid PRIMARY KEY,"userId" text,"issueId" uuid,"agentId" uuid,"repoId" uuid,"sourceRunId" uuid,"sourceCommit" text,"definitionDigest" text,"instanceDigest" text,seed text,settings jsonb)',
  'CREATE TABLE improvement_skill_candidates("versionId" uuid PRIMARY KEY,"userId" text,"issueId" uuid,"agentId" uuid,"repoId" uuid,"proposalId" uuid,"factoryTaskId" uuid,"candidateId" uuid,repository text,"commitSha" text,path text,"baselineVersionId" uuid)',
  'CREATE TABLE improvement_skill_versions(id uuid PRIMARY KEY,artifact jsonb,markdown text)',
  'CREATE TABLE factory_tasks(id uuid PRIMARY KEY,"userId" text,"issueId" uuid,"attemptId" uuid,"candidateId" uuid,status text,stage text,revision integer)',
  'CREATE TABLE factory_candidates(id uuid PRIMARY KEY,"taskId" uuid,sha text,repository text)',
  'CREATE TABLE agent_runs(id uuid PRIMARY KEY,"userId" text,"issueId" uuid,"agentId" uuid,"deviceId" uuid,"deviceRepoId" uuid,status text,"sessionId" text,"startedAt" timestamptz,"finishedAt" timestamptz,"stopRequestedAt" timestamptz,"baseBranch" text,prompt text,report jsonb)',
  'CREATE TABLE agents(id uuid PRIMARY KEY,"userId" text,"deviceId" uuid,harness text)',
  'CREATE TABLE devices(id uuid PRIMARY KEY,"ownerId" text,enabled boolean)',
  'CREATE TABLE device_repos(id uuid PRIMARY KEY,"userId" text,"deviceId" uuid,"repoPath" text)',
  'CREATE TABLE improvement_skill_receipts(id uuid PRIMARY KEY,"runId" uuid,"userId" text,receipt jsonb)',
  'CREATE TABLE improvement_skill_mounts("runId" uuid PRIMARY KEY,"userId" text,"deviceId" uuid,"receiptId" uuid,"versionId" uuid,sha256 text,"sessionId" text,"mountedAt" timestamptz,execution jsonb)',
  'CREATE TABLE improvement_skill_selections("runId" uuid PRIMARY KEY,"userId" text,"issueId" uuid,"agentId" uuid,"repoId" uuid,"deviceId" uuid,"versionId" uuid)',
  'CREATE TABLE improvement_skill_run_purposes("runId" uuid PRIMARY KEY,"userId" text,"versionId" uuid,purpose text,"evaluationId" uuid)',
  'CREATE TABLE improvement_benchmark_runs("runId" uuid PRIMARY KEY,"instanceId" uuid,"evaluationId" uuid,"caseId" text,arm text,"versionId" uuid,"userId" text)',
  'CREATE TABLE improvement_skill_lifecycle(id uuid PRIMARY KEY,"versionId" uuid,"userId" text,operation text,"issueId" uuid,"repoId" uuid,"publicationId" uuid,"approvalId" uuid,"createdAt" timestamptz DEFAULT clock_timestamp(),UNIQUE("publicationId",operation))',
  'CREATE TABLE artifacts(id uuid PRIMARY KEY,"userId" text,"issueId" uuid,"runId" uuid,kind text)',
  'CREATE TABLE artifact_versions("artifactId" uuid,version integer,"storageKey" text,"inlineContent" text,sha256 text,size integer,"createdAt" timestamptz)',
  `CREATE FUNCTION reject_comparison_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'immutable'; END $$`,
  'CREATE TRIGGER evaluation_result_immutable BEFORE UPDATE OR DELETE ON improvement_evaluation_results FOR EACH ROW EXECUTE FUNCTION reject_comparison_rewrite()',
]
test('retained PG17/HTTP handler: actual evaluation snapshots, pending, immutable replay and current lineage', {timeout:30000},async t=>{
  const target=projectionTestTarget(process.env)
  const schema=`skill_model_comparison_${randomUUID().replaceAll('-','')}`
  const admin=new Pool({connectionString:target.toString(),max:1})
  const pools:Pool[]=[]
  // Only release this test's own connections. Server, schema, rows and logs stay.
  t.after(async()=>{await Promise.all(pools.map(pool=>pool.end()));await admin.end()})
  assert.equal((await admin.query('SHOW server_version_num')).rows[0].server_version_num.slice(0,2),'17')
  await admin.query(`CREATE SCHEMA "${schema}"`)
  target.searchParams.set('options',`-c search_path=${schema}`)
  // A one-connection pool exposes any connection retained over model/storage awaits.
  const pool=new Pool({connectionString:target.toString(),max:1});pools.push(pool)
  for(const statement of DDL)await pool.query(statement)
  async function insert(table:string,record:Record<string,unknown>){
    assert.match(table,/^[a-z_]+$/)
    const keys=Object.keys(record);assert.ok(keys.every(key=>/^[a-zA-Z][a-zA-Z0-9]*$/.test(key)))
    await pool.query(`INSERT INTO ${table}(${keys.map(key=>`"${key}"`).join(',')}) VALUES(${keys.map((_,i)=>`$${i+1}`).join(',')})`,keys.map(key=>record[key]))
  }
  const f=registeredComparisonFixture(),c=f.context
  await insert('issues',{id:f.request.issueId})
  await insert('improvement_benchmark_instances',c.instance)
  await insert('improvement_skill_candidates',c.metadata)
  await insert('improvement_skill_versions',c.baselineVersion)
  await insert('improvement_skill_versions',c.candidateVersion)
  await insert('factory_tasks',c.task)
  await insert('factory_candidates',c.factoryCandidate)
  await insert('agent_runs',c.sourceRun)
  await insert('improvement_skill_receipts',c.sourceReceipt)
  await insert('devices',{id:c.sourceRun.deviceId,ownerId:f.request.userId,enabled:true})
  await insert('agents',{id:c.instance.agentId,userId:f.request.userId,deviceId:c.sourceRun.deviceId,harness:c.instance.settings.harness})
  await insert('device_repos',{id:c.instance.repoId,userId:f.request.userId,deviceId:c.sourceRun.deviceId,repoPath:'/synthetic/case'})
  await insert('improvement_skill_evaluations',{id:c.evaluationId,instanceId:c.instanceId,userId:f.request.userId,proposalId:c.proposalId,candidateVersionId:c.candidateVersionId,scope:c.scope})
  for(const row of f.runs){
    await insert('agent_runs',row.run);await insert('improvement_skill_mounts',row.mount)
    await insert('improvement_skill_receipts',row.receipt);await insert('improvement_skill_selections',row.selection)
    if(row.purpose)await insert('improvement_skill_run_purposes',row.purpose)
    await insert('improvement_benchmark_runs',{runId:row.runId,instanceId:row.instanceId,evaluationId:row.evaluationId,caseId:row.caseId,arm:row.arm,versionId:row.versionId,userId:row.userId})
  }
  for(const document of f.documents){
    const{artifactId,runId,kind,...version}=document
    await insert('artifacts',{id:artifactId,userId:f.request.userId,issueId:f.request.issueId,runId,kind})
    await insert('artifact_versions',{artifactId,...version})
  }
  const { userId, issueId, evaluationId } = f.request
  let syntheticModelCalls = 0, allowed = true, answer = 'improved'
  let duringStorage: (() => Promise<void>) | undefined, duringDecision: (() => Promise<void>) | undefined
  const service = (enabled: boolean) => createSkillEvaluations(pool, {
    authorize: async (owner, issue) => allowed && owner === userId && issue === issueId,
    queue: async () => { throw Error('No Harness dispatch in a projection test') }, selectBaseline: async () => {}, selectVersion: async () => {},
    settings: async () => c.instance.settings,
    readObject: async (key, size) => {
      assert.equal(pool.idleCount, pool.totalCount)
      assert.equal(size, f.documents[1].size)
      await duringStorage?.()
      return f.readObject(key)
    },
    assess: createConfiguredSkillEvaluator(async (...args) => {
      syntheticModelCalls++
      assert.equal(pool.idleCount, pool.totalCount)
      assert.ok(typeof args[1] !== 'string')
      const { comparison } = JSON.parse(args[1].text)
      assert.deepEqual(comparison.tasks.map((task: {caseId:string}) => task.caseId), REPORT_BENCHMARK.evaluationCaseIds)
      assert.deepEqual([...comparison.baselineRuns, ...comparison.candidateRuns].map(row => row.runId), f.runs.map(row => row.runId))
      assert.equal(comparison.candidateCommitSha, c.metadata.commitSha)
      assert.equal(comparison.sourceCommit, c.instance.sourceCommit)
      assert.match(comparison.candidateRuns.at(-1).documents[0].text, /untrusted.invalid/)
      await duringDecision?.()
      return syntheticDecision(answer)(...args)
    }, { MIKKA_SKILL_MODEL_EVALUATION: enabled ? '1' : '0' }),
  })
  const off = service(false), on = service(true)
  const compare = () => on.compare(userId, evaluationId)
  const request = () => new Request('https://synthetic.invalid/api/self-improvement', { method:'POST',
    headers:{origin:'https://synthetic.invalid','content-type':'application/json'},
    body:JSON.stringify({action:'compare_evaluation',evaluationId}) })
  const store = {} as Parameters<typeof handleImprovement>[0]

  await t.test('disabled model and incomplete judgments leave the append-only slot free', async () => {
    const response = await handleImprovement(store, request(), userId, undefined, undefined, undefined, off)
    assert.equal(response.status, 200)
    const pending = await response.json()
    assert.equal(pending.semantic.reason, 'decision_model_disabled')
    assert.equal(pending.semantic.improved, null)
    assert.equal(pending.passed, false)
    assert.equal(syntheticModelCalls, 0)
    const tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      await assert.rejects(off.passingEvaluation(tx, userId, c.proposalId, c.candidateVersionId, evaluationId), /sourceRequired/)
    } finally { await tx.query('ROLLBACK'); tx.release() }
    answer = 'unknown'
    assert.equal((await compare()).semantic.reason, 'decision_unknown')
    answer = 'improved'
    duringStorage = async () => { throw Error('unavailable') }
    assert.equal((await compare()).semantic.reason, 'trusted_comparison_unavailable')
    duringStorage = undefined
    assert.equal(syntheticModelCalls, 1)
    assert.equal((await pool.query('SELECT * FROM improvement_evaluation_results')).rowCount, 0)
  })

  await t.test('foreign or stale run, session, version, task and assignment evidence blocks storage and billing', async () => {
    const [first, second] = f.runs, last = f.runs.at(-1)!
    const reads = f.readKeys.length
    const corruptions: [string, string, unknown, unknown][] = [
      ['UPDATE improvement_benchmark_instances SET "definitionDigest"=$2 WHERE id=$1', c.instanceId, '0'.repeat(64), c.instance.definitionDigest],
      ['UPDATE improvement_skill_evaluations SET scope=$2 WHERE id=$1', evaluationId, { ...c.scope, sourceCommit:c.metadata.commitSha }, c.scope],
      ['UPDATE factory_candidates SET sha=$2 WHERE id=$1', c.factoryCandidate.id, 'c'.repeat(40), c.factoryCandidate.sha],
      ['UPDATE factory_tasks SET status=$2 WHERE id=$1', c.task.id, 'revoked', c.task.status],
      ['UPDATE improvement_benchmark_runs SET "caseId"=$2 WHERE "runId"=$1', first.runId, second.caseId, first.caseId],
      ['UPDATE improvement_benchmark_runs SET "instanceId"=$2 WHERE "runId"=$1', last.runId, randomUUID(), c.instanceId],
      ['UPDATE improvement_skill_selections SET "deviceId"=$2 WHERE "runId"=$1', first.runId, randomUUID(), first.selection.deviceId],
      ['UPDATE improvement_skill_receipts SET receipt=$2 WHERE "runId"=$1', first.runId, { ...first.receipt.receipt, id:randomUUID() }, first.receipt.receipt],
      ['UPDATE improvement_skill_receipts SET id=$2 WHERE "runId"=$1', c.sourceRun.id, randomUUID(), c.sourceReceipt.id],
      ['UPDATE improvement_skill_mounts SET "receiptId"=$2 WHERE "runId"=$1', first.runId, second.receipt.id, first.receipt.id],
      ['UPDATE improvement_skill_mounts SET "mountedAt"=$2 WHERE "runId"=$1', first.runId, new Date(0), first.mount.mountedAt],
      ['UPDATE improvement_skill_run_purposes SET "evaluationId"=$2 WHERE "runId"=$1', last.runId, randomUUID(), evaluationId],
      ['UPDATE agent_runs SET prompt=$2 WHERE id=$1', first.runId, 'altered fixed task', first.run.prompt],
      ['UPDATE agent_runs SET "stopRequestedAt"=$2 WHERE id=$1', first.runId, new Date(), null],
      ['UPDATE agent_runs SET "userId"=$2 WHERE id=$1', first.runId, 'foreign', userId],
      ['UPDATE agent_runs SET report=$2 WHERE id=$1', first.runId, { ...first.run.report, summary:'x'.repeat(8193) }, first.run.report],
    ]
    for (const [sql, id, bad, original] of corruptions) {
      assert.equal((await pool.query(sql, [id, bad])).rowCount, 1)
      await assert.rejects(compare(), /sourceRequired|sourceMismatch|runUnavailable|configurationDrift/, sql)
      await pool.query(sql, [id, original])
    }
    for (const session of [second.run.sessionId, first.run.sessionId]) {
      await pool.query('UPDATE agent_runs SET "sessionId"=$2 WHERE id=$1', [first.runId, session])
      await pool.query('UPDATE improvement_skill_mounts SET "sessionId"=$2 WHERE "runId"=$1', [first.runId, session])
      if (session === second.run.sessionId) await assert.rejects(compare(), /sourceMismatch/)
    }
    assert.equal(f.readKeys.length, reads)
    assert.equal(syntheticModelCalls, 1)
  })

  await t.test('recheck access and evidence after storage and decision without retaining the single database connection', async () => {
    const revoke = async () => { allowed = false }
    duringStorage = revoke
    await assert.rejects(compare(), /notFound/)
    allowed = true
    duringStorage = async () => {
      await pool.query(`UPDATE artifact_versions SET "createdAt"="createdAt"+interval '1 millisecond' WHERE "artifactId"=$1`, [f.documents[0].artifactId])
    }
    await assert.rejects(compare(), /sourceMismatch/)
    assert.equal(syntheticModelCalls, 1)
    duringStorage = undefined
    duringDecision = revoke
    await assert.rejects(compare(), /notFound/)
    allowed = true
    duringDecision = async () => {
      await pool.query('UPDATE factory_tasks SET "attemptId"=$2 WHERE id=$1', [c.task.id, randomUUID()])
    }
    await assert.rejects(compare(), /sourceMismatch/)
    await pool.query('UPDATE factory_tasks SET "attemptId"=$2 WHERE id=$1', [c.task.id, c.task.attemptId])
    duringDecision = undefined
    assert.equal((await pool.query('SELECT * FROM improvement_evaluation_results')).rowCount, 0)
  })

  const reads = f.readKeys.length, decisions = syntheticModelCalls
  const assessed = await handleImprovement(store, request(), userId, undefined, undefined, undefined, on)
  assert.equal(assessed.status, 200)
  const result = await assessed.json()
  assert.equal(result.kind, 'registered-skill-model-v1')
  assert.equal(result.passed, true)
  assert.equal(result.productionEligible, false)
  assert.equal(result.semantic.execution.providerGenerationId, 'synthetic-generation')
  assert.equal(result.semantic.baselineDigest, digest(BASELINE))
  assert.notEqual(result.semantic.baselineDigest, result.semantic.artifactBaselineSha256)
  assert.notEqual(result.semantic.candidateDigest, result.semantic.artifactCandidateSha256)
  assert.notEqual(result.semantic.evidenceDigest, result.evidenceDigest)
  assert.deepEqual(f.readKeys.slice(reads), [f.documents[1].storageKey])
  assert.equal(syntheticModelCalls, decisions + 1)

  await t.test('preserve the ordered historical SQL projection and replay without I/O', async () => {
    const { rows } = await pool.query(`SELECT b.*,r.status,r.report,r."sessionId",r."stopRequestedAt",r."finishedAt",r."deviceId",to_jsonb(m) AS mount
      FROM improvement_benchmark_runs b JOIN agent_runs r ON r.id=b."runId" AND r."userId"=b."userId"
      LEFT JOIN improvement_skill_mounts m ON m."runId"=b."runId" AND m."userId"=b."userId"
      WHERE b."evaluationId"=$1 AND b."userId"=$2 ORDER BY b.arm,b."caseId",b."runId"`, [evaluationId,userId])
    const { rows: documents } = await pool.query(`SELECT a.id AS "artifactId",a."runId",a.kind,v.version,v."storageKey",v."inlineContent",v.sha256,v.size,v."createdAt"
      FROM artifacts a JOIN artifact_versions v ON v."artifactId"=a.id ORDER BY a.id,v.version`)
    assert.equal(result.evidenceDigest, createHash('sha256').update(JSON.stringify({ rows, documents })).digest('hex'))
    await assert.rejects(pool.query('UPDATE improvement_evaluation_results SET digest=$1', ['forged']), /immutable/)
    assert.deepEqual(await off.compare(userId, evaluationId), result)
    assert.deepEqual(await compare(), result)
  })

  await t.test('a ninth assignment cannot vanish behind a missing mount or selection on replay', async () => {
    const tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      await tx.query(`INSERT INTO improvement_benchmark_runs("runId","instanceId","evaluationId","caseId",arm,"versionId","userId")
        VALUES($1,$2,$3,'extra','baseline',$4,$5)`, [c.sourceRun.id, c.instanceId, evaluationId, c.baselineVersion.id, userId])
      await assert.rejects(on.passingEvaluation(tx, userId, c.proposalId, c.candidateVersionId, evaluationId), /sourceRequired/)
    } finally { await tx.query('ROLLBACK'); tx.release() }
  })

  await pool.query(`UPDATE factory_tasks SET status='pending',stage='publish',revision=8 WHERE id=$1`, [c.task.id])
  const task = { ...c.task, status: 'pending' as const, stage: 'publish' as const, revision: 8 }
  const skills: SkillActivationDependencies = {
    readRegisteredCandidate: async (tx, owner) => {
      const version = await resolveSkillVersion(tx, owner, c.sourceRun, c.candidateVersionId)
      assert.ok(version.metadata)
      return { ...version, metadata: version.metadata }
    },
    passingEvaluation: on.passingEvaluation,
  }
  await t.test('a newer stale result blocks activation instead of selecting an older passing evaluation', async () => {
    const tx = await pool.connect()
    let fences = 0
    const input = activationInput(c, 'preview')
    const beforeWrite = async () => { fences++ }
    try {
      await tx.query('BEGIN')
      // The newer evaluation outlived its source run. Without a result it is still pending.
      const instanceId = randomUUID(), newer = randomUUID()
      await tx.query(`INSERT INTO improvement_benchmark_instances
        SELECT $1,"userId","issueId","agentId","repoId",$2,"sourceCommit","definitionDigest","instanceDigest",seed,settings
        FROM improvement_benchmark_instances WHERE id=$3`, [instanceId, randomUUID(), c.instanceId])
      await tx.query(`INSERT INTO improvement_skill_evaluations(id,"instanceId","userId","proposalId","candidateVersionId",scope)
        VALUES ($1,$2,$3,$4,$5,$6)`, [newer, instanceId, userId, c.proposalId, c.candidateVersionId, c.scope])
      const receipt = await activateSkill(tx, skills, task, input, beforeWrite)
      assert.equal(receipt.verifiedTarget.skill.evaluationId, evaluationId)
      const historical = { passed: true, evaluationId: newer }
      await tx.query('INSERT INTO improvement_evaluation_results VALUES($1,$2,$3)', [newer, historical, digest(historical)])
      await assert.rejects(activateSkill(tx, skills, task, input, beforeWrite), /notFound/)
      await assert.rejects(activateSkill(tx, skills, task, input, "inspect"), /notFound/)
      assert.equal(fences, 1)
    } finally { await tx.query('ROLLBACK'); tx.release() }
  })

  for (const environment of ["preview","production"]) await t.test(`activate and reconcile current evidence in ${environment}`, async () => {
    const tx = await pool.connect()
    let fences = 0
    const input = activationInput(c, environment)
    const beforeWrite = async () => { fences++ }
    try {
      await tx.query('BEGIN')
      input.authorization.binding.revision++
      await assert.rejects(activateSkill(tx, skills, task, input, beforeWrite), /factorySkillActivation/)
      input.authorization.binding.revision--
      await assert.rejects(activateSkill(tx, skills, task, input, "inspect"), /factorySkillActivation/)
      await assert.rejects(activateSkill(tx, skills, task, { ...input, candidate: { ...input.candidate, sha:'f'.repeat(40) } }, beforeWrite), /factorySkillActivation/)
      allowed = false
      await assert.rejects(activateSkill(tx, skills, task, input, beforeWrite), /notFound/)
      allowed = true
      const receipt = await activateSkill(tx, skills, task, input, beforeWrite)
      checkedSkillReceipt(receipt, input)
      assert.equal(receipt.verifiedTarget.skill.sha256, c.candidateVersion.artifact.sha256)
      assert.equal(receipt.verifiedTarget.skill.evaluationId, evaluationId)
      assert.deepEqual((await activateSkill(tx, skills, task, input, "inspect")).reference, receipt.reference)
      assert.equal((await tx.query('SELECT * FROM improvement_skill_lifecycle')).rowCount, 1)
      await tx.query(`INSERT INTO improvement_skill_lifecycle(id,"versionId","userId",operation) VALUES($1,$2,$3,'withdraw')`, [randomUUID(), c.candidateVersionId, userId])
      await assert.rejects(activateSkill(tx, skills, task, input, "inspect"), /runUnavailable/)
      await assert.rejects(activateSkill(tx, skills, task, input, beforeWrite), /runUnavailable/)
      assert.equal(fences, 1)
    } finally { await tx.query('ROLLBACK'); tx.release() }
  })
  assert.equal(f.readKeys.length, reads + 1)
  assert.equal(syntheticModelCalls, decisions + 1)
  await pool.query('UPDATE improvement_skill_mounts SET "sessionId"=$2 WHERE "runId"=$1',[f.runs[0].runId,'tampered-synthetic-session'])
  await assert.rejects(compare(),/sourceMismatch/)
  await pool.query('UPDATE devices SET enabled=false WHERE id=$1',[c.sourceRun.deviceId])
  await assert.rejects(compare(),/runUnavailable/)
  assert.equal((await pool.query('SELECT * FROM improvement_evaluation_results')).rowCount,1)
  console.info(JSON.stringify({retainedSchema:schema,scope:'new synthetic projection only',historicalSqlReplay:false,
    syntheticModelCalls,realModelCalls:0,actualHarnessDispatch:false,productionAcceptance:false}))
})
