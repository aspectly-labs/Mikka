import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import { issues, runCaptures } from '../../lib/db/schema'
import { createFactoryApprovals } from '../../lib/factory/approval'
import type { FactoryAuthorize, FactoryTask } from '../../lib/factory/approval-dependencies'
import type { FactoryHuman } from '../../lib/factory/approval-contract'
import { handleFactoryApproval } from '../../lib/factory/approval-http'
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
    return { task, request, evidence, activations, approve: () => post(task.id, 'approve', request) }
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
    // Simulate a refused insert after activation. No reservation can precede the lifecycle record.
    await pool.query(`CREATE FUNCTION refuse_publication() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status <> 'succeeded' OR NEW.receipt IS NULL OR NEW."finishedAt" IS NULL OR NOT EXISTS (
          SELECT 1 FROM improvement_skill_lifecycle WHERE "publicationId"=NEW.id AND "approvalId"=NEW."approvalId"
        ) THEN RAISE EXCEPTION 'publication before verified activation'; END IF;
        RETURN NULL;
      END; $$;
      CREATE TRIGGER refuse_publication BEFORE INSERT ON factory_publications FOR EACH ROW EXECUTE FUNCTION refuse_publication()`)
    try { assert.deepEqual(await approve(), { status: 409, body: { error: 'factoryPublicationAlreadyClaimed' } }) }
    finally { await pool.query('DROP TRIGGER refuse_publication ON factory_publications; DROP FUNCTION refuse_publication()') }
    assert.deepEqual(await service.ledger(actor, task.id), before)
    assert.deepEqual(await activations(), [])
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
    const { action, target, targetEnvironment } = request
    const read = { binding: saved.binding, eventId: randomUUID(), action, target, targetEnvironment,
      approvalId: rows[0].approvalId, publicationId: publication.id }
    const inspect = await post(task.id, 'reconcile', read)
    assert.equal(inspect.status, 200, JSON.stringify(inspect.body))
    assert.deepEqual({ ...inspect.body, approvalId: read.approvalId }, first.body)
    assert.deepEqual(await post(task.id, 'reconcile', { ...publication.request, publicationId: publication.id }), inspect)
    assert.deepEqual(await activations(), rows)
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
  await t.test('readback requires the owned current Skill, its exact target and a verified result', async () => {
    const { task, request, approve, activations } = await candidate()
    const approved = await approve()
    assert.equal(approved.status, 200)
    assert.ok('approvalId' in approved.body && 'publicationId' in approved.body && 'binding' in approved.body)
    const { approvalId, publicationId, binding } = approved.body
    const { action, target, targetEnvironment } = request
    const input = { binding: { taskId: task.id, revision: binding.revision }, eventId: randomUUID(), approvalId, publicationId,
      action, target, targetEnvironment }
    const read = (changes = {}, human = actor) => post(task.id, 'reconcile', { ...input, ...changes }, human)
    const rows = await activations()
    const original = await service.ledger(actor, task.id)
    const [publication] = original.publications
    const { receipt } = publication
    assert.deepEqual(await read(), { status: 200, body: { publicationId, binding, receipt } })
    assert.deepEqual((await read({ receipt })).body, { error: 'factoryInvalid' })
    assert.deepEqual((await read({ target: 'other' })).body, { error: 'factoryInvalid' })
    assert.deepEqual((await read({ targetEnvironment: 'production' })).body, { error: 'factoryReplayMismatch' })
    assert.deepEqual((await read({ publicationId: randomUUID() })).body, { error: 'factoryPublicationReceiptRequired' })
    assert.deepEqual((await read({ binding: request.binding })).body, { error: 'factoryStale' })
    assert.deepEqual((await read({ binding: { ...binding, candidateId: randomUUID() } })).body, { error: 'factoryStale' })
    assert.deepEqual((await read({ binding: { ...binding, attemptId: randomUUID() } })).body, { error: 'factoryStale' })
    assert.equal((await read({}, { ...actor, userId: 'foreign' })).status, 404)
    assert.equal((await read({}, { ...actor, sessionId: randomUUID() })).status, 401)
    const ownedIssue = and(eq(issues.userId, userId), eq(issues.id, issueId))
    await db.update(issues).set({ content: { attrs: { mikka: { deletedAt: new Date().toISOString() } } } }).where(ownedIssue)
    try {
      assert.equal((await approve()).status, 404)
      assert.equal((await read()).status, 404)
    } finally { await db.update(issues).set({ content: {} }).where(ownedIssue) }
    await pool.query(`UPDATE factory_tasks SET status='cancelled' WHERE id=$1`, [task.id])
    for (const operation of [approve, read]) assert.deepEqual((await operation()).body, { error: 'factoryStopped' })
    assert.deepEqual(await service.ledger(actor, task.id), original)
    await pool.query(`UPDATE factory_tasks SET status='passed',"candidateId"=NULL WHERE id=$1`, [task.id])
    assert.deepEqual((await read()).body, { error: 'factoryStale' })
    await pool.query('UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1', [task.id, task.candidateId])
    await pool.query('UPDATE factory_approvals SET "revokedAt"=now() WHERE id=$1', [approvalId])
    assert.deepEqual((await read()).body, { error: 'factoryApprovalInvalid' })
    assert.deepEqual((await service.ledger(actor, task.id)).publications, original.publications)
    assert.deepEqual(await activations(), rows)
  })

  await t.test('neither approval replay nor reconciliation writes or trusts missing and mismatched receipts', async () => {
    const { task, approve, activations } = await candidate()
    assert.equal((await approve()).status, 200)
    const { publications: [publication], binding } = await service.ledger(actor, task.id)
    const { id, request, receipt } = publication
    const result = { publicationId: id, binding, receipt }
    const rows = await activations()
    const inspect = () => post(task.id, 'reconcile', { ...request, publicationId: id })
    // Fail even an attempted duplicate activation hidden by ON CONFLICT DO NOTHING.
    await pool.query(`CREATE FUNCTION forbid_activation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'replayed activation'; END; $$;
      CREATE TRIGGER forbid_activation BEFORE INSERT ON improvement_skill_lifecycle FOR EACH ROW EXECUTE FUNCTION forbid_activation()`)
    try {
      assert.deepEqual(await inspect(), { status: 200, body: result })
      assert.deepEqual(await approve(), { status: 200, body: { ...result, approvalId: request.approvalId } })
      await pool.query('UPDATE factory_publications SET "finishedAt"=NULL WHERE id=$1', [id])
      for (const operation of [approve, inspect])
        assert.deepEqual((await operation()).body, { error: 'factoryPublicationReceiptRequired' })
      await pool.query('UPDATE factory_publications SET "finishedAt"=$2 WHERE id=$1', [id, publication.finishedAt])
      const altered = structuredClone(receipt)
      altered.verifiedTarget.skill.bindingHash = 'f'.repeat(64)
      for (const [storedRequest, storedReceipt, storedResult] of [
        [request, null, result],
        [request, receipt, null],
        [request, receipt, { ...result, publicationId: randomUUID() }],
        [request, receipt, { ...result, binding: { ...binding, attemptId: randomUUID() } }],
        [request, receipt, { ...result, receipt: altered }],
        [request, altered, { ...result, receipt: altered }],
        [{ ...request, binding: { ...request.binding, candidateId: randomUUID() } }, receipt, result],
      ]) {
        await pool.query('UPDATE factory_publications SET request=$2,receipt=$3,result=$4 WHERE id=$1',
          [id, storedRequest, storedReceipt, storedResult])
        for (const operation of [approve, inspect]) assert.equal((await operation()).status, 409)
      }
      assert.deepEqual(await activations(), rows)
    } finally { await pool.query('DROP TRIGGER forbid_activation ON improvement_skill_lifecycle; DROP FUNCTION forbid_activation()') }
  })

  await t.test('stopping a pending Skill prevents activation', async () => {
    const { request, approve, activations } = await candidate()
    await store.apply(userId, request.binding, randomUUID(), { action: 'cancel', reason: 'Owner stopped' })
    assert.deepEqual((await approve()).body, { error: 'factoryStopped' })
    assert.equal((await activations()).length, 0)
  })
  return { service, candidate }
}
