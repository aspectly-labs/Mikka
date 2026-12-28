import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { head, targetHash, retainedDeliverySuite, url } from '../../tests/helpers/factory-retained-delivery'
import { handleFactory } from './http'
import { configureFactoryCheck, producerCommandObservations } from './checks'
import { readDeliverableSnapshotReceipt } from './deliverable-snapshot'

test('isolated PG: direct question recovery exposes historical native observations without rewriting or passing the producer', { skip: !url, timeout: 180_000 }, async t => {
  await retainedDeliverySuite(t, async ({ pool, fixture }) => {
    const f = await fixture(t, 'native')
    const recovered = await handleFactory(f.human(), f.request)
    assert.equal(recovered.status, 200)
    const result = recovered.body as Awaited<ReturnType<typeof f.store.read>>
    const candidate = { id: result.task.candidateId!, executionSha: head, producerExecution: { runId: f.producerRunId, sessionId: 'original-native-session' } }
    const read = async (tx: Pick<PoolClient, 'query'> = pool, selected = candidate) => JSON.parse((await producerCommandObservations(tx, result.task, selected)).text)
    const history = async (tx: Pick<PoolClient, 'query'> = pool) => ({
      original: await f.historical(),
      task: (await tx.query('SELECT to_jsonb(t) AS row FROM factory_tasks t WHERE id=$1', [f.task.id])).rows,
      attempts: (await tx.query('SELECT to_jsonb(a) AS row FROM factory_attempts a WHERE "taskId"=$1 ORDER BY id', [f.task.id])).rows,
      candidates: (await tx.query('SELECT to_jsonb(c) AS row FROM factory_candidates c WHERE "taskId"=$1 ORDER BY id', [f.task.id])).rows,
      chunks: (await tx.query('SELECT to_jsonb(c) AS row FROM run_chunks c WHERE "runId"=ANY($1::uuid[]) ORDER BY id', [[f.historyRunId, f.producerRunId]])).rows,
    })
    assert.ok(await readDeliverableSnapshotReceipt(pool, result.task, candidate.id))
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM factory_attempts WHERE "taskId"=$1 AND stage=\'execute\' AND output->>\'requestEpoch\' IS NULL', [f.task.id])).rows[0].n, 3, 'legacy attempts really have no epoch field; the host recovery receipt is the explicit proof')

    await t.test('an independent check may use the receipt-bound predecessor as the same execution, with frozen source provenance', async () => {
      const { rows: [attempt] } = await pool.query('SELECT output,"runId" FROM factory_attempts WHERE id=$1', [result.task.attemptId]);
      const { rows: [review] } = await pool.query('SELECT prompt FROM agent_runs WHERE id=$1', [attempt.runId]);
      assert.match(review.prompt, /earlier segment of this same execution/);
      assert.doesNotMatch(review.prompt, /cannot satisfy a requirement for fresh execution/);
      assert.deepEqual(attempt.output.check.questionCommandSources.map((source: { runId: string; outputChunkId: string }) =>
        [source.runId, source.outputChunkId]), [[f.historyRunId, f.outputId]]);
    });

    const executionAssignment = (prompt: string) => {
      const lines = prompt.split('\n')
      const index = lines.findIndex(line => line.startsWith('Host-recorded producer execution assignment ('))
      assert.ok(index >= 0)
      return JSON.parse(lines[index + 1])
    }

    await t.test('the check receives the real native claim separately from the frozen selection and unknown provider model', async () => {
      const { rows: [attempt] } = await pool.query('SELECT "runId" FROM factory_attempts WHERE id=$1', [result.task.attemptId])
      const { rows: [review] } = await pool.query('SELECT prompt FROM agent_runs WHERE id=$1', [attempt.runId])
      const observed = executionAssignment(review.prompt)
      assert.equal(observed.runId, f.producerRunId)
      assert.equal(observed.sessionId, 'original-native-session')
      assert.equal(observed.observedModel, null, 'requested model must never fill a missing provider observation')
      assert.deepEqual(observed.subscription, { bindingId: f.bindingId, route: 'codex_cli', modelId: 'gpt-5.6-luna' })
      assert.deepEqual(observed.nativeClaim, { bindingId: f.bindingId, connectionId: f.connectionId,
        connectionRevision: 2, route: 'codex_cli', modelId: 'gpt-5.6-luna' })
      assert.equal(observed.apiClaim, false)
      assert.doesNotMatch(review.prompt, /synthetic-credential-name|synthetic-subject|secretDigest|accessSecretName/)
      assert.match(review.prompt, /A null observedModel remains unknown/)
      assert.match(review.prompt, /Missing or conflicting required routing evidence remains unverified/)
    })

    await t.test('a frozen subscription cannot invent a native claim and actual API use remains visible', async () => {
      const tx = await pool.connect()
      try {
        await tx.query('BEGIN')
        const { rows: [attempt] } = await tx.query('SELECT "runId" FROM factory_attempts WHERE id=$1', [result.task.attemptId])
        await tx.query('DELETE FROM byos_native_runs WHERE "runId"=$1', [f.producerRunId])
        await tx.query('INSERT INTO model_api_key_runs("runId","keyId") VALUES($1,$2)', [f.producerRunId, randomUUID()])
        await configureFactoryCheck(tx, { ...result.task, status: 'pending' }, attempt.runId)
        const { rows: [review] } = await tx.query('SELECT prompt FROM agent_runs WHERE id=$1', [attempt.runId])
        const observed = executionAssignment(review.prompt)
        assert.equal(observed.subscription.bindingId, f.bindingId)
        assert.equal(observed.nativeClaim, null, 'only a persisted receipt may supply native claim evidence')
        assert.equal(observed.apiClaim, true, 'do not infer no API use from the frozen subscription')
        assert.equal(observed.observedModel, null)
      } finally {
        await tx.query('ROLLBACK')
        tx.release()
      }
    })

    await t.test('a real migrated legacy graph exposes only the direct inherited pair with explicit failed-source attribution', async () => {
      const before = await history(), observed = await read()
      assert.deepEqual(observed.records, [], '390 has no new persisted command; inherited observations never fill that array')
      assert.ok(Array.isArray(observed.inheritedRecords), 'direct recovery history must be a separate typed collection')
      assert.equal(observed.inheritedRecords.length, 1)
      const inherited = observed.inheritedRecords[0]
      assert.equal(inherited.inherited, true)
      assert.equal(inherited.sourceRunId, f.historyRunId)
      assert.equal(inherited.sourceSessionId, 'original-native-session')
      assert.equal(inherited.sourceStatus, 'failed')
      assert.equal(inherited.sourceStopReason, 'error')
      assert.equal(inherited.recoveryEventId, f.recoveryEventId)
      assert.equal(inherited.snapshotRecoveryEventId, f.request.body.eventId)
      assert.equal(inherited.questionId, f.originalQuestionId)
      assert.equal(inherited.answerId, f.answerId)
      assert.equal(inherited.requestEpoch, f.sourceEventId)
      assert.equal(inherited.candidateSha, head)
      assert.equal(inherited.inputChunkId, f.inputId)
      assert.equal(inherited.outputChunkId, f.outputId)
      assert.equal(inherited.seq, 79)
      assert.equal(inherited.toolName, 'bash')
      assert.deepEqual(inherited.input, { command: 'wc -c DELIVERY.txt && sha256sum DELIVERY.txt && git rev-parse HEAD' })
      assert.equal(inherited.outputType, 'tool-output-available')
      assert.deepEqual(inherited.output, { exitCode: 0, output: `85 DELIVERY.txt\n${targetHash} DELIVERY.txt\n${head}\npassword=[REDACTED]` })
      assert.ok(Date.parse(inherited.observedAt) >= Date.parse(inherited.inputObservedAt))
      assert.doesNotMatch(JSON.stringify(observed), /fixture-secret-must-not-leak/)
      assert.equal(Object.hasOwn(inherited, 'passed'), false)
      assert.deepEqual(await history(), before, 'the read leaves old rows and the current task unchanged')
      assert.deepEqual(f.counts(), { observedCount: 1, releaseCount: 1, dispatchCount: 1, startCount: 1 }, 'reading history performs no observer or worker work')
    })

    const corruptions: [string, string, unknown[]][] = [
      ['missing receipt', 'DELETE FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.recoveryEventId]],
      ['duplicate receipt', 'INSERT INTO factory_events("taskId","eventId",request,result,"createdAt") SELECT "taskId",$3,request,result,"createdAt" FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.recoveryEventId, randomUUID()]],
      ['wrong history run', `UPDATE factory_events SET result=jsonb_set(result,'{historyRunId}',to_jsonb($3::text)) WHERE "taskId"=$1 AND "eventId"=$2`, [f.task.id, f.recoveryEventId, f.originId]],
      ['wrong original execute attempt', `UPDATE factory_events SET result=jsonb_set(result,'{task,attemptId}',to_jsonb($3::text)) WHERE "taskId"=$1 AND "eventId"=$2`, [f.task.id, f.recoveryEventId, result.task.attemptId]],
      ['wrong explicit epoch', `UPDATE factory_events SET result=jsonb_set(result,'{task,sourceEventId}',to_jsonb($3::text)) WHERE "taskId"=$1 AND "eventId"=$2`, [f.task.id, f.recoveryEventId, randomUUID()]],
      ['wrong source attempt stage', `UPDATE factory_attempts SET stage='spec' WHERE id=$1`, [f.historyAttemptId]],
      ['wrong source attempt status', `UPDATE factory_attempts SET status='passed' WHERE id=$1`, [f.historyAttemptId]],
      ['wrong source attempt session', 'UPDATE factory_attempts SET "sessionId"=$2 WHERE id=$1', [f.historyAttemptId, 'different-native-session']],
      ['wrong producer attempt session', 'UPDATE factory_attempts SET "sessionId"=$2 WHERE id=$1', [f.producerAttemptId, 'different-native-session']],
      ['wrong source run session', 'UPDATE agent_runs SET "sessionId"=$2 WHERE id=$1', [f.historyRunId, 'different-native-session']],
      ['wrong canonical answer', `UPDATE factory_questions SET answer=jsonb_set(answer,'{input,text}','"changed without an authenticated fingerprint"') WHERE id=$1`, [f.originalQuestionId]],
      ['missing source actual claim', 'DELETE FROM byos_native_runs WHERE "runId"=$1', [f.historyRunId]],
      ['missing producer actual claim', 'DELETE FROM byos_native_runs WHERE "runId"=$1', [f.producerRunId]],
      ['wrong actual source binding', 'UPDATE byos_native_runs SET "bindingId"=$2 WHERE "runId"=$1', [f.historyRunId, f.alternateBindingId]],
      ['wrong frozen source binding', `UPDATE agent_runs SET "agentDefinition"=jsonb_set("agentDefinition",'{subscription,bindingId}',to_jsonb($2::text)) WHERE id=$1`, [f.historyRunId, f.alternateBindingId]],
      ['wrong execution binding owner', 'UPDATE byos_bindings SET "ownerId"=$2 WHERE id=$1', [f.bindingId, 'different-owner']],
      ['wrong execution binding workspace', 'UPDATE byos_bindings SET "workspaceId"=$2 WHERE id=$1', [f.bindingId, randomUUID()]],
      ['wrong execution binding consumer', 'UPDATE byos_bindings SET "consumerId"=$2 WHERE id=$1', [f.bindingId, randomUUID()]],
      ['wrong actual bound model', 'UPDATE byos_bindings SET "modelId"=$2 WHERE id=$1', [f.bindingId, 'different-model']],
      ['wrong connection owner', 'UPDATE byos_connections SET "ownerId"=$2 WHERE id=$1', [f.connectionId, 'different-owner']],
      ['wrong connection revision', 'UPDATE byos_connections SET epoch=epoch+1 WHERE id=$1', [f.connectionId]],
      ['wrong source device', 'UPDATE agent_runs SET "deviceId"=NULL WHERE id=$1', [f.historyRunId]],
      ['wrong source repository', 'UPDATE agent_runs SET "deviceRepoId"=NULL WHERE id=$1', [f.historyRunId]],
      ['wrong source base', 'UPDATE agent_runs SET "baseBranch"=$2 WHERE id=$1', [f.historyRunId, 'different-base']],
      ['wrong source worktree', 'UPDATE agent_runs SET "worktreePath"=$2 WHERE id=$1', [f.historyRunId, '/different-worktree']],
      ['source cancellation', 'UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1', [f.historyRunId]],
      ['different current candidate', 'UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1', [f.task.id, f.oldCandidateId]],
      ['command predates answer', `UPDATE run_chunks SET "createdAt"=now()-interval '124 minutes' WHERE id=$1`, [f.inputId]],
      ['output follows source finish', `UPDATE run_chunks SET "createdAt"=now()-interval '120 minutes' WHERE id=$1`, [f.outputId]],
      ['unpaired tool result', `UPDATE run_chunks SET chunk=jsonb_set(chunk,'{toolCallId}','"another-call"') WHERE id=$1`, [f.outputId]],
    ]
    for (const [name, sql, args] of corruptions) await t.test(name + ' provides no inherited evidence', async () => {
      const tx = await pool.connect()
      await tx.query('BEGIN')
      try {
        await tx.query(sql, args)
        const before = (await tx.query('SELECT to_jsonb(t) AS row FROM factory_tasks t WHERE id=$1', [f.task.id])).rows
        assert.deepEqual((await read(tx)).inheritedRecords, [])
        assert.deepEqual((await tx.query('SELECT to_jsonb(t) AS row FROM factory_tasks t WHERE id=$1', [f.task.id])).rows, before, 'the refusal is read-only before rollback')
      } finally { await tx.query('ROLLBACK'); tx.release() }
    })

    for (const malformed of ['missing output', 'duplicate output']) await t.test(malformed + ' makes the whole predecessor command collection incomplete', async () => {
      const tx = await pool.connect()
      await tx.query('BEGIN')
      try {
        const id = malformed === 'missing output' ? f.inputId : f.outputId
        await tx.query(`INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt")
          SELECT $2,"runId",1000,CASE WHEN $3 THEN jsonb_set(chunk,'{toolCallId}','"unfinished-command"') ELSE chunk END,"createdAt"
          FROM run_chunks WHERE id=$1`, [id, randomUUID(), malformed === 'missing output'])
        const observed = await read(tx)
        assert.deepEqual(observed.inheritedRecords, [])
        assert.equal(observed.inheritedRecordsOmitted, true, 'a remaining complete command cannot disguise an incomplete set')
      } finally { await tx.query('ROLLBACK'); tx.release() }
    })

    await t.test('truncated native payloads never become usable inherited evidence or disclose their tail', async () => {
      const tx = await pool.connect()
      await tx.query('BEGIN')
      try {
        await tx.query(`UPDATE run_chunks SET chunk=jsonb_set(chunk,'{output,output}',to_jsonb($2::text)) WHERE id=$1`, [f.outputId, 'x'.repeat(6100) + 'password=truncated-fixture-secret'])
        const observed = await read(tx)
        assert.deepEqual(observed.records, [])
        assert.deepEqual(observed.inheritedRecords, [])
        assert.equal(observed.inheritedRecordsOmitted, true)
        assert.doesNotMatch(JSON.stringify(observed), /truncated-fixture-secret/)
      } finally { await tx.query('ROLLBACK'); tx.release() }
    })

    for (const budget of [
      { name: 'more than 32 complete pairs', added: 32, outputCharacters: 0 },
      { name: 'complete pairs whose aggregate exceeds 12k', added: 2, outputCharacters: 4000 },
    ]) await t.test(budget.name + ' omit the entire inherited collection', async () => {
      const tx = await pool.connect()
      await tx.query('BEGIN')
      try {
        if (budget.outputCharacters) await tx.query(`UPDATE run_chunks SET chunk=jsonb_set(chunk,'{output,output}',to_jsonb($2::text)) WHERE id=$1`, [f.outputId, 'x'.repeat(budget.outputCharacters)])
        for (let index = 0; index < budget.added; index++) {
          for (const [id, offset] of [[f.inputId, 0], [f.outputId, 1]] as const) await tx.query(`INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt")
            SELECT $2,"runId",$3,jsonb_set(chunk,'{toolCallId}',to_jsonb($4::text)),"createdAt" FROM run_chunks WHERE id=$1`,
          [id, randomUUID(), 1000 + index * 2 + offset, 'historical-budget-' + index])
        }
        const { rows: [size] } = await tx.query(`SELECT count(*)::int AS pairs,
            max(length((chunk->'output')::text))::int AS "largestOutput"
          FROM run_chunks WHERE "runId"=$1 AND chunk->>'type'='tool-output-available'`, [f.historyRunId])
        assert.equal(size.pairs, budget.added + 1)
        assert.ok(size.largestOutput < 6000, 'every individual payload is complete and below the truncation limit')
        if (budget.outputCharacters) assert.ok(size.pairs <= 32, 'the aggregate limit is exercised without reaching the pair-count limit')
        const observed = await read(tx)
        assert.deepEqual(observed.records, [])
        assert.deepEqual(observed.inheritedRecords, [])
        assert.equal(observed.inheritedRecordsOmitted, true)
      } finally { await tx.query('ROLLBACK'); tx.release() }
    })

    await t.test('a reported failed command stays failed data, never a synthesized pass', async () => {
      const tx = await pool.connect()
      await tx.query('BEGIN')
      try {
        await tx.query(`UPDATE run_chunks SET chunk=jsonb_set(chunk,'{output,exitCode}','7') WHERE id=$1`, [f.outputId])
        const observed = await read(tx)
        assert.deepEqual(observed.records, [])
        assert.equal(observed.inheritedRecords[0].output.exitCode, 7)
        assert.equal(Object.hasOwn(observed.inheritedRecords[0], 'passed'), false)
      } finally { await tx.query('ROLLBACK'); tx.release() }
    })

    await t.test('a changed original producer attempt status invalidates the canonical snapshot evidence', async () => {
      const tx = await pool.connect()
      await tx.query('BEGIN')
      try {
        await tx.query(`UPDATE factory_attempts SET status='passed' WHERE id=$1`, [f.producerAttemptId])
        await assert.rejects(read(tx), /factoryDeliverableSnapshotUnavailable/)
      } finally { await tx.query('ROLLBACK'); tx.release() }
    })

    await t.test('a corrupted current snapshot is refused before any historical evidence can be relied on', async () => {
      const tx = await pool.connect()
      await tx.query('BEGIN')
      try {
        await tx.query(`UPDATE factory_events SET result=jsonb_set(result,'{snapshotRecovery,snapshot,diffSha256}',to_jsonb($3::text)) WHERE "taskId"=$1 AND "eventId"=$2`, [f.task.id, f.request.body.eventId, 'd'.repeat(64)])
        await assert.rejects(read(tx), /factoryDeliverableSnapshotUnavailable/)
      } finally { await tx.query('ROLLBACK'); tx.release() }
    })
  })
})
