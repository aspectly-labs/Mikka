import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import { issues, runCaptures } from '../../lib/db/schema'
import { withPoolTransaction } from '../../lib/db/pool-transaction'
import { createFactoryApprovals } from '../../lib/factory/approval'
import type { FactoryAuthorize, FactoryTask } from '../../lib/factory/approval-dependencies'
import type { FactoryHuman } from '../../lib/factory/approval-contract'
import { handleFactoryApproval } from '../../lib/factory/approval-http'
import { factoryBinding } from '../../lib/factory/contract'
import type { createFactoryStore } from '../../lib/factory/store'
import { digest } from '../../lib/factory/evidence'
import type { SkillActivationDependencies } from '../../lib/self-improvement/activation'
import { lockSkillScope, resolveSkillVersion } from '../../lib/self-improvement/registry'
import { registeredComparisonFixture } from '../support/self-improvement/registered-comparison-fixture'

interface ApprovalFixture {
  pool: Pool
  actor: FactoryHuman
  issueId: string
  agentId: string
  authorize: FactoryAuthorize
  store: ReturnType<typeof createFactoryStore>
  prepare(stage?: string, environment?: string, repository?: string): Promise<{ task: FactoryTask }>
}

/** Use the migrated approval fixture. Registration and the judgment are synthetic
 * inputs. The human gate, candidate readback, lifecycle and result use real SQL. */
export async function exerciseSkillApproval(t: TestContext, fixture: ApprovalFixture) {
  const { pool, actor, agentId, issueId, authorize, store, prepare } = fixture
  const { userId } = actor
  const db = drizzle(pool)
  const repoId = randomUUID()
  const skills: SkillActivationDependencies = {
    async readRegisteredCandidate(tx, owner, taskId, candidateId) {
      await lockSkillScope(tx, owner, issueId, repoId)
      const { rows: [row] } = await tx.query(`SELECT "versionId" FROM improvement_skill_candidates
        WHERE "factoryTaskId"=$1 AND "candidateId"=$2 AND "userId"=$3`, [taskId, candidateId, owner])
      const current = await resolveSkillVersion(tx, owner, { issueId, agentId, deviceRepoId: repoId }, row.versionId)
      assert.ok(current.metadata)
      return { ...current, metadata: current.metadata }
    },
    async passingEvaluation(tx, owner, proposal, version, evaluation) {
      const { rows: [record] } = await tx.query(`SELECT r.* FROM improvement_evaluation_results r
        JOIN improvement_skill_evaluations e ON e.id=r."evaluationId"
        WHERE e.id=$1 AND e."userId"=$2 AND e."proposalId"=$3 AND e."candidateVersionId"=$4`,
        [evaluation, owner, proposal, version])
      assert.ok(record.result.passed)
      return record
    },
  }
  const service = createFactoryApprovals(pool, authorize, store, skills)
  const origin = 'https://fixture.invalid'
  const post = (taskId: string, operation: string, input: unknown, human = actor) =>
    handleFactoryApproval(service, { actor: human, authorization: null, method: 'POST', taskId, origin,
      url: origin + '/api/factory/tasks/' + taskId + '/approval', body: { operation, input } })

  async function candidate() {
    const { context: c } = registeredComparisonFixture()
    const { task } = await prepare('approval', 'local-contract', c.metadata.repository)
    const { manifest, binding, evidence } = await service.evidence(actor, task.id)
    const { baselineVersion, candidateVersion, instance, instanceId, proposalId, evaluationId } = c
    const scope = { issueId, agentId, repoId, candidateId: task.candidateId, factoryTaskId: task.id }
    const judgment = { passed: true, scope, semantic: { artifactCandidateSha256: candidateVersion.artifact.sha256 } }
    await pool.query(`INSERT INTO improvement_scorers(digest,id,version,definition) VALUES('fixture','fixture',1,'{}') ON CONFLICT DO NOTHING`)
    await pool.query(`INSERT INTO improvement_proposals(id,"userId",bucket,fingerprint,"issueId","scorerDigest",candidate,result,status)
      VALUES($1,$2,'fixture',$3,$4,'fixture','{}','{}','awaiting_model_candidate')`, [proposalId, userId, randomUUID(), issueId])
    for (const v of [baselineVersion, candidateVersion])
      await pool.query('INSERT INTO improvement_skill_versions(id,artifact,markdown) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [v.id, v.artifact, v.markdown])
    await pool.query(`INSERT INTO improvement_skill_candidates("versionId","userId","issueId","agentId","repoId","proposalId","factoryTaskId",
      "candidateId",repository,"commitSha",path,"baselineVersionId") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [candidateVersion.id,userId,issueId,agentId,repoId,proposalId,task.id,task.candidateId,
        manifest.candidate.repository,manifest.candidate.sha,c.metadata.path,baselineVersion.id])
    await pool.query(`INSERT INTO improvement_benchmark_instances(id,"userId","issueId","agentId","repoId","sourceRunId","sourceCommit",
      "definitionDigest","instanceDigest",seed,settings) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [instanceId,userId,issueId,agentId,repoId,instance.sourceRunId,instance.sourceCommit,instance.definitionDigest,instance.instanceDigest,instance.seed,instance.settings])
    await pool.query(`INSERT INTO improvement_skill_evaluations(id,"instanceId","userId","proposalId","candidateVersionId",scope)
      VALUES($1,$2,$3,$4,$5,$6)`, [evaluationId,instanceId,userId,proposalId,candidateVersion.id,scope])
    await pool.query('INSERT INTO improvement_evaluation_results("evaluationId",result,digest) VALUES($1,$2,$3)', [evaluationId,judgment,digest(judgment)])
    const request = { binding, eventId: randomUUID(), candidate: manifest.candidate, action: 'activate_skill',
      target: 'mikka-builtin:run-report', targetEnvironment: 'preview' }
    const activations = async () => (await pool.query(`SELECT * FROM improvement_skill_lifecycle WHERE "versionId"=$1`, [candidateVersion.id])).rows
    return { task, request, evidence, manifest, activations, versionId: candidateVersion.id, approve: () => post(task.id, 'approve', request) }
  }

  await t.test('an interrupted activation rolls back approval and Skill together; concurrent retries apply once', async () => {
    const { task, request, approve, activations } = await candidate()
    await pool.query(`CREATE FUNCTION interrupt_activation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'interrupted after lifecycle insert'; END; $$;
      CREATE TRIGGER interrupt AFTER INSERT ON improvement_skill_lifecycle FOR EACH ROW EXECUTE FUNCTION interrupt_activation()`)
    try { await assert.rejects(approve(), /interrupted after lifecycle insert/) }
    finally { await pool.query('DROP TRIGGER interrupt ON improvement_skill_lifecycle; DROP FUNCTION interrupt_activation()') }
    const before = await service.ledger(actor, task.id)
    assert.deepEqual(before.binding, request.binding)
    assert.deepEqual([before.approvals.length, before.publications.length, (await activations()).length], [0, 0, 0])
    const [first, ...others] = await Promise.all(Array.from({ length: 5 }, approve))
    assert.equal(first.status, 200, JSON.stringify(first.body))
    for (const other of [...others, await approve()]) assert.deepEqual(other, first)
    const saved = await service.ledger(actor, task.id)
    assert.equal(saved.approvals.length, 1)
    assert.equal(saved.publications.length, 1)
    const [publication] = saved.publications
    const rows = await activations()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].publicationId, publication.id)
    assert.equal(rows[0].approvalId, saved.approvals[0].id)
    assert.equal(publication.status, 'succeeded')
    const inspect = await post(task.id, 'reconcile', { ...publication.request, publicationId: publication.id })
    assert.deepEqual({ ...inspect.body, approvalId: rows[0].approvalId }, first.body)
    assert.equal((await post(task.id, 'approve', request, { ...actor, sessionId: randomUUID() })).status, 401)
    assert.deepEqual((await post(task.id, 'approve', { ...request, targetEnvironment: 'production' })).body, { error: 'factoryReplayMismatch' })
    await pool.query('UPDATE factory_approvals SET "revokedAt"=now() WHERE id=$1', [rows[0].approvalId])
    assert.deepEqual((await approve()).body, { error: 'factoryApprovalInvalid' })
  })

  await t.test('missing visual evidence commits the blocked outcome without an activation', async () => {
    const { task, approve, activations, evidence } = await candidate()
    await db.update(runCaptures).set({ status: 'failed' })
      .where(and(eq(runCaptures.userId, userId), eq(runCaptures.runId, evidence[0].runId)))
    assert.deepEqual((await approve()).body, { error: 'factory_visual_evidence_required' })
    const row = await pool.query('SELECT status FROM factory_tasks WHERE id=$1', [task.id])
    assert.equal(row.rows[0].status, 'blocked')
    assert.equal((await activations()).length, 0)
  })
  // The old server could commit approval and reservation before activation.
  // Materialize those records through the real stage gates on a migrated DB.
  async function reserved(status: 'reserved' | 'uncertain') {
    const c = await candidate()
    const { task, request, evidence } = c
    const approvalId = randomUUID(), publicationId = randomUUID()
    const expiresAt = new Date(Date.now() - 60_000).toISOString()
    const publish = await withPoolTransaction(pool, async tx => {
      await tx.query(`INSERT INTO factory_approvals (id,"taskId","candidateId","attemptId","userId","principalId",
          "humanSessionId","eventId",request,candidate,action,target,evidence,"approvedRevision","publishAttemptId","publishRevision","expiresAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$4,$14,$15)`,
        [approvalId,task.id,task.candidateId,task.attemptId,userId,'session:' + actor.sessionId,actor.sessionId,request.eventId,
          { ...request, expiresAt },request.candidate,request.action,request.target,JSON.stringify(c.manifest),task.revision,expiresAt])
      const approved = await store.apply(userId, request.binding, request.eventId, {
        action: 'finish', status: 'passed', reason: 'Human approval', evidence, output: { approvalId },
      }, tx)
      const next = await store.apply(userId, factoryBinding(approved.task), randomUUID(), {
        action: 'advance', stage: 'publish', reason: 'Pre-cutover reservation',
      }, tx)
      const binding = factoryBinding(next.task)
      const prior = { binding, approvalId, eventId: randomUUID(), action: request.action,
        target: request.target, targetEnvironment: request.targetEnvironment }
      await tx.query('UPDATE factory_approvals SET "publishAttemptId"=$2,"publishRevision"=$3 WHERE id=$1',
        [approvalId, binding.attemptId, binding.revision])
      await tx.query(`INSERT INTO factory_publications (id,"approvalId","taskId","candidateId",action,target,"eventId",request,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [publicationId,approvalId,task.id,task.candidateId,prior.action,prior.target,prior.eventId,prior,status])
      return prior
    })
    return { ...c, publish, publicationId, inspect: () => post(task.id, 'reconcile', { ...publish, publicationId }) }
  }

  await t.test('an existing reservation may finish once with the original key, even after legacy expiry', async () => {
    const { task, request, publish, publicationId, approve, activations } = await reserved('reserved')
    const retry = (input: unknown) => post(task.id, 'publish', input)
    const ownedIssue = and(eq(issues.userId, userId), eq(issues.id, issueId))
    await db.update(issues).set({ content: { attrs: { mikka: { deletedAt: new Date().toISOString() } } } }).where(ownedIssue)
    try { assert.equal((await approve()).status, 404) }
    finally { await db.update(issues).set({ content: {} }).where(ownedIssue) }
    assert.deepEqual((await retry({ ...publish, eventId: request.eventId })).body, { error: 'factoryReplayMismatch' })
    assert.deepEqual((await retry({ ...publish, targetEnvironment: 'production' })).body, { error: 'factoryApprovalInvalid' })
    assert.equal((await activations()).length, 0)
    const [published, replay] = await Promise.all([retry({ ...publish, eventId: randomUUID() }), approve()])
    assert.equal(published.status, 200, JSON.stringify(published.body))
    assert.deepEqual(replay.body, { ...published.body, approvalId: publish.approvalId })
    assert.deepEqual((await activations()).map(row => row.publicationId), [publicationId])
  })

  await t.test('an uncertain publication can verify a prior activation but cannot create one', async () => {
    const { task, versionId, publish, publicationId, inspect, approve, activations } = await reserved('uncertain')
    assert.equal((await approve()).status, 409)
    assert.deepEqual((await inspect()).body, { error: 'factorySkillActivationEvidenceRequired' })
    assert.equal((await activations()).length, 0)
    await pool.query(`INSERT INTO improvement_skill_lifecycle (id,"userId","issueId","repoId","versionId",operation,"publicationId","approvalId")
      VALUES ($1,$2,$3,$4,$5,'activate',$6,$7)`, [randomUUID(),userId,issueId,repoId,versionId,publicationId,publish.approvalId])
    const prior = await activations()
    const observed = await inspect()
    assert.equal(observed.status, 200, JSON.stringify(observed.body))
    assert.deepEqual(await inspect(), observed)
    assert.deepEqual(await activations(), prior)
    assert.equal((await service.ledger(actor, task.id)).publications[0].status, 'succeeded')
  })

  await t.test('STOP prevents an old reservation from activating or reconciling', async () => {
    const { publish, approve, inspect, activations } = await reserved('reserved')
    await store.apply(userId, publish.binding, randomUUID(), { action: 'cancel', reason: 'Owner stopped' })
    for (const operation of [approve, inspect]) assert.deepEqual((await operation()).body, { error: 'factoryStopped' })
    assert.equal((await activations()).length, 0)
  })
  return { service, candidate }
}
