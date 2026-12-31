import { seedFixtureWorkspace } from './task-workspace'
import { withFixtureAppDatabase, bindFixtureWorkspaceDatabase } from './workspace-database'
import { addFactoryVisualEvidence } from './factory-visual-evidence'
import { createFactoryStore } from '../../lib/factory/store'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { sql } from 'drizzle-orm'
import { Pool } from 'pg'
import { pgStatement } from '../../lib/tenant-data/pg-statement'
import { agentRuns, bots, issues, runCaptures } from '../../lib/db/schema'
import { orderMigrations } from '../../scripts/migration-order.mjs'
import { createTestDatabase, dropTestDatabase } from '../support/drop-test-database'

import { createFactoryDispatch, defaultFactoryDispatchAdapters, factoryBinding, type FactoryQueue } from '../../lib/factory/dispatch'
import { createFactoryHumanStore } from '../../lib/factory/human-store'
import { humanQuestionAnswerSchema, questionFingerprint } from '../../lib/factory/questions/contract'
import { factoryCheckGates } from '../../lib/factory/checks'
import { factoryCheckIndependent } from '../../lib/factory/check-independence'
import { sweepFactoryWatchdog } from '../../lib/factory/watchdog'
import { factoryEventId } from '../../lib/factory/event-id'
import { disposableDatabase } from './e2e-target.mjs'
import { ownLiveRuntime } from '../support/live-runtime'
import { coordinatorWakeTransport } from '../../lib/coordinator/wake-after-commit'

export const url = process.env.E2E_DATABASE_URL
if (url || process.env.REQUIRE_DB === '1') assert.ok(disposableDatabase(), 'isolated database is required')

const base = 'a'.repeat(40)
export const head = 'b'.repeat(40)
const targetText = 'factory-1146-codex-d8f3d3f2 resume-1146-recheck-6a265954\n7 - 4 = 3\nverified artifact\n'
export const targetHash = createHash('sha256').update(targetText).digest('hex')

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
  t.mock.property(process, 'env', {
    ...process.env, MIKKA_DATABASE_URL: target.href, DATABASE_URL: target.href,
    MIKKA_FACTORY_ROUTING_ENABLED: '1', MIKKA_FACTORY_LIFECYCLE_ENABLED: '1',
    MIKKA_EDITION: 'community',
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
  async function nativeReview() {
    const issueId = randomUUID(), sourceEventId = randomUUID(), workspaceId = randomUUID(), botId = randomUUID()
    const deviceId = randomUUID(), repoId = randomUUID(), agentId = randomUUID()
    const repoPath = `/home/user/.mikka/bot-workspaces/${botId}`, worktreePath = `/home/user/.mikka/worker/worktrees/${randomUUID()}`
    await seedFixtureWorkspace(pool, 'owner', 'team', workspaceId)
    await pool.query(...pgStatement(sql`INSERT INTO ${issues}(id,"userId",title,content,status,priority,"workspaceId","ownershipState",scope)
      VALUES (${issueId},'owner','Synthetic native delivery','{"type":"doc","content":[]}','todo','normal',${workspaceId},'bound','workspace')`))
    await pool.query(...pgStatement(sql`INSERT INTO ${bots}(id,"workspaceId","ownerId",name) VALUES(${botId},${workspaceId},'owner','Fixture Bot')`))
    await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,"lastSeenAt",harnesses,"sessionOpenedAt") VALUES($1,'owner','Fixture cloud','cloud',now(),'[{"harness":"codex","installed":true}]',now())`, [deviceId])
    await pool.query(`INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,'owner',$3,'codex',$2)`, [agentId, deviceId, `Fixture Codex ${agentId}`])
    await pool.query(`INSERT INTO device_repos(id,"deviceId","userId","repoPath") VALUES($1,$2,'owner',$3)`, [repoId, deviceId, repoPath])
    // The database suite exercises check admission, not provider startup.
    await pool.query(`INSERT INTO cloud_machines("workspaceId","ownerId","sandboxId","operationId","runtimeReady",state,"deviceId") VALUES($1,'owner',$2,$3,true,'running',$4)`, [workspaceId, `fixture-bot-${botId}`, randomUUID(), deviceId])
    await pool.query(`INSERT INTO bot_desktops("botId","workspaceId","ownerId",display) VALUES($1,$2,'owner',1)`, [botId,workspaceId])
    await pool.query(`INSERT INTO bot_cloud_runtimes("botId","workspaceId","ownerId",harness,"agentId","repoId") VALUES($1,$2,'owner','codex',$3,$4)`, [botId,workspaceId,agentId,repoId])
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload) VALUES($1::uuid,'owner',$2,$3,'user_message',$1::text,'{"text":"Original 56-byte historical request"}')`, [sourceEventId, botId, issueId])
    const bindingId = randomUUID(), connectionId = randomUUID(), alternateBindingId = randomUUID()
    // A person's connection custody workspace can differ from the execution
    // workspace; both actual native claims must pin the same execution binding.
    await pool.query(`INSERT INTO byos_connections(id,"ownerId","workspaceId",provider,state,epoch,"credentialVersion","secretName","secretDigest","providerSubject") VALUES($1,'owner',$2,'codex','connected',2,1,$3,$4,'synthetic-subject')`, [connectionId, randomUUID(), `synthetic-credential-name-${connectionId}`, 'a'.repeat(64)])
    for (const id of [bindingId, alternateBindingId]) await pool.query(`INSERT INTO byos_bindings(id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES($1,'owner',$2,$3,$4,2,'codex_cli','gpt-5.6-luna')`, [id, workspaceId, agentId, connectionId])
    const store = createFactoryStore(pool, factoryAuthorize, botId, { independent: factoryCheckIndependent, gates: factoryCheckGates })
    const queue: FactoryQueue = async (tx, userId, input, runtimeBot) => {
      const runId = randomUUID()
      await tx.query(...pgStatement(sql`INSERT INTO ${agentRuns}(id,"userId","issueId","agentId","deviceId","deviceRepoId","botId",status,prompt)
        VALUES(${runId},${userId},${input.issueId},${input.agentId},${deviceId},${input.deviceRepoId},${runtimeBot},'queued','Historical original target was 56 bytes.')`))
      await tx.query(`INSERT INTO computer_run_bindings("runId","botId","workspaceId","ownerId") VALUES($1,$2,$3,$4)`, [runId, botId, workspaceId, userId])
      return { runId }
    }
    const executeDispatch = createFactoryDispatch(pool, store, queue, { configure: { execute: async () => {} }, freeze: async (tx, _task, runId) => {
      const definition = { schemaVersion: 1, harness: 'codex', model: 'gpt-5.6-luna', modelSource: 'subscription', definitionDigest: 'synthetic-fixture',
        subscription: { bindingId, route: 'codex_cli', modelId: 'gpt-5.6-luna' } }
      await tx.query(...pgStatement(sql`UPDATE ${agentRuns} SET "agentDefinition"=${JSON.stringify(definition)} WHERE id=${runId}`))
    } })
    const routed = await store.route('owner', { issueId, sourceEventId, eventId: randomUUID(), rationale: 'Synthetic completed native continuation', missingInformation: [], missingPermissions: [], needsSpec: false })
    const producer = await executeDispatch('owner', { binding: factoryBinding(routed.task), agentId, deviceRepoId: repoId })
    const producerRunId = producer.runId, producerAttemptId = producer.task.attemptId
    const captureId = await addFactoryVisualEvidence(pool, producerRunId)
    await pool.query(...pgStatement(sql`UPDATE ${runCaptures} SET "createdAt"=now()-interval '119 minutes',"updatedAt"=now()-interval '119 minutes' WHERE id=${captureId}`))
    const report = { sourceCommit: base, deliverableCommit: head, summary: 'Original completed report remains unchanged.', verify: { status: 'not_run' } }
    await pool.query(...pgStatement(sql`UPDATE ${agentRuns} SET status='succeeded',"stopReason"='submitted',"sessionId"='original-native-session',
      "baseBranch"='main',"startedAt"=now()-interval '2 hours',"finishedAt"=now()-interval '118 minutes',"worktreePath"=${worktreePath},report=${JSON.stringify(report)} WHERE id=${producerRunId}`))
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
    await pool.query(...pgStatement(sql`INSERT INTO ${agentRuns}(id,"userId","issueId","agentId","deviceId","deviceRepoId","botId",status,"stopReason","sessionId","agentDefinition",prompt)
      SELECT ${originId},"userId","issueId","agentId","deviceId","deviceRepoId","botId",'stopped','asked_human','original-native-session',"agentDefinition",'Original question' FROM ${agentRuns} WHERE id=${producerRunId}`))
    // The persisted parent exists before the continuation references it.
    const continuation = { questionId: originalQuestionId, originRunId: originId, originSessionId: 'original-native-session', requireSessionResume: true, requiredSandboxId: randomUUID() }
    await pool.query(...pgStatement(sql`UPDATE ${agentRuns} SET "questionContinuation"=${JSON.stringify(continuation)} WHERE id=${producerRunId}`))
    await pool.query(...pgStatement(sql`UPDATE ${agentRuns} SET "worktreePath"=${worktreePath},"baseBranch"='main',"startedAt"=now()-interval '126 minutes',"finishedAt"=now()-interval '124 minutes' WHERE id=${originId}`))
    await pool.query(...pgStatement(sql`INSERT INTO ${agentRuns}(id,"userId","issueId","agentId","deviceId","deviceRepoId","botId",kind,status,"stopReason","sessionId","agentDefinition",prompt,"baseBranch","worktreePath","questionContinuation","startedAt","finishedAt")
      SELECT ${historyRunId},"userId","issueId","agentId","deviceId","deviceRepoId","botId",'implement','failed','error',"sessionId","agentDefinition",'Synthetic historical command turn',"baseBranch","worktreePath","questionContinuation",now()-interval '122 minutes',now()-interval '121 minutes' FROM ${agentRuns} WHERE id=${producerRunId}`))
    await pool.query(`INSERT INTO computer_run_bindings("runId","botId","workspaceId","ownerId") VALUES($1,$2,$3,'owner')`, [historyRunId, botId, workspaceId])
    for (const runId of [historyRunId, producerRunId]) await pool.query('INSERT INTO byos_native_runs("runId","bindingId") VALUES($1,$2)', [runId, bindingId])
    await pool.query(...pgStatement(sql`UPDATE ${agentRuns} SET "continuesRunId"=${historyRunId} WHERE id=${producerRunId}`))
    await pool.query('UPDATE factory_attempts SET position=3,ordinal=3 WHERE id=$1', [producerAttemptId])
    await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId","sessionId",reason) VALUES($1,$2,'execute',1,1,'waiting',$3,'original-native-session','Original question')`, [originAttemptId, blocked.id, originId])
    await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId","sessionId",reason,output) VALUES($1,$2,'execute',2,2,'blocked',$3,'original-native-session','Historical failed continuation','{}')`, [historyAttemptId, blocked.id, historyRunId])
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload) VALUES($1::uuid,'owner',$2,'run_question',$1::text,'{}')`, [originalQuestionEventId, botId])
    await pool.query(`UPDATE factory_attempts SET output=output||jsonb_build_object('requestEpoch',$2::text) WHERE "taskId"=$1 AND stage='execute'`, [blocked.id, sourceEventId])
    const waiting = { taskId: blocked.id, issueId, attemptId: originAttemptId, candidateId: null, revision: 2 }
    const answerInput = humanQuestionAnswerSchema.parse({ answerId, text: `Exact target is 85 UTF-8 bytes, SHA256 ${targetHash}.\n${targetText}`, reference: { questionId: originalQuestionId, questionRevision: 1, binding: waiting, originRunId: originId, originSessionId: 'original-native-session' } })
    const answer = { source: 'human', userId: 'owner', input: answerInput }
    await pool.query(`INSERT INTO factory_questions(id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision","waitingBinding",kind,question,context,request,status,revision,reason,"sourceEventId","answerId","answerSource",answer,"answerFingerprint","answeredAt","continuationRunId",result)
      VALUES($1,'owner',$2,$3,$4,'execute',$5,'original-native-session',1,$6,'external','Which exact target?','Historical context','{}','resolved',3,'Answered',$7,$8,'human',$9,$10,now()-interval '123 minutes',$11,'{"originalResult":"preserved"}')`,
    [originalQuestionId, issueId, blocked.id, originAttemptId, originId, JSON.stringify(waiting), originalQuestionEventId, answerId, JSON.stringify(answer), questionFingerprint(answer), producerRunId])
    const inputId = randomUUID(), outputId = randomUUID()
    const recoveryReference = { questionId: originalQuestionId, questionRevision: 2, originRunId: originId, originSessionId: 'original-native-session', binding: { taskId: blocked.id, issueId, attemptId: historyAttemptId, candidateId: null, revision: blocked.revision } }
    const recoveryRequest = { kind: 'question_recover', userId: 'owner', input: { requestId: recoveryRequestId, expectedFailedRunId: historyRunId, reference: recoveryReference } }
    const recoveryResult = { questionId: originalQuestionId, continuationRunId: producerRunId, historyRunId, originRunId: originId, originSessionId: 'original-native-session', replayed: false,
      task: { ...blocked, attemptId: producerAttemptId, sourceEventId, candidateId: null, stage: 'execute', status: 'running', revision: blocked.revision + 2 } }
    await pool.query(`INSERT INTO factory_events("taskId","eventId",request,result,"createdAt") VALUES($1,$2,$3,$4,now()-interval '120 minutes 30 seconds')`, [blocked.id, recoveryEventId, JSON.stringify(recoveryRequest), JSON.stringify(recoveryResult)])
    await pool.query(`INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt") VALUES($1,$2,79,$3,now()-interval '121 minutes 40 seconds'),($4,$2,80,$5,now()-interval '121 minutes 30 seconds')`, [
      inputId, historyRunId, JSON.stringify({ type: 'tool-input-available', toolName: 'bash', toolCallId: 'historical-check', input: { command: 'wc -c DELIVERY.txt && sha256sum DELIVERY.txt && git rev-parse HEAD' } }), outputId,
      JSON.stringify({ type: 'tool-output-available', toolCallId: 'historical-check', output: { exitCode: 0, output: `85 DELIVERY.txt\n${targetHash} DELIVERY.txt\n${head}\npassword=fixture-secret-must-not-leak` } }),
    ])
    const { task: pending } = await createFactoryHumanStore(pool, () => store).apply('owner', factoryBinding(blocked),
      randomUUID(), { action: 'retry', reason: 'Synthetic completion recovery' })
    assert.equal(pending.stage, 'review')
    await pool.query(`INSERT INTO workspace_computer_policies("workspaceId",permission,version) VALUES($1,'allow',1)`, [workspaceId])
    const checkDispatch = createFactoryDispatch(pool, store, queue, defaultFactoryDispatchAdapters)
    const { task } = await checkDispatch('owner', { binding: factoryBinding(pending), agentId, deviceRepoId: repoId })
    return {
      task, store, sourceEventId, producerRunId, producerAttemptId, originId, originalQuestionId, historyRunId,
      historyAttemptId, connectionId, bindingId, alternateBindingId, answerId, recoveryEventId, inputId, outputId,
    }
  }
  return { pool, nativeReview, live }
}

export async function nativeReviewSuite(t: TestContext, run: (suite: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const suite = await setup(t)
  return withFixtureAppDatabase(suite.pool, async () => {
    try { await run(suite) } finally { await suite.live.close() }
  })
}
