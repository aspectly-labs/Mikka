import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { base, head, targetText, retainedDeliverySuite, url } from '../../tests/helpers/factory-retained-delivery'
import { factoryBinding } from './dispatch'
import { handleFactory } from './http'
import { factoryCheckAssignment } from './checks'
import { approvalEvidence } from './evidence'
import { factoryEventId } from './event-id'
import { retainedDeliverableForRecovery } from './deliverable-recovery'
import { readDeliverableSnapshotReceipt, resolveFactoryCandidateSha } from './deliverable-snapshot'

test('legacy delivery snapshot recovery binds a fresh live observation without rewriting the successful producer or failed review', { skip: !url, timeout: 180_000 }, async t => {
  await retainedDeliverySuite(t, async ({ pool, fixture }) => {
    for (const stage of ['question', 'lease', 'pause', 'handoff']) await t.test(`custody is rechecked after a real lock wait (${stage})`, async sub => {
      const f = await fixture(sub), control = await pool.connect()
      const admission = stage === 'question' || stage === 'lease'
      const locked = Promise.withResolvers<void>(), replacement = randomUUID()
      const hold = async () => {
        await control.query('BEGIN')
        if (stage !== 'handoff') await control.query('SELECT 1 FROM thread_machines WHERE "runId"=$1 FOR UPDATE', [f.oldReviewId])
        else {
          await pool.query(`UPDATE thread_machines SET "workerLeaseUntil"=clock_timestamp()+interval '5 seconds' WHERE "runId"=$1`, [f.oldReviewId])
          await control.query('LOCK TABLE factory_candidates IN SHARE MODE')
        }
        locked.resolve()
      }
      if (stage === 'pause') f.run.mock.mockImplementationOnce(async () => {
        await hold()
        return f.output()
      })
      const service = f.human(admission ? async scope => {
        await hold()
        return f.observe(scope)
      } : f.observer({ duringObservation: stage === 'handoff' ? hold : undefined }))
      const pending = handleFactory(service, f.request)
      try {
        await Promise.race([locked.promise, pending.then(() => assert.fail('observer did not reach the lock'))])
        const { rows: [{ pid }] } = await control.query('SELECT pg_backend_pid() AS pid')
        await sub.waitFor(async () => {
          const waiting = await pool.query('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))', [pid])
          assert.ok(waiting.rowCount, 'expected the observer or final candidate insert to wait on our lock')
        }, { timeout: 5_000 })
        if (stage === 'question') await control.query('UPDATE factory_questions SET revision=revision+1 WHERE id=$1', [f.question.id])
        if (stage === 'lease') await control.query(`UPDATE thread_machines SET "workerLeaseId"=$2,"workerLeaseUntil"=clock_timestamp()+interval '1 minute' WHERE "runId"=$1`, [f.oldReviewId, replacement])
        if (stage === 'pause') await control.query('UPDATE thread_machines SET "workerLeaseUntil"=clock_timestamp() WHERE "runId"=$1', [f.oldReviewId])
        if (stage === 'handoff') await control.query('SELECT pg_sleep(greatest(0,extract(epoch FROM ("workerLeaseUntil"-clock_timestamp())))) FROM thread_machines WHERE "runId"=$1', [f.oldReviewId])
        await control.query('COMMIT')
        assert.equal((await pending).status, 409)
        if (admission) assert.equal(f.providerState.mock.callCount(), 0)
        if (stage === 'lease') assert.equal((await pool.query('SELECT "workerLeaseId" FROM thread_machines WHERE "runId"=$1', [f.oldReviewId])).rows[0].workerLeaseId, replacement)
        assert.equal(f.pause.mock.callCount(), stage === 'handoff' ? 1 : 0)
        assert.equal(f.counts().dispatchCount, 0)
        assert.equal((await f.store.read('owner', f.task.id)).candidates.length, 1)
        assert.equal((await pool.query('SELECT 1 FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.request.body.eventId])).rowCount, 0)
      } finally {
        await control.query('ROLLBACK')
        control.release()
        await pending
      }
    })

    await t.test('single-review retained delivery on an additive image hands off the observed snapshot without rewriting old evidence', async sub => {
      const f = await fixture(sub, 'single-review')
      await pool.query('UPDATE thread_machines SET "snapshotId"=$2,"templateKind"=$3 WHERE "runId"=$1', [f.oldReviewId, 'retired-derived-desktop', 'desktop'])
      const before = await f.historical()
      assert.equal(f.task.route.flowVersion, 2)
      const response = await handleFactory(f.human(), f.request)
      assert.equal(response.status, 200)
      const result = response.body as Awaited<ReturnType<typeof f.store.read>>
      assert.equal(result.task.stage, 'approval')
      assert.equal(result.task.status, 'pending')
      assert.equal(result.attempts.filter(a => a.stage === 'review').length, 1)
      assert.equal(result.attempts.filter(a => a.stage === 'verify').length, 0)
      assert.notEqual(result.task.candidateId, f.oldCandidateId)
      assert.deepEqual(f.counts(), { observedCount: 1, releaseCount: 1, dispatchCount: 0, startCount: 0 })
      const candidate = result.candidates.find(c => c.id === result.task.candidateId)!
      assert.equal(await resolveFactoryCandidateSha(pool, result.task, candidate, null), head)
      const client = await pool.connect()
      try {
        const accepted = await approvalEvidence(client, result.task)
        assert.deepEqual(accepted.manifest.artifacts.map(a => a.stage), ['execute'])
        assert.deepEqual(accepted.captures.map(a => a.runId), [f.producerRunId])
        assert.equal(accepted.manifest.artifacts[0].deliverableSnapshotSha, head)
        assert.equal(accepted.manifest.reviewHistory?.length, 1)
        assert.equal(accepted.manifest.reviewHistory![0].candidateId, f.oldCandidateId)
        assert.equal(accepted.manifest.reviewHistory![0].status, 'waiting')
        assert.equal(accepted.manifest.reviewHistory![0].appliesToCurrentCandidate, false)
        assert.ok(accepted.evidence.every(a => a.candidateId === candidate.id))
      } finally { client.release() }
      assert.deepEqual(await f.historical(), before)
    })

    await t.test('Owner snapshot retry refuses missing producer media before creating a candidate or handing off', async sub => {
      const f = await fixture(sub, 'single-review')
      await pool.query('DELETE FROM run_captures WHERE "runId"=$1', [f.producerRunId])
      const before = await f.historical()
      const service = f.human()
      const response = await handleFactory(service, f.request)
      assert.equal(response.status, 409)
      assert.ok(response.body && typeof response.body === 'object' && 'error' in response.body)
      assert.equal(response.body.error, 'factory_visual_evidence_required')
      const blocked = await f.store.read('owner', f.task.id)
      assert.equal(blocked.task.stage, 'review')
      assert.equal(blocked.task.status, 'blocked')
      assert.equal(blocked.task.candidateId, f.oldCandidateId)
      assert.equal(blocked.task.attemptId, f.oldReviewAttemptId)
      assert.equal(blocked.candidates.length, 1)
      assert.equal(blocked.attempts.filter(a => a.stage === 'approval').length, 0)
      assert.equal(blocked.refusal?.code, 'factory_visual_evidence_required')
      const current = blocked.attempts.find(a => a.id === f.oldReviewAttemptId)!
      assert.deepEqual(current.output.evidenceGate, { code: 'factory_visual_evidence_required', candidateId: f.oldCandidateId })
      const after = await f.historical()
      for (const key of ['runs', 'questions', 'candidate', 'receipts'] as const) assert.deepEqual(after[key], before[key])
      assert.deepEqual(after.attempts.filter(a => a.row.id !== f.oldReviewAttemptId), before.attempts.filter(a => a.row.id !== f.oldReviewAttemptId))
      const previousAttempt = before.attempts.find(a => a.row.id === f.oldReviewAttemptId)!.row
      const blockedAttempt = after.attempts.find(a => a.row.id === f.oldReviewAttemptId)!.row
      assert.deepEqual(blockedAttempt, { ...previousAttempt, output: { ...previousAttempt.output, evidenceGate: current.output.evidenceGate } },
        'only the current attempt receives the refusal; its prior result remains unchanged')
      const receipt = (await pool.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.request.body.eventId])).rows[0]
      assert.equal(receipt.request.kind, 'owner_deliverable_snapshot_recovery')
      assert.equal(receipt.result.snapshotRecovery, undefined)
      assert.equal(receipt.result.task.status, 'blocked')
      assert.deepEqual(f.counts(), { observedCount: 1, releaseCount: 1, dispatchCount: 0, startCount: 0 })
      const machine = (await pool.query('SELECT state,"workerLeaseId","workerLeaseUntil" FROM thread_machines WHERE "runId"=$1', [f.oldReviewId])).rows[0]
      assert.deepEqual(machine, { state: 'paused', workerLeaseId: null, workerLeaseUntil: null })
      assert.deepEqual(await handleFactory(service, f.request), response, 'the refused retry replays without another VM observation')
      assert.deepEqual(f.counts(), { observedCount: 1, releaseCount: 1, dispatchCount: 0, startCount: 0 })
    })

    await t.test('Owner Retry uses the original producer, makes one immutable receipt and independent candidate, and reaches real approval gates', async sub => {
      const f = await fixture(sub), before = await f.historical()
      assert.equal(await resolveFactoryCandidateSha(pool, f.task, { id: f.oldCandidateId, kind: 'deliverable' }, null), null, 'an old baseline/checkpoint alone supplies no delivery SHA')
      const service = f.human()
      const recovered = await handleFactory(service, f.request)
      assert.equal(recovered.status, 200)
      const result = recovered.body as Awaited<ReturnType<typeof f.store.read>>
      assert.notEqual(result.task.candidateId, f.oldCandidateId)
      assert.equal(result.task.stage, 'review')
      assert.equal(result.task.status, 'running')
      assert.deepEqual(await f.historical(), before)
      assert.deepEqual(f.counts(), { observedCount: 1, releaseCount: 1, dispatchCount: 1, startCount: 1 })
      assert.deepEqual(await handleFactory(service, f.request), recovered, 'receipt replay performs no VM read or dispatch')
      assert.deepEqual(f.counts(), { observedCount: 1, releaseCount: 1, dispatchCount: 1, startCount: 1 })
      assert.equal((await handleFactory(service, { ...f.request, body: { ...f.request.body, reason: 'different intent' } })).status, 409)
      const candidate = result.candidates.find(c => c.id === result.task.candidateId)!
      assert.equal(candidate.runId, f.producerRunId)
      assert.equal(candidate.sha, null)
      assert.equal(candidate.kind, 'deliverable')
      assert.equal((await f.questions.read('owner', f.question.id)).status, 'superseded')
      assert.deepEqual(await f.historical(), before, 'GET derives superseded without updating the old question')
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM factory_attempts WHERE "taskId"=$1 AND stage=\'execute\'', [f.task.id])).rows[0].n, 2, 'only the historical origin and producer execute attempts exist')
      for (const stage of ['review', 'verify'] as const) {
        const task = (await f.store.read('owner', f.task.id)).task
        assert.equal(task.stage, stage)
        const run = (await pool.query('SELECT r.* FROM agent_runs r JOIN factory_attempts a ON a."runId"=r.id WHERE a.id=$1', [task.attemptId])).rows[0]
        const assignment = await factoryCheckAssignment(pool, 'owner', run.id)
        assert.equal(assignment.baseBranch, head)
        assert.equal(assignment.policy.readOnly, true)
        assert.equal(run.continuesRunId, null)
        assert.equal(run.questionContinuation, null)
        assert.ok(run.prompt.includes(targetText), 'the exact saved Owner answer reaches the new independent check')
        assert.ok(run.prompt.indexOf('85 UTF-8 bytes') < run.prompt.indexOf('Historical original target was 56 bytes.'))
        const sessionId = `fresh-${stage}-${run.id}`
        await pool.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"sessionId"=$2,"startedAt"=now()-interval '1 minute',"finishedAt"=clock_timestamp(),report=$3 WHERE id=$1`, [run.id, sessionId, JSON.stringify({ check: { sha: head, readOnly: true }, verify: { status: 'not_run' }, filesChanged: [], criteria: [{ text: '85-byte exact target', passed: true, evidence: 'Synthetic isolated database check observation' }] })])
        const finishedAt = (await pool.query('SELECT "finishedAt" FROM agent_runs WHERE id=$1', [run.id])).rows[0].finishedAt
        const done = await f.store.apply('owner', factoryBinding(task), randomUUID(), { action: 'finish', status: 'passed', reason: 'Synthetic independent check', output: {}, evidence: [{ artifact: `run-report:${run.id}`, kind: 'report', runId: run.id, sessionId, candidateId: candidate.id, sha: null, environment: candidate.environment, recordedAt: finishedAt.toISOString() }] })
        const next = await f.store.apply('owner', factoryBinding(done.task), randomUUID(), { action: 'advance', stage: stage === 'review' ? 'verify' : 'approval', reason: 'Independent checks complete' })
        if (stage === 'review') await f.checkDispatch('owner', { binding: factoryBinding(next.task), agentId: f.agentId, deviceRepoId: f.repoId })
      }
      const ready = (await f.store.read('owner', f.task.id)).task, client = await pool.connect()
      try {
        const accepted = await approvalEvidence(client, ready)
        assert.deepEqual(accepted.manifest.artifacts.map(entry => entry.stage), ['execute', 'review', 'verify'])
        assert.deepEqual(accepted.captures.map(entry => entry.runId), [f.producerRunId])
        const producerEvidence = accepted.manifest.artifacts[0]
        assert.equal(producerEvidence.runId, f.producerRunId)
        assert.equal(producerEvidence.completionRecoveryEventId, f.completionEventId)
        assert.equal(producerEvidence.completionEventId, factoryEventId('run-completion', f.producerRunId))
        assert.equal(producerEvidence.deliverableSnapshotRecoveryEventId, f.request.body.eventId)
        assert.equal(producerEvidence.originalEvidenceCandidateId, f.oldCandidateId)
        assert.equal(producerEvidence.deliverableSnapshotSha, head)
        assert.match(producerEvidence.deliverableSnapshotReceiptDigest!, /^[a-f0-9]{64}$/)
        assert.equal(new Set(accepted.manifest.artifacts.map(entry => entry.sessionId)).size, 3)
        assert.deepEqual(await f.historical(), before)
        // A normal later write-path status projection must not invalidate the
        // immutable snapshot proof or mutate the original answered question.
        await f.questions.record('owner', f.oldReviewId)
        assert.equal((await pool.query('SELECT status FROM factory_questions WHERE id=$1', [f.question.id])).rows[0].status, 'superseded')
        assert.equal((await readDeliverableSnapshotReceipt(client, ready, candidate.id))?.snapshot.head, head)
        await approvalEvidence(client, ready)
        const original = (await f.historical()).questions.find(row => row.row.id === f.originalQuestionId)
        assert.deepEqual(original, before.questions.find(row => row.row.id === f.originalQuestionId))
        const corruptions: [string, unknown[]][] = [
          ['DELETE FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.completionEventId]],
          [`UPDATE factory_events SET request=jsonb_set(request,'{scope,producerRunId}',to_jsonb($3::text)) WHERE "taskId"=$1 AND "eventId"=$2`, [f.task.id, f.request.body.eventId, randomUUID()]],
          [`UPDATE factory_events SET request=jsonb_set(request,'{scope,sourceEventId}',to_jsonb($3::text)) WHERE "taskId"=$1 AND "eventId"=$2`, [f.task.id, f.request.body.eventId, randomUUID()]],
          [`UPDATE factory_events SET result=jsonb_set(result,'{snapshotRecovery,snapshot,diffSha256}',to_jsonb($3::text)) WHERE "taskId"=$1 AND "eventId"=$2`, [f.task.id, f.request.body.eventId, 'd'.repeat(64)]],
          [`UPDATE factory_questions SET context='changed immutable original question' WHERE id=$1`, [f.question.id]],
          [`UPDATE agent_runs SET report=jsonb_set(report,'{summary}','"rewritten report"') WHERE id=$1`, [f.producerRunId]],
        ]
        for (const [sql, args] of corruptions) {
          await client.query('BEGIN')
          try { await client.query(sql, args); await assert.rejects(approvalEvidence(client, ready), /factoryDeliverableSnapshotUnavailable|factoryIndependentEvidenceRequired/) }
          finally { await client.query('ROLLBACK') }
        }
      } finally { client.release() }
    })

    await t.test('a concurrent duplicate never observes or dispatches twice, and replays the committed result afterward', async sub => {
      const f = await fixture(sub)
      let enter!: () => void, proceed!: () => void
      const entered = new Promise<void>(resolve => { enter = resolve })
      const released = new Promise<void>(resolve => { proceed = resolve })
      const service = f.human(f.observer({ duringObservation: async () => { enter(); await released } }))
      const first = handleFactory(service, f.request)
      try {
        await Promise.race([entered, first.then(() => { throw new Error('First request ended before reaching the observer') })])
        const concurrent = await handleFactory(service, f.request)
        assert.equal(concurrent.status, 409)
        assert.equal(f.counts().observedCount, 1)
      } finally { proceed() }
      const finished = await first
      assert.equal(finished.status, 200)
      assert.deepEqual(await handleFactory(service, f.request), finished)
      assert.deepEqual(f.counts(), { observedCount: 1, releaseCount: 1, dispatchCount: 1, startCount: 1 })
    })

    await t.test('only the successful unverified question producer receives the exact legacy journal allowance', async sub => {
      const f = await fixture(sub), client = await pool.connect()
      try {
        const eligible = await retainedDeliverableForRecovery(client, f.task)
        assert.deepEqual(eligible?.scope.legacyQuestionSubmission, { questionId: f.originalQuestionId, continuesRunId: f.originId })
        const changes: [string, unknown[]][] = [
          [`UPDATE agent_runs SET kind='plan' WHERE id=$1`, [f.producerRunId]],
          [`UPDATE agent_runs SET "agentDefinition"=jsonb_set("agentDefinition",'{readOnly}','true') WHERE id=$1`, [f.producerRunId]],
          [`UPDATE agent_runs SET report=jsonb_set(report,'{verify,status}','"passed"') WHERE id=$1`, [f.producerRunId]],
          [`UPDATE agent_runs SET report=report||'{"publish":{"pushed":true}}'::jsonb WHERE id=$1`, [f.producerRunId]],
          [`UPDATE agent_runs SET "continuesRunId"=NULL WHERE id=$1`, [f.producerRunId]],
          [`UPDATE agent_runs SET "continuesRunId"=id WHERE id=$1`, [f.producerRunId]],
          [`UPDATE agent_runs SET "questionContinuation"=jsonb_set("questionContinuation",'{questionId}','"invalid"') WHERE id=$1`, [f.producerRunId]],
          [`UPDATE agent_runs SET "questionContinuation"=jsonb_set("questionContinuation",'{requireSessionResume}','false') WHERE id=$1`, [f.producerRunId]],
          [`UPDATE agent_runs SET status='stopped' WHERE id=$1`, [f.producerRunId]],
        ]
        for (const [sql, args] of changes) {
          await client.query('BEGIN')
          try {
            await client.query(sql, args)
            assert.equal((await retainedDeliverableForRecovery(client, f.task))?.scope.legacyQuestionSubmission, undefined, sql)
          } finally { await client.query('ROLLBACK') }
        }
        assert.equal(f.counts().observedCount, 0)
      } finally { client.release() }
    })

    for (const fault of ['owner', 'revision', 'answered', 'active', 'lease', 'passed', 'accepted', 'uncertain_operation', 'existing_snapshot'] as const) await t.test(`eligibility refuses ${fault} before VM observation`, async sub => {
      const f = await fixture(sub)
      if (fault === 'answered') await pool.query('UPDATE factory_questions SET "answerId"=$2 WHERE id=$1', [f.question.id, randomUUID()])
      if (fault === 'active') await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","deviceId","deviceRepoId",status,prompt) VALUES($1,'owner',$2,$3,$4,$5,'queued','Competing fixture run')`, [randomUUID(), f.task.issueId, f.agentId, f.deviceId, f.repoId])
      if (fault === 'lease') await pool.query(`UPDATE thread_machines SET "workerLeaseId"=$2,"workerLeaseUntil"=now()+interval '1 minute' WHERE "runId"=$1`, [f.oldReviewId, randomUUID()])
      if (fault === 'passed') await pool.query(`UPDATE factory_attempts SET status='passed' WHERE id=$1`, [f.oldReviewAttemptId])
      if (fault === 'accepted') await pool.query(`INSERT INTO factory_deliverable_acceptances(id,"taskId","candidateId","userId","sessionId","eventId") VALUES($1,$2,$3,'owner','fixture-human',$4)`, [randomUUID(), f.task.id, f.oldCandidateId, randomUUID()])
      if (fault === 'uncertain_operation') await pool.query(`INSERT INTO operation_ledger("operationId","ownerId","workspaceId",binding,"idempotencyKey",status,"attemptToken","runId") VALUES($1,'owner',$2,$3,$4,'uncertain',$5,$6)`, [randomUUID(), f.workspaceId, JSON.stringify({ executionRunId: f.producerRunId, action: 'fixture_external_write' }), `snapshot-uncertain:${randomUUID()}`, randomUUID(), f.producerRunId])
      if (fault === 'existing_snapshot') await pool.query(`UPDATE agent_runs SET report=report||jsonb_build_object('deliverableCommit',$2::text) WHERE id=$1`, [f.producerRunId, head])
      const before = await f.historical()
      const request = fault === 'owner' ? { ...f.request, userId: 'foreign' } : fault === 'revision' ? { ...f.request, body: { ...f.request.body, binding: { taskId: f.task.id, revision: f.task.revision + 1 } } } : f.request
      const result = await handleFactory(f.human(), request)
      assert.ok([404, 409].includes(result.status), fault)
      assert.equal(f.counts().observedCount, 0)
      assert.deepEqual(await f.historical(), before)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM factory_candidates WHERE "taskId"=$1', [f.task.id])).rows[0].n, 1)
    })

    for (const fault of ['hash', 'baseline', 'session', 'vm', 'dirty', 'stale_time'] as const) await t.test(`an invalid fresh observation (${fault}) rolls back and releases only its lease`, async sub => {
      const f = await fixture(sub), before = await f.historical()
      const observe = f.observer({ changeSnapshot: snapshot => {
        if (fault === 'hash') snapshot.diffSha256 = 'd'.repeat(64)
        if (fault === 'baseline') snapshot.head = base
        if (fault === 'session') snapshot.sessionId = 'substituted-session'
        if (fault === 'vm') snapshot.sandboxId = 'another-machine'
        if (fault === 'dirty') Object.assign(snapshot, { clean: false })
        if (fault === 'stale_time') snapshot.observedAt = new Date(Date.now() - 10 * 60_000).toISOString()
      } })
      const result = await handleFactory(f.human(observe), f.request)
      assert.equal(result.status, 409)
      assert.deepEqual(await f.historical(), before)
      assert.equal(f.counts().releaseCount, 1)
      assert.equal(f.counts().dispatchCount, 0)
      assert.equal((await pool.query('SELECT "workerLeaseId" FROM thread_machines WHERE "runId"=$1', [f.oldReviewId])).rows[0].workerLeaseId, null)
    })

    for (const fault of ['task_revision', 'question_revision', 'checkpoint', 'producer_predecessor', 'producer_question', 'lease_transfer', 'operation_transfer', 'sandbox_transfer'] as const) await t.test(`final CAS refuses ${fault} drift after provider I/O`, async sub => {
      const f = await fixture(sub)
      const replacement = randomUUID()
      const observe = f.observer({ duringObservation: async () => {
        if (fault === 'task_revision') await pool.query('UPDATE factory_tasks SET revision=revision+1 WHERE id=$1', [f.task.id])
        if (fault === 'question_revision') await pool.query('UPDATE factory_questions SET revision=revision+1 WHERE id=$1', [f.question.id])
        if (fault === 'checkpoint') await pool.query('UPDATE run_checkpoints SET "updatedAt"=now() WHERE "runId"=$1', [f.producerRunId])
        if (fault === 'producer_predecessor') await pool.query('UPDATE agent_runs SET "continuesRunId"=$2 WHERE id=$1', [f.producerRunId, f.oldReviewId])
        if (fault === 'producer_question') await pool.query(`UPDATE agent_runs SET "questionContinuation"=jsonb_set("questionContinuation",'{questionId}',to_jsonb($2::text)) WHERE id=$1`, [f.producerRunId, randomUUID()])
        if (fault === 'operation_transfer') await pool.query('UPDATE thread_machines SET "operationId"=$2 WHERE "runId"=$1', [f.oldReviewId, replacement])
        if (fault === 'sandbox_transfer') await pool.query('UPDATE thread_machines SET "sandboxId"=$2 WHERE "runId"=$1', [f.oldReviewId, replacement])
        if (fault === 'lease_transfer') await pool.query('UPDATE thread_machines SET "workerLeaseId"=$2 WHERE "runId"=$1', [f.oldReviewId, replacement])
      } })
      const result = await handleFactory(f.human(observe), f.request)
      assert.equal(result.status, 409)
      assert.equal(f.counts().dispatchCount, 0)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM factory_candidates WHERE "taskId"=$1', [f.task.id])).rows[0].n, 1)
      assert.equal((await pool.query(`SELECT count(*)::int AS n FROM factory_events WHERE "taskId"=$1 AND request->>'kind'='owner_deliverable_snapshot_recovery'`, [f.task.id])).rows[0].n, 0)
      if (fault === 'operation_transfer' || fault === 'sandbox_transfer') assert.ok((await pool.query('SELECT "workerLeaseId" FROM thread_machines WHERE "runId"=$1', [f.oldReviewId])).rows[0].workerLeaseId)
      if (fault === 'lease_transfer') assert.equal((await pool.query('SELECT "workerLeaseId" FROM thread_machines WHERE "runId"=$1', [f.oldReviewId])).rows[0].workerLeaseId, replacement, 'cleanup cannot clear a replacement owner lease')
    })

    await t.test('failed normal review admission rolls back candidate, receipt and attempt; the same Owner retry can recover later', async sub => {
      const f = await fixture(sub), before = await f.historical()
      await assert.rejects(handleFactory(f.human(f.observer(), true), f.request), /Synthetic check admission unavailable/)
      assert.deepEqual(await f.historical(), before)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM factory_candidates WHERE "taskId"=$1', [f.task.id])).rows[0].n, 1)
      assert.equal((await pool.query(`SELECT count(*)::int AS n FROM factory_events WHERE "taskId"=$1 AND request->>'kind'='owner_deliverable_snapshot_recovery'`, [f.task.id])).rows[0].n, 0)
      assert.equal((await handleFactory(f.human(), f.request)).status, 200)
      assert.equal(f.counts().observedCount, 2)
      assert.equal(f.counts().startCount, 1)
      assert.deepEqual(await f.historical(), before)
    })

    await t.test('browser JSON cannot provide a candidate SHA or host snapshot', async sub => {
      const f = await fixture(sub), before = await f.historical()
      assert.equal((await handleFactory(f.human(), { ...f.request, body: { ...f.request.body, snapshot: { head } } })).status, 422)
      assert.equal(f.counts().observedCount, 0)
      assert.deepEqual(await f.historical(), before)
    })
  })
})
