import { seedFixtureWorkspace } from './task-workspace'
import { withFixtureAppDatabase, bindFixtureWorkspaceDatabase } from './workspace-database'
import { addFactoryVisualEvidence } from './factory-visual-evidence'
import { createFactoryStore } from '../../lib/factory/store'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { readFile, readdir } from 'node:fs/promises'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { Pool, type PoolClient, type QueryResultRow } from 'pg'
import { agentRuns, bots, issues, runCaptures, runCheckpoints } from '../../lib/db/schema'
import { orderMigrations } from '../../scripts/migration-order.mjs'
import { createTestDatabase, dropTestDatabase } from '../support/drop-test-database'
import { readOnlyRunPolicy, defaultRunPolicy } from '@mikka/protocol/agent-policy'

import { createFactoryDispatch, defaultFactoryDispatchAdapters, factoryBinding, type FactoryQueue } from '../../lib/factory/dispatch'
import { createFactoryHumanStore } from '../../lib/factory/human-store'
import { createFactoryQuestions } from '../../lib/factory/questions/store'
import { humanQuestionAnswerSchema, questionFingerprint } from '../../lib/factory/questions/contract'
import { factoryCheckGates } from '../../lib/factory/checks'
import { factoryCheckIndependent } from '../../lib/factory/check-independence'
import { sweepFactoryWatchdog } from '../../lib/factory/watchdog'
import { factoryEventId } from '../../lib/factory/event-id'
import { type ObserveRetainedDeliverable, type RetainedDeliverableSnapshot } from '../../lib/factory/deliverable-recovery'
import { disposableDatabase } from './e2e-target.mjs'
import { ownLiveRuntime } from '../support/live-runtime'
import { coordinatorWakeTransport } from '../../lib/coordinator/wake-after-commit'
import { createRetainedDeliverableObserver } from '../../lib/cloud-computer/retained-deliverable'
import { bindE2BResource } from '../../lib/secrets/e2b-resource'
import { environmentSnapshotScope } from '../../lib/secrets/e2b-runtime'
import { Sandbox } from 'e2b'
import { startExternalServices } from '../fakes/external-services.mjs'

export const url = process.env.E2E_DATABASE_URL
if (url || process.env.REQUIRE_DB === '1') assert.ok(disposableDatabase(), 'isolated database is required')

export const base = 'a'.repeat(40), head = 'b'.repeat(40)
const tree = 'c'.repeat(40)
export const targetText = 'factory-1146-codex-d8f3d3f2 resume-1146-recheck-6a265954\n7 - 4 = 3\nverified artifact\n'
export const targetHash = createHash('sha256').update(targetText).digest('hex')
const patch = Buffer.from(`diff --git a/DELIVERY.txt b/DELIVERY.txt\nnew file mode 100644\nindex 0000000..1f68b7b\n--- /dev/null\n+++ b/DELIVERY.txt\n@@ -0,0 +1,3 @@\n${targetText.split('\n').filter(Boolean).map(line => '+' + line).join('\n')}\n`)

const dialect = new PgDialect()
function fixtureQuery<T extends QueryResultRow>(q: Pick<PoolClient, 'query'>, statement: SQL) {
  const compiled = dialect.sqlToQuery(statement)
  return q.query<T>(compiled.sql, compiled.params)
}

/** Real migrated Factory history and custody. The only synthetic machine
 * responses come from the loopback E2B HTTP service. */
async function setup(t: TestContext) {
  const admin = new Pool({ connectionString: url, max: 1 })
  const database = `factory_delivery_${randomUUID().replaceAll('-', '')}_e2e`
  await createTestDatabase(admin, database, 'template0')
  const target = new URL(url!)
  target.pathname = '/' + database
  const pool = new Pool({ connectionString: target.toString(), max: 8, options: '-c jit=off -c join_collapse_limit=1' })
  let closeWorkspace: (() => Promise<void>) | undefined
  t.after(async () => {
    await closeWorkspace?.()
    await dropTestDatabase(admin, database, pool)
    await admin.end()
  })
  const services = await startExternalServices({ e2b: { geometry: { cpuCount: 2, memoryMB: 8192, lifecycle: { onTimeout: 'pause', autoResume: false } } } })
  t.after(() => services.close())
  const { apiKey, apiUrl, sandboxUrl, httpVersion } = services.e2bOptions
  t.mock.property(process, 'env', {
    ...process.env, MIKKA_DATABASE_URL: target.href, DATABASE_URL: target.href,
    MIKKA_FACTORY_ROUTING_ENABLED: '1', MIKKA_FACTORY_LIFECYCLE_ENABLED: '1',
    MIKKA_EDITION: 'community', E2B_API_KEY: apiKey, E2B_TEAM_ID: 'fixture',
    E2B_API_URL: apiUrl, E2B_SANDBOX_URL: sandboxUrl, E2B_HTTP_VERSION: httpVersion,
    HTTPS_PROXY: undefined, https_proxy: undefined,
  })
  // Keep the committed inbox and live notifications. The Coordinator consumer
  // would race teardown and is exercised by its own wake tests.
  const previousWake = coordinatorWakeTransport.wake
  coordinatorWakeTransport.wake = async () => undefined
  t.after(() => { coordinatorWakeTransport.wake = previousWake })
  const live = await ownLiveRuntime(t)
  closeWorkspace = await bindFixtureWorkspaceDatabase(pool)
  const dir = new URL('../../drizzle/', import.meta.url)
  for (const file of orderMigrations((await readdir(dir)).filter(name => name.endsWith('.sql')))) await pool.query(await readFile(new URL(file, dir), 'utf8'))
  await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('owner','Fixture','snapshot@example.invalid',true,now(),now())`)

  const { factoryAuthorize } = await import('../../lib/factory/authorize')
  async function seedProducer(test: TestContext, native: boolean) {
    const issueId = randomUUID(), sourceEventId = randomUUID(), workspaceId = randomUUID(), botId = randomUUID()
    const deviceId = randomUUID(), repoId = randomUUID(), agentId = randomUUID()
    const sandbox = await Sandbox.create('desktop', services.e2bOptions), { sandboxId } = sandbox
    const remote = services.e2b.sandboxes.get(sandboxId)!
    remote.state = 'paused'
    test.after(() => { services.e2b.sandboxes.delete(sandboxId) })
    const repoPath = `/home/user/.mikka/bot-workspaces/${botId}`, worktreePath = `/home/user/.mikka/worker/worktrees/${randomUUID()}`
    await seedFixtureWorkspace(pool, 'owner', 'team', workspaceId)
    await fixtureQuery(pool, sql`INSERT INTO ${issues}(id,"userId",title,content,status,priority,"workspaceId","ownershipState",scope)
      VALUES (${issueId},'owner','Synthetic retained delivery','{"type":"doc","content":[]}','todo','normal',${workspaceId},'bound','workspace')`)
    await fixtureQuery(pool, sql`INSERT INTO ${bots}(id,"workspaceId","ownerId",name) VALUES(${botId},${workspaceId},'owner','Fixture Bot')`)
    await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,"lastSeenAt",harnesses,"sessionOpenedAt") VALUES($1,'owner','Fixture cloud','cloud',now(),'[{"harness":"codex","installed":true}]',now())`, [deviceId])
    await pool.query(`INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,'owner',$3,'codex',$2)`, [agentId, deviceId, `Fixture Codex ${agentId}`])
    await pool.query(`INSERT INTO device_repos(id,"deviceId","userId","repoPath") VALUES($1,$2,'owner',$3)`, [repoId, deviceId, repoPath])
    // The database suite exercises check admission, not provider startup.
    await pool.query(`INSERT INTO cloud_machines("workspaceId","ownerId","sandboxId","operationId","runtimeReady",state,"deviceId") VALUES($1,'owner',$2,$3,true,'running',$4)`, [workspaceId, `fixture-bot-${botId}`, randomUUID(), deviceId])
    await pool.query(`INSERT INTO bot_desktops("botId","workspaceId","ownerId",display) VALUES($1,$2,'owner',1)`, [botId,workspaceId])
    await pool.query(`INSERT INTO bot_cloud_runtimes("botId","workspaceId","ownerId",harness,"agentId","repoId") VALUES($1,$2,'owner','codex',$3,$4)`, [botId,workspaceId,agentId,repoId])
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload) VALUES($1::uuid,'owner',$2,$3,'user_message',$1::text,'{"text":"Original 56-byte historical request"}')`, [sourceEventId, botId, issueId])
    const bindingId = randomUUID(), connectionId = randomUUID(), alternateBindingId = randomUUID()
    if (native) {
      // A person's connection custody workspace can differ from the execution
      // workspace; both actual native claims must pin the same execution binding.
      await pool.query(`INSERT INTO byos_connections(id,"ownerId","workspaceId",provider,state,epoch,"credentialVersion","secretName","secretDigest","providerSubject") VALUES($1,'owner',$2,'codex','connected',2,1,$3,$4,'synthetic-subject')`, [connectionId, randomUUID(), `synthetic-credential-name-${connectionId}`, 'a'.repeat(64)])
      for (const id of [bindingId, alternateBindingId]) await pool.query(`INSERT INTO byos_bindings(id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES($1,'owner',$2,$3,$4,2,'codex_cli','gpt-5.6-luna')`, [id, workspaceId, agentId, connectionId])
    }
    const store = createFactoryStore(pool, factoryAuthorize, botId, { independent: factoryCheckIndependent, gates: factoryCheckGates })
    const queue = async (tx: Pick<PoolClient, 'query'>, userId: string, input: Parameters<FactoryQueue>[2], runtimeBot: string | null) => {
      const runId = randomUUID()
      await fixtureQuery(tx, sql`INSERT INTO ${agentRuns}(id,"userId","issueId","agentId","deviceId","deviceRepoId","botId",status,prompt)
        VALUES(${runId},${userId},${input.issueId},${input.agentId},${deviceId},${input.deviceRepoId},${runtimeBot},'queued','Historical original target was 56 bytes.')`)
      await tx.query(`INSERT INTO computer_run_bindings("runId","botId","workspaceId","ownerId") VALUES($1,$2,$3,$4)`, [runId, botId, workspaceId, userId])
      return { runId }
    }
    const executeDispatch = createFactoryDispatch(pool, store, queue, { configure: { execute: async () => {} }, freeze: async (tx, _task, runId) => {
      const definition = { schemaVersion: 1, harness: 'codex', model: 'gpt-5.6-luna', modelSource: 'subscription', definitionDigest: 'synthetic-fixture',
        subscription: native ? { bindingId, route: 'codex_cli', modelId: 'gpt-5.6-luna' } : undefined }
      await fixtureQuery(tx, sql`UPDATE ${agentRuns} SET "agentDefinition"=${JSON.stringify(definition)} WHERE id=${runId}`)
    } })
    const routed = await store.route('owner', { issueId, sourceEventId, eventId: randomUUID(), rationale: 'Synthetic completed native continuation', missingInformation: [], missingPermissions: [], needsSpec: false })
    const producer = await executeDispatch('owner', { binding: factoryBinding(routed.task), agentId, deviceRepoId: repoId })
    const producerRunId = producer.runId, producerAttemptId = producer.task.attemptId
    const captureId = await addFactoryVisualEvidence(pool, producerRunId)
    await fixtureQuery(pool, sql`UPDATE ${runCaptures} SET "createdAt"=now()-interval '119 minutes',"updatedAt"=now()-interval '119 minutes' WHERE id=${captureId}`)
    const report = { sourceCommit: base, ...(native ? { deliverableCommit: head } : {}), summary: 'Original completed report remains unchanged.', verify: { status: 'not_run' } }
    await fixtureQuery(pool, sql`UPDATE ${agentRuns} SET status='succeeded',"stopReason"='submitted',"sessionId"='original-native-session',
      "baseBranch"='main',"startedAt"=now()-interval '2 hours',"finishedAt"=now()-interval '118 minutes',"worktreePath"=${worktreePath},report=${JSON.stringify(report)} WHERE id=${producerRunId}`)
    const clock = Date.now()
    for (const minutes of [0, 3, 8, 17]) await sweepFactoryWatchdog(pool, {
      runtime: () => ({ store, reconcile: { run: async () => { throw new Error('Synthetic historical dispatch failure') } } }),
      dispatch: async () => { throw new Error('Must not dispatch a producer') }, wake: async () => {},
    }, new Date(clock + minutes * 60_000), Date.now() + 20_000, { userId: 'owner', runId: producerRunId })
    const blocked = (await store.read('owner', routed.task.id)).task
    assert.equal(blocked.status, 'blocked')
    const originId = randomUUID(), originAttemptId = randomUUID(), originalQuestionId = randomUUID(), originalQuestionEventId = randomUUID(), answerId = randomUUID()
    const historyRunId = randomUUID(), historyAttemptId = randomUUID(), recoveryRequestId = randomUUID()
    const recoveryEventId = factoryEventId('question-recover', recoveryRequestId)
    await fixtureQuery(pool, sql`INSERT INTO ${agentRuns}(id,"userId","issueId","agentId","deviceId","deviceRepoId","botId",status,"stopReason","sessionId","agentDefinition",prompt)
      SELECT ${originId},"userId","issueId","agentId","deviceId","deviceRepoId","botId",'stopped','asked_human','original-native-session',"agentDefinition",'Original question' FROM ${agentRuns} WHERE id=${producerRunId}`)
    // The persisted parent exists before the continuation references it.
    const continuation = { questionId: originalQuestionId, originRunId: originId, originSessionId: 'original-native-session', requireSessionResume: true, requiredSandboxId: sandboxId }
    await fixtureQuery(pool, sql`UPDATE ${agentRuns} SET "questionContinuation"=${JSON.stringify(continuation)} WHERE id=${producerRunId}`)
    if (native) {
      await fixtureQuery(pool, sql`UPDATE ${agentRuns} SET "worktreePath"=${worktreePath},"baseBranch"='main',"startedAt"=now()-interval '126 minutes',"finishedAt"=now()-interval '124 minutes' WHERE id=${originId}`)
      await fixtureQuery(pool, sql`INSERT INTO ${agentRuns}(id,"userId","issueId","agentId","deviceId","deviceRepoId","botId",kind,status,"stopReason","sessionId","agentDefinition",prompt,"baseBranch","worktreePath","questionContinuation","startedAt","finishedAt")
        SELECT ${historyRunId},"userId","issueId","agentId","deviceId","deviceRepoId","botId",'implement','failed','error',"sessionId","agentDefinition",'Synthetic historical command turn',"baseBranch","worktreePath","questionContinuation",now()-interval '122 minutes',now()-interval '121 minutes' FROM ${agentRuns} WHERE id=${producerRunId}`)
      await pool.query(`INSERT INTO computer_run_bindings("runId","botId","workspaceId","ownerId") VALUES($1,$2,$3,'owner')`, [historyRunId, botId, workspaceId])
      for (const runId of [historyRunId, producerRunId]) await pool.query('INSERT INTO byos_native_runs("runId","bindingId") VALUES($1,$2)', [runId, bindingId])
      await fixtureQuery(pool, sql`UPDATE ${agentRuns} SET "continuesRunId"=${historyRunId} WHERE id=${producerRunId}`)
      await pool.query('UPDATE factory_attempts SET position=3,ordinal=3 WHERE id=$1', [producerAttemptId])
    } else {
      await fixtureQuery(pool, sql`UPDATE ${agentRuns} SET "continuesRunId"=${originId} WHERE id=${producerRunId}`)
      await pool.query('UPDATE factory_attempts SET position=2,ordinal=2 WHERE id=$1', [producerAttemptId])
    }
    await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId","sessionId",reason) VALUES($1,$2,'execute',1,1,'waiting',$3,'original-native-session','Original question')`, [originAttemptId, blocked.id, originId])
    if (native) await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId","sessionId",reason,output) VALUES($1,$2,'execute',2,2,'blocked',$3,'original-native-session','Historical failed continuation','{}')`, [historyAttemptId, blocked.id, historyRunId])
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload) VALUES($1::uuid,'owner',$2,'run_question',$1::text,'{}')`, [originalQuestionEventId, botId])
    await pool.query(`UPDATE factory_attempts SET output=output||jsonb_build_object('requestEpoch',$2::text) WHERE "taskId"=$1 AND stage='execute'`, [blocked.id, sourceEventId])
    const waiting = { taskId: blocked.id, issueId, attemptId: originAttemptId, candidateId: null, revision: 2 }
    const answerInput = humanQuestionAnswerSchema.parse({ answerId, text: `Exact target is 85 UTF-8 bytes, SHA256 ${targetHash}.\n${targetText}`, reference: { questionId: originalQuestionId, questionRevision: 1, binding: waiting, originRunId: originId, originSessionId: 'original-native-session' } })
    const answer = { source: 'human', userId: 'owner', input: answerInput }
    await pool.query(`INSERT INTO factory_questions(id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision","waitingBinding",kind,question,context,request,status,revision,reason,"sourceEventId","answerId","answerSource",answer,"answerFingerprint","answeredAt","continuationRunId",result)
      VALUES($1,'owner',$2,$3,$4,'execute',$5,'original-native-session',1,$6,'external','Which exact target?','Historical context','{}','resolved',3,'Answered',$7,$8,'human',$9,$10,now()-interval '123 minutes',$11,'{"originalResult":"preserved"}')`,
    [originalQuestionId, issueId, blocked.id, originAttemptId, originId, JSON.stringify(waiting), originalQuestionEventId, answerId, JSON.stringify(answer), questionFingerprint(answer), producerRunId])
    const inputId = randomUUID(), outputId = randomUUID()
    if (native) {
      const recoveryReference = { questionId: originalQuestionId, questionRevision: 2, originRunId: originId, originSessionId: 'original-native-session', binding: { taskId: blocked.id, issueId, attemptId: historyAttemptId, candidateId: null, revision: blocked.revision } }
      const recoveryRequest = { kind: 'question_recover', userId: 'owner', input: { requestId: recoveryRequestId, expectedFailedRunId: historyRunId, reference: recoveryReference } }
      const recoveryResult = { questionId: originalQuestionId, continuationRunId: producerRunId, historyRunId, originRunId: originId, originSessionId: 'original-native-session', replayed: false,
        task: { ...blocked, attemptId: producerAttemptId, sourceEventId, candidateId: null, stage: 'execute', status: 'running', revision: blocked.revision + 2 } }
      await pool.query(`INSERT INTO factory_events("taskId","eventId",request,result,"createdAt") VALUES($1,$2,$3,$4,now()-interval '120 minutes 30 seconds')`, [blocked.id, recoveryEventId, JSON.stringify(recoveryRequest), JSON.stringify(recoveryResult)])
      await pool.query(`INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt") VALUES($1,$2,79,$3,now()-interval '121 minutes 40 seconds'),($4,$2,80,$5,now()-interval '121 minutes 30 seconds')`, [
        inputId, historyRunId, JSON.stringify({ type: 'tool-input-available', toolName: 'bash', toolCallId: 'historical-check', input: { command: 'wc -c DELIVERY.txt && sha256sum DELIVERY.txt && git rev-parse HEAD' } }), outputId,
        JSON.stringify({ type: 'tool-output-available', toolCallId: 'historical-check', output: { exitCode: 0, output: `85 DELIVERY.txt\n${targetHash} DELIVERY.txt\n${head}\npassword=fixture-secret-must-not-leak` } }),
      ])
    }
    const { rows: [checkpoint] } = await fixtureQuery<{ takenAt: Date }>(pool, sql`INSERT INTO ${runCheckpoints}("runId","userId","baseCommit",patch,files,"takenAt","updatedAt")
      VALUES(${producerRunId},'owner',${base},${gzipSync(patch)},1,now()-interval '119 minutes',now()-interval '119 minutes') RETURNING "takenAt"`)
    const completionEventId = randomUUID()
    const { task: pending } = await createFactoryHumanStore(pool, () => store).apply('owner', factoryBinding(blocked),
      completionEventId, { action: 'retry', reason: 'Synthetic historical completion recovery' })
    assert.equal(pending.stage, 'review')
    await pool.query(`INSERT INTO workspace_computer_policies("workspaceId",permission,version) VALUES($1,'allow',1)`, [workspaceId])
    const checkDispatch = createFactoryDispatch(pool, store, queue, defaultFactoryDispatchAdapters)
    return {
      checkDispatch, pending, store, queue, issueId, agentId, repoId, botId, deviceId, workspaceId, sandboxId, sandbox,
      worktreePath, checkpoint, sourceEventId, repoPath, producerRunId, producerAttemptId, originId, originAttemptId,
      originalQuestionId, historyRunId, historyAttemptId, completionEventId, connectionId, bindingId, alternateBindingId,
      answerId, recoveryEventId, inputId, outputId,
    }
  }

  async function nativeReview(test: TestContext) {
    const f = await seedProducer(test, true)
    const queued = await f.checkDispatch('owner', { binding: factoryBinding(f.pending), agentId: f.agentId, deviceRepoId: f.repoId })
    return { ...f, task: queued.task }
  }

  async function fixture(test: TestContext) {
    const seed = await seedProducer(test, false)
    const {
      checkDispatch, pending, store, queue, issueId, agentId, repoId, botId, deviceId, workspaceId, sandboxId, sandbox,
      worktreePath, checkpoint, sourceEventId, repoPath, producerRunId, producerAttemptId, originId, originAttemptId,
      originalQuestionId, historyRunId, historyAttemptId,
    } = seed
    const oldCandidateId = pending.candidateId!
    // This is the historical defect being recovered: the past reviewer was
    // assigned the diff baseline before the new no-fallback check existed.
    const oldReviewId = (await queue(pool, 'owner', { issueId, agentId, deviceRepoId: repoId }, botId)).runId
    await fixtureQuery(pool, sql`UPDATE ${agentRuns} SET kind='acceptance',"baseBranch"=${base} WHERE id=${oldReviewId}`)
    await pool.query('UPDATE factory_attempts SET output=output||$2::jsonb WHERE id=$1', [pending.attemptId, JSON.stringify({ check: { stage: 'review', requestEpoch: sourceEventId, candidateId: oldCandidateId, sha: base, repository: repoPath, environment: `device:${deviceId}`, deviceRepoId: repoId, candidateEnvironment: `device:${deviceId}`, command: null, inferCommand: false, reportOnly: true, policy: readOnlyRunPolicy(defaultRunPolicy()) } })])
    await store.apply('owner', factoryBinding(pending), randomUUID(), { action: 'bind_run', runId: oldReviewId })
    const reviewReport = { summary: 'Artifact inspection refused or unavailable.', blockedOn: 'mikka.inspect_artifact_unavailable', check: { sha: base, readOnly: true }, verify: { status: 'not_run' }, filesChanged: [] }
    await fixtureQuery(pool, sql`UPDATE ${agentRuns} SET status='stopped',"stopReason"='blocked',"sessionId"='old-independent-review',
      "startedAt"=now()-interval '5 minutes',"finishedAt"=now()-interval '3 minutes',report=${JSON.stringify(reviewReport)} WHERE id=${oldReviewId}`)
    const questions = createFactoryQuestions(pool, store, checkDispatch)
    const question = await questions.record('owner', oldReviewId)
    await pool.query(`INSERT INTO thread_machines("runId","workspaceId","ownerId","botId","issueId","sandboxId","snapshotId","operationId",state,"deviceId","repoId") VALUES($1,$2,'owner',$3,$4,$5,'desktop',$6,'paused',$7,$8)`, [oldReviewId, workspaceId, botId, issueId, sandboxId, randomUUID(), deviceId, repoId])
    await bindE2BResource('owner', 'sandbox', sandboxId, environmentSnapshotScope(), pool)
    const state = await store.read('owner', pending.id)
    assert.equal(state.task.stage, 'review')
    assert.equal(state.task.status, 'waiting')
    assert.ok(state.completionRecovery)
    const oldEvents = (await pool.query('SELECT "eventId" FROM factory_events WHERE "taskId"=$1', [state.task.id])).rows.map(row => row.eventId)
    const historical = async () => ({
      runs: (await fixtureQuery(pool, sql`SELECT to_jsonb(r) AS row FROM ${agentRuns} r WHERE id=ANY(${sql.param([producerRunId, originId, historyRunId, oldReviewId])}::uuid[]) ORDER BY id`)).rows,
      attempts: (await pool.query('SELECT to_jsonb(a) AS row FROM factory_attempts a WHERE id=ANY($1::uuid[]) ORDER BY id', [[producerAttemptId, originAttemptId, historyAttemptId, pending.attemptId]])).rows,
      questions: (await pool.query('SELECT to_jsonb(q) AS row FROM factory_questions q WHERE id=ANY($1::uuid[]) ORDER BY id', [[originalQuestionId, question.id]])).rows,
      candidate: (await pool.query('SELECT to_jsonb(c) AS row FROM factory_candidates c WHERE id=$1', [oldCandidateId])).rows,
      receipts: (await pool.query('SELECT to_jsonb(e) AS row FROM factory_events e WHERE "taskId"=$1 AND "eventId"=ANY($2::uuid[]) ORDER BY "eventId"', [state.task.id, oldEvents])).rows,
    })
    const request = { userId: 'owner', method: 'POST', taskId: state.task.id, origin: 'https://fixture.invalid', url: `https://fixture.invalid/api/factory/tasks/${state.task.id}`,
      body: { binding: { taskId: state.task.id, revision: state.task.revision }, eventId: randomUUID(), action: 'retry', reason: 'Inspect the original retained delivery for approval' } }

    const value = {
      head, tree, diffSha256: createHash('sha256').update(patch).digest('hex'), diffBytes: patch.length,
      clean: true, producerRunId, sessionId: 'original-native-session', worktreePath, journalUpdatedAt: checkpoint.takenAt.toISOString(),
    }
    const output = (extra: object = {}) => ({
      exitCode: 0, stdout: JSON.stringify({ ok: true, value: { ...value, observedAt: new Date().toISOString(), ...extra } }),
    })
    const run = test.mock.fn(async (_command: string) => output())
    services.e2b.state.commands = run
    const info = Sandbox.getInfo.bind(Sandbox)
    const providerState = test.mock.method(Sandbox, 'getInfo')
    const sdk: { connect: typeof Sandbox.connect<typeof Sandbox> } = Sandbox
    const connect = test.mock.method(sdk, 'connect')
    const pause = test.mock.method(Sandbox, 'pause')
    const observe = createRetainedDeliverableObserver(pool, (tx, scope) => store.lockTask(tx, scope.ownerId, scope.taskId))
    let observedCount = 0, releaseCount = 0, dispatchCount = 0, startCount = 0
    const observer = (options: { changeSnapshot?: (snapshot: RetainedDeliverableSnapshot) => void; duringObservation?: () => Promise<void> } = {}): ObserveRetainedDeliverable => async scope => {
      observedCount++
      const observed = await observe(scope)
      options.changeSnapshot?.(observed.snapshot)
      await options.duringObservation?.()
      return { ...observed, release: async () => { releaseCount++; await observed.release() } }
    }
    const human = (observe = observer()) => createFactoryHumanStore(pool, () => store, async (tx, _store, task, previousRun) => {
      dispatchCount++
      assert.equal(previousRun.id, oldReviewId, 'the durable handoff starts from the current paused check VM')
      await checkDispatch('owner', { binding: factoryBinding(task), agentId, deviceRepoId: repoId }, tx)
      return async () => { startCount++ }
    }, observe)
    return {
      ...seed, oldReviewId, oldReviewAttemptId: pending.attemptId, oldCandidateId,
      questions, question, task: state.task, request, historical, observer, human,
      observe, run, providerState, connect, pause, info, sandbox, value, output,
      counts: () => ({ observedCount, releaseCount, dispatchCount, startCount }),
    }
  }
  return { pool, fixture, nativeReview, live }
}

export async function retainedDeliverySuite(t: TestContext, run: (suite: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const suite = await setup(t)
  return withFixtureAppDatabase(suite.pool, async () => {
    try { await run(suite) } finally { await suite.live.close() }
  })
}
