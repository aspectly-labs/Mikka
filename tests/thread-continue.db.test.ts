// An open thread always ends in the composer (R-10); what is typed there in an
// ended thread runs it again in the same thread (R-81, lib/thread-continue.ts).
// Against a real PostgreSQL: done, failed, stopped and cancelled threads each
// get a new run that continues the last one, the chain's latestRunId moves to
// it, and the words show in the thread without being delivered twice. A working
// thread still gets a message; nobody but the thread's owner can send.
import { gatewayCatalog } from './support/gateway-catalog'
import { seedWorkerAssignments } from './support/worker-routing'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { observePoolCommits } from '../lib/db/commit-effects'
import { mock, test } from 'node:test'
import { normalizeRepository } from '@mikka/protocol/repository'
import { dbUrl, seedBot, seedBoundBot, seedIssue, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { cleanGitHubThreadDispatch } from './support/local-run-fixture'
import { connectGitHub, githubAppStub } from './support/github-app-stub'
import { isolateCoordinatorWakes } from './support/coordinator-wake'

// The computer's Codex reported gpt-5, the model the person's ChatGPT account lists (decision 2026-11-02-1400).
const mac = [{ harness: 'codex', installed: true, subscriptionBroker: true, modelSlots: [{ slot: 'gpt-5', model: 'gpt-5', name: 'gpt-5' }] }]
mock.module(new URL('../lib/coordinator/decide.ts', import.meta.url).href, { namedExports: { invokeDecision: async () => null } })

test('a message to an ended thread runs it again in the same thread; only its owner can send', { skip: !dbUrl }, async t => {
  const priorByos = process.env.MIKKA_BYOS_ENABLED
  process.env.MIKKA_BYOS_ENABLED = '1'
  t.after(() => { if (priorByos === undefined) delete process.env.MIKKA_BYOS_ENABLED; else process.env.MIKKA_BYOS_ENABLED = priorByos })
  const coordinator = await isolateCoordinatorWakes(t)
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  observePoolCommits(pool)
  const steps = await import('../workflows/coordinator/steps')
  const { readRunChain } = await import('../lib/threads/read')
  const { resumeNativeWorker, finishNativeDelegation, pairForeman } = await import('./support/native-thread')
  const { sendThreadMessage } = await import('../lib/thread-continue')
  const { db, pool: appPool } = await import('../lib/db')
  const { InboxStore } = await import('../lib/inbox/store')
  const inbox = new InboxStore(appPool, (_, __, work) => work({ personal: true }), async () => {}, async () => {})
  const { admitWorkThread, createThread } = await import('../lib/threads/store')
  const { workspacePool } = await import('../lib/workspace-db')
  const { withProjectResourceLease } = await import('../lib/project-resources/store')
  const { chatBotId } = await import('../lib/coordinator/coordinator-bot')
  const users: string[] = []
  const github = githubAppStub()
  github.install('octo/repo', { contents: 'write', pull_requests: 'write' })
  let githubAccount = 9_500_000
  t.after(async () => {
    await coordinator.flush()
    github.restore()
    await pool.query('DELETE FROM run_messages WHERE "userId" = ANY($1)', [users])
    await cleanGitHubThreadDispatch(pool, users)
    await pool.query('DELETE FROM model_api_keys WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM bot_model_choices WHERE "ownerId" = ANY($1)', [users])
    await (await import('../lib/builtin-gateway/runtime')).builtinGateway()?.stop()
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })
  const person = async (registerTask = false) => {
    const id = await seedUser(pool, 'thread-continue')
    users.push(id)
    const githubAccountId = String(++githubAccount)
    await pool.query(`INSERT INTO account (id,"accountId","providerId","userId","createdAt","updatedAt") VALUES ($1,$2,'github',$3,now(),now())`, [randomUUID(), githubAccountId, id])
    github.allowWriter('octo/repo', githubAccountId)
    // Connected in 插件 › GitHub, with the App on the repositories these tasks name: dispatch checks the live list.
    await connectGitHub(github, id, githubAccountId, ['octo/repo'])
    await pool.query('INSERT INTO repository_settings ("userId","remoteKey",push) VALUES ($1,$2,$3)', [id, normalizeRepository('octo/repo').key, JSON.stringify({ approved: true, remote: 'origin', approvedByUserId: id, approvedAt: new Date().toISOString() })])
    const ws = await seedWorkspace(pool, id, [{ userId: id, role: 'admin' }])
    // A connected ChatGPT subscription whose account lists gpt-5: 优先使用的模型 is that model by default, 运行位置 本地.
    const connection = randomUUID()
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota) VALUES ($1,$2,$3,'codex','connected',1,$4,$5,'synthetic-subject',$6,$7)`,
      [connection, id, ws.id, `synthetic-${connection}`, 'a'.repeat(64), JSON.stringify({ revision: '1', models: ['gpt-5'] }), JSON.stringify({ vendor: 'codex', source: 'official', status: 'ok', plan: 'Pro', observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .2, resetsAt: null }] })])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5')`, [randomUUID(), id, ws.id, connection])
    const issueId = await seedIssue(pool, id, ws.id, { registered: registerTask })
    await pool.query(`UPDATE issues SET content=$2::jsonb WHERE id=$1`, [issueId, JSON.stringify({ type: 'doc', attrs: { mikka: { number: 2000 + users.length } } })])
    // A computer that takes part (参与调度) and runs gpt-5.
    const deviceId = randomUUID(), agentId = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType",enabled,"lastSeenAt",harnesses,"sessionOpenedAt") VALUES ($1,$2,'MacBook','local','laptop',true,now(),$3,now())`, [deviceId, id, JSON.stringify(mac)])
    await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex',$4)`, [agentId, id, deviceId, `codex-${deviceId.slice(0, 8)}`])
    await seedWorkerAssignments(pool, { ownerId: id, workspaceId: ws.id }, {
      place: 'device', deviceId, agentId, harness: 'codex', model: 'gpt-5', source: { kind: 'subscription', connectionId: connection },
    })
    const botId = await chatBotId(id, null, ws.id)
    return { id, issueId, botId, ws, connection, deviceId, agentId }
  }
  const end = (runId: string, status: string) => pool.query(`UPDATE agent_runs SET status=$2,"finishedAt"=now(),"updatedAt"=now() WHERE id=$1`, [runId, status])

  // This suite covers continuation identity, not the separate quota-age gate.
  // Earlier subtests can take over a minute on a loaded CI worker; renew the
  // synthetic provider observation before each case, just as its live meter
  // would. Preserve all allowance fields and production's strict 60 s gate.
  t.beforeEach(async () => {
    await pool.query(`UPDATE byos_connections SET quota=jsonb_set(quota, '{observedAt}', to_jsonb(now()::text)) WHERE "ownerId"=ANY($1)`, [users])
  })

  async function observeFixtureAllowance(account: { id: string; connection: string }) {
    const result = await pool.query(
      `UPDATE byos_connections SET quota=jsonb_set(quota,'{observedAt}',to_jsonb($3::text))
       WHERE id=$1 AND "ownerId"=$2 AND state='connected'`,
      [account.connection, account.id, new Date().toISOString()],
    )
    assert.equal(result.rowCount, 1)
  }

  const a = await person()
  const first = await steps.dispatchRun(a.id, { issueId: a.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, a.botId) as unknown as { runId: string; thread: string }
  assert.equal(first.thread, 'new', JSON.stringify(first))

  await t.test('a standalone submission survives concurrent replay and continues without allocating an issue', async () => {
    const { seedNativeThread } = await import('./support/native-thread')
    const { standaloneRunBound } = await import('../lib/tenant-data/thread-bindings')
    const { readOwnedThread } = await import('../lib/thread-lifecycle-owner')
    const { id, ws, deviceId, issueId, botId } = await person()
    const reader = { id }
    const input = { expectedOwnerId: id, expectedWorkspaceId: ws.id, requestId: randomUUID(), message: 'Inspect the workspace',
      environmentId: null, machine: { kind: 'device' as const, deviceId } }
    const submit = () => seedNativeThread(reader, ws.id, input)
    await assert.rejects(seedNativeThread(reader, ws.id, { ...input, expectedOwnerId: a.id }), { code: 'authRequired' })
    await assert.rejects(seedNativeThread(reader, ws.id, { ...input, expectedWorkspaceId: a.ws.id }), { code: 'workspaceAccessDenied' })
    await assert.rejects(seedNativeThread(reader, ws.id, { ...input, machine: { kind: 'device', deviceId: a.deviceId } }))
    const receipts = await Promise.all([submit(), submit()])
    const threadId = receipts[0].threadId
    assert.equal(receipts[1].threadId, threadId)
    const { createHash } = await import('node:crypto')
    const originalRequest = { userId: id, workspaceId: ws.id, message: input.message, machine: input.machine, environmentId: null }
    const originalFingerprint = createHash('sha256').update(JSON.stringify(originalRequest)).digest('hex')
    assert.equal((await pool.query('SELECT "dispatchFingerprint" FROM agent_runs WHERE thread_id=$1', [threadId])).rows[0].dispatchFingerprint, originalFingerprint)
    assert.deepEqual(await seedNativeThread(reader, ws.id, { ...input, botId: null }), { threadId, duplicate: true })
    assert.deepEqual(receipts.map(r => r.duplicate).sort(), [false, true])
    await assert.rejects(seedNativeThread(reader, ws.id, { ...input, message: 'Changed' }), { code: 'submissionConflict' })
    const actor = { ownerId: id, workspaceId: ws.id, threadId }
    const firstTurn = await readOwnedThread(appPool, actor)
    assert.ok(firstTurn)
    assert.equal(firstTurn.attempts.length, 1)
    assert.notEqual(firstTurn.rootRunId, threadId)
    assert.equal(await standaloneRunBound(appPool, id, ws.id, firstTurn.rootRunId), threadId)
    assert.equal(await standaloneRunBound(appPool, id, a.ws.id, firstTurn.rootRunId), undefined)
    assert.equal(await readOwnedThread(appPool, { ...actor, ownerId: a.id }), null)
    await end(firstTurn.rootRunId, 'succeeded')
    const requestId = randomUUID()
    const { threadReplyTarget } = await import('../lib/thread-submission')
    const target = async (key: string) => {
      const chain = await readOwnedThread(appPool, actor)
      assert.ok(chain)
      return threadReplyTarget(appPool, id, chain, key)
    }
    const reply = async () => resumeNativeWorker(id, firstTurn.rootRunId, 'Continue', requestId)
    const next = await reply()
    assert.equal(next.continued, true)
    assert.deepEqual(await reply(), next)
    assert.equal((await readOwnedThread(appPool, actor))?.latestRunId, next.runId)
    assert.equal(await standaloneRunBound(appPool, id, ws.id, next.runId), threadId)
    assert.equal(await standaloneRunBound(appPool, id, ws.id, firstTurn.rootRunId), undefined)
    const bound = { source: 'human' as const, sessionId: randomUUID(), expectedLatestRunId: firstTurn.rootRunId }
    await assert.rejects(sendThreadMessage(id, firstTurn.rootRunId, 'Stale prompt', bound, randomUUID()), { code: 'threadReplaced' })
    const queueId = randomUUID()
    const queue = async () => sendThreadMessage(id, await target(queueId), 'When ready', 'user', queueId, 'queue')
    assert.deepEqual(await queue(), { runId: next.runId, continued: false })
    assert.deepEqual(await submit(), { threadId, duplicate: true })
    assert.deepEqual((await pool.query('SELECT id FROM issues WHERE "workspaceId"=$1', [ws.id])).rows, [{ id: issueId }])
    assert.deepEqual((await pool.query('SELECT id, issue_id, bot_id FROM threads WHERE workspace_id=$1 AND kind=\'work\'', [ws.id])).rows,
      [{ id: threadId, issue_id: null, bot_id: botId }])
    const runs = await pool.query('SELECT thread_id,"issueId","botId" FROM agent_runs WHERE "userId"=$1', [id])
    assert.equal(runs.rowCount, 2)
    for (const row of runs.rows) assert.deepEqual(row, { thread_id: threadId, issueId: null, botId })

    const { persistRunCompletion } = await import('../lib/run-publications')
    const { retryQuotaPausedRun } = await import('../lib/run-quota')
    await pool.query(`UPDATE agent_runs SET status='running', "leaseExpiresAt"=now()+interval '1 minute' WHERE id=$1`, [next.runId])
    await persistRunCompletion(id, next.runId, { stopReason: 'quota_exhausted' }, deviceId)
    const paused = await pool.query('SELECT status, "pauseReason" FROM agent_runs WHERE id=$1', [next.runId])
    assert.deepEqual(paused.rows, [{ status: 'paused', pauseReason: 'quota_exhausted' }])
    const retry = await retryQuotaPausedRun(id, next.runId)
    assert.deepEqual(await retryQuotaPausedRun(id, next.runId), retry)
    assert.equal((await readOwnedThread(appPool, actor))?.latestRunId, retry.runId)
    assert.equal(await standaloneRunBound(appPool, id, ws.id, retry.runId), threadId)
    assert.equal(await standaloneRunBound(appPool, id, ws.id, next.runId), undefined)
    assert.deepEqual(await queue(), { runId: next.runId, continued: false })
    assert.deepEqual(await reply(), next)
    assert.equal(await target(randomUUID()), retry.runId)
    const { requestRunStop } = await import('../lib/agent-runs')
    await assert.rejects(requestRunStop(id, next.runId, 'exact'), { code: 'threadReplaced' })
    assert.equal((await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1', [retry.runId])).rows[0].stopRequestedAt, null)
    assert.deepEqual(await requestRunStop(id, retry.runId, 'exact'), { stoppedRunIds: [retry.runId] })
    const held = await pool.query(`SELECT status,"failureCode",text,"sentRunId" FROM thread_queued_messages
      WHERE "userId"=$1 AND "requestId"=$2`, [id, queueId])
    assert.deepEqual(held.rows, [{ status: 'failed', failureCode: 'threadDeliveryUnavailable', text: 'When ready', sentRunId: null }])
    assert.equal((await pool.query('SELECT 1 FROM issues WHERE "workspaceId"=$1', [ws.id])).rowCount, 1)
  })

  await t.test('a native worker binds explicit botId/environmentId and rejects missing Bot or Factory admission', async () => {
    const { seedNativeThread } = await import('./support/native-thread')
    const { queueStandaloneDevice } = await import('../lib/threads/queue-device')
    const { admitDirectTurn } = await import('../lib/factory/direct-turn-store')
    const { writeTransaction } = await import('../lib/operations/write-transaction')
    const { standaloneRunBound } = await import('../lib/tenant-data/thread-bindings')
    const { readOwnedThread } = await import('../lib/thread-lifecycle-owner')
    const { id, ws, deviceId } = await person()
    const reader = { id }
    const customBotId = await seedBoundBot(pool, ws.id, id, { name: 'Feature Bot' })
    const customEnvId = (await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [customBotId])).rows[0].environmentId
    const unboundEnvId = randomUUID()
    await pool.query(`INSERT INTO workspace_environments (id,"workspaceId",name,configuration,"createdBy","updatedBy") VALUES ($1,$2,'Unbound Env','{}',$3,$3)`, [unboundEnvId, ws.id, id])
    const envlessBotId = await seedBot(pool, ws.id, id, 'Legacy Unbound Bot')
    const archivedBotId = await seedBoundBot(pool, ws.id, id, { name: 'Archived Bot' })
    await pool.query('UPDATE bots SET "archivedAt"=now() WHERE id=$1', [archivedBotId])
    const baseInput = { expectedOwnerId: id, expectedWorkspaceId: ws.id, message: 'Run with bot', machine: { kind: 'device' as const, deviceId } }

    // Rejects archived bot, foreign bot, bot without environment, mismatched env, and env with no bound bot
    await assert.rejects(seedNativeThread(reader, ws.id, { ...baseInput, requestId: randomUUID(), botId: archivedBotId }), { code: 'botNotFound' })
    await assert.rejects(seedNativeThread(reader, ws.id, { ...baseInput, requestId: randomUUID(), botId: a.botId }), { code: 'botNotFound' })
    await assert.rejects(seedNativeThread(reader, ws.id, { ...baseInput, requestId: randomUUID(), botId: envlessBotId }), { code: 'botEnvironmentUnavailable' })
    await assert.rejects(seedNativeThread(reader, ws.id, { ...baseInput, requestId: randomUUID(), botId: customBotId, environmentId: unboundEnvId }), { code: 'validationGeneric' })
    await assert.rejects(seedNativeThread(reader, ws.id, { ...baseInput, requestId: randomUUID(), environmentId: unboundEnvId }), { code: 'botNotFound' })

    // Explicit botId binds both thread and run to that Bot and its Environment;
    // fingerprint hashes actual caller inputs so switching to environmentId-only conflicts
    const explicitKey = randomUUID()
    const explicit = await seedNativeThread(reader, ws.id, { ...baseInput, requestId: explicitKey, botId: customBotId })
    assert.deepEqual(
      await seedNativeThread(reader, ws.id, { ...baseInput, requestId: explicitKey, botId: customBotId }),
      { threadId: explicit.threadId, duplicate: true },
    )
    await pool.query('UPDATE bots SET "archivedAt"=now() WHERE id=$1', [customBotId])
    assert.deepEqual(await seedNativeThread(reader, ws.id, { ...baseInput, requestId: explicitKey, botId: customBotId }),
      { threadId: explicit.threadId, duplicate: true })
    await pool.query('UPDATE bots SET "archivedAt"=NULL WHERE id=$1', [customBotId])
    await assert.rejects(
      seedNativeThread(reader, ws.id, { ...baseInput, requestId: explicitKey, environmentId: customEnvId }),
      { code: 'submissionConflict' },
    )
    assert.deepEqual(
      (await pool.query('SELECT bot_id, environment_id FROM threads WHERE id=$1', [explicit.threadId])).rows,
      [{ bot_id: customBotId, environment_id: customEnvId }],
    )
    const explicitChain = await readOwnedThread(appPool, { ownerId: id, workspaceId: ws.id, threadId: explicit.threadId })
    assert.ok(explicitChain)
    await writeTransaction(appPool, client => admitDirectTurn(client, explicitChain.rootRunId, id, ws.id))
    await assert.rejects(writeTransaction(appPool, async client => {
      await client.query(`UPDATE agent_runs SET "agentDefinition"="agentDefinition" #- '{executionIdentity,botId}' WHERE id=$1`, [explicitChain.rootRunId])
      await admitDirectTurn(client, explicitChain.rootRunId, id, ws.id)
    }), { code: 'runInvalid' })
    assert.equal(await standaloneRunBound(appPool, id, ws.id, explicitChain.rootRunId), explicit.threadId)
    await end(explicitChain.rootRunId, 'succeeded')
    const explicitNext = await resumeNativeWorker(id, explicitChain.rootRunId, 'Follow up on bound bot')
    assert.equal(explicitNext.continued, true)
    assert.equal((await pool.query('SELECT "botId" FROM agent_runs WHERE id=$1', [explicitNext.runId])).rows[0].botId, customBotId)

    // Deleting a Bot (ON DELETE SET NULL) revokes continuation.
    const { deleteOwnedBot } = await import('../lib/bot-lifecycle')
    const doomedBotId = await seedBoundBot(pool, ws.id, id, { name: 'Doomed Bot' })
    const doomed = await seedNativeThread(reader, ws.id, { ...baseInput, requestId: randomUUID(), botId: doomedBotId })
    const doomedChain = await readOwnedThread(appPool, { ownerId: id, workspaceId: ws.id, threadId: doomed.threadId })
    assert.ok(doomedChain)
    assert.equal(await standaloneRunBound(appPool, id, ws.id, doomedChain.rootRunId), doomed.threadId)
    await end(doomedChain.rootRunId, 'succeeded')
    await deleteOwnedBot({ ownerId: id, workspaceId: ws.id }, doomedBotId)
    assert.deepEqual(
      (await pool.query('SELECT bot_id FROM threads WHERE id=$1', [doomed.threadId])).rows,
      [{ bot_id: null }],
    )
    assert.equal(await standaloneRunBound(appPool, id, ws.id, doomedChain.rootRunId), undefined)
    await assert.rejects(sendThreadMessage(id, doomedChain.rootRunId, 'Should fail after bot delete', 'user', randomUUID()))

    // Explicit environmentId without botId resolves the active owned Bot bound to that Environment
    const byEnv = await seedNativeThread(reader, ws.id, { ...baseInput, requestId: randomUUID(), environmentId: customEnvId })
    assert.deepEqual(
      (await pool.query('SELECT bot_id, environment_id FROM threads WHERE id=$1', [byEnv.threadId])).rows,
      [{ bot_id: customBotId, environment_id: customEnvId }],
    )

    // Even an owned Bot, Environment and ready device are insufficient without
    // the Foreman's Worker selection. Reject before creating a run or receipt.
    const thread = await createThread(db, { workspaceId: ws.id, ownerId: id, botId: customBotId, environmentId: customEnvId })
    await assert.rejects(withProjectResourceLease(reader, ws.id, () => writeTransaction(appPool, client =>
      queueStandaloneDevice(client, {
        userId: id, workspaceId: ws.id, threadId: thread.id, botId: customBotId, environmentId: customEnvId,
        message: 'Unassigned request', machine: { kind: 'device', deviceId },
      }))), { code: 'threadModelUnavailable' })
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE thread_id=$1', [thread.id])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM factory_tasks WHERE "threadId"=$1', [thread.id])).rowCount, 0)
  })

  async function standaloneQueue(research?:boolean) {
    const { seedNativeThread } = await import('./support/native-thread')
    const { readOwnedThread } = await import('../lib/thread-lifecycle-owner')
    const { threadReplyTarget } = await import('../lib/thread-submission')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { id, ws, deviceId, botId } = await person()
    const { threadId } = await seedNativeThread({ id }, ws.id, {
      expectedOwnerId: id, expectedWorkspaceId: ws.id, requestId: randomUUID(), message: 'Inspect the workspace',
      environmentId: null, machine: { kind: 'device', deviceId }, research,
    })
    const chain = async () => {
      const current = await readOwnedThread(appPool, { ownerId: id, workspaceId: ws.id, threadId })
      assert.ok(current)
      return current
    }
    const run = (await chain()).rootRunId
    const { syncDirectTurn } = await import('../lib/factory/direct-turn-store')
    const { writeTransaction } = await import('../lib/operations/write-transaction')
    const start = (runId: string) => writeTransaction(appPool, async client => {
      await client.query(`UPDATE agent_runs SET status='running',"leaseExpiresAt"=now()+interval '1 minute'
        WHERE id=$1 AND status='queued'`, [runId])
      await syncDirectTurn(client, runId, id)
    })
    const finish = (runId: string, stopReason: 'submitted' | 'turn_ended' = 'submitted') => persistRunCompletion(id, runId, { stopReason, report: {
      summary: 'Inspected', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null,
    } }, deviceId)
    const enqueue = async (text: string, requestId: string = randomUUID()) =>
      sendThreadMessage(id, await threadReplyTarget(appPool, id, await chain(), requestId), text, 'user', requestId, 'queue')
    const messages = async () => (await pool.query(`SELECT text,status,"claimRunId","sentRunId" FROM thread_queued_messages
      WHERE "rootRunId"=$1 ORDER BY "createdAt",id`, [run])).rows
    await start(run)
    const delegate = (text: string, brief?: string) => finishNativeDelegation(id,threadId,deviceId,text.trim(),brief)
    return { id, ws, botId, threadId, run, deviceId, start, finish, chain, enqueue, messages, delegate }
  }

  await t.test('the next Worker turn keeps the native chain but never replays a previous Foreman brief', async () => {
    const { id, run, start, finish, enqueue, delegate } = await standaloneQueue()
    const request = 'Read notes.txt', brief = 'Read only the notes in this checkout.'
    await enqueue(request)
    await finish(run)
    const first = await delegate(request, brief)
    const read = async (runId: string) => (await pool.query(`SELECT prompt,"continuesRunId","agentId","deviceId",
      "agentDefinition"->>'inputDigest' AS digest FROM agent_runs WHERE id=$1`, [runId])).rows[0]
    const source = await read(first.runId)
    assert.ok(source.digest)
    assert.equal(source.prompt, request)
    await start(first.runId)
    await finish(first.runId)
    const follow = 'Now read README.md 📘'
    const second = await resumeNativeWorker(id, first.runId, follow)
    assert.deepEqual(await read(second.runId), { ...source, prompt: follow, continuesRunId: first.runId, digest: null })
    assert.deepEqual(await read(first.runId), source)
  })

  const filePatch = 'diff --git a/notes.txt b/notes.txt\nnew file mode 100644\n--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1 @@\n+From this reply\n'
  async function uploadCheckpoint(id: string, runId: string, turnText: string | null, workspaceText = filePatch) {
    const { gzipSync } = await import('node:zlib')
    const { issueDeviceToken } = await import('../lib/device-link')
    const { SOURCE_DAEMON_VERSION, DEVICE_SESSION_HEADER, DEVICE_SESSION_VERSION } = await import('@mikka/protocol/device')
    const { CLIENT_VERSION_HEADER } = await import('@mikka/protocol/version')
    const { POST } = await import('../app/v1/runs/[runId]/checkpoint/route')
    const token = await issueDeviceToken(id)
    const turn = turnText === null ? { state: 'tooLarge' } : { state: 'ready', patch: gzipSync(turnText).toString('base64') }
    const response = await POST(new Request(`http://localhost/v1/runs/${runId}/checkpoint`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, [CLIENT_VERSION_HEADER]: SOURCE_DAEMON_VERSION, [DEVICE_SESSION_HEADER]: String(DEVICE_SESSION_VERSION), 'content-type': 'application/json' },
      body: JSON.stringify({ baseCommit: 'b'.repeat(40), patch: gzipSync(workspaceText).toString('base64'),
        files: 1, takenAt: new Date().toISOString(), turn }),
    }), { params: Promise.resolve({ runId }) })
    assert.equal(response.status, 200, await response.clone().text())
    const { takenAt } = await response.json()
    return { session: 'exited' as const, checkpoint: 'ready' as const, checkpointTakenAt: takenAt, observedAt: takenAt }
  }

  const { conversationDirectory } = await import('../lib/conversation-directory')
  const { readWorkspaceBlueprints } = await import('../lib/factory/blueprint-http')
  const { listNeedsYou } = await import('../lib/needs-you')
  const { tokenWorkspace } = await import('../lib/tokens/principal')
  await t.test('Factory finishes a direct answer and resolves each follow-up from its own evidence', async () => {
    const { emptyRunReport } = await import('@mikka/protocol/run')
    const { persistRunEventBatch } = await import('../lib/secrets/run-events')
    const { identityMasker } = await import('../lib/secrets/mask')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { threadActionSession } = await import('./support/thread-action-request')
    const { getIssueThread, getThreadTurnChanges } = await import('../app/actions/agents')
    const { id, ws, botId, threadId, run, deviceId, start, finish } = await standaloneQueue()
    const tasks = () => pool.query(`SELECT id,"userId","botId","issueId","sourceEventId","candidateId",status,revision,route->>'outcome' AS outcome
      FROM factory_tasks WHERE "threadId"=$1`, [threadId])
    const taskId = (await tasks()).rows[0].id
    const { createFactoryStore } = await import('../lib/factory/store')
    const { createFactoryHumanStore } = await import('../lib/factory/human-store')
    const { createFactorySpecApproval } = await import('../lib/factory/spec-approval')
    const { handleFactoryFlow } = await import('../lib/factory/flow-http')
    const store = createFactoryHumanStore(pool, bot => createFactoryStore(pool, async () => false, bot))
    const getFlow = (userId: string) => handleFactoryFlow(pool, store, createFactorySpecApproval(pool, store), {
      actor: { userId, sessionId: 'test' }, authorization: null, method: 'GET', taskId,
      origin: null, url: `https://app.invalid/api/factory/tasks/${taskId}/flow`,
    })
    assert.equal((await getFlow(a.id)).status, 404)
    assert.notEqual(taskId, threadId)
    assert.deepEqual((await tasks()).rows, [{ id: taskId, userId: id, botId, issueId: null, sourceEventId: null,
      candidateId: null, status: 'running', revision: 4, outcome: 'deliverable' }])
    const blueprint = (bot = botId) => readWorkspaceBlueprints(appPool, { ownerId: id, workspaceId: ws.id, botId: bot })
    const checkTurn = async (stage: 'implement', status: string, reason = 'blocked') => {
      const snapshot = await getFlow(id)
      assert.equal(snapshot.status, 200)
      const inline = await flow()
      assert.equal(inline?.workStatus, status)
      assert.deepEqual(snapshot.body, { version: 2, id: taskId, threadId, issueId: null, botId,
        revision: (await tasks()).rows[0].revision, ...inline, review: null, acceptance: null, pullRequest: null })
      const { stageCounts, recentRuns, needsYouCount } = await blueprint()
      assert.equal(stageCounts[stage].total, 1)
      assert.equal(stageCounts[stage].active, Number(status === 'working'))
      assert.equal(stageCounts[stage].failed, Number(status === 'blocked'))
      assert.equal(needsYouCount, 0)
      assert.deepEqual(recentRuns.map(r => [r.id, r.threadId, r.issueId, r.stage, r.workStatus, r.workerId]),
        [[taskId, threadId, null, stage, status, 'implementer']])
      const entry = (await detail()).thread.latestRunId === run ? ['start', 'start:work','triage:2'] : []
      const completedEdges = inline?.completion === 'answered' ? ['implement:0','work:0'] : ['implement:1', 'work:1']
      assert.deepEqual(recentRuns[0].transitionIds, status === 'done' ? [...entry, ...completedEdges] : entry)
      const directory = await conversationDirectory(appPool, id, ws.id, { botId })
      const current = directory.items.find(item => item.threadId === threadId)
      assert.equal(current?.workStatus, status)
      assert.equal(current?.factoryStage, status === 'done' ? 'completed' : 'implement')
      const expectedPending = status === 'blocked' ? 1 : 0
      assert.equal((await inbox.pendingCounts(id, ws.id, botId)).count, expectedPending)
      const pending = await inbox.list(id, ws.id, 'pending', 10, undefined, botId)
      assert.deepEqual(pending.items.map(item => [item.threadId, item.reason]), expectedPending ? [[threadId, reason]] : [])
      assert.deepEqual((await listNeedsYou({ id })).map(item => [item.threadId, item.detail]), expectedPending ? [[threadId, 'blocked']] : [])
      assert.equal((await blueprint(a.botId)).recentRuns.length, 0)
    }
    const session = await threadActionSession(id, ws.id)
    const detail = () => session.run(() => getIssueThread(null, threadId, { kind: 'history' }))
    const flow = async () => (await detail()).thread.factoryFlow
    const answered = { stage: 'completed', stages: ['triage', 'implement', 'completed'], workStatus: 'done', completion: 'answered' }
    assert.deepEqual(await flow(), { stage: 'implement', stages: ['triage', 'implement'], workStatus: 'working' })
    await checkTurn('implement', 'working')
    await persistRunEventBatch(run, 0, [
      { type: 'tool-input-start', toolCallId: 'read', toolName: 'read_file' },
      { type: 'tool-output-available', toolCallId: 'read', output: 'Read only' },
      { type: 'text-delta', id: 'answer', delta: 'The workspace is empty.' },
    ], identityMasker)
    await persistRunCompletion(id, run, { stopReason: 'turn_ended', report: emptyRunReport() }, deviceId)
    const first = await detail()
    assert.equal(first.thread.factoryTaskId, taskId)
    assert.equal((await tasks()).rows[0].outcome, 'answer')
    assert.deepEqual(first.thread.factoryFlow, answered)
    assert.equal(first.chunks.filter(event => event.chunk.type === 'text').length, 0, 'a streamed answer is never repeated')
    await checkTurn('implement', 'done')
    assert.equal((await readRunChain(pool, a.id, run)), null)
    const next = await resumeNativeWorker(id, run, 'Continue')
    assert.deepEqual(await flow(), { stage: 'implement', stages: ['triage', 'implement'], workStatus: 'waiting' })
    await checkTurn('implement', 'waiting')
    const queued = (await tasks()).rows
    const disconnect = () => pool.query('UPDATE devices SET "sessionClosedAt"=now() WHERE id=$1', [deviceId])
    const reconnect = () => pool.query('UPDATE devices SET "sessionOpenedAt"=now() WHERE id=$1', [deviceId])
    await disconnect()
    await checkTurn('implement', 'blocked', 'offline')
    assert.deepEqual((await tasks()).rows, queued, 'device presence must not rewrite the queued turn')
    await reconnect()
    await checkTurn('implement', 'waiting')
    await start(next.runId)
    await disconnect()
    await checkTurn('implement', 'working')
    await reconnect()
    // A whitespace-only stream doesn't supply a visible reply. A valid
    // report is still the answer in both full and incremental history.
    await persistRunEventBatch(next.runId, 0, [
      { type: 'text-delta', id: 'empty', delta: '\n\t\u00a0\u3000' },
    ], identityMasker)
    const beforeSummary = (await detail()).historyPage!
    await finish(next.runId)
    assert.deepEqual(await flow(), answered)
    const summary = await session.run(() => getIssueThread(null, threadId, { kind: 'history',
      after: { chain: beforeSummary.chain, count: beforeSummary.count, position: beforeSummary.latest! },
    }))
    assert.deepEqual(summary.chunks.map(event => event.chunk.text), ['Inspected'])
    const change = await resumeNativeWorker(id, next.runId, 'Write a file')
    await start(change.runId)
    const queuedChange = await detail()
    const cursor = queuedChange.historyPage!
    assert.deepEqual(queuedChange.chunks.filter(event => event.chunk.type === 'text').map(event => event.chunk.text), ['Inspected'])
    const safePoint = await uploadCheckpoint(id, change.runId, filePatch)
    await persistRunCompletion(id, change.runId, { stopReason: 'turn_ended',
      report: { ...emptyRunReport('Saved'), safePoint, filesChanged: ['from-an-older-reply.txt'] } }, deviceId)
    await finish(change.runId)
    assert.deepEqual(await flow(), { stage: 'completed', stages: ['triage', 'implement', 'completed'], completion: 'delivered', workStatus: 'done' })
    await checkTurn('implement', 'done')
    const after = { chain: cursor.chain, count: cursor.count, position: cursor.latest! }
    const appended = await session.run(() => getIssueThread(null, threadId, { kind: 'history', after }))
    assert.equal(appended.historyPage?.append, true)
    assert.equal(appended.chunks.length, 1, 'a summary-only file delivery appends once, including on completion replay')
    assert.equal(appended.chunks[0].chunk.text, 'Saved')
    const fileReceipt = { turnRunId: change.runId, fileCount: 1, files: ['notes.txt'], state: 'ready', additions: 1, deletions: 0 }
    assert.deepEqual(appended.chunks[0].delivery, fileReceipt)
    const delivery = (await detail()).chunks.find(event => event.delivery)?.delivery
    assert.deepEqual(delivery, fileReceipt)
    const preview = await session.run(() => getThreadTurnChanges(null, threadId, delivery.turnRunId))
    assert.equal(preview.state, 'ready')
    if (preview.state === 'ready') assert.deepEqual(preview.changes.files.map(file => file.path), ['notes.txt'])
    assert.deepEqual(await session.run(() => getThreadTurnChanges(null, threadId, randomUUID())), { state: 'none' })
    const completed = (await tasks()).rows
    assert.equal(completed.length, 1)
    assert.equal(completed[0].outcome, 'deliverable')
    await finish(run)
    const { afterRunEnded } = await import('../lib/run-completion-effects')
    await afterRunEnded(id, run)
    assert.deepEqual((await tasks()).rows, completed)
    const silent = await resumeNativeWorker(id, change.runId, 'Continue')
    await start(silent.runId)
    await persistRunEventBatch(silent.runId, 0, [{ type: 'text-delta', id: 'blank', delta: ' ' }], identityMasker)
    const forged = { ...emptyRunReport(), factoryOutcome: 'answer' }
    await persistRunCompletion(id, silent.runId, { stopReason: 'turn_ended', report: forged }, deviceId)
    const missing = await flow()
    assert.equal(missing?.completion, undefined)
    const history = await detail()
    assert.deepEqual(history.chunks.filter(c => c.delivery).map(c => c.delivery), [delivery])
    assert.deepEqual(await session.run(() => getThreadTurnChanges(null, threadId, change.runId)), preview)
    assert.deepEqual(await session.run(() => getThreadTurnChanges(null, threadId, silent.runId)), { state: 'none' })
    assert.equal(history.chunks.filter(c => c.chunk.text === 'Saved').length, 1)
    assert.equal(missing?.workStatus, 'blocked')
    await checkTurn('implement', 'blocked')
    assert.deepEqual((await pool.query(`SELECT "runId",status,position FROM factory_attempts WHERE "taskId"=$1 ORDER BY position`, [taskId])).rows, [
      { runId: null, status: 'passed', position: 1 }, { runId: run, status: 'passed', position: 2 }, { runId: null, status: 'passed', position: 3 }, { runId: next.runId, status: 'passed', position: 4 },
      { runId: null, status: 'passed', position: 5 }, { runId: change.runId, status: 'passed', position: 6 }, { runId: null, status: 'passed', position: 7 }, { runId: silent.runId, status: 'blocked', position: 8 },
    ])
    await pool.query('UPDATE agent_runs SET "conversationArchivedAt"=now() WHERE id=$1', [run])
    assert.equal((await getFlow(id)).status, 404)
    assert.deepEqual((await blueprint()).recentRuns, [])
    await pool.query('UPDATE agent_runs SET "conversationArchivedAt"=NULL WHERE id=$1', [run])
    assert.equal((await getFlow(id)).status, 200)
    await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [threadId])
    assert.deepEqual((await blueprint()).recentRuns, [])
    assert.equal((await getFlow(id)).status, 404)
    assert.equal((await inbox.pendingCounts(id, ws.id, botId)).count, 0)
  })

  await t.test('per-turn file changes survive follow-ups, stale receipts and a no-op in a dirty workspace', async () => {
    const { emptyRunReport } = await import('@mikka/protocol/run')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { threadActionSession } = await import('./support/thread-action-request')
    const { getIssueThread, getThreadChanges, getThreadTurnChanges } = await import('../app/actions/agents')
    const { id, ws, threadId, run, deviceId, start } = await standaloneQueue()
    const session = await threadActionSession(id, ws.id)
    const detail = () => session.run(() => getIssueThread(null, threadId, { kind: 'history' }))
    const preview = (turnId: string) => session.run(() => getThreadTurnChanges(null, threadId, turnId))
    const update = 'diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-From this reply\n+Second reply\n'
    const workspace = filePatch.replace('From this reply', 'Second reply')
    let previous = run
    const complete = async (prompt: string, text: string | null, stale = false) => {
      const current = prompt ? (await resumeNativeWorker(id, previous, prompt)).runId : run
      await start(current)
      const point = await uploadCheckpoint(id, current, text, prompt ? workspace : filePatch)
      if (stale) point.checkpointTakenAt = new Date(Date.parse(point.checkpointTakenAt) - 1000).toISOString()
      const report = { ...emptyRunReport('Answer'), safePoint: point, filesChanged: ['notes.txt', '.env', 'notes.txt'],
        turnSummary: { state: 'ready', additions: 1234, deletions: 0 } }
      await persistRunCompletion(id, current, { stopReason: 'turn_ended', report }, deviceId)
      previous = current
      return current
    }
    await complete('', filePatch)
    const second = await complete('Revise the first line', update)
    const followUp = await complete('What does it say?', '')
    assert.equal((await detail()).thread.factoryFlow?.completion, 'answered')
    assert.deepEqual(await preview(followUp), { state: 'none' })
    const all = await session.run(() => getThreadChanges(null, threadId))
    assert.equal(all.state, 'ready')
    if (all.state === 'ready') assert.equal(all.changes.deletions, 0)
    const stale = await complete('Try another change', update, true)
    const large = await complete('Make a large change', null)
    const delivery = (await detail()).chunks.flatMap(event => event.delivery ?? [])
    const file = { fileCount: 1, files: ['notes.txt'] }
    assert.deepEqual(delivery, [
      { ...file, turnRunId: run, state: 'ready', additions: 1, deletions: 0 },
      { ...file, turnRunId: second, state: 'ready', additions: 1, deletions: 1 },
      { ...file, turnRunId: stale, state: 'reported' }, { ...file, turnRunId: large, state: 'tooLarge' },
    ])
    const change = await preview(second)
    assert.equal(change.state, 'ready')
    if (change.state === 'ready') assert.deepEqual(change.changes.files[0].blocks.map(block =>
      block.kind === 'line' && [block.line.kind, block.line.text]), [['removed', 'From this reply'], ['added', 'Second reply']])
    assert.deepEqual(await preview(stale), { state: 'none' })
    assert.deepEqual(await preview(large), { state: 'tooLarge' })
  })

  await t.test('a direct API key failure blocks attention and keeps the failed attempt after a new message', async () => {
    const { captureRunFailure } = await import('@mikka/protocol/run-failure')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { id, ws, botId, run, threadId, deviceId, chain } = await standaloneQueue()
    const failureDetails = captureRunFailure({ statusCode: 401, code: 'invalid_api_key' }, { runId: run, credential: 'api_key' })
    await persistRunCompletion(id, run, { stopReason: 'error', failureDetails }, deviceId)
    const history = await chain()
    assert.equal(history.attempts[0].failureDetails?.category, 'api_key')
    assert.equal(history.factoryFlow?.needsYou?.kind, 'blocked')
    assert.deepEqual((await listNeedsYou({ id })).map(item => [item.threadId, item.detail]), [[threadId, 'blocked']])
    const blueprint = await readWorkspaceBlueprints(appPool, { ownerId: id, workspaceId: ws.id, botId })
    assert.deepEqual(blueprint.recentRuns.map(item => [item.threadId, item.status, item.workStatus]), [[threadId, 'blocked', 'blocked']])
    const directory = (await conversationDirectory(appPool, id, ws.id, { botId })).items.find(item => item.threadId === threadId)
    assert.deepEqual([directory?.workStatus, directory?.attentionKind], ['blocked', 'blocked'])
    const pending = (await inbox.list(id, ws.id, 'pending', 10, undefined, botId)).items
    assert.deepEqual(pending.map(item => [item.threadId, item.reason, item.attentionKind]), [[threadId, 'api_key', 'blocked']])
    const next = await resumeNativeWorker(id, run, 'Try again')
    assert.deepEqual((await chain()).attempts.map(item => [item.runId, item.status]), [[run, 'failed'], [next.runId, 'queued']])
    assert.deepEqual((await pool.query('SELECT status FROM factory_attempts WHERE "runId"=$1', [run])).rows, [{ status: 'failed' }])
    assert.deepEqual(await listNeedsYou({ id }), [])
  })

  await t.test('a direct Inbox question requires a live Bot and the current bound attempt', async () => {
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { id, ws, botId, run, threadId, deviceId, start, finish } = await standaloneQueue()
    await finish(run)
    const next = await resumeNativeWorker(id, run, 'Continue')
    await start(next.runId)
    await persistRunCompletion(id, next.runId, { stopReason: 'asked_human' }, deviceId)
    const pending = async (filter?: string) => {
      const entries = await inbox.list(id, ws.id, 'pending', 10, undefined, filter)
      const counts = await inbox.pendingCounts(id, ws.id, filter)
      return [counts.count, entries.items.map(item => [item.threadId, item.runId, item.botId, item.reason])]
    }
    const visible = [1, [[threadId, next.runId, botId, 'needsReply']]]
    assert.deepEqual(await pending(botId), visible)
    await pool.query('UPDATE bots SET "archivedAt"=now() WHERE id=$1', [botId])
    const archived = await pending()
    await pool.query('UPDATE bots SET "archivedAt"=NULL WHERE id=$1', [botId])
    const other = await seedBoundBot(pool, ws.id, id)
    await pool.query('UPDATE agent_runs SET "botId"=$2 WHERE id=$1', [next.runId, other])
    const mismatched = await pending()
    await pool.query('UPDATE agent_runs SET "botId"=$2 WHERE id=$1', [next.runId, botId])
    const selectAttempt = (runId: string) => pool.query(`UPDATE factory_tasks SET "attemptId"=(
      SELECT id FROM factory_attempts WHERE "runId"=$2) WHERE "threadId"=$1`, [threadId, runId])
    await selectAttempt(run)
    const stale = await pending(botId)
    await selectAttempt(next.runId)
    assert.deepEqual({ archived, mismatched, stale }, { archived: [0, []], mismatched: [0, []], stale: [0, []] })
    assert.deepEqual(await pending(), visible)
  })

  await t.test('a direct question follows the visible root and the token workspace even on a successor', async () => {
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { id, ws, run, threadId, deviceId, start, finish } = await standaloneQueue()
    await finish(run)
    const next = await resumeNativeWorker(id, run, 'Continue')
    await start(next.runId)
    await persistRunCompletion(id, next.runId, { stopReason: 'asked_human' }, deviceId)
    const prompts = async (workspaceId?: string) =>
      (await listNeedsYou({ id, [tokenWorkspace]: workspaceId })).map(item => [item.threadId, item.kind, item.detail])
    const visible = [[threadId, 'question', 'question']]
    assert.deepEqual(await prompts(), visible)
    assert.deepEqual(await prompts(ws.id), visible)
    assert.deepEqual(await prompts(a.ws.id), [])
    await pool.query('UPDATE agent_runs SET "conversationArchivedAt"=now() WHERE id=$1', [run])
    assert.deepEqual(await prompts(), [])
    await pool.query('UPDATE agent_runs SET "conversationArchivedAt"=NULL, "threadReplacedBy"=$2 WHERE id=$1', [run, next.runId])
    assert.deepEqual(await prompts(ws.id), [])
    await pool.query('UPDATE agent_runs SET "threadReplacedBy"=NULL, "deletedAt"=now() WHERE id=$1', [run])
    assert.deepEqual(await prompts(), [])
    await pool.query('UPDATE agent_runs SET "deletedAt"=NULL WHERE id=$1', [run])
    assert.deepEqual(await prompts(), visible)
  })

  await t.test('a terminal lease loss and a late outcome update the current attempt, once', async () => {
    const { reclaimLostRuns } = await import('../lib/run-leases')
    const { MAX_RUN_ATTEMPTS } = await import('../lib/run-retry')
    const { afterRunEnded } = await import('../lib/run-completion-effects')
    const { judgeRunOutcome } = await import('../lib/run-outcome-judge')
    const { id, run, threadId } = await standaloneQueue()
    const current = async (key: string) => (await pool.query(`SELECT t.status, t.revision, a.status AS attempt
      FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE t."threadId"=$1`, [key])).rows[0]
    await pool.query(`UPDATE agent_runs SET attempt=$2,"leaseExpiresAt"=now()-interval '1 minute' WHERE id=$1`, [run, MAX_RUN_ATTEMPTS])
    await reclaimLostRuns(id)
    assert.deepEqual(await current(threadId), { status: 'blocked', revision: 5, attempt: 'failed' })
    await afterRunEnded(id, run)
    assert.equal((await current(threadId)).revision, 5)
    const next = await standaloneQueue()
    await next.finish(next.run)
    assert.equal((await current(next.threadId)).status, 'passed')
    const { readThreadHistory } = await import('../lib/thread-history-read')
    const history = () => readThreadHistory([next.run], 'latest', undefined, true)
    const beforeDecision = await history()
    assert.deepEqual(beforeDecision.chunks.map(event => event.chunk.text), ['Inspected'])
    await judgeRunOutcome(next.run, { decision: async () => ({ outcome: 'blocked', decidedBy: 'decision', reason: 'Needs credentials' }) })
    assert.deepEqual(await current(next.threadId), { status: 'blocked', revision: 6, attempt: 'blocked' })
    assert.deepEqual(await history(), beforeDecision, 'judging the outcome cannot erase the reply or invalidate the cursor')
  })

  for (const summary of ['', 'No edits needed.']) await t.test(`Factory ignores an unexecuted command on a ${summary ? 'text' : 'silent'} turn`, async () => {
    const { emptyRunReport } = await import('@mikka/protocol/run')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { id, run, deviceId, chain } = await standaloneQueue()
    const report = { ...emptyRunReport(summary), verify: { status: 'not_run' as const, command: 'pnpm test' } }
    await persistRunCompletion(id, run, { stopReason: 'turn_ended', report }, deviceId)
    const flow = (await chain()).factoryFlow
    assert.deepEqual(flow?.stages, summary ? ['triage', 'implement', 'completed'] : ['triage', 'implement'])
    assert.equal(flow?.workStatus, summary ? 'done' : 'blocked')
    assert.equal(flow?.completion, summary ? 'answered' : undefined)
  })

  await t.test('Factory preserves a read-only follow-up and does not count its review request as output', async () => {
    const { buildFactoryExecutionEnvelope } = await import('../lib/factory/execution-envelope')
    const { id, run, start, finish, chain } = await standaloneQueue(true)
    const factoryExecution = buildFactoryExecutionEnvelope({ entrypoint: 'thread', requestedOutcome:'answer', readOnly: true })
    const workspaceReview = { batchId: randomUUID(), fingerprint: 'a'.repeat(64), sourceRunId: randomUUID() }
    await pool.query('UPDATE agent_runs SET "agentDefinition"="agentDefinition" || $2::jsonb WHERE id=$1',
      [run, { workspaceReview }])
    await finish(run)
    assert.equal((await chain()).factoryFlow?.completion, 'answered')
    const next = await resumeNativeWorker(id, run, 'Inspect the other file',randomUUID(),undefined,'research')
    const { rows: [child] } = await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [next.runId])
    assert.equal(child.agentDefinition.readOnly, true)
    assert.deepEqual(child.agentDefinition.factoryExecution, factoryExecution)
    await start(next.runId)
    await finish(next.runId)
    assert.equal((await chain()).factoryFlow?.completion, 'answered')
  })

  await t.test('Factory distinguishes a submitted artifact from a text answer without relying on changed paths', async t => {
    const { submitArtifact } = await import('../lib/artifacts/store')
    const { threadActionSession } = await import('./support/thread-action-request')
    const { getIssueThread } = await import('../app/actions/agents')
    const { id, ws, run, threadId, start, finish, chain } = await standaloneQueue()
    const session = await threadActionSession(id, ws.id)
    const documents = async () => (await session.run(() => getIssueThread(null, threadId, { kind: 'history' }))).chunks.flatMap(event => event.documents ?? [])
    const artifact = await submitArtifact({ userId: id, runId: run, issueId: null, authorName: 'Worker' },
      { title: 'Notes', kind: 'markdown', content: 'Delivery notes' })
    assert.ok('artifactId' in artifact)
    t.after(async () => { await pool.query('DELETE FROM artifacts WHERE id=$1', [artifact.artifactId]) })
    await finish(run)
    assert.deepEqual((await chain()).factoryFlow, { stage: 'completed', stages: ['triage', 'implement', 'completed'], completion: 'delivered', workStatus: 'done' })
    const first = { id: artifact.artifactId, version: 1, title: 'Notes' }
    assert.deepEqual(await documents(), [first])
    const next = await resumeNativeWorker(id, run, 'Revise notes')
    await start(next.runId)
    for (const title of ['Draft', 'Revised notes']) {
      const edit = await submitArtifact({ userId: id, runId: next.runId, issueId: null, authorName: 'Worker' },
        { artifactId: artifact.artifactId, title, kind: 'markdown', content: title })
      assert.ok('artifactId' in edit)
    }
    await finish(next.runId)
    assert.deepEqual(await documents(), [first, { ...first, version: 3, title: 'Revised notes' }])
    await pool.query('DELETE FROM artifacts WHERE id=$1', [artifact.artifactId])
    assert.deepEqual(await documents(), [])
  })

  await t.test('Factory withholds an answer on failed checks, a blocker or an outstanding question', async () => {
    const { emptyRunReport } = await import('@mikka/protocol/run')
    const { persistRunCompletion } = await import('../lib/run-publications')
    for (const [reason, expected, kind] of [
      ['turn_ended', 'blocked', 'failed'], ['blocked', 'blocked', 'blocked'], ['asked_human', 'needs_you', 'question'],
    ] as const) {
      const { id, ws, botId, threadId, run, deviceId, chain } = await standaloneQueue()
      const report = emptyRunReport('Partial output')
      if (reason === 'turn_ended') report.verify.status = 'failed'
      await persistRunCompletion(id, run, { stopReason: reason, report }, deviceId)
      const flow = (await chain()).factoryFlow
      assert.deepEqual(flow?.stages, ['triage', 'implement'])
      assert.equal(flow?.workStatus, expected)
      assert.equal(flow?.needsYou?.kind, kind)
      assert.equal(flow?.completion, undefined)
      const blueprint = await readWorkspaceBlueprints(appPool, { ownerId: id, workspaceId: ws.id, botId })
      assert.deepEqual(blueprint.recentRuns.map(item => [item.threadId, item.workStatus]), [[threadId, expected]])
      assert.equal(blueprint.needsYouCount, Number(expected === 'needs_you'))
      const entry = (await conversationDirectory(appPool, id, ws.id, { botId })).items.find(item => item.threadId === threadId)
      assert.deepEqual([entry?.workStatus, entry?.attentionKind], [expected, kind])
      const pending = (await inbox.list(id, ws.id, 'pending', 10, undefined, botId)).items
      assert.deepEqual(pending.map(item => [item.threadId, item.workStatus, item.attentionKind]), [[threadId, expected, kind]])
      assert.equal((await inbox.pendingCounts(id, ws.id, botId)).count, 1)
    }
  })

  await t.test('a finished worker offers queued input once to the Foreman before execution', async () => {
    const { run, finish, chain, enqueue, messages, delegate } = await standaloneQueue()
    await enqueue('Follow up')
    await finish(run, 'turn_ended')
    await finish(run, 'turn_ended')
    assert.equal((await chain()).attempts.length,1)
    await delegate('Follow up')
    const latest = await chain()
    assert.equal(latest.attempts.length, 2)
    assert.equal(latest.attempts[0].status, 'succeeded')
    assert.deepEqual(await messages(), [{ text: 'Follow up', status: 'sent', claimRunId: run, sentRunId: latest.latestRunId }])
  })

  await t.test('a delayed success after stop cannot launch queued input, including after an explicit restart', async () => {
    const { requestRunStop } = await import('../lib/agent-runs')
    const { id, run, start, finish, chain, enqueue, messages, delegate } = await standaloneQueue()
    await enqueue('Old input')
    await requestRunStop(id, run, 'exact')
    await finish(run)
    const stopped = await chain()
    assert.equal(stopped.latestRunId, run)
    assert.equal(stopped.attempts.at(-1)?.status, 'cancelled')
    assert.deepEqual(stopped.factoryFlow, { stage: 'cancelled', stages: ['triage', 'implement', 'cancelled'], workStatus: 'done' })
    assert.deepEqual(await messages(), [{ text: 'Old input', status: 'failed', claimRunId: null, sentRunId: null }])
    await assert.rejects(enqueue('Late queue'), { code: 'threadDeliveryUnavailable' })
    const restart = await resumeNativeWorker(id, run, 'Restart explicitly')
    await start(restart.runId)
    await enqueue('New input')
    await finish(restart.runId)
    await delegate('New input')
    const latest = await chain()
    assert.equal(latest.attempts.length, 3)
    assert.deepEqual(await messages(), [
      { text: 'Old input', status: 'failed', claimRunId: null, sentRunId: null },
      { text: 'New input', status: 'sent', claimRunId: restart.runId, sentRunId: latest.latestRunId },
    ])
  })

  await t.test('a late quota report cannot pause or retry a stopped standalone turn', async () => {
    const { requestRunStop } = await import('../lib/agent-runs')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { id, run, deviceId, chain, enqueue, messages } = await standaloneQueue()
    await enqueue('Pending')
    await requestRunStop(id, run, 'exact')
    await persistRunCompletion(id, run, { stopReason: 'quota_exhausted' }, deviceId)
    const stopped = await chain()
    assert.equal(stopped.latestRunId, run)
    assert.equal(stopped.attempts.at(-1)?.status, 'cancelled')
    assert.deepEqual(await messages(), [{ text: 'Pending', status: 'failed', claimRunId: null, sentRunId: null }])
  })

  await t.test('quota retry delivers the original standalone queue once and preserves its acknowledgement', async () => {
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { retryQuotaPausedRun } = await import('../lib/run-quota')
    const { id, run, threadId, deviceId, start, finish, chain, enqueue, messages, delegate } = await standaloneQueue()
    const key = randomUUID()
    const receipt = await enqueue('After quota', key)
    await persistRunCompletion(id, run, { stopReason: 'quota_exhausted' }, deviceId)
    const limits = async () => (await listNeedsYou({ id })).map(item => [item.threadId, item.kind, item.detail])
    assert.deepEqual(await limits(), [[threadId, 'limit', 'quota_exhausted']])
    await pool.query('UPDATE agent_runs SET "conversationArchivedAt"=now() WHERE id=$1', [run])
    assert.deepEqual(await limits(), [])
    await pool.query('UPDATE agent_runs SET "conversationArchivedAt"=NULL WHERE id=$1', [run])
    const retry = await retryQuotaPausedRun(id, run)
    assert.deepEqual(await limits(), [])
    assert.deepEqual((await pool.query('SELECT status FROM factory_attempts WHERE "runId"=$1', [run])).rows, [{ status: 'failed' }])
    await start(retry.runId)
    await finish(retry.runId)
    await finish(retry.runId)
    await delegate('After quota')
    assert.deepEqual(await enqueue('After quota', key), receipt)
    const latest = await chain()
    assert.equal(latest.attempts.length, 3)
    assert.deepEqual(await messages(), [{ text: 'After quota', status: 'sent', claimRunId: retry.runId, sentRunId: latest.latestRunId }])
  })

  async function interruptedStandaloneReply() {
    const thread = await standaloneQueue()
    const { run, enqueue } = thread
    const text = 'Resume the original claim'
    await enqueue(text)
    await end(run, 'succeeded')
    const { rows: [claim] } = await pool.query(`UPDATE thread_queued_messages SET status='delivering',
      "claimRunId"=$1,"claimMode"='afterRun' WHERE "rootRunId"=$1 RETURNING id`, [run])
    assert.ok(claim?.id)
    return { ...thread, text }
  }

  await t.test('recovery resumes a durable queue claim before Foreman dispatch', async () => {
    const { recoverStandaloneReplies, deliverQueuedThreadReply } = await import('../lib/thread-delivery-queue')
    const { id, run, chain, messages, text, delegate } = await interruptedStandaloneReply()
    await recoverStandaloneReplies(appPool)
    await delegate(text)
    const sent = await chain()
    assert.equal(sent.attempts.length, 2)
    assert.deepEqual(await messages(), [{ text, status: 'sent', claimRunId: run, sentRunId: sent.latestRunId }])
    await deliverQueuedThreadReply(appPool, id, run)
    const latest = await chain()
    assert.equal(latest.attempts.length, 2)
    assert.deepEqual(await messages(), [{ text, status: 'sent', claimRunId: run, sentRunId: latest.latestRunId }])
  })

  await t.test('a manual continuation supersedes an interrupted claim without blocking new input', async () => {
    const { recoverStandaloneReplies } = await import('../lib/thread-delivery-queue')
    const { id, run, chain, enqueue, messages, start, finish, text, delegate } = await interruptedStandaloneReply()
    const manual = await resumeNativeWorker(id, run, 'Manual continuation')
    await start(manual.runId)
    await enqueue('Next')
    await recoverStandaloneReplies(appPool)
    await finish(manual.runId)
    await delegate('Next')
    const latest = await chain()
    assert.equal(latest.attempts.length, 3)
    assert.deepEqual(await messages(), [
      { text, status: 'failed', claimRunId: run, sentRunId: null },
      { text: 'Next', status: 'sent', claimRunId: manual.runId, sentRunId: latest.latestRunId },
    ])
  })

  await t.test('an interrupted Foreman receipt can be repaired after the successor already finished locally', async () => {
    const { recoverStandaloneReplies } = await import('../lib/thread-delivery-queue')
    const { run, chain, enqueue, messages, finish, delegate } = await standaloneQueue()
    await enqueue('First')
    await enqueue('Second')
    await finish(run)
    await delegate('First')
    const child = (await chain()).latestRunId
    await pool.query(`UPDATE thread_queued_messages SET status='delivering',"sentRunId"=NULL
      WHERE "rootRunId"=$1 AND "sentRunId"=$2`, [run, child])
    await end(child, 'succeeded')
    await recoverStandaloneReplies(appPool)
    assert.deepEqual((await messages())[0], { text: 'First', status: 'sent', claimRunId: run, sentRunId: child })
    await pool.query(`UPDATE thread_queued_messages SET "nextSystemAttemptAt"=now() WHERE "rootRunId"=$1`, [run])
    await recoverStandaloneReplies(appPool)
    await delegate('Second')
    const latest = await chain()
    assert.equal(latest.attempts.length, 3)
    assert.deepEqual((await messages())[1], { text: 'Second', status: 'sent', claimRunId: child, sentRunId: latest.latestRunId })
  })

  await t.test('queue replay after completion follows the original continuation receipt while its child runs', async () => {
    const { id, run, finish, chain, enqueue, messages, delegate } = await standaloneQueue()
    await finish(run)
    const key = randomUUID()
    const next = await enqueue('At completion', key)
    assert.deepEqual(next,{continued:false,runId:run})
    const worker = await delegate('At completion')
    assert.deepEqual(await enqueue('At completion', key.toUpperCase()), next)
    await assert.rejects(enqueue('Different', key), { code: 'submissionConflict' })
    await assert.rejects(sendThreadMessage(id, run, 'At completion', 'user', key, 'queue', undefined, { kind: 'client_composed' }),
      { code: 'submissionConflict' })
    assert.deepEqual((await chain()).attempts.map(row => row.runId), [run, worker.runId])
    assert.deepEqual(await messages(), [{text:'At completion',status:'sent',claimRunId:run,sentRunId:worker.runId}])
  })

  await t.test('editing a standalone draft changes delivery but preserves the original request receipt', async () => {
    const { editQueuedThreadReply, threadDeliveryView } = await import('../lib/thread-delivery-queue')
    const { id, run, enqueue, messages, finish, chain, delegate } = await standaloneQueue()
    const key = randomUUID()
    const receipt = await enqueue('Original', key)
    const [draft] = (await threadDeliveryView(appPool, id, run, run)).queued
    const final = '  Final\n'
    for (const text of ['Revision', final]) {
      assert.equal(await editQueuedThreadReply(appPool, id, run, draft.id, text), 'edited')
      assert.deepEqual(await enqueue('Original', key), receipt)
      await assert.rejects(enqueue(text, key), { code: 'submissionConflict' })
    }
    await finish(run)
    await delegate(final)
    const child = (await chain()).latestRunId
    assert.notEqual(child, run)
    assert.deepEqual(await enqueue('Original', key), receipt)
    assert.deepEqual(await messages(), [{ text: final, status: 'sent', claimRunId: run, sentRunId: child }])
  })

  await t.test('standalone queue rejects native compaction at admission and edit but accepts literal text', async () => {
    const { editQueuedThreadReply, threadDeliveryView } = await import('../lib/thread-delivery-queue')
    const { id, run, enqueue, messages } = await standaloneQueue()
    for (const mode of ['queue', 'steer'] as const) {
      await assert.rejects(sendThreadMessage(id, run, '/compact', 'user', randomUUID(), mode, undefined, { kind: 'compact' }),
        { code: 'threadDeliveryUnavailable' })
    }
    assert.deepEqual(await messages(), [])
    await enqueue('Plain text')
    const [pending] = (await threadDeliveryView(appPool, id, run, run)).queued
    assert.equal(await editQueuedThreadReply(appPool, id, run, pending.id, '/compact'), 'invalid')
    await sendThreadMessage(id, run, '/compact', 'user', randomUUID(), 'queue', undefined, { kind: 'client_composed' })
    assert.deepEqual((await messages()).map(row => row.text), ['Plain text', '/compact'])
  })

  await t.test('a stale composer cannot change the execution mode of its submitted message', async () => {
    const owner = await person()
    const thread = await steps.dispatchRun(owner.id, { issueId: owner.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    await end(thread.runId, 'succeeded')
    const source = { source: 'human' as const, sessionId: randomUUID() }
    const text = 'Inspect this without making changes.'
    const planIntent = randomUUID()
    const sendAsPlan = () => sendThreadMessage(owner.id, thread.runId, text, source, planIntent, undefined, undefined, undefined, true)
    await assert.rejects(sendAsPlan(), { code: 'threadPlanChanged' })
    await pool.query('UPDATE agent_runs SET "codexPlanEnabled"=true WHERE id=$1', [thread.runId])
    await assert.rejects(sendAsPlan(), { code: 'threadPlanChanged' })
    await assert.rejects(sendThreadMessage(owner.id, thread.runId, text, source, planIntent, undefined, undefined, undefined, false), { code: 'submissionConflict' })
    await assert.rejects(sendThreadMessage(owner.id, thread.runId, text, source, randomUUID(), undefined, undefined, undefined, false), { code: 'threadPlanChanged' })
    const automatic = { source: 'orchestrator' as const }
    await assert.rejects(sendThreadMessage(owner.id, thread.runId, 'PR checks need attention.', automatic, randomUUID()), { code: 'threadPlanChanged' })
    assert.equal((await readRunChain(pool, owner.id, thread.runId))?.attempts.length, 1)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM run_messages WHERE "userId"=$1 AND text=$2', [owner.id, text])).rows[0].n, 0)
  })

  await t.test('Plan preserves GitHub claims until their exact admission is confirmed', async eventTest => {
    const owner = await person()
    const thread = await steps.dispatchRun(owner.id, { issueId: owner.issueId,
      repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    await end(thread.runId, 'succeeded')
    const plan = (enabled: boolean) => pool.query('UPDATE agent_runs SET "codexPlanEnabled"=$2 WHERE id=$1', [thread.runId, enabled])
    const event = { kind: 'github_event' as const, id: randomUUID(), pullNumber: 1, pullUrl: 'https://github.com/octo/repo/pull/1',
      headSha: 'a'.repeat(40), event: 'ci_failed' as const, occurredAt: new Date().toISOString() }
    const subscriptions = process.env.MIKKA_EVE_EVENT_SUBSCRIPTIONS
    process.env.MIKKA_EVE_EVENT_SUBSCRIPTIONS = '1'
    const githubFetch = globalThis.fetch
    eventTest.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
      if (url.href === 'https://api.github.com/repos/octo/repo') return Response.json({ id: 5000, full_name: 'octo/repo', private: true, default_branch: 'main' })
      if (url.href !== 'https://api.github.com/repos/octo/repo/pulls/1') return githubFetch(input, init)
      return Response.json({ number: 1, html_url: event.pullUrl, state: 'open', merged_at: null, draft: false,
        body: `<!-- mikka-issue:${owner.issueId} -->`, head: { ref: 'test-plan', sha: event.headSha, repo: { id: 5000 } }, base: { repo: { id: 5000 } } })
    })
    eventTest.after(() => { if (subscriptions === undefined) delete process.env.MIKKA_EVE_EVENT_SUBSCRIPTIONS; else process.env.MIKKA_EVE_EVENT_SUBSCRIPTIONS = subscriptions })
    await pool.query(`INSERT INTO eve_thread_pr_bindings
      (root_run_id,owner_id,workspace_id,bot_id,issue_id,remote_key,repository_id,installation_id,pull_number,pull_url,branch,head_sha,generation,source)
      VALUES($1,$2,$3,$4,$5,'v2/github.com/octo/repo','5000','77',1,$6,'test-plan',$7,$8,'github')`,
      [thread.runId, owner.id, owner.ws.id, owner.botId, owner.issueId, event.pullUrl, event.headSha, randomUUID()])
    await plan(true)
    const { queueGitHubThreadEvent, deliverQueuedThreadReply } = await import('../lib/thread-delivery-queue')
    await queueGitHubThreadEvent(pool, owner.id, thread.runId, event)
    const queued = async () => (await pool.query(`SELECT id,text,status,"claimRunId","sentRunId", "nextSystemAttemptAt"::text AS next
      FROM thread_queued_messages WHERE "rootRunId"=$1 AND "systemEvent"->>'id'=$2`, [thread.runId, event.id])).rows[0]
    const pending = await queued()
    assert.equal(pending.status, 'queued')
    // The first worker can have claimed immediately before the owner switched modes.
    await pool.query(`UPDATE thread_queued_messages SET status='delivering',"claimRunId"=$2,"claimMode"='afterRun' WHERE id=$1`,
      [pending.id, thread.runId])
    assert.equal(await deliverQueuedThreadReply(pool, owner.id, thread.runId), false)
    assert.deepEqual(await queued(), { ...pending, status: 'delivering', claimRunId: thread.runId, next: 'infinity' })
    assert.equal((await readRunChain(pool, owner.id, thread.runId))?.attempts.length, 1)
    await plan(false)
    const { factoryEventId } = await import('../lib/factory/event-id')
    const requestId = factoryEventId('github-thread-admission', `${pending.id}:${thread.runId}`)
    const accepted = await sendThreadMessage(owner.id, thread.runId, pending.text, { source: 'orchestrator' },
      requestId, 'afterRun', undefined, undefined, undefined, event)
    assert.equal(accepted.continued, true)
    await pool.query(`UPDATE coordinator_events SET payload=payload #- '{threadSubmission,result}'
      WHERE "userId"=$1 AND payload#>>'{threadSubmission,requestId}'=$2`, [owner.id, requestId])
    await plan(true)
    assert.equal(await deliverQueuedThreadReply(pool, owner.id, accepted.runId, undefined, thread.runId), true)
    assert.equal((await queued()).sentRunId, accepted.runId)
    assert.equal((await queued()).status, 'sent')
    assert.equal((await readRunChain(pool, owner.id, thread.runId))?.attempts.length, 2)
  })

  async function offerSecondModel(b: Awaited<ReturnType<typeof person>>, second: string) {
    await pool.query(`UPDATE byos_connections SET "modelCatalog"=$2 WHERE id=$1`, [b.connection, JSON.stringify({ revision: '1', models: ['gpt-5', second] })])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa',$5)`, [randomUUID(), b.id, b.ws.id, b.connection, second])
    await pool.query(`UPDATE devices SET harnesses=$2 WHERE id=$1`, [b.deviceId, JSON.stringify(mac.map(h => ({ ...h, modelSlots: [...h.modelSlots, { slot: second, model: second, name: second }] })))])
  }

  await (await import('./support/worker-account-cases')).workerAccountCases(t, pool, person, end)

  await t.test('a supported continuation freezes the selected model, subscription and effort across a lost acknowledgement', async () => {
    const b = await person()
    const initial = await steps.dispatchRun(b.id, { issueId: b.issueId, repo: 'octo/repo', requestKey: 'picked:' + randomUUID() }, undefined, b.botId) as unknown as { runId: string }
    const second = 'gpt-5.1', id = randomUUID()
    const choice = { model: second, source: { kind: 'subscription' as const, connectionId: b.connection }, effort: 'high' as const }
    const { threadModelMenu } = await import('../lib/thread-model-menu')
    assert.equal(await threadModelMenu(b.id, b.ws.id, b.issueId, initial.runId), null)
    await assert.rejects(sendThreadMessage(b.id, initial.runId, 'Running stays frozen.', 'user', randomUUID(), undefined, choice), /threadCannotContinue/)
    await assert.rejects(sendThreadMessage(b.id, initial.runId, 'Queued model stays frozen.', 'user', randomUUID(), 'queue', choice), /threadCannotContinue/)
    await end(initial.runId, 'succeeded')
    await offerSecondModel(b, second)
    await pool.query(`UPDATE byos_connections SET "modelCatalog"="modelCatalog"||$2::jsonb WHERE id=$1`,
      [b.connection, { effortSupport: { [second]: ['low', 'high'] }, defaultEffort: { [second]: 'low' } }])
    const menu = await threadModelMenu(b.id, b.ws.id, b.issueId, initial.runId)
    assert.deepEqual(menu?.current, { model: 'gpt-5', source: choice.source, effort: null })
    const option = menu?.options.find(item => item.model === second)
    assert.deepEqual(option?.source, choice.source)
    assert.deepEqual(option?.efforts, ['low', 'high'])
    assert.equal(option?.defaultEffort, 'low')
    assert.equal(await threadModelMenu(a.id, a.ws.id, b.issueId, initial.runId), null)
    assert.equal(await threadModelMenu(b.id, b.ws.id, a.issueId, initial.runId), null)
    await assert.rejects(threadModelMenu(b.id, a.ws.id, b.issueId, initial.runId), (error: {code?: string}) => error.code === 'workspaceAccessDenied')
    const send = (pick: import('../lib/thread-model-choice').ThreadModelChoice, requestId = id) =>
      resumeNativeWorker(b.id, initial.runId, 'Continue with this model.', requestId, pick)
    await assert.rejects(send({ ...choice, effort: 'max' }, randomUUID()), { code: 'threadModelUnavailable' })
    await assert.rejects(send({ ...choice, source: { ...choice.source, connectionId: a.connection } }, randomUUID()), { code: 'threadModelUnavailable' })
    const receipt = await send(choice)
    assert.equal(receipt.continued, true)
    const {rows: [frozen]} = await pool.query(`SELECT "agentDefinition" FROM agent_runs WHERE id=$1`, [receipt.runId])
    assert.equal(frozen.agentDefinition.model, second)
    assert.equal(frozen.agentDefinition.modelDispatch.entry.source.connectionId, b.connection)
    assert.equal(frozen.agentDefinition.modelDispatch.mode, 'picked')
    assert.equal(frozen.agentDefinition.modelDispatch.effort, 'high')
    assert.deepEqual(await send(choice), receipt)
    await assert.rejects(send({ ...choice, model: 'gpt-5' }), /submissionConflict/)
    await assert.rejects(send({ ...choice, effort: 'low' }), /submissionConflict/)
    await assert.rejects(send({ ...choice, effort: undefined }), /submissionConflict/)
    await end(receipt.runId, 'succeeded')
    assert.equal((await threadModelMenu(b.id, b.ws.id, b.issueId, receipt.runId))?.current.effort, 'high')
    await assert.rejects(send(choice, randomUUID()), { code: 'threadReplaced' })
    const inherited=await resumeNativeWorker(b.id,receipt.runId,'Use it again.')
    const {rows:[last]}=await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1',[inherited.runId])
    assert.partialDeepStrictEqual(last.agentDefinition,{
      model:second,modelDispatch:{effort:'high',entry:{source:choice.source}},
    })
  })

  await t.test('the owner menu and reply stay on the latest execution and cannot supersede approval', async () => {
    const { threadActionSession } = await import('./support/thread-action-request')
    const { getThreadModelMenu, replyToThread } = await import('../app/actions/agents')
    const owner = await person()
    const root = await steps.dispatchRun(owner.id, { issueId: owner.issueId,
      repo: 'octo/repo', requestKey: randomUUID() }, undefined, owner.botId)
    assert.ok('runId' in root && root.runId)
    const threadId = (await readRunChain(appPool, owner.id, root.runId))!.threadId
    const session = await threadActionSession(owner.id, owner.ws.id)
    const selection = (runId: string) => session.run(() => getThreadModelMenu({ threadId, expectedLatestRunId: runId }))
    assert.equal(await selection(root.runId), null)
    await end(root.runId, 'succeeded')
    await pool.query(`UPDATE byos_connections SET "modelCatalog"="modelCatalog"||$2::jsonb WHERE id=$1`,
      [owner.connection, { effortSupport: { 'gpt-5': ['low', 'high'] } }])
    const menu = await selection(root.runId)
    assert.deepEqual(menu?.options[0]?.efforts, ['low', 'high'])
    const { model, source } = menu!.options[0]!
    const message = {
      expectedOwnerId: owner.id, expectedWorkspaceId: owner.ws.id, expectedLatestRunId: root.runId, threadId,
      requestId: randomUUID(), expectedTurnId:null, workerModel: { model, source, effort: 'high' as const }, text: 'Use more reasoning for this turn.',
    }
    assert.equal((await session.run(() => replyToThread({ ...message, expectedLatestRunId: undefined }))).error, 'validationGeneric')
    assert.equal((await session.run(() => replyToThread({ ...message, expectedWorkspaceId: randomUUID() }))).error, 'workspaceAccessDenied')
    await pairForeman(owner.id,owner.deviceId)
    const accepted = await session.run(() => replyToThread(message))
    assert.ok(!accepted.error && 'threadId' in accepted && accepted.threadId===threadId, JSON.stringify(accepted))
    const {runId:successor}=await finishNativeDelegation(owner.id,threadId,owner.deviceId,message.text)
    assert.deepEqual(await session.run(() => replyToThread(message)), { ...accepted, duplicate:true })
    assert.equal(await selection(root.runId), null)
    assert.equal((await session.run(() => replyToThread({ ...message, requestId: randomUUID() }))).error, 'threadReplaced')
    await end(successor, 'succeeded')
    assert.deepEqual((await selection(successor))?.current, message.workerModel)
    const snapshot = async () => (await pool.query(`SELECT id,stage,status,revision,"attemptId","sourceEventId" FROM factory_tasks
      WHERE "userId"=$1 AND "issueId"=$2`, [owner.id, owner.issueId])).rows
    await pool.query(`UPDATE factory_tasks SET stage='approval',status='waiting' WHERE "userId"=$1 AND "issueId"=$2`,
      [owner.id, owner.issueId])
    const before = await snapshot()
    assert.equal(await selection(successor), null)
    const {rows:[known]}=await pool.query('SELECT attempt_id FROM factory_thread_turns WHERE worker_run_id=$1',[successor])
    const refused = await session.run(() => replyToThread({ ...message, requestId: randomUUID(), expectedTurnId:known.attempt_id, expectedLatestRunId: successor }))
    assert.equal(refused.error, 'threadModelUnavailable')
    assert.deepEqual(await snapshot(), before)
    assert.equal((await readRunChain(appPool, owner.id, root.runId))?.latestRunId, successor)
  })

  await t.test('a second task on the same Worker cannot supply the original task’s model or subscription binding', async () => {
    const { changeOrder } = await import('../lib/model-order')
    const owner = await person()
    const dispatch = (issueId = owner.issueId) => steps.dispatchRun(owner.id, { issueId,
      repo: 'octo/repo', requestKey: randomUUID() }, undefined, owner.botId)
    const frozen = async (runId: string) => (await pool.query(`SELECT thread_id AS "threadId","agentId",
      "agentDefinition"->>'model' AS model,"agentDefinition"->'subscription' AS subscription,
      "agentDefinition"->'modelDispatch' AS "modelDispatch","agentDefinition"->'agentProfile' AS "agentProfile"
      FROM agent_runs WHERE id=$1`, [runId])).rows[0]
    const first = await dispatch()
    assert.ok('runId' in first && first.runId, JSON.stringify(first))
    const primary = await frozen(first.runId)
    await end(first.runId, 'succeeded')
    const otherId = await seedIssue(pool, owner.id, owner.ws.id)
    await pool.query(`UPDATE issues SET content='{"type":"doc","attrs":{"mikka":{"number":3001}}}' WHERE id=$1`, [otherId])
    const other = await dispatch(otherId)
    assert.ok('runId' in other && other.runId, JSON.stringify(other))
    await end(other.runId, 'succeeded')
    const choice = { model: `provider-${randomUUID()}`, source: { kind: 'subscription' as const, connectionId: owner.connection } }
    await offerSecondModel(owner, choice.model)
    await changeOrder(pool, { ownerId: owner.id, workspaceId: owner.ws.id }, { kind: 'add', entries: [{ harness: 'codex', ...choice }] })
    const changed = await resumeNativeWorker(owner.id, other.runId, 'Switch only this task.', randomUUID(), choice)
    await end(changed.runId, 'succeeded')
    const changedTask = await frozen(changed.runId)
    assert.equal(changedTask.threadId, (await frozen(other.runId)).threadId)
    assert.notEqual(changedTask.threadId, primary.threadId)
    assert.equal(changedTask.agentId, primary.agentId)
    assert.equal(changedTask.model, choice.model)
    assert.notEqual(changedTask.subscription.bindingId, primary.subscription.bindingId)

    const next = await resumeNativeWorker(owner.id,first.runId,'Continue the primary task.')
    assert.equal(next.continued,true)
    assert.equal((await readRunChain(appPool,owner.id,next.runId))?.threadId,primary.threadId)
    assert.equal((await pool.query('SELECT "continuesRunId" FROM agent_runs WHERE id=$1',[next.runId])).rows[0].continuesRunId,first.runId)
    assert.deepEqual(await frozen(next.runId), primary)

    // A historical attempt without a model must not borrow one from any earlier attempt.
    await end(next.runId, 'succeeded')
    await pool.query(`UPDATE agent_runs SET "agentDefinition"="agentDefinition"-'model' WHERE id=$1`, [next.runId])
    await assert.rejects(resumeNativeWorker(owner.id, next.runId, 'Continue.'), { code: 'threadModelUnavailable' })
    assert.deepEqual(await dispatch(), { error: 'threadModelUnavailable', issueId: owner.issueId, threadRunId: next.runId })
    assert.equal((await readRunChain(pool, owner.id, first.runId))?.latestRunId, next.runId)
  })

  await t.test('a dispatch records its entry and a person continuation is an app entry', async () => {
    const c = await person()
    const originRef = { kind: 'telegram' as const, chatId: '42', messageId: 7 }
    const initial = await steps.dispatchRun(c.id, { issueId: c.issueId, repo: 'octo/repo', requestKey: `origin:${randomUUID()}`, origin: 'telegram', originRef,
    }, undefined, c.botId) as unknown as { runId: string }
    const [stored] = (await pool.query('SELECT origin,"originRef" FROM agent_runs WHERE id=$1', [initial.runId])).rows
    assert.deepEqual(stored, { origin: 'telegram', originRef })
    await end(initial.runId, 'succeeded')
    const next = await resumeNativeWorker(c.id, initial.runId, 'Continue the same task from the app.')
    assert.equal(next.continued, true)
    const [continued] = (await pool.query('SELECT origin,"originRef" FROM agent_runs WHERE id=$1', [next.runId])).rows
    assert.deepEqual(continued, { origin: 'web', originRef: null }, 'a person’s continuation is the app entry, not the old one')
  })

  await t.test('an explicit owner Goal is committed with the original device and does not replay as a plain reply', async goalTest => {
    gatewayCatalog(goalTest)
    const owner = await person()
    const keyId = randomUUID()
    await pool.query(`INSERT INTO model_api_keys(id,"ownerId",provider,protocol,ciphertext,iv,"keyVersion",last4,models,"responsesApi")
      VALUES($1,$2,'openai','openai','fixture','fixture',1,'test','["gpt-5"]',true)`, [keyId, owner.id])
    const { changeOrder } = await import('../lib/model-order')
    await changeOrder(pool, { ownerId: owner.id, workspaceId: owner.ws.id },
      { kind: 'add', at: 0, entries: [{ harness: 'codex', model: 'gpt-5', source: { kind: 'api_key', keyId } }] })
    await seedWorkerAssignments(pool, { ownerId: owner.id, workspaceId: owner.ws.id }, {
      place: 'device', deviceId: owner.deviceId, agentId: owner.agentId, harness: 'codex', model: 'gpt-5', source: { kind: 'api_key', keyId },
    })
    const initial = await steps.dispatchRun(owner.id, { issueId: owner.issueId,
      repo: 'octo/repo', requestKey: `goal:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    assert.ok(initial.runId, JSON.stringify(initial))
    await end(initial.runId, 'succeeded')
    const sessionId = randomUUID()
    await pool.query(`INSERT INTO "session" (id,"userId",token,"expiresAt","createdAt","updatedAt")
      VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [sessionId, owner.id, `goal-fixture-${randomUUID()}`])
    goalTest.after(() => pool.query('DELETE FROM "session" WHERE id=$1 AND "userId"=$2', [sessionId, owner.id]))
    await pool.query('UPDATE agent_runs SET "sessionId"=$2 WHERE id=$1', [initial.runId, 'native-fixture-goal-source'])
    const goal = { id: randomUUID(), objective: 'Review the complete fixture and verify the result.', tokenBudget: 1_000 }
    const human = { source: 'human' as const, sessionId }
    const start = (intent = goal, userId = owner.id, source: typeof human | 'user' = human) =>
      sendThreadMessage(userId, initial.runId, intent.objective, source, intent.id, undefined, undefined, undefined, undefined, undefined, intent)
    await assert.rejects(start(goal, owner.id, 'user'), { code: 'validationGeneric' })
    await assert.rejects(start(goal, a.id), { code: 'runNotFound' })
    await assert.rejects(start({ ...goal, id: randomUUID() }), { code: 'threadCannotContinue' })
    assert.equal((await readRunChain(pool, owner.id, initial.runId))?.latestRunId, initial.runId)
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [owner.deviceId, JSON.stringify(mac.map(harness => ({ ...harness, codexGoal: true })))])
    const { readThreadGoal, readThreadGoalActions } = await import('../lib/thread-goal-view')
    const actions = (runId: string, goal: Awaited<ReturnType<typeof readThreadGoal>>) =>
      readThreadGoalActions({ ownerId: owner.id, workspaceId: owner.ws.id, issueId: owner.issueId,
        rootRunId: initial.runId, latestRunId: runId, goal })
    await pool.query('UPDATE agent_runs SET "codexPlanEnabled"=true WHERE id=$1', [initial.runId])
    assert.equal(await actions(initial.runId, null), null)
    await assert.rejects(start({ ...goal, id: randomUUID() }), { code: 'threadPlanChanged' })
    await pool.query('UPDATE agent_runs SET "codexPlanEnabled"=false WHERE id=$1', [initial.runId])
    const accepted = await start()
    assert.notEqual(accepted.runId, initial.runId)
    assert.equal(accepted.continued, true)
    const bound = (await pool.query(`SELECT "deviceId","continuesRunId","agentDefinition"->'codexGoal' AS goal
      FROM agent_runs WHERE id=$1 AND "userId"=$2`, [accepted.runId, owner.id])).rows[0]
    assert.deepEqual(bound, { deviceId: owner.deviceId, continuesRunId: initial.runId, goal: { ...goal, runId: accepted.runId } })
    const readGoal = () => readThreadGoal(pool, owner.id, owner.ws.id, [initial.runId, accepted.runId])
    assert.deepEqual(await readGoal(), { ...goal, runId: accepted.runId, status: 'starting', usage: null })
    assert.equal(await actions(accepted.runId, await readGoal()), null)
    assert.equal(await readThreadGoal(pool, a.id, owner.ws.id, [accepted.runId]), null)
    assert.equal(await readThreadGoal(pool, owner.id, a.ws.id, [accepted.runId]), null)
    await pool.query(`UPDATE coordinator_events SET payload=payload #- '{threadSubmission,result}'
        WHERE "userId"=$1 AND payload->'threadSubmission'->>'requestId'=$2`, [owner.id, goal.id])
    assert.deepEqual(await start(), accepted)
    await assert.rejects(start({ ...goal, tokenBudget: 2_000 }), { code: 'submissionConflict' })
    await assert.rejects(sendThreadMessage(owner.id, initial.runId, goal.objective, human, goal.id), { code: 'submissionConflict' })
    const automatic = { source: 'orchestrator' as const }
    await assert.rejects(sendThreadMessage(owner.id, initial.runId, 'Earlier PR checks need attention.', automatic, randomUUID()),
      { code: 'threadDeliveryUnavailable' })
    const nativeSessionId = 'native-fixture-goal-source'
    const usage = { tokensUsed: 1_000, timeUsedSeconds: 4 }
    await pool.query(`UPDATE agent_runs SET status='stopped',"stopReason"='goal_stopped',"finishedAt"=now(),"sessionId"=$2 WHERE id=$1`,
      [accepted.runId, nativeSessionId])
    const progress = (seq: number, nativeId: string) => pool.query(`INSERT INTO run_goal_progress(run_id,seq,data) VALUES($1,$2,$3)
      ON CONFLICT (run_id) DO UPDATE SET seq=excluded.seq,data=excluded.data`,
      [accepted.runId, seq, { goalId: goal.id, sessionId: nativeId, status: 'budgetLimited', ...usage }])
    await progress(1, 'unrelated-session')
    assert.deepEqual(await readGoal(), { ...goal, runId: accepted.runId, status: 'stopped', usage: null })
    await progress(2, nativeSessionId)
    assert.deepEqual(await readGoal(), { ...goal, runId: accepted.runId, status: 'budgetLimited', usage })
    assert.equal(await actions(accepted.runId, await readGoal()), null)
    const refusedWakeId = randomUUID()
    const wake = () => sendThreadMessage(owner.id, initial.runId, 'Earlier PR checks still need attention.', automatic, refusedWakeId)
    await assert.rejects(wake(), { code: 'threadDeliveryUnavailable' })
    await assert.rejects(wake(), { code: 'threadDeliveryUnavailable' })
    await assert.rejects(sendThreadMessage(owner.id, accepted.runId, 'Previously subscribed PR checks finished.', automatic,
      randomUUID(), 'afterRun', undefined, undefined, undefined, { kind: 'github_event', id: randomUUID(), pullNumber: 1, pullUrl: 'https://github.com/octo/repo/pull/1',
        headSha: 'a'.repeat(40), event: 'ci_completed', occurredAt: new Date().toISOString() }), { code: 'threadDeliveryUnavailable' })
    assert.equal((await readRunChain(pool, owner.id, initial.runId))?.attempts.length, 2)
    const resume = (requestId: string, intent = goal, userId = owner.id) =>
      sendThreadMessage(userId, accepted.runId, intent.objective, human, requestId, undefined, undefined, undefined, undefined, undefined,
        { ...intent, resume: true })
    await assert.rejects(resume(randomUUID()), { code: 'threadCannotContinue' })
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1',
      [owner.deviceId, JSON.stringify(mac.map(harness => ({ ...harness, codexGoal: true, codexGoalResume: true })))])
    await assert.rejects(resume(randomUUID()), { code: 'threadDeliveryUnavailable' })
    const pausedUsage = { tokensUsed: 400, timeUsedSeconds: 4 }
    await pool.query('UPDATE run_goal_progress SET seq=3,data=$2 WHERE run_id=$1',
      [accepted.runId, { goalId: goal.id, sessionId: nativeSessionId, status: 'paused', ...pausedUsage }])
    assert.deepEqual(await readGoal(), { ...goal, runId: accepted.runId, status: 'paused', usage: pausedUsage })
    assert.deepEqual(await actions(accepted.runId, await readGoal()), { start: false, resume: true })
    await assert.rejects(resume(randomUUID(), goal, a.id), { code: 'runNotFound' })
    await assert.rejects(resume(randomUUID(), { ...goal, tokenBudget: 2_000 }), { code: 'threadDeliveryUnavailable' })
    const resumeId = randomUUID()
    const resumed = await resume(resumeId)
    assert.deepEqual(await resume(resumeId), resumed)
    assert.equal(resumed.continued, true)
    const { rows: [run] } = await pool.query('SELECT "deviceId","agentDefinition" FROM agent_runs WHERE id=$1', [resumed.runId])
    assert.equal(run.deviceId, owner.deviceId)
    assert.deepEqual(run.agentDefinition.codexGoal, { ...goal, runId: resumed.runId, priorUsage: pausedUsage })
    assert.equal((await readRunChain(pool, owner.id, initial.runId))?.attempts.length, 3)
    const { rows: [messageCount] } = await pool.query('SELECT count(*)::int AS count FROM run_messages WHERE "runId"=$1 AND text=$2',
      [resumed.runId, goal.objective])
    assert.equal(messageCount.count, 0)

    const { clearThreadGoal } = await import('../lib/thread-goal-clear')
    const clear = (id = resumed.runId, workspaceId = owner.ws.id) => clearThreadGoal(owner.id, workspaceId, owner.issueId, id, goal.id)
    await assert.rejects(clear(), { code: 'threadDeliveryUnavailable' })
    await assert.rejects(clear(accepted.runId), { code: 'threadDeliveryUnavailable' })
    await pool.query(`UPDATE agent_runs SET status='stopped',"stopReason"='goal_stopped',"finishedAt"=now(),"sessionId"=$2 WHERE id=$1`,
      [resumed.runId, nativeSessionId])
    await pool.query('INSERT INTO run_goal_progress(run_id,seq,data) VALUES($1,1,$2)',
      [resumed.runId, { goalId: goal.id, sessionId: nativeSessionId, status: 'paused', ...pausedUsage }])
    await assert.rejects(clear(resumed.runId, a.ws.id), { code: 'issueNotFound' })
    const { withTaskDispatchLock } = await import('../lib/task-dispatch-lock')
    const locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const holdingTaskLock = withTaskDispatchLock(owner.id, owner.issueId, () => { locked.resolve(); return release.promise })
    await locked.promise
    const staleClear = assert.rejects(clear(), { code: 'issueNotFound' })
    try {
      await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [owner.ws.id, owner.id])
      release.resolve()
      await Promise.all([holdingTaskLock, staleClear])
    } finally {
      release.resolve()
      await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1 AND "userId"=$2`, [owner.ws.id, owner.id])
    }
    assert.deepEqual(await readThreadGoal(pool, owner.id, owner.ws.id, [resumed.runId]),
      { ...goal, runId: resumed.runId, status: 'paused', usage: pausedUsage })
    assert.deepEqual(await clear(), { cleared: true })
    assert.deepEqual(await clear(), { cleared: true })
    assert.equal(await readThreadGoal(pool, owner.id, owner.ws.id, [initial.runId, accepted.runId, resumed.runId]), null)
    assert.deepEqual(await actions(resumed.runId, null), { start: true, resume: false })
    await pool.query('UPDATE agent_runs SET "threadRelation"=\'side\' WHERE id=$1', [resumed.runId])
    assert.equal(await actions(resumed.runId, null), null)
    await pool.query('UPDATE agent_runs SET "threadRelation"=null WHERE id=$1', [resumed.runId])
    await pool.query('UPDATE agent_runs SET "threadReplacedBy"=$2 WHERE id=$1', [initial.runId, resumed.runId])
    assert.equal(await actions(resumed.runId, null), null)
    await pool.query('UPDATE agent_runs SET "threadReplacedBy"=null WHERE id=$1', [initial.runId])
    assert.equal((await pool.query('SELECT data FROM run_goal_progress WHERE run_id=$1', [resumed.runId])).rows[0].data.tokensUsed, pausedUsage.tokensUsed)
    await assert.rejects(sendThreadMessage(owner.id, resumed.runId, goal.objective, human, randomUUID(), undefined, undefined, undefined, undefined, undefined,
      { ...goal, resume: true }), { code: 'threadCannotContinue' })
    const newGoal = { ...goal, id: randomUUID(), objective: 'Check the next fixture.' }
    const next = await sendThreadMessage(owner.id, resumed.runId, newGoal.objective, human, newGoal.id, undefined, undefined, undefined, undefined, undefined, newGoal)
    assert.deepEqual(await readThreadGoal(pool, owner.id, owner.ws.id, [initial.runId, accepted.runId, resumed.runId, next.runId]),
      { ...newGoal, runId: next.runId, status: 'starting', usage: null })
  })


  await t.test('the same owner reply survives a lost acknowledgment and is never also written to the worker mailbox',async()=>{
    const b=await person()
    const task=await steps.dispatchRun(b.id,{issueId:b.issueId,repo:'octo/repo',requestKey:randomUUID()},undefined,b.botId)
    assert.ok('runId' in task && task.runId)
    const runId=task.runId
    await end(runId,'succeeded')
    const requestId=randomUUID()
    const submit=(text='Add the missing test.')=>resumeNativeWorker(b.id,runId,text,requestId)
    const first=await submit()
    const retries=await Promise.all([submit(),submit(),submit()])
    assert.ok(retries.every(result=>result.runId===first.runId && result.continued))
    await assert.rejects(submit('Changed text'),{code:'submissionConflict'})
    const {rows:[counts]}=await pool.query(`SELECT
      (SELECT count(*)::int FROM factory_thread_turns WHERE owner_id=$1 AND request_id=$2 AND worker_run_id=$3) AS turns,
      (SELECT count(*)::int FROM coordinator_events WHERE "userId"=$1 AND payload->>'text'=$4) AS events,
      (SELECT count(*)::int FROM run_messages WHERE "userId"=$1 AND text=$4) AS mailbox,
      (SELECT count(*)::int FROM agent_runs WHERE "userId"=$1) AS runs`,[b.id,requestId,first.runId,'Add the missing test.'])
    assert.deepEqual(counts,{turns:1,events:1,mailbox:0,runs:2})
  })

  await t.test('an intent without a host receipt remains unconfirmed and is not executed again', async () => {
    const { submitThreadOnce } = await import('../lib/thread-submission')
    const input = { userId: a.id, requestId: randomUUID(), rootRunId: first.runId, requestedRunId: first.runId,
      previousRunId: first.runId, issueId: a.issueId, botId: a.botId, text: 'Synthetic interrupted owner submission.', mode: 'message' as const }
    let deliveries = 0
    await assert.rejects(submitThreadOnce(pool, input, async () => { deliveries++; throw new Error('synthetic interruption') }), /synthetic interruption/)
    await assert.rejects(submitThreadOnce(pool, input, async () => { deliveries++; return { runId: first.runId, continued: false } }), /threadSubmissionOutcomeUnconfirmed/)
    const { runAction } = await import('../lib/action-error')
    const retry = await runAction(() => submitThreadOnce(pool, input, async () => {
      deliveries++
      return { runId: first.runId, continued: false }
    }))
    assert.equal(retry.error, 'threadSubmissionOutcomeUnconfirmed', 'the user-facing action can explain the pending receipt')
    assert.equal(deliveries, 1)
  })

  await t.test('a stale legacy wake keeps its refusal after the thread moves again', async () => {
    const { submitThreadOnce } = await import('../lib/thread-submission')
    const { ActionFailureError } = await import('../lib/action-error')
    for (const code of ['threadReplaced', 'threadDeliveryUnavailable', 'runNotFound'] as const) {
      const input = { userId: a.id, requestId: randomUUID(), rootRunId: first.runId, requestedRunId: first.runId,
        previousRunId: first.runId, issueId: a.issueId, botId: a.botId, text: 'A delayed pull request wake.',
        mode: 'continuation' as const, orchestrated: true }
      await assert.rejects(submitThreadOnce(pool, input, async () => { throw new ActionFailureError(code) }), { code })
      let deliveries = 0
      await assert.rejects(submitThreadOnce(pool, { ...input, previousRunId: randomUUID() }, async () => {
        deliveries++
        return { runId: first.runId, continued: false }
      }), { code })
      assert.equal(deliveries, 0)
    }
  })

  await t.test('a native GitHub admission remains receipted when the thread later has a Goal', async () => {
    const owner = await person()
    const initial = await steps.dispatchRun(owner.id, { issueId: owner.issueId,
      repo: 'octo/repo', requestKey: `github-before-goal:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    await end(initial.runId, 'succeeded')
    const event = { kind: 'github_event' as const, id: randomUUID(), pullNumber: 1, pullUrl: 'https://github.com/octo/repo/pull/1',
      headSha: 'a'.repeat(40), event: 'ci_completed' as const, occurredAt: new Date().toISOString() }
    const requestId = randomUUID()
    const send = () => sendThreadMessage(owner.id, initial.runId, 'The subscribed checks finished.', { source: 'orchestrator' },
      requestId, 'afterRun', undefined, undefined, undefined, event)
    const accepted = await send()
    await pool.query(`UPDATE agent_runs SET "agentDefinition"="agentDefinition"||jsonb_build_object('codexGoal',$2::jsonb)
      WHERE id=$1`, [accepted.runId, { id: randomUUID(), runId: accepted.runId, objective: 'Verify later changes.', tokenBudget: 1_000 }])
    await pool.query(`UPDATE coordinator_events SET payload=payload #- '{threadSubmission,result}'
      WHERE "userId"=$1 AND payload#>>'{threadSubmission,requestId}'=$2`, [owner.id, requestId])
    assert.deepEqual(await send(), accepted)
    assert.equal((await readRunChain(pool, owner.id, initial.runId))?.attempts.length, 2)
  })

  await t.test('queue moves respect owners, hidden events, claims and the original receipt', async () => {
    const { moveQueuedThreadReply, queueGitHubThreadEvent, threadDeliveryView } = await import('../lib/thread-delivery-queue')
    const owner = await person()
    const { runId } = await steps.dispatchRun(owner.id, { issueId: owner.issueId, repo: 'octo/repo',
      requestKey: `dispatch:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    const view = async () => (await threadDeliveryView(appPool, owner.id, runId, runId)).queued
    const push = (text: string, id = randomUUID()) => sendThreadMessage(owner.id, runId, text, 'user', id, 'queue')
    const req = randomUUID()
    await push('Before')
    await queueGitHubThreadEvent(appPool, owner.id, runId, { kind: 'github_event', id: randomUUID(), pullNumber: 1,
      pullUrl: 'https://github.com/octo/repo/pull/1', headSha: 'a'.repeat(40), event: 'ci_failed', occurredAt: new Date().toISOString() })
    await push('After')
    await push('Last',req)
    const [before, after, last] = await view()
    assert.ok(before && after && last?.moveUpToken)
    assert.equal(before.moveDownToken, null)
    assert.equal(after.moveUpToken, null)
    assert.equal(await moveQueuedThreadReply(appPool, owner.id, runId, after.id, 'moveUp', before.id), 'tooLate')
    await assert.rejects(moveQueuedThreadReply(appPool, a.id, runId, last.id, 'moveUp', last.moveUpToken))
    const receipts = async () => (await pool.query(`SELECT id,"createdAt"::text,"requestId",text FROM thread_queued_messages
      WHERE "rootRunId"=$1 ORDER BY id`, [runId])).rows
    const original = await receipts()
    assert.equal(await moveQueuedThreadReply(appPool, owner.id, runId, last.id, 'moveUp', last.moveUpToken), 'moved')
    await push('Last',req)
    assert.deepEqual(await receipts(), original)
    const moved = await view()
    assert.deepEqual(moved.map(row => row.id), [before.id,last.id,after.id])
    await pool.query(`UPDATE thread_queued_messages SET status='delivering',"claimRunId"=$2,"claimMode"='steer' WHERE id=$1`, [last.id,runId])
    assert.equal(await moveQueuedThreadReply(appPool, owner.id, runId, after.id, 'moveUp', moved[2]!.moveUpToken!), 'tooLate')
    assert.equal((await view())[2]!.moveUpToken, null)
  })

  await t.test('working thread queue persists owner input, fences cancellation and dispatches once after completion', async () => {
    const { cancelQueuedThreadReply, deliverQueuedThreadReply, threadDeliveryView } = await import('../lib/thread-delivery-queue')
    const owner = await person()
    const initial = await steps.dispatchRun(owner.id, { issueId: owner.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    const run = initial.runId
    await pairForeman(owner.id,owner.deviceId)
    const push = (text: string, id = randomUUID()) => sendThreadMessage(owner.id, run, text, 'user', id, 'queue')
    const req = randomUUID()
    await Promise.all([push('Later, one.',req), push('Later, one.',req)])
    await assert.rejects(push('Changed.',req), { code: 'submissionConflict' })

    assert.deepEqual(await sendThreadMessage(owner.id, run, 'Later, one.', 'user', req.toUpperCase(), 'queue'), { runId: run, continued: false })
    await push('Later, two.')
    const view = await threadDeliveryView(appPool, owner.id, run, run)
    assert.deepEqual(view.queued.map(row => row.text), ['Later, one.', 'Later, two.'])
    assert.equal(await deliverQueuedThreadReply(appPool, owner.id, run), false)
    await assert.rejects(cancelQueuedThreadReply(appPool, a.id, run, view.queued[0].id))
    assert.equal(await cancelQueuedThreadReply(appPool, owner.id, run, view.queued[0].id), 'cancelled')
    assert.equal(await cancelQueuedThreadReply(appPool, owner.id, run, view.queued[0].id), 'cancelled')
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM run_messages WHERE "runId"=$1 AND text=ANY($2::text[])', [run,['Later, one.','Later, two.']])).rows[0].n, 0)
    await end(run, 'succeeded')
    await deliverQueuedThreadReply(appPool, owner.id, run)
    const thread = (await readRunChain(appPool,owner.id,run))!
    await finishNativeDelegation(owner.id,thread.threadId,owner.deviceId,'Later, two.')
    assert.equal((await threadDeliveryView(appPool, owner.id, run, run)).queued.length, 0)
    assert.equal(await cancelQueuedThreadReply(appPool, owner.id, run, view.queued[1].id), 'tooLate')
    assert.equal(await deliverQueuedThreadReply(appPool, owner.id, run), false)
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM factory_thread_turns WHERE owner_id=$1 AND message=$2', [owner.id, 'Later, two.'])).rows[0].n, 1)
    // Crash after ordinary admission but before acknowledging the same queue
    // entry. Replaying the old completion must recover its existing receipt.
    await pool.query("UPDATE thread_queued_messages SET status='delivering' WHERE id=$1",[view.queued[1].id])
    assert.equal(await deliverQueuedThreadReply(appPool, owner.id, run), true)
    assert.equal((await pool.query('SELECT status FROM thread_queued_messages WHERE id=$1',[view.queued[1].id])).rows[0].status, 'sent')
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM factory_thread_turns WHERE owner_id=$1 AND message=$2', [owner.id, 'Later, two.'])).rows[0].n, 1)
  })

  await t.test('steered and queued files reach only their assigned Worker', async context => {
    const { GET } = await import('../app/v1/devices/[deviceId]/runs/[runId]/attachments/[id]/route')
    const { POST } = await import('../app/v1/runs/[runId]/events/route')
    const { beginChatFile, completeChatFile } = await import('../lib/chat-attachments/upload')
    const { withChatFiles } = await import('@mikka/protocol/chat-attachments')
    const { claimLocalRun } = await import('../lib/computer/claim')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { newDeviceToken, hashDeviceToken, deviceWork, ackCommands } = await import('../lib/device-link')
    const owner = await person(), deviceId = owner.deviceId, token = newDeviceToken()
    context.after(async () => { await pool.query('DELETE FROM chat_attachments WHERE "userId"=$1', [owner.id]) })
    await pool.query('INSERT INTO device_tokens(id,"userId","tokenHash") VALUES($1,$2,$3)', [randomUUID(), owner.id, hashDeviceToken(token)])
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [deviceId, JSON.stringify(mac.map(h => ({ ...h, activeTurnSteer: true })))])
    const headers = { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456', authorization: `Bearer ${token}` }
    const download = (runId: string, id: string) => GET(new Request(`http://localhost/mikka/v1/devices/${deviceId}/runs/${runId}/attachments/${id}`,
      { headers }), { params: Promise.resolve({ deviceId, runId, id }) })
    const claim = async (runId: string) => {
      const { rows: [run] } = await pool.query('SELECT "agentDefinition",prompt FROM agent_runs WHERE id=$1', [runId])
      const binding = run.agentDefinition.subscription.bindingId
      assert.equal(await claimLocalRun(appPool, runId, deviceId, new Date(Date.now() + 90_000), binding), 'claimed')
      return run
    }
    const { runId } = await steps.dispatchRun(owner.id, { issueId: owner.issueId,
      repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    await claim(runId)
    const bytes = Buffer.from('Notes from the owner.')
    const upload = async (name: string, source = runId) => {
      const file = await beginChatFile(owner.id, { kind: 'thread', id: source }, { name, mediaType: 'text/plain', size: bytes.length })
      return completeChatFile(owner.id, file.id, bytes)
    }
    const notes = await upload('notes.txt')
    const quoted = withChatFiles('Quoted by the assistant.', [notes])
    const response = await POST(new Request(`http://localhost/mikka/v1/runs/${runId}/events`, { method: 'POST', headers,
      body: JSON.stringify({ fromSeq: 1, chunks: [{ type: 'text-delta', id: 'quoted', delta: quoted }] }) }),
    { params: Promise.resolve({ runId }) })
    assert.equal(response.status, 200)
    assert.equal((await download(runId, notes.id)).status, 404, 'a quoted marker in agent output cannot attach a file')
    const send = async (text: string) => {
      await sendThreadMessage(owner.id, runId, text, 'user', randomUUID(), 'steer')
      const command = (await deviceWork(deviceId, [], { activeTurnSteer: true })).commands.find(c => c.kind === 'steer' && c.text === text)
      assert.ok(command?.kind === 'steer')
      await ackCommands(deviceId, [command.messageId])
    }
    await send(withChatFiles('Use my notes.', [notes]))
    const file = await download(runId, notes.id)
    assert.equal(file.status, 200)
    const data = await file.json()
    assert.equal(data.name, notes.name)
    assert.deepEqual(Buffer.from(data.data, 'base64'), bytes)
    await persistRunCompletion(owner.id, runId, { stopReason: 'turn_ended' }, deviceId)
    assert.equal((await download(runId, notes.id)).status, 404, 'the completed run no longer has access')

    const { seedNativeThread } = await import('./support/native-thread')
    const { editQueuedThreadReply, threadDeliveryView } = await import('../lib/thread-delivery-queue')
    const { threadId } = await seedNativeThread(owner, owner.ws.id, {
      expectedOwnerId: owner.id, expectedWorkspaceId: owner.ws.id, requestId: randomUUID(),
      message: 'Check the workspace', machine: { kind: 'device', deviceId },
    })
    const { readOwnedThread } = await import('../lib/thread-lifecycle-owner')
    const source = (await readOwnedThread(appPool, { ownerId: owner.id, workspaceId: owner.ws.id, threadId }))!.latestRunId
    await claim(source)
    const attachment = await upload('write changes.txt', source)
    const text = withChatFiles('', [attachment]).trim()
    const { threadActionSession } = await import('./support/thread-action-request')
    const { replyToThread, startThread } = await import('../app/actions/agents')
    const session = await threadActionSession(owner.id, owner.ws.id)
    const request = { expectedOwnerId: owner.id, expectedWorkspaceId: owner.ws.id, requestId: randomUUID() }
    const reply = { ...request, threadId, expectedLatestRunId: source, text }
    await assert.rejects(session.run(() => startThread({ ...request, botId: owner.botId, message: text })), { code: 'messageRequired' })
    assert.equal((await session.run(() => replyToThread({ ...reply, expectedTurnId: null }))).error, 'messageRequired')
    const queue = () => session.run(() => replyToThread(reply))
    assert.deepEqual(await queue(), { sent: true, runId: source, continued: false })
    const { queued } = await threadDeliveryView(appPool, owner.id, source, source)
    assert.deepEqual(queued.map(q => q.text), [text])
    await assert.rejects(editQueuedThreadReply(appPool, owner.id, source, queued[0].id, quoted), { code: 'messageRequired' })
    assert.equal((await download(source, attachment.id)).status, 404, 'queued input is not steering')
    await persistRunCompletion(owner.id, source, { stopReason: 'turn_ended' }, deviceId)
    const child = await finishNativeDelegation(owner.id, threadId, deviceId, text, 'Inspect the attachment.', 'execution')
    const worker = await claim(child.runId)
    assert.equal(worker.prompt, text)
    assert.equal(worker.agentDefinition.readOnly, true, 'a filename cannot authorize changes')
    const childChain = await readRunChain(appPool, owner.id, child.runId)
    assert.ok(childChain && childChain.threadId !== threadId)
    const delivered = await download(child.runId, attachment.id)
    assert.equal(delivered.status, 200)
    assert.deepEqual(Buffer.from((await delivered.json()).data, 'base64'), bytes)
    assert.equal((await download(child.runId, notes.id)).status, 404)
    assert.deepEqual(await queue(), { sent: true, runId: source, continued: false })
    await persistRunCompletion(owner.id, child.runId, { stopReason: 'turn_ended' }, deviceId)
    assert.equal((await download(child.runId, attachment.id)).status, 404)

    const { validateChatFiles } = await import('../lib/chat-attachments/store')
    const { readBotChatUploads } = await import('../lib/thread-workspace-read')
    const botScope = { kind: 'bot', id: owner.botId } as const
    const draft = async (id?: string, threadId?: string) => {
      const file = await beginChatFile(owner.id, botScope, {
        name: 'new notes.txt', mediaType: 'text/plain', size: bytes.length,
        foremanDraft: id ? { id, threadId } : undefined,
      })
      return completeChatFile(owner.id, file.id, bytes)
    }
    const attachmentDraftId = randomUUID()
    const firstFile = await draft(attachmentDraftId)
    const first = { ...request, requestId: randomUUID(), botId: owner.botId, attachmentDraftId,
      foremanModel: { id: 'device:' + deviceId + ':test-foreman' },
      message: withChatFiles('Inspect my notes', [firstFile]) }
    const start = (patch = {}) => session.run(() => startThread({ ...first, ...patch }))
    await assert.rejects(validateChatFiles(owner.id, botScope, first.message), { code: 'notFound' })
    await assert.rejects(start({ attachmentDraftId: randomUUID() }), { code: 'messageRequired' })
    await assert.rejects(start({ message: withChatFiles('Wrong file', [await draft()]) }), { code: 'messageRequired' })
    await assert.rejects(start({ message: withChatFiles('Wrong name', [{ ...firstFile, name: 'wrong.txt' }]) }), { code: 'messageRequired' })
    const receipt = await start()
    assert.deepEqual(await start(), { ...receipt, duplicate: true })
    await assert.rejects(start({ requestId: randomUUID() }), { code: 'messageRequired' })
    const scope = { ownerId: owner.id, workspaceId: owner.ws.id, botId: owner.botId }
    assert.deepEqual(await readBotChatUploads(appPool, scope), [])
    const worker1 = await finishNativeDelegation(owner.id, receipt.threadId, deviceId, first.message, 'Inspect.', 'execution')
    await claim(worker1.runId)
    assert.equal((await download(worker1.runId, firstFile.id)).status, 200)
    const { readThreadUploads } = await import('../lib/cloud-computer/thread-uploads')
    const uploads = async (runId: string) => (await readThreadUploads(appPool,
      { userId: owner.id, workspaceId: owner.ws.id }, runId)).uploads.map(file => file.id)
    assert.deepEqual(await uploads(worker1.runId), [firstFile.id])
    assert.ok(!(await uploads(child.runId)).includes(firstFile.id))
    await persistRunCompletion(owner.id, worker1.runId, { stopReason: 'turn_ended' }, deviceId)
    const { rows: [turn] } = await pool.query('SELECT attempt_id FROM factory_thread_turns WHERE request_id=$1', [first.requestId])
    const followId = randomUUID()
    const next = { ...request, requestId: randomUUID(), threadId: receipt.threadId, expectedTurnId: turn.attempt_id,
      expectedLatestRunId: worker1.runId, attachmentDraftId: followId }
    const follow = (text: string) => session.run(() => replyToThread({ ...next, text }))
    assert.equal((await follow(withChatFiles('Wrong thread', [await draft(followId, threadId)]))).error, 'messageRequired')
    const secondFile = await draft(followId, receipt.threadId)
    const followText = withChatFiles(`[mikka-file:${firstFile.id}:\n[mikka-file:${firstFile.id}:%ZZ]`, [secondFile])
    assert.deepEqual(await follow(followText), { sent: true, threadId: receipt.threadId, duplicate: false })
    const worker2 = await finishNativeDelegation(owner.id, receipt.threadId, deviceId, followText, 'Inspect.', 'research')
    await claim(worker2.runId)
    assert.equal((await download(worker2.runId, secondFile.id)).status, 200)
    assert.equal((await download(worker2.runId, firstFile.id)).status, 404)
    assert.notEqual((await readRunChain(appPool, owner.id, worker2.runId))?.threadId, receipt.threadId)
    assert.deepEqual(await uploads(worker2.runId), [secondFile.id])
    assert.ok(!(await uploads(child.runId)).includes(secondFile.id))
    await persistRunCompletion(owner.id, worker2.runId, { stopReason: 'turn_ended' }, deviceId)

    // Bot surface (`surface: 'bot'`) accepts attachmentDraftId through the exact same unified validation, atomic rollback, replay, and child Worker download path.
    const botDraftId = randomUUID()
    const botFile = await draft(botDraftId)
    const botAttachmentInput = {
      ...request, requestId: randomUUID(), botId: owner.botId, surface: 'bot' as const,
      attachmentDraftId: botDraftId,
      foremanModel: { id: 'device:' + deviceId + ':test-foreman' },
      message: withChatFiles('Inspect bot notes', [botFile]),
    }
    const startBot = (patch = {}) => session.run(() => startThread({ ...botAttachmentInput, ...patch }))
    const botEventsBefore = Number((await pool.query('SELECT count(*)::int AS n FROM coordinator_events WHERE "userId"=$1 AND "botId"=$2', [owner.id, owner.botId])).rows[0].n)
    await assert.rejects(startBot({ attachmentDraftId: undefined }), { code: 'messageRequired' })
    await assert.rejects(startBot({ attachmentDraftId: randomUUID() }), { code: 'messageRequired' })
    await assert.rejects(startBot({ message: withChatFiles('Wrong non-draft', [await draft()]) }), { code: 'messageRequired' })
    await assert.rejects(startBot({ message: withChatFiles('Wrong name', [{ ...botFile, name: 'spoof.txt' }]) }), { code: 'messageRequired' })
    // Failed attachment validation on surface='bot' must roll back coordinator_events atomically.
    const botEventsAfterReject = Number((await pool.query('SELECT count(*)::int AS n FROM coordinator_events WHERE "userId"=$1 AND "botId"=$2', [owner.id, owner.botId])).rows[0].n)
    assert.equal(botEventsAfterReject, botEventsBefore)
    const botReceipt = await startBot()
    assert.equal(botReceipt.duplicate, false)
    assert.deepEqual(await startBot(), { ...botReceipt, duplicate: true })
    await assert.rejects(startBot({ requestId: randomUUID() }), { code: 'threadCannotContinue' })
    // Bot Home attachment appears in Bot's Files -> Uploads view (while work-thread files stay excluded).
    assert.deepEqual((await readBotChatUploads(appPool, scope))?.map(file => file.id), [botFile.id])
    // Delegating the Bot Home turn spawns a child work thread whose Worker can download the attachment and sees it in Thread Uploads.
    const botChildWorker = await finishNativeDelegation(owner.id, botReceipt.threadId, deviceId, botAttachmentInput.message, 'Inspect bot notes.', 'execution')
    // Once the Bot Home turn settles, reusing the already-consumed attachmentDraftId on a new requestId MUST fail closed with messageRequired.
    await assert.rejects(startBot({ requestId: randomUUID() }), { code: 'messageRequired' })
    await claim(botChildWorker.runId)
    const botDownloaded = await download(botChildWorker.runId, botFile.id)
    assert.equal(botDownloaded.status, 200)
    assert.deepEqual(Buffer.from((await botDownloaded.json()).data, 'base64'), bytes)
    assert.deepEqual(await uploads(botChildWorker.runId), [botFile.id])
    assert.equal((await download(botChildWorker.runId, firstFile.id)).status, 404)
    await persistRunCompletion(owner.id, botChildWorker.runId, { stopReason: 'turn_ended' }, deviceId)
  })

  await t.test('native steer requires current device support and exposes refused or acknowledged delivery on that same device', async () => {
    const owner = await person()
    const initial = await steps.dispatchRun(owner.id, { issueId: owner.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    const run = initial.runId
    const { rows: [row] } = await pool.query(`UPDATE agent_runs SET status='running',"agentDefinition"=coalesce("agentDefinition",'{}'::jsonb)||'{"harness":"codex"}'::jsonb WHERE id=$1 RETURNING "deviceId"`,[run])
    const { threadDeliveryView } = await import('../lib/thread-delivery-queue')
    const { deviceWork, ackCommands } = await import('../lib/device-link')
    const view = () => threadDeliveryView(appPool, owner.id, run, run)
    const submit = (text: string) => sendThreadMessage(owner.id, run, text, 'user', randomUUID(), 'steer')
    assert.ok(!(await view()).modes.includes('steer'))
    await assert.rejects(submit('Unsupported device.'), { code: 'threadDeliveryUnavailable' })
    await pool.query(`UPDATE devices SET harnesses='[{"harness":"codex","installed":true,"activeTurnSteer":true}]' WHERE id=$1`, [row.deviceId])
    assert.ok((await view()).modes.includes('steer'))
    await submit('In this turn, once.')
    const first = (await view()).queued.find(message => message.text === 'In this turn, once.')!
    assert.equal(first.status,'delivering')
    assert.ok(!(await deviceWork(row.deviceId, [])).commands.some(command => 'messageId' in command && command.messageId === first.id))
    const steer = (await deviceWork(row.deviceId, [], { activeTurnSteer:true })).commands.find(command => command.kind === 'steer' && command.messageId === first.id)
    assert.ok(steer?.kind === 'steer' && steer.inputContext?.length === 1)
    assert.equal(steer.text, first.text)
    assert.deepEqual(JSON.parse(steer.inputContext[0].text).source, { type: 'run_message', id: first.id, runId: run })
    await ackCommands(randomUUID(), [], [first.id])
    assert.equal((await view()).queued.find(message => message.id === first.id)?.status,'delivering')
    await ackCommands(row.deviceId, [], [first.id])
    assert.equal((await view()).queued.find(message => message.id === first.id)?.status,'failed')
    assert.ok(!(await deviceWork(row.deviceId, [], { activeTurnSteer:true })).commands.some(command => 'messageId' in command && command.messageId === first.id))
    await submit('Second native input.')
    const second = (await view()).queued.find(message => message.text === 'Second native input.')!
    await ackCommands(row.deviceId, [second.id])
    assert.ok(!(await view()).queued.some(message => message.id === second.id))
  })

  await t.test('concurrent default and explicit queue requests share one receipt', async () => {
    const owner = await person()
    const initial = await steps.dispatchRun(owner.id, { issueId: owner.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    const requestId = randomUUID(), text = 'Same client request from two windows.'
    const results = await Promise.allSettled([
      sendThreadMessage(owner.id, initial.runId, text, 'user', requestId, 'queue'),
      sendThreadMessage(owner.id, initial.runId, text, 'user', requestId),
    ])
    for (const reply of results) assert.deepEqual(reply,{status:'fulfilled',value:{runId:initial.runId,continued:false}})
    const { rows: [counts] } = await pool.query(`SELECT
      (SELECT count(*) FROM coordinator_events WHERE "userId"=$1 AND payload#>>'{threadSubmission,requestId}'=$2::text)
      + (SELECT count(*) FROM thread_queued_messages WHERE "userId"=$1 AND "requestId"=$2::uuid) AS total`,
    [owner.id, requestId])
    assert.equal(Number(counts.total), 1)
  })

  await t.test('an ordinary owned live message is acknowledged once even after its run ends', async () => {
    const runId = randomUUID(), requestId = randomUUID(), text = 'One ordinary owner message.'
    await pool.query(`INSERT INTO agent_runs(id,thread_id,"workspaceId","userId","agentId","deviceId",status,prompt,"botId")
      SELECT $1,$3,"workspaceId","userId","agentId","deviceId",'running','Synthetic ordinary live thread',"botId"
      FROM agent_runs WHERE id=$2`, [runId, first.runId, await admitWorkThread(db, { workspaceId: a.ws.id, ownerId: a.id, issueId: null, botId: a.botId, environmentId: null })])
    assert.deepEqual(await sendThreadMessage(a.id, runId, text, 'user', requestId), { runId, continued: false })
    const eventId = (await pool.query(`SELECT id FROM coordinator_events WHERE "userId"=$1 AND payload->'threadSubmission'->>'requestId'=$2`, [a.id, requestId])).rows[0].id
    await end(runId, 'succeeded')
    await pool.query(`UPDATE coordinator_events SET payload=payload #- '{threadSubmission,result}' WHERE id=$1`, [eventId])
    assert.deepEqual(await sendThreadMessage(a.id, runId, text, 'user', requestId), { runId, continued: false })
    const { sendOwnedRunMessage } = await import('../lib/run-control')
    await sendOwnedRunMessage(db, a.id, { runId, text, messageId: eventId })
    await assert.rejects(sendOwnedRunMessage(db, a.id, { runId, text: 'Different.', messageId: eventId }), { code: 'submissionConflict' })
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM run_messages WHERE "runId"=$1', [runId])).rows[0].n, 1)
  })

  await t.test('additional owner input does not supersede an active worker and remains retractable',async () => {
    const {threadDeliveryView,cancelQueuedThreadReply}=await import('../lib/thread-delivery-queue')
    const text = 'Also cover the empty input.'
    await assert.rejects(sendThreadMessage(a.id,first.runId,text),{code:'validationGeneric'})
    const sent = await sendThreadMessage(a.id,first.runId,text,'user',randomUUID())
    assert.deepEqual(sent,{runId:first.runId,continued:false})
    const {queued}=await threadDeliveryView(appPool,a.id,first.runId,first.runId)
    assert.deepEqual(queued.map(q=>q.text),[text])
    assert.equal((await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1',[first.runId])).rows[0].stopRequestedAt,null)
    assert.equal(await cancelQueuedThreadReply(appPool,a.id,first.runId,queued[0]!.id),'cancelled')
  })

  await t.test('repeated owner text is a fresh request after an intervening target', async () => {
    const {threadDeliveryView,cancelQueuedThreadReply}=await import('../lib/thread-delivery-queue')
    const texts=['Use exactly 74 bytes.', 'Use exactly 77 bytes.', 'Use exactly 74 bytes.']
    for (const text of texts) await sendThreadMessage(a.id, first.runId, text,'user',randomUUID())
    const {queued}=await threadDeliveryView(appPool,a.id,first.runId,first.runId)
    assert.deepEqual(queued.map(q=>q.text),texts)
    assert.equal(new Set(queued.map(q=>q.requestId)).size,3,'message identity is independent of text')
    for(const item of queued)assert.equal(await cancelQueuedThreadReply(appPool,a.id,first.runId,item.id),'cancelled')
  })

  await t.test('done, failed, stopped and cancelled threads each run again in the same thread', async () => {
    let last = (await readRunChain(pool, a.id, first.runId))!.latestRunId
    for (const status of ['succeeded', 'failed', 'stopped', 'cancelled']) {
      await observeFixtureAllowance(a)
      await end(last, status)
      const text = `Go on after ${status}.`
      const sent = await resumeNativeWorker(a.id, last, text)
      assert.equal(sent.continued, true, status)
      assert.notEqual(sent.runId, last, `${status}: a new run`)
      const { rows: [run] } = await pool.query('SELECT status,"continuesRunId","issueId",prompt FROM agent_runs WHERE id=$1', [sent.runId])
      assert.deepEqual([run.status, run.continuesRunId, run.issueId], ['queued', last, a.issueId], status)
      assert.match(run.prompt, new RegExp(text.replace('.', '\\.')), `${status}: the words are the run's note`)
      const chain = await readRunChain(pool, a.id, first.runId)
      assert.equal(chain?.rootRunId, first.runId, `${status}: same thread`)
      assert.equal(chain?.latestRunId, sent.runId, `${status}: latestRunId moved to the new run`)
      const { rows: shown } = await pool.query('SELECT message,outcome FROM factory_thread_turns WHERE worker_run_id=$1', [sent.runId])
      assert.deepEqual(shown,[{message:text,outcome:'execution'}])
      assert.equal((await pool.query('SELECT id FROM run_messages WHERE "runId"=$1 AND text=$2',[sent.runId,text])).rowCount,0)
      last = sent.runId
    }
  })

  await t.test('a teammate\'s Bot with canSteer wakes an ended thread in the same thread, once (decision 2026-11-19-2200)', async () => {
    const owner = await person()
    const initial = await steps.dispatchRun(owner.id, { issueId: owner.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    await end(initial.runId, 'succeeded')
    await observeFixtureAllowance(owner)
    const teammate = await seedUser(pool, 'thread-continue-peer')
    users.push(teammate)
    await pool.query('INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,$3,\'member\',\'active\')', [owner.ws.id, teammate, `${teammate}@example.invalid`])
    const peerBot = await seedBot(pool, owner.ws.id, teammate)
    const { botPrincipal } = await import('../lib/interop/principal')
    const { runInteropTool } = await import('../lib/interop/tools')
    const asPeer = await botPrincipal(teammate, peerBot)
    const send = { runId: initial.runId, text: 'The parser API changed; rebase on it.', key: 'peer-wake-1' }
    assert.deepEqual(await runInteropTool(asPeer, 'send_to_thread', send), { error: 'interop_not_found' }, 'no grant, no send')
    await pool.query(`INSERT INTO resource_access_grants ("resourceKind","resourceId","subjectKind","subjectId",capabilities) VALUES ('thread',$1,'bot',$2,'{canSteer}')`, [initial.runId, peerBot])
    const woke = await runInteropTool(asPeer, 'send_to_thread', send) as { runId: string; continued: boolean }
    assert.equal(woke.continued, true)
    assert.notEqual(woke.runId, initial.runId)
    const { rows: [next] } = await pool.query('SELECT status,"continuesRunId","userId",prompt FROM agent_runs WHERE id=$1', [woke.runId])
    // It runs as the thread owner's own continuation, on the owner's admission.
    assert.deepEqual([next.status, next.continuesRunId, next.userId], ['queued', initial.runId, owner.id])
    assert.match(next.prompt, new RegExp(`\\[From bot ${peerBot}\\]`), 'the peer is named; it never reads as the owner')
    const { rows: shown } = await pool.query('SELECT origin FROM run_messages WHERE "runId"=$1', [woke.runId])
    assert.deepEqual(shown.map(row => row.origin), ['peer'])
    // The host's own dispatch provenance (source host_dispatch, bound to the thread's Bot) is expected;
    // no owner turn or thread submission may carry the peer's words.
    const { rows: ownerTurns } = await pool.query(`SELECT "dedupeKey",payload->>'source' AS source FROM coordinator_events WHERE "userId"=$1 AND kind='user_message'
      AND payload->>'text' LIKE '%parser API changed%' AND (payload->>'source' IS DISTINCT FROM 'host_dispatch' OR "botId" IS NULL)`, [owner.id])
    assert.deepEqual(ownerTurns, [], 'peer text never becomes an owner request')
    assert.deepEqual(await runInteropTool(asPeer, 'send_to_thread', send), woke, 'a retried tool call never starts a second continuation')
    assert.equal((await readRunChain(pool, owner.id, initial.runId))?.latestRunId, woke.runId)
  })

  await t.test('a mailbox message from a teammate\'s Bot to an ended run continues that thread (decision 2026-11-19-2200)', async () => {
    const owner = await person()
    const initial = await steps.dispatchRun(owner.id, { issueId: owner.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    await pool.query(`UPDATE agent_runs SET status='running',"leaseExpiresAt"=now()+interval '10 minutes' WHERE id=$1`, [initial.runId])
    const { mailboxChat, interruptMailboxCommit } = await import('./support/mailbox')
    const to = randomUUID()
    await pool.query(`INSERT INTO session_mailboxes (id,"userId","workspaceId",kind,"sessionKey","latestRunId")
      VALUES ($1,$2,$3,'run',$4::uuid::text,$4)`, [to, owner.id, owner.ws.id, initial.runId])
    await pool.query('UPDATE agent_runs SET "mailboxId"=$1 WHERE id=$2', [to, initial.runId])
    await end(initial.runId, 'succeeded')
    await observeFixtureAllowance(owner)
    const teammate = await seedUser(pool, 'thread-continue-mail')
    users.push(teammate)
    await pool.query('INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,$3,\'member\',\'active\')', [owner.ws.id, teammate, `${teammate}@example.invalid`])
    const peerBot = await seedBot(pool, owner.ws.id, teammate)
    const sender = await mailboxChat(pool, teammate, owner.ws.id, peerBot)
    const message = { action: 'send', to, key: randomUUID(), text: 'Schema changed; please regenerate.' }
    const send = async () => {
      const { status, body } = await sender.call(message)
      if (status !== 200) throw Error((body as {error: string}).error)
      return body as { continuationRunId?: string; duplicate: boolean }
    }
    await assert.rejects(send(), /Recipient unavailable/, 'no canSteer, no delivery')
    // Shared visibility gives canSteer, but continuing an ended run needs the owner's explicit grant.
    await pool.query(`UPDATE resource_access_policies SET visibility='shared' WHERE kind='thread' AND id=$1`, [initial.runId])
    await assert.rejects(send(), /explicit grant/)
    assert.equal((await pool.query('SELECT 1 FROM run_messages WHERE "dedupeKey"=$1', [message.key])).rowCount, 0, 'a refused envelope leaves nothing')
    await pool.query(`UPDATE resource_access_policies SET visibility='private' WHERE kind='thread' AND id=$1`, [initial.runId])
    await pool.query(`INSERT INTO resource_access_grants ("resourceKind","resourceId","subjectKind","subjectId",capabilities) VALUES ('thread',$1,'bot',$2,'{canSteer}')`, [initial.runId, peerBot])
    await interruptMailboxCommit('unconfirmed')
    const unknown = await sender.call(message)
    assert.equal(unknown.status, 409)
    assert.equal((unknown.body as { commitState: string }).commitState, 'unconfirmed')
    assert.equal((await readRunChain(pool, owner.id, initial.runId))?.latestRunId, initial.runId)
    const receipt = await send()
    assert.ok(receipt.continuationRunId, JSON.stringify(receipt))
    const { rows: [next] } = await pool.query('SELECT status,"continuesRunId","userId",prompt FROM agent_runs WHERE id=$1', [receipt.continuationRunId])
    assert.deepEqual([next.status, next.continuesRunId, next.userId], ['queued', initial.runId, owner.id])
    assert.match(next.prompt, /Schema changed; please regenerate\./)
    const { rows: shown } = await pool.query('SELECT origin FROM run_messages WHERE "runId"=$1', [receipt.continuationRunId])
    assert.deepEqual(shown.map(row => row.origin), ['peer'])
    const again = await send()
    assert.equal(again.duplicate, true)
    assert.equal(again.continuationRunId, undefined, 'a retried envelope never starts a second continuation')
    assert.equal((await readRunChain(pool, owner.id, initial.runId))?.latestRunId, receipt.continuationRunId)

    await end(receipt.continuationRunId, 'succeeded')
    await observeFixtureAllowance(owner)
    message.key = randomUUID()
    await interruptMailboxCommit('committed')
    const acknowledged = await sender.call(message)
    assert.equal(acknowledged.status, 409)
    assert.equal((acknowledged.body as { commitState: string }).commitState, 'committed')
    const resumed = await readRunChain(pool, owner.id, initial.runId)
    assert.equal(resumed?.attempts.length, 3, 'a known COMMIT still starts the peer continuation')
    assert.equal((await send()).duplicate, true)
    assert.equal((await readRunChain(pool, owner.id, initial.runId))?.latestRunId, resumed?.latestRunId)
    assert.equal((await pool.query(`select id from run_messages where "runId"=$1 and origin='peer'`, [resumed?.latestRunId])).rowCount, 1)
  })

  await t.test('ordinary text cannot cancel a blocked original-session task or queue a fresh continuation', async () => {
    const b = await person()
    const initial = await steps.dispatchRun(b.id, { issueId: b.issueId, repo: 'octo/repo', requestKey: `strict:${randomUUID()}` }, undefined, b.botId) as unknown as { runId: string }
    const task = (await pool.query('SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1', [initial.runId])).rows[0]
    const failedId = randomUUID(), failedAttemptId = randomUUID(), questionId = randomUUID(), originalSession = `original:${initial.runId}`
    const continuation = { questionId, originRunId: initial.runId, originSessionId: originalSession, followUp: 'Previously answered question', requireSessionResume: true }
    await pool.query(`UPDATE agent_runs SET status='stopped',"stopReason"='asked_human',"sessionId"=$2,"finishedAt"=now() WHERE id=$1`, [initial.runId, originalSession])
    await pool.query(`INSERT INTO agent_runs (id,thread_id,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",status,prompt,"botId","agentDefinition","baseBranch","sessionId","questionContinuation","continuesRunId","stopReason","createdAt","finishedAt")
      SELECT $1,thread_id,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",'failed',prompt,"botId","agentDefinition","baseBranch",$2,$3,id,'error',"createdAt"+interval '1 second',now() FROM agent_runs WHERE id=$4`,
    [failedId, originalSession, JSON.stringify(continuation), initial.runId])
    await pool.query(`UPDATE factory_attempts SET status='waiting' WHERE id=$1`, [task.attemptId])
    await pool.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason)
      VALUES ($1,$2,'execute',2,2,'blocked',$3,'Original session continuation failed')`, [failedAttemptId, task.id, failedId])
    await pool.query(`UPDATE factory_tasks SET status='blocked',"attemptId"=$2,revision=revision+2 WHERE id=$1`, [task.id, failedAttemptId])
    const waitingBinding = { taskId: task.id, issueId: b.issueId, attemptId: task.attemptId, candidateId: null, revision: task.revision }
    await pool.query(`INSERT INTO factory_questions (id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision","waitingBinding",kind,question,request,status,reason,"sourceEventId","answerId","answerSource",answer,"answerFingerprint",result,"continuationRunId")
      VALUES ($1,$2,$3,$4,$5,'execute',$6,$7,$8,$9,'context','Continue?','{}','blocked','Explicit recovery required',$10,$11,'human',$12,'fixture-fingerprint',$13,$14)`,
    [questionId, b.id, b.issueId, task.id, task.attemptId, initial.runId, originalSession, task.revision, JSON.stringify(waitingBinding), task.sourceEventId,
      randomUUID(), JSON.stringify({ text: 'The original answer' }), JSON.stringify({ questionId, continuationRunId: failedId }), failedId])
    const snapshot = async () => (await pool.query(`SELECT
      (SELECT count(*)::int FROM agent_runs WHERE "userId"=$1) AS runs,
      (SELECT count(*)::int FROM coordinator_events WHERE "userId"=$1) AS events,
      (SELECT count(*)::int FROM run_messages WHERE "userId"=$1) AS messages,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM factory_tasks t WHERE t."userId"=$1) AS tasks,
      (SELECT to_jsonb(q) FROM factory_questions q WHERE q.id=$2) AS question`, [b.id, questionId])).rows[0]
    const before = await snapshot()
    for (const text of ['Retry', '重试', 'Continue the task.']) {
      await assert.rejects(sendThreadMessage(b.id, initial.runId, text), { code: 'threadCannotContinue' })
    }
    assert.deepEqual(await snapshot(), before, 'no replacement task, cancellation, provenance event, message or answer mutation')
  })

  await t.test('generic thread dispatch cannot bypass the current Factory repair budget', async t => {
    const { queueTaskRun } = await import('../lib/factory/queue-local')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { latestTaskRun } = await import('../lib/thread-dispatch')
    const fixture = async (executeCount: number, atExecution = false, pendingReview = false) => {
      const b = await person()
      const initial = await steps.dispatchRun(b.id, { issueId: b.issueId, repo: 'octo/repo', requestKey: `budget:${randomUUID()}` }, undefined, b.botId) as unknown as { runId: string }
      assert.ok(initial.runId, JSON.stringify(initial))
      const task = (await pool.query('SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1', [initial.runId])).rows[0]
      // These completed executions are synthetic history, not real model
      // turns. Give them a past chronology so a fast local DB cannot put
      // several executions in one JS millisecond and let random UUIDs choose
      // the latest run in this repair-budget test.
      await pool.query(`UPDATE agent_runs SET status='succeeded',"updatedAt"=now(),
        "createdAt"=now()-$2::int*interval '1 second',
        "finishedAt"=now()-$2::int*interval '1 second'+interval '500 milliseconds' WHERE id=$1`, [initial.runId, executeCount])
      await pool.query(`UPDATE factory_attempts SET status='passed' WHERE id=$1`, [task.attemptId])
      let producerRunId = initial.runId
      // Each attempted execution belongs to this request, including those that stopped early.
      for (let ordinal = 2; ordinal <= executeCount; ordinal++) {
        const runId = randomUUID()
        await pool.query(`INSERT INTO agent_runs (id,thread_id,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",status,prompt,"botId","agentDefinition","continuesRunId","createdAt","finishedAt") SELECT $1,thread_id,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",'succeeded',prompt,"botId","agentDefinition",id,"createdAt"+interval '1 second',"createdAt"+interval '1500 milliseconds' FROM agent_runs WHERE id=$2`, [runId, producerRunId])
        await pool.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason,output) VALUES ($1,$2,'execute',$3,$3,$4,$5,'Synthetic execution',$6)`, [randomUUID(), task.id, ordinal, ordinal === 2 ? 'waiting' : 'blocked', runId, JSON.stringify({ requestEpoch: task.sourceEventId })])
        producerRunId = runId
      }
      const candidateId = randomUUID(), reviewId = randomUUID(), reviewAttemptId = randomUUID()
      const producer = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [producerRunId])).rows[0]
      const repo = (await pool.query('SELECT * FROM device_repos WHERE id=$1', [producer.deviceRepoId])).rows[0]
      if (atExecution) {
        await pool.query(`UPDATE factory_tasks SET stage='execute',status='failed',"attemptId"=(SELECT id FROM factory_attempts WHERE "taskId"=$1 AND stage='execute' ORDER BY position DESC LIMIT 1),"candidateId"=NULL,revision=revision+1 WHERE id=$1`, [task.id])
      } else {
      await pool.query(`INSERT INTO factory_candidates (id,"taskId",kind,sha,repository,environment,scope,"runId") VALUES ($1,$2,'deliverable',NULL,$3,$4,'fixture',$5)`, [candidateId, task.id, repo.remoteUrl, `device:${producer.deviceId}`, producerRunId])
      if (pendingReview) {
        await pool.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"candidateId",reason,output)
          VALUES ($1,$2,'review',1,$3,'pending',$4,'Awaiting independent review',$5)`,
        [reviewAttemptId, task.id, executeCount + 1, candidateId, JSON.stringify({ requestEpoch: task.sourceEventId })])
      } else {
        await pool.query(`INSERT INTO agent_runs (id,thread_id,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",kind,status,prompt,"botId","agentDefinition","sessionId","stopReason","finishedAt") SELECT $1,$4,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",'acceptance','succeeded',prompt,"botId","agentDefinition",$2,'submitted',now() FROM agent_runs WHERE id=$3`, [reviewId, `review:${reviewId}`, producerRunId, await admitWorkThread(db, { workspaceId: b.ws.id, ownerId: b.id, issueId: b.issueId, botId: b.botId, environmentId: null })])
        await pool.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId","sessionId","candidateId",reason,output) VALUES ($1,$2,'review',1,$3,'failed',$4,$5,$6,'Synthetic failed independent review',$7)`, [reviewAttemptId, task.id, executeCount + 1, reviewId, `review:${reviewId}`, candidateId, JSON.stringify({ requestEpoch: task.sourceEventId, completion: { runId: reviewId, trustedFailureProvenance: true } })])
      }
      await pool.query(`UPDATE factory_tasks SET stage='review',status=$4,"attemptId"=$2,"candidateId"=$3,revision=revision+1 WHERE id=$1`, [task.id, reviewAttemptId, candidateId, pendingReview ? 'pending' : 'failed'])
      }
      assert.equal((await readRunChain(pool, b.id, producerRunId))?.latestRunId, producerRunId, 'synthetic history ends at its last producer')
      const previous = await latestTaskRun(pool, b.id, b.issueId)
      assert.equal(previous?.id, producerRunId, 'task dispatch sees the same last producer')
      assert.ok(previous?.runModel)
      const request = { issueId: b.issueId, agentId: producer.agentId, repo: repo.remoteUrl, ...previous.runModel, threadRunId: producerRunId, note: 'Continue the same request.', requestKey: `budget:${randomUUID()}` }
      const snapshot = async () => (await pool.query(`SELECT jsonb_build_object(
        'task',(SELECT to_jsonb(t) FROM factory_tasks t WHERE t.id=$1),
        'attempts',(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.position) FROM factory_attempts a WHERE a."taskId"=$1),
        'candidates',(SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM factory_candidates c WHERE c."taskId"=$1),
        'receipts',(SELECT jsonb_agg(to_jsonb(e) ORDER BY e."eventId") FROM factory_events e WHERE e."taskId"=$1),
        'runs',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM agent_runs r WHERE r."userId"=$2),
        'sources',(SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM coordinator_events e WHERE e."userId"=$2)
      ) AS value`, [task.id, b.id])).rows[0].value
      return { b, task, candidateId, producerRunId, request, snapshot }
    }

    for (const status of ['failed', 'pending'] as const) await t.test(`exhausted ${status} review cannot be replaced by a generic thread continuation`, async () => {
      const f = await fixture(4, false, status === 'pending')
      const before = await f.snapshot()
      await assert.rejects(queueTaskRun(f.b.id, f.request, f.b.botId, undefined, status === 'pending' ? f.task.sourceEventId : undefined), { code: 'factoryRecoveryBudgetExceeded' })
      assert.deepEqual(await f.snapshot(), before, 'no dispatch source, task revision, candidate, attempt, receipt or run changes')
    })

    for (const status of ['failed', 'blocked', 'waiting'] as const) await t.test(`exhausted ${status} execution cannot be retried by generic thread dispatch`, async () => {
      const f = await fixture(4, true)
      const { rows: [attempt] } = await pool.query('SELECT id FROM factory_attempts WHERE "taskId"=$1 AND stage=\'execute\' ORDER BY position DESC LIMIT 1', [f.task.id])
      await pool.query('UPDATE factory_attempts SET status=$2 WHERE id=$1', [attempt.id, status])
      await pool.query(`UPDATE factory_tasks SET stage='execute',status=$2,"attemptId"=$3,"candidateId"=NULL,revision=revision+1 WHERE id=$1`, [f.task.id, status, attempt.id])
      const before = await f.snapshot()
      await assert.rejects(queueTaskRun(f.b.id, f.request, f.b.botId), { code: 'factoryRecoveryBudgetExceeded' })
      assert.deepEqual(await f.snapshot(), before, 'a retry cannot add a fifth execute attempt, source, receipt or run')
    })

    await t.test('direct Owner repair cannot replace a pending review after the same-epoch cap', async () => {
      const f = await fixture(4, false, true)
      const before = await f.snapshot(), current = before.task
      const { handleFactory } = await import('../lib/factory/http')
      const response = await handleFactory(factoryRuntimeForBot(f.b.botId).store, {
        userId: f.b.id, method: 'POST', taskId: f.task.id, origin: 'http://127.0.0.1', url: 'http://127.0.0.1/mikka/api/factory',
        body: { binding: { taskId: current.id, revision: current.revision }, eventId: randomUUID(), action: 'repair', reason: 'Repair the same candidate.' },
      })
      assert.deepEqual(response, { status: 409, body: { error: 'factoryRecoveryBudgetExceeded' } })
      assert.deepEqual(await f.snapshot(), before, 'the normal Owner API cannot create a fifth execution to dispatch later')
    })

    await t.test('direct Owner retry cannot create a fifth same-epoch execution', async () => {
      const f = await fixture(4, true)
      const before = await f.snapshot(), current = before.task
      const { handleFactory } = await import('../lib/factory/http')
      const response = await handleFactory(factoryRuntimeForBot(f.b.botId).store, {
        userId: f.b.id, method: 'POST', taskId: f.task.id, origin: 'http://127.0.0.1', url: 'http://127.0.0.1/mikka/api/factory',
        body: { binding: { taskId: current.id, revision: current.revision }, eventId: randomUUID(), action: 'retry', reason: 'Retry the same execution.' },
      })
      assert.deepEqual(response, { status: 409, body: { error: 'factoryRecoveryBudgetExceeded' } })
      assert.deepEqual(await f.snapshot(), before)
    })

    await t.test('same-epoch continuation within budget queues the fourth execution once', async () => {
      const f = await fixture(3, false, true)
      const before = await f.snapshot()
      const result = await queueTaskRun(f.b.id, f.request, f.b.botId)
      const replay = await queueTaskRun(f.b.id, f.request, f.b.botId)
      assert.equal(replay.runId, result.runId)
      assert.notEqual(result.runId, f.producerRunId)
      const after = await f.snapshot()
      assert.equal(after.task.id, f.task.id)
      assert.equal(after.task.sourceEventId, f.task.sourceEventId)
      assert.equal(after.task.stage, 'execute')
      assert.equal(after.task.status, 'running')
      assert.equal(after.task.candidateId, null)
      assert.equal(after.attempts.filter((a: { stage: string }) => a.stage === 'execute').length, 4)
      assert.equal(after.runs.length, before.runs.length + 1)
      assert.deepEqual(after.candidates, before.candidates, 'a permitted repair preserves the historical candidate')
    })

    await t.test('an explicit Owner follow-up opens a new epoch after the old repair budget is exhausted', async () => {
      const f = await fixture(4)
      const before = await f.snapshot()
      const request = 'New owner request: keep the existing artifact and append a new result.'
      const result = await sendThreadMessage(f.b.id, f.producerRunId, request)
      assert.equal(result.continued, true)
      const after = await f.snapshot()
      assert.equal(after.task.id, f.task.id)
      assert.notEqual(after.task.sourceEventId, f.task.sourceEventId)
      assert.equal(after.task.stage, 'execute')
      assert.equal(after.task.status, 'running')
      assert.equal(after.task.candidateId, null)
      const executions = after.attempts.filter((a: { stage: string }) => a.stage === 'execute')
      assert.equal(executions.filter((a: { output: { requestEpoch: string } }) => a.output.requestEpoch === f.task.sourceEventId).length, 4)
      assert.equal(executions.filter((a: { output: { requestEpoch: string } }) => a.output.requestEpoch === after.task.sourceEventId).length, 1)
      assert.equal(after.runs.length, before.runs.length + 1)
      assert.deepEqual(after.candidates, before.candidates)
      const source = after.sources.find((e: { id: string }) => e.id === after.task.sourceEventId)
      assert.equal(source.payload.source, 'thread_continuation')
      assert.equal(source.payload.previousRunId, f.producerRunId)
      assert.equal(source.payload.text, request)
    })
  })

  await t.test('a revision before acceptance keeps the last request intact through review and repair without waking the Bot', async () => {
    const b = await person()
    const oldText = 'factory-1146-cc-87c38e7e\n2 + 3 = 5\nverified artifact\n'
    const newText = oldText.replace('87c38e7e\n', '87c38e7e resume-1146-589b807d\n')
    assert.equal(Buffer.byteLength(oldText), 53)
    assert.equal(Buffer.byteLength(newText), 74)
    const body = { type: 'doc', attrs: { mikka: { number: 4400 } }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Initial exact 53-byte file: ' + JSON.stringify(oldText) }] }] }
    await pool.query('UPDATE issues SET content=$2 WHERE id=$1', [b.issueId, JSON.stringify(body)])
    const initial = await steps.dispatchRun(b.id, { issueId: b.issueId, repo: 'octo/repo', requestKey: `first:${randomUUID()}` }, undefined, b.botId) as unknown as { runId: string }
    const oldTask = (await pool.query('SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1', [initial.runId])).rows[0]
    // No acceptance exists. The user is revising this work in its original thread.
    await end(initial.runId, 'succeeded')
    await pool.query(`UPDATE agent_runs SET report=$2 WHERE id=$1`, [initial.runId, JSON.stringify({ summary: oldText, criteria: [{ text: 'exact old 53 bytes', passed: true, evidence: oldText }] })])
    await pool.query(`UPDATE coordinator_events SET tier='background',"deliveredAt"=now() WHERE id=$1`, [oldTask.sourceEventId])
    const history = async () => (await pool.query(`SELECT to_jsonb(e) AS source,r.report,i.content FROM issues i
      JOIN agent_runs r ON r."issueId"=i.id JOIN coordinator_events e ON e.id=$2
      WHERE r.id=$1`, [initial.runId, oldTask.sourceEventId])).rows[0]
    const before = await history()
    const botMessages = async () => (await pool.query('SELECT count(*)::int AS n FROM coordinator_messages WHERE "userId"=$1 AND "botId"=$2', [b.id, b.botId])).rows[0].n
    const messagesBefore = await botMessages()
    const request = 'Current owner request: append resume-1146-589b807d only on the first line; the new exact 74-byte file is ' + JSON.stringify(newText)
    const { latestTaskRun } = await import('../lib/thread-dispatch')
    const previous = await latestTaskRun(pool, b.id, b.issueId)
    assert.ok(previous?.runModel)
    const priorModel = previous.runModel
    const submission=randomUUID()
    const sent = await resumeNativeWorker(b.id, initial.runId, request,submission)
    assert.equal(sent.continued, true)
    const task = (await pool.query('SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1', [sent.runId])).rows[0]
    assert.equal(task.id, oldTask.id)
    assert.notEqual(task.sourceEventId, oldTask.sourceEventId)
    const event = (await pool.query('SELECT * FROM coordinator_events WHERE id=$1', [task.sourceEventId])).rows[0]
    assert.equal(event.payload.text, request, 'raw owner request, without a continuationNote/old summary wrapper')
    assert.equal(event.payload.previousRunId, initial.runId)
    assert.equal(event.payload.source, 'thread_continuation')
    assert.equal(event.payload.postedToChat, true)
    assert.equal(event.tier, 'background')
    assert.ok(event.deliveredAt, 'provenance only: never a second Bot inbox turn')
    const { wakingChats } = await import('../lib/coordinator/triage-store')
    assert.ok(!(await wakingChats(b.id)).includes(b.botId), 'the current Coordinator does not wake for delivered provenance')
    const {readFactoryInput, factoryTurn}=await import('../lib/factory/worker-input')
    const {persistFactoryHandoff}=await import('../lib/factory/handoff')
    const inputFor=async(runId:string)=>{
      const {rows:[run]}=await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1',[runId])
      const input=await readFactoryInput(pool, task.id, run.agentDefinition.inputDigest)
      assert.ok(input)
      return input
    }
    const assertCurrent=(input:Awaited<ReturnType<typeof inputFor>>)=>{
      assert.equal(input.prompt,request)
      assert.ok(input.inputContext.some(block=>block.kind==='task' && block.text.includes('Initial exact 53-byte file')))
      assert.ok(input.inputContext.some(block=>block.kind==='instructions' && block.text.includes('supersedes conflicting historical targets')))
      assert.ok(!input.inputContext.some(block=>block.text===request),'the current message appears only once')
    }
    assertCurrent(await inputFor(sent.runId))
    const counts = (await pool.query(`SELECT
        count(*) FILTER (WHERE "issueId" IS NOT NULL)::int AS tasks,
        count(*) FILTER (WHERE reason='foreman' AND "issueId" IS NULL)::int AS intake,
        (SELECT count(*)::int FROM agent_runs WHERE "userId"=$1) AS runs
      FROM factory_tasks WHERE "userId"=$1`,[b.id])).rows[0]
    assert.deepEqual(counts,{tasks:1,intake:1,runs:2},'Eve admitted the turn without duplicating the work item')
    const {readWorkspaceBlueprints}=await import('../lib/factory/blueprint-http')
    const view=await readWorkspaceBlueprints(pool,{ownerId:b.id,workspaceId:b.ws.id,botId:b.botId})
    assert.equal(view.recentRuns.filter(item=>item.threadId===previous.threadId).length,1)
    const { queueTaskRun } = await import('../lib/factory/queue-local')
    const replay = await resumeNativeWorker(b.id,initial.runId,request,submission)
    assert.equal(replay.runId, sent.runId, 'same source/key replay returns the one existing execute')
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [b.id])).rows[0].n, 2)
    const execution = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [sent.runId])).rows[0]
    const repo = (await pool.query('SELECT * FROM device_repos WHERE id=$1', [execution.deviceRepoId])).rows[0]
    const candidateId = randomUUID(), sha = 'a'.repeat(40), reviewId = randomUUID(), reviewAttempt = randomUUID()
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now(),report=$2 WHERE id=$1`, [sent.runId, JSON.stringify({ sourceCommit: 'b'.repeat(40), deliverableCommit: sha, summary: newText })])
    await pool.query(`INSERT INTO factory_candidates (id,"taskId",kind,sha,repository,environment,scope,"runId") VALUES ($1,$2,'deliverable',NULL,$3,$4,'fixture',$5)`, [candidateId, task.id, repo.remoteUrl, `device:${execution.deviceId}`, sent.runId])
    await pool.query(`INSERT INTO agent_runs (id,thread_id,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",status,prompt,"botId","agentDefinition") SELECT $1,$4,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",'queued',$2,"botId","agentDefinition" FROM agent_runs WHERE id=$3`, [reviewId, 'Historical issue context: Initial exact 53-byte file: ' + JSON.stringify(oldText), sent.runId, await admitWorkThread(db, { workspaceId: b.ws.id, ownerId: b.id, issueId: b.issueId, botId: b.botId, environmentId: null })])
    await pool.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId","candidateId",reason,output) SELECT $1,$2,'review',1,COALESCE(max(position),0)+1,'pending',$3,$4,'synthetic review',jsonb_build_object('requestEpoch',$5::text) FROM factory_attempts WHERE "taskId"=$2`, [reviewAttempt, task.id, reviewId, candidateId, task.sourceEventId])
    await pool.query(`UPDATE factory_tasks SET stage='review',status='pending',"attemptId"=$2,"candidateId"=$3 WHERE id=$1`, [task.id, reviewAttempt, candidateId])
    const { configureFactoryCheck } = await import('../lib/factory/checks')
    const checkingTask = (await pool.query('SELECT * FROM factory_tasks WHERE id=$1', [task.id])).rows[0]
    const check = await configureFactoryCheck(pool as never, checkingTask, reviewId)
    const checkRun = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [reviewId])).rows[0]
    assertCurrent(factoryTurn(checkRun, await persistFactoryHandoff(pool,checkingTask), undefined, check.inputs))
    // The next automatic repair keeps this task/source instead of replacing
    // its target with a previous issue contract or the producer's summary.
    const repairId = randomUUID()
    await pool.query(`UPDATE factory_attempts SET status='failed' WHERE id=$1`, [reviewAttempt])
    await end(reviewId, 'failed')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { createFactoryDispatch, factoryBinding } = await import('../lib/factory/dispatch')
    const store = factoryRuntimeForBot(b.botId).store
    const { task: repairingTask } = await store.apply(b.id, factoryBinding(checkingTask), randomUUID(), {
      action: 'repair', reason: 'Keep the new owner target.',
    })
    assert.equal(repairingTask.stage, 'execute')
    assert.notEqual(repairingTask.attemptId, reviewAttempt)
    let repairQueues = 0
    const dispatch = createFactoryDispatch(pool, store, async tx => {
      repairQueues++
      await tx.query(`INSERT INTO agent_runs (id,"continuesRunId",thread_id,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",status,prompt,"botId","agentDefinition") SELECT $1,id,thread_id,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",'queued',$2,"botId","agentDefinition" FROM agent_runs WHERE id=$3`, [repairId, 'Historical issue: ' + JSON.stringify(oldText), sent.runId])
      return { runId: repairId }
    })
    const dispatchRepair = () => withProjectResourceLease(b.id, b.ws.id, () =>
      dispatch(b.id, { binding: factoryBinding(repairingTask), agentId: execution.agentId, deviceRepoId: execution.deviceRepoId }))
    await dispatchRepair()
    assert.equal((await dispatchRepair()).runId, repairId)
    assert.equal(repairQueues, 1, 'same automatic repair/source replay does not queue another execute')
    const repaired = await inputFor(repairId)
    assertCurrent(repaired)
    const validation = repaired.inputContext.find(block=>block.kind==='instructions' && block.text.startsWith('Factory implementation owns validation.'))
    assert.ok(validation)
    assert.match(validation.text, /Every implementation must produce at least one ready visual capture, video by default\./)
    assert.match(validation.text, /Text logs, a report, and an unverified label never replace visual evidence\./)
    await end(repairId, 'failed')
    const nextRequest = 'A fresh owner follow-up after this failure: keep the exact 74-byte target ' + JSON.stringify(newText)
    const next = await resumeNativeWorker(b.id, repairId, nextRequest)
    const nextTask = (await pool.query('SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1', [next.runId])).rows[0]
    assert.equal(nextTask.id, task.id, 'explicit owner work after failed repair is another epoch in the same Task')
    assert.notEqual(nextTask.sourceEventId, event.id)
    assert.equal((await pool.query('SELECT status FROM factory_tasks WHERE id=$1', [task.id])).rows[0].status, 'running')
    assert.deepEqual((await pool.query('SELECT payload FROM coordinator_events WHERE id=$1', [event.id])).rows[0].payload, event.payload, 'the previous epoch request remains frozen')
    const last=await inputFor(next.runId)
    assert.equal(last.prompt,nextRequest)
    assert.ok(!JSON.stringify(last.inputContext).includes(request), 'previous owner turns remain in history, never in a new request')
    assert.ok(!last.inputContext.some(block => block.text === nextRequest), 'the new message is sent once')
    assert.equal((await pool.query('SELECT payload FROM coordinator_events WHERE id=$1', [nextTask.sourceEventId])).rows[0].payload.text, nextRequest)
    for (const invalid of [
      { userId: a.id, botId: b.botId, issueId: b.issueId, previousRunId: repairId },
      { userId: b.id, botId: a.botId, issueId: b.issueId, previousRunId: repairId },
      { userId: b.id, botId: b.botId, issueId: a.issueId, previousRunId: repairId },
      { userId: b.id, botId: b.botId, issueId: b.issueId, previousRunId: initial.runId },
    ]) {
      const badSource = randomUUID()
      await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload,tier,"deliveredAt") VALUES ($1::uuid,$2,$3,$4,'user_message',$1::text,$5,'background',now())`, [badSource, invalid.userId, invalid.botId, invalid.issueId, JSON.stringify({ source: 'thread_continuation', previousRunId: invalid.previousRunId, text: request, postedToChat: true })])
      await assert.rejects(queueTaskRun(b.id, { issueId: b.issueId, agentId: execution.agentId, repo: repo.remoteUrl, note: request,
        ...priorModel, threadRunId: repairId, requestKey: `invalid:${badSource}` }, b.botId, undefined, badSource), { code: 'factorySourceMismatch' })
    }
    assert.deepEqual(await history(), before, 'issue and original source and report remain unchanged')
    assert.equal(await botMessages(), messagesBefore, 'the private thread reply is not posted to the main Bot chat')
  })

  await t.test('nobody else can send: another person, a teammate in the same workspace, or an unknown run', async () => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [a.id])).rows[0].n
    const stranger = await person()
    await assert.rejects(sendThreadMessage(stranger.id, first.runId, 'Take over.'), { code: 'runNotFound' })
    // A member of the owner's workspace, who may see a bot's thread there, still cannot run it.
    const teammate = { id: await seedUser(pool, 'thread-continue') }
    users.push(teammate.id)
    await pool.query('insert into mikka_workspace_members ("workspaceId","userId",name,email,role,status) values ($1,$2,$2,$3,$4,$5)', [a.ws.id, teammate.id, `${teammate.id}@example.invalid`, 'member', 'active'])
    await assert.rejects(sendThreadMessage(teammate.id, first.runId, 'Take over.'), { code: 'runNotFound' })
    await assert.rejects(sendThreadMessage(a.id, randomUUID(), 'Hello?'), { code: 'runNotFound' })
    const after = (await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [a.id])).rows[0].n
    assert.equal(after, before, 'no run was started for them')
    const { rows } = await pool.query('SELECT 1 FROM run_messages WHERE "userId" = ANY($1)', [[stranger.id, teammate.id]])
    assert.equal(rows.length, 0, 'no message was stored for them')
    const deniedSources = await pool.query(`SELECT 1 FROM coordinator_events WHERE "userId"=ANY($1) AND payload->>'source'='thread_continuation'`, [[stranger.id, teammate.id]])
    assert.equal(deniedSources.rows.length, 0, 'no owner continuation provenance was created for unauthorized callers')
  })

  await t.test('a thread another thread replaced cannot run again', async () => {
    const b = await person()
    const old = await steps.dispatchRun(b.id, { issueId: b.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, b.botId) as unknown as { runId: string }
    await end(old.runId, 'succeeded')
    // Hold the real request lock while a newer thread replaces its target.
    await pairForeman(b.id,b.deviceId)
    const requestId = randomUUID()
    const lock = await pool.connect()
    const newer = randomUUID()
    try {
      await lock.query('BEGIN')
      await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [b.id+':foreman:'+requestId])
      const reply = resumeNativeWorker(b.id, old.runId, 'Never forward this.',requestId)
      const deadline = Date.now() + 10_000
      while (!(await lock.query(`SELECT 1 FROM pg_locks WHERE NOT granted AND locktype='advisory'
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount) {
        assert.ok(Date.now() < deadline, 'reply reached the dispatch lock')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      await pool.query(`INSERT INTO agent_runs (id,thread_id,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",status,prompt,"botId") SELECT $1,$3,"workspaceId","userId","issueId","agentId","deviceId","deviceRepoId",'queued','newer',"botId" FROM agent_runs WHERE id=$2`, [newer, old.runId, await admitWorkThread(db, { workspaceId: b.ws.id, ownerId: b.id, issueId: b.issueId, botId: b.botId, environmentId: null })])
      await pool.query(`UPDATE agent_runs SET "threadReplacedBy"=$1 WHERE id=$2`, [newer, old.runId])
      await lock.query('COMMIT')
      await assert.rejects(reply, { code: 'threadReplaced' })
      assert.equal((await pool.query('SELECT 1 FROM run_messages WHERE "runId"=$1', [newer])).rowCount, 0)
    } finally {
      lock.release(true)
    }
    await assert.rejects(sendThreadMessage(b.id, old.runId, 'Again.'), { code: 'threadReplaced' })
  })
  await t.test('a continuation requires its owner’s saved subscription before a run queues', async () => {
    const member = await person()
    const initial = await steps.dispatchRun(member.id, { issueId: member.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, member.botId) as unknown as { runId: string }
    await end(initial.runId, 'succeeded')
    // Bound to a bot computer the thread continues on the cloud path, where no
    // admission check stands behind the pre-flight — only it can refuse.
    await pool.query('INSERT INTO computer_run_bindings("runId","botId","workspaceId","ownerId") VALUES($1,$2,$3,$4)', [initial.runId, member.botId, member.ws.id, member.id])
    const { rows: [seeded] } = await pool.query<{ def: unknown }>(`SELECT "agentDefinition" AS def FROM agent_runs WHERE id=$1`, [initial.runId])
    const { rows: [foreign] } = await pool.query('SELECT id FROM byos_bindings WHERE "ownerId"=$1', [a.id])
    for (const bindingId of [foreign.id, randomUUID()]) {
      const { rows: [frozen] } = await pool.query<{ bindingId: string }>(`UPDATE agent_runs SET "agentDefinition"=jsonb_set(jsonb_set("agentDefinition",'{subscription,bindingId}',to_jsonb($2::text)),'{apiKey}','null'::jsonb) WHERE id=$1 RETURNING "agentDefinition"->'subscription'->>'bindingId' AS "bindingId"`, [initial.runId, bindingId])
      assert.equal(frozen.bindingId, bindingId)
      await assert.rejects(resumeNativeWorker(member.id, initial.runId, 'Send it again.'), { code: 'executionAccountUnavailable' })
    }
    const { rows: [{ count }] } = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM agent_runs WHERE "userId"=$1', [member.id])
    assert.equal(count, '1', 'the refusal happens before any continuation run is created')
    await pool.query(`UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1`, [initial.runId, JSON.stringify(seeded.def)])
    // A cloud binding on a locally enrolled worker is inconsistent. Even
    // an otherwise valid subscription must not hide that mismatch.
    await assert.rejects(resumeNativeWorker(member.id,initial.runId,'Check the machine.'),{code:'executionPlaceInvalid'})
    await pool.query('DELETE FROM computer_run_bindings WHERE "runId"=$1',[initial.runId])
    const recovery=await resumeNativeWorker(member.id,initial.runId,'Now on my own subscription.')
    assert.equal(recovery.continued,true)
  })

  await t.test('a deleted thread takes no more messages until it is restored', async () => {
    const { removeThread, undoRemoveThread } = await import('../lib/thread-lifecycle-owner')
    const owner = await person()
    const run = await steps.dispatchRun(owner.id, { issueId: owner.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, owner.botId) as unknown as { runId: string }
    await end(run.runId, 'succeeded')
    await observeFixtureAllowance(owner)
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const reader = { id: owner.id, [tokenWorkspace]: owner.ws.id }
    const deleted = await removeThread(reader, run.runId)
    assert.ok(deleted && deleted !== 'working')
    await assert.rejects(sendThreadMessage(owner.id, run.runId, 'Go on.'), { code: 'runNotFound' })
    assert.ok(await undoRemoveThread(reader, run.runId))
    assert.equal((await resumeNativeWorker(owner.id, run.runId, 'Go on.')).continued, true)
  })
})
