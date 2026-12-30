// A saved cloud Worker and authorized compute are required before the Bot
// may register a runtime. Only sandbox transport and lifecycle launch are
// replaced. The actual admission transaction and owner checks run unchanged.
// Coordinator wakes are observed without running a separate inbox consumer.
import { factoryEventId } from '../lib/factory/event-id'
import { seedWorkerAssignments } from './support/worker-routing'
import { checkProfileUnderRunLock } from './helpers/claim-profile'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { runInputContextSchema } from '@mikka/protocol/device'
import { normalizeRepository } from '@mikka/protocol/repository'
import { dbUrl, seedBoundBot, seedIssue, seedUser, seedPersonalWorkspace } from './support/workspace-admin-db'
import { connectGitHub, githubAppStub, recordPushGrant } from './support/github-app-stub'
import { gatewayCatalog } from './support/gateway-catalog'
import { cleanAllowedModels } from './support/allowed-model'
import { fakeThreadMachines } from './support/thread-machine-fake'
import { isolateCoordinatorWakes } from './support/coordinator-wake'
import { addFactoryVisualEvidence } from './helpers/factory-visual-evidence'

mock.module('@/lib/intl/i18n-server',{namedExports:{getLocale:async()=> 'en',getTranslations:async()=> (key:string)=> key}})
mock.module('@/lib/server-runtime/headers',{namedExports:{cookies:async()=>({get:()=>undefined}),headers:async()=>new Headers()}})
let httpOwner: string | null = null
mock.module(new URL('../lib/api-auth.ts',import.meta.url).href,{namedExports:{getApiSession: async()=>httpOwner?{user:{id:httpOwner,email:`${httpOwner}@example.test`,name:"Fixture owner"}}:null,apiWorkspaceAllowed:()=>true}})

test('cloud runs: the bot runtime is created on dispatch, once; the kill switch falls back to the card', { skip: !dbUrl }, async t => {
  const savedEdition = process.env.MIKKA_EDITION
  process.env.MIKKA_EDITION = 'community'
  t.after(() => {
    if (savedEdition === undefined) delete process.env.MIKKA_EDITION
    else process.env.MIKKA_EDITION = savedEdition
  })
  delete process.env.MIKKA_CLOUD_COMPUTER_TASKS
  process.env.MIKKA_BYOS_ENABLED = '1'
  // The Foreman freezes subscription identity through the real repository.
  // The mocked model never opens an upstream connection.
  Object.assign(process.env, {
    MIKKA_BYOS_INFISICAL_ORIGIN: 'http://127.0.0.1:1', MIKKA_BYOS_INFISICAL_PROJECT: 'synthetic-threads',
    MIKKA_BYOS_INFISICAL_ENVIRONMENT: 'test', MIKKA_BYOS_INFISICAL_PATH: '/synthetic-custody',
    MIKKA_BYOS_ACCESS_INFISICAL_PATH: '/synthetic-access', MIKKA_BYOS_INFISICAL_TOKEN: 'synthetic-custody-token',
    MIKKA_BYOS_ACCESS_INFISICAL_TOKEN: 'synthetic-distinct-access-token', MIKKA_BYOS_SHARED_CUSTODY_IDENTITY: '0',
  })
  const coordinator = await isolateCoordinatorWakes(t)
  // Every cloud thread runs on its own thread machine; its lifecycle workflow is not started here.
  let lifecycleStarts = 0
  const stageHandoffs: Parameters<typeof import('../workflows/factory-stage/workflow').factoryCloudStageHandoff>[] = []
  const start = mock.fn(async (workflow: { name: string }, args: unknown[]) => {
    lifecycleStarts++
    if (workflow.name === 'factoryCloudStageHandoff') stageHandoffs.push(args as typeof stageHandoffs[number])
    return { runId: 'synthetic-workflow' }
  })
  mock.module('workflow/api', { namedExports: { start } })
  // No Decision call selects a Profile any more (decision 2026-11-15-1630);
  // an unexpected one fails loudly instead of reaching a real provider.
  mock.module(new URL('../lib/coordinator/decide.ts', import.meta.url).href, { namedExports: {
    invokeDecision: async (purpose: string) => assert.fail(`unexpected Decision call: ${purpose}`),
  } })
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const threadMachines = await fakeThreadMachines(pool, [{ harness: 'codex', installed: true, subscriptionBroker: true, toolApproval: true }])
  // The person's live authorized repository list, as GitHub would answer their own token.
  const github = githubAppStub()
  let githubAccount = 9_500_000
  const steps = await import('../workflows/coordinator/steps')
  const { ensureBotCloudRuntime } = await import('../lib/computer/auto-runtime')
  const { pool: appPool, db } = await import('../lib/db')
  const { recordPersonalSubmission } = await import('../lib/coordinator-submission')
  const { coordinatorTools } = await import('../workflows/coordinator/tools')
  const { createIssueFromRequest } = await import('../lib/coordinator/issue-create')
  const { markEventAccepted } = await import('../lib/eve/submission')
  const { AgentProfileStore } = await import('../lib/factory/agent-profile')
  const { workspacePool } = await import('../lib/workspace-db')
  const { withFactoryBackgroundWorkspace } = await import('../lib/factory/background-workspace')
  const { withProjectResourceLease } = await import('../lib/project-resources/store')
  const users: string[] = []
  t.after(async () => {
    await coordinator.flush()
    github.restore()
    threadMachines.restore()
    delete process.env.MIKKA_CLOUD_COMPUTER_TASKS
    await pool.query('DELETE FROM factory_tasks WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM factory_agent_profiles WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM coordinator_events WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM coordinator_bots WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM agent_runs WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM bot_model_choices WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM model_api_keys WHERE "ownerId" = ANY($1)', [users])
    await cleanAllowedModels(pool, users)
    await pool.query('DELETE FROM cloud_machines WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM agents WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM devices WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM repository_settings WHERE "userId" = ANY($1)', [users])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })

  const order = await import('../lib/model-order')
  // Canonical identity freezes at INSERT. Chosen fixture numbers must be
  // present then; changing document metadata later cannot rename a Task.
  const numberedTask = async (userId: string, workspaceId: string, number: number) => {
    const issueId = randomUUID()
    await pool.query(`INSERT INTO issues(id,"userId","workspaceId","ownershipState",scope,"linearSyncPolicy","linearSyncBlocked",title,content,status,priority)
      VALUES($1,$2,$3,'bound','personal','disabled',true,'Task',$4,'todo','normal')`,
    [issueId, userId, workspaceId, JSON.stringify({ type: 'doc', attrs: { mikka: { number } }, content: [] })])
    return issueId
  }
  // A new workspace: the person's own E2B key and a connected Codex subscription whose account lists gpt-5,
  // 优先使用的模型 left as filled by default (that model) and 运行位置 云端; no cloud runtime.
  const person = async (label: string, e2bKey = true, taskNumber = 7) => {
    const id = await seedUser(pool, label)
    users.push(id)
    // Connected in 插件 › GitHub, with the App on octo/repo: dispatch checks the live list.
    await connectGitHub(github, id, String(++githubAccount), ['octo/repo'])
    // Push is what the GitHub App grants (lib/github/push-grant.ts); record that grant as a live check would.
    await recordPushGrant(pool, id, normalizeRepository('octo/repo').key)
    const ws = { id: await seedPersonalWorkspace(pool, id) }
    const issueId = await numberedTask(id, ws.id, taskNumber)
    const botId = await seedBoundBot(pool, ws.id, id)
    const connection = randomUUID()
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog") VALUES ($1,$2,$3,'codex','connected',1,$5,$4,'synthetic-subject',$6)`, [connection, id, ws.id, 'a'.repeat(64), `synthetic-${connection}`, JSON.stringify({ revision: '1', models: ['gpt-5'] })])
    await pool.query('UPDATE byos_connections SET quota=$2::jsonb WHERE id=$1', [connection, JSON.stringify({ vendor: 'codex', source: 'official', status: 'ok', plan: null, observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .2, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] })])
    const binding = randomUUID()
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5')`, [binding, id, ws.id, connection])
    if (e2bKey) await pool.query(`INSERT INTO workspace_e2b_keys ("workspaceId",ciphertext,iv,"keyVersion",last4,"createdBy","updatedBy") VALUES ($1,'x','x',1,'abcd',$2,$2)`, [ws.id, id])
    await order.changeOrder(pool, { ownerId: id, workspaceId: ws.id }, { kind: 'location', location: 'cloud' })
    await seedWorkerAssignments(pool, { ownerId: id, workspaceId: ws.id }, {
      place: 'cloud', harness: 'codex', model: 'gpt-5', source: { kind: 'subscription', connectionId: connection },
    })
    return { id, workspaceId: ws.id, issueId, botId, connection, binding }
  }
  const dispatch = (userId: string, issueId: string, botId: string) => steps.dispatchRun(userId, { issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, botId)
  const count = async (sql: string, values: unknown[]) => (await pool.query(sql, values)).rows[0].n as number
  const desktops = (botId: string) => count('SELECT count(*)::int AS n FROM bot_desktops WHERE "botId"=$1', [botId])
  // The fixture has no native process. Record the daemon's terminal exit
  // receipt explicitly; a status-only host transition must not authorize VM reuse.
  const recordNativeExit = async (runId: string) => {
    const result = await pool.query(`UPDATE agent_runs SET report=COALESCE(report,'{}'::jsonb)||$2::jsonb
      WHERE id=$1 AND status IN ('succeeded','failed','stopped','cancelled')`, [runId,
      JSON.stringify({ safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() } })])
    assert.equal(result.rowCount, 1)
  }
  const { readFactoryInput } = await import('../lib/factory/worker-input')
  const nativeTurn = async (taskId: string, definition: { inputDigest?: string }) => {
    const input = await readFactoryInput(pool, taskId, definition.inputDigest)
    assert.ok(input, 'the queued run must have a verifiable input bound to this Factory task')
    return { prompt: input.prompt, inputContext: runInputContextSchema.parse(input.inputContext) }
  }
  const machinePlacement = async (runId: string) => (await pool.query(`SELECT repo."remoteUrl",m."sandboxId",m."deviceId"
    FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId"
    JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1`, [runId])).rows[0]
  // Another numbered task of the same person: a task has one thread (lib/thread-dispatch.ts), so reuse is shown on a second task.
  const anotherTask = async (userId: string, number: number) => {
    return numberedTask(userId, await seedPersonalWorkspace(pool, userId), number)
  }

  await t.test('no runtime yet: the run goes to the cloud and the runtime is created; a second dispatch reuses it', async () => {
    const a = await person('auto-runtime')
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [a.botId]), 0)
    const first = await dispatch(a.id, a.issueId, a.botId) as unknown as { runId: string; status: string; botId: string }
    assert.equal(first.status, 'queued', JSON.stringify(first))
    assert.equal(first.botId, a.botId)
    const runtime = (await pool.query(`SELECT "agentId",harness FROM bot_cloud_runtimes WHERE "botId"=$1 AND harness='codex'`, [a.botId])).rows
    assert.equal(runtime.length, 1, 'the runtime was created with no manual step')
    assert.equal(runtime[0].harness, 'codex')
    const run = (await pool.query(`SELECT r."agentId",r.status,d.kind,b."botId" FROM agent_runs r JOIN devices d ON d.id=r."deviceId" JOIN computer_run_bindings b ON b."runId"=r.id WHERE r.id=$1`, [first.runId])).rows[0]
    assert.deepEqual(run, { agentId: runtime[0].agentId, status: 'queued', kind: 'cloud', botId: a.botId }, 'queued on the bot cloud computer')
    const bound = (await pool.query('SELECT "connectionId"::text AS c,"modelId" FROM byos_bindings WHERE "consumerId"=$1', [runtime[0].agentId])).rows
    assert.deepEqual(bound, [{ c: a.connection, modelId: 'gpt-5' }], 'the entry\'s own Codex subscription and model are bound to the runtime')

    const second = await dispatch(a.id, await anotherTask(a.id, 8), a.botId) as unknown as { runId: string; status: string }
    assert.equal(second.status, 'queued')
    assert.notEqual(second.runId, first.runId)
    assert.equal(await desktops(a.botId), 1)
    assert.equal(await count(`SELECT count(*)::int AS n FROM byos_bindings b JOIN bot_cloud_runtimes r ON b."consumerId"=r."agentId"::text
      WHERE r."botId"=$1 AND r.harness='claude_code'`, [a.botId]), 0, 'the unused Agent receives no binding')
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [a.botId]), 2, 'one runtime per harness')
    assert.equal(await count('SELECT count(*)::int AS n FROM byos_bindings WHERE "consumerId"=$1', [runtime[0].agentId]), 1, 'no duplicate binding')
    assert.equal(await count('SELECT count(*)::int AS n FROM cloud_machines WHERE "ownerId"=$1', [a.id]), 1)
  })

  await t.test('a stopped cloud watchdog retry is claimable on the original Worker and account', async () => {
    const { emptyRunReport } = await import('@mikka/protocol/run')
    const { DEVICE_SESSION_HEADER, DEVICE_SESSION_VERSION } = await import('@mikka/protocol/device')
    const { PATCH } = await import('../app/v1/runs/[runId]/route')
    const { claimCloudRun } = await import('../lib/computer/claim')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { sweepFactoryWatchdog } = await import('../lib/factory/watchdog')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { id: userId, workspaceId, botId, issueId, connection } = await person('cloud-watchdog')
    const actor = { userId, workspaceId }
    const runtime = factoryRuntimeForBot(botId)
    let token: string | undefined
    threadMachines.beforeNextRegistrationAck(async worker => { token = worker.token })
    const initial = await dispatch(userId, issueId, botId)
    assert.ok('runId' in initial && initial.runId, JSON.stringify(initial))
    const runId = initial.runId
    const runs = async () => (await pool.query(`SELECT r.id,r.thread_id,r.status,r.attempt,r."retryOf",r."continuesRunId",
        r."agentId",r."deviceId",r."deviceRepoId",r."agentDefinition" AS worker,m."sandboxId",repo."repoPath"
      FROM agent_runs r LEFT JOIN thread_machines m ON m."runId"=r.id JOIN device_repos repo ON repo.id=r."deviceRepoId"
      WHERE r."userId"=$1 AND r."issueId"=$2 ORDER BY r.attempt`, [userId, issueId])).rows
    const [first] = await runs()
    assert.ok(token && first.sandboxId && first.worker.agentProfile)
    assert.deepEqual(first.worker.modelDispatch.entry.source, { kind: 'subscription', connectionId: connection })
    const claim = (id: string) => withProjectResourceLease(userId, workspaceId, () =>
      claimCloudRun(pool, actor, id, first.deviceId, new Date(Date.now() + 60_000), first.worker.subscription.bindingId,
        async tx => { await runtime.claim(tx, userId, first.deviceId, id) }, undefined, false))
    assert.equal((await claim(runId))?.ownerId, userId)
    const started = await PATCH(new Request('https://mikka.test/v1/runs/' + runId, {
      method: 'PATCH', headers: { authorization: 'Bearer ' + token, [DEVICE_SESSION_HEADER]: String(DEVICE_SESSION_VERSION) },
      body: JSON.stringify({ state: 'running', sessionId: randomUUID(), worktree: first.repoPath }),
    }), { params: Promise.resolve({ runId }) })
    assert.equal(started.status, 204)

    // Advance only the watchdog clock. The daemon can finish its turn as
    // the stop request arrives. Its actual exit receipt authorizes recovery.
    const sweep = (minutes: number) => sweepFactoryWatchdog(pool, undefined,
      new Date(Date.now() + minutes * 60_000), Date.now() + 20_000, { userId, runId })
    assert.equal((await sweep(46)).blocked, 1)
    assert.equal((await runs()).length, 1)
    await persistRunCompletion(userId, runId, { stopReason: 'turn_ended', report: {
      ...emptyRunReport('The native turn ended.'),
      safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() },
    } }, first.deviceId)
    await sweep(49)
    const attempts = await runs()
    assert.equal(attempts.length, 2)
    const [stopped, retry] = attempts
    assert.equal(stopped.status, 'stopped')
    assert.equal(retry.retryOf, runId)
    assert.equal(retry.continuesRunId, runId)
    assert.equal(retry.attempt, first.attempt + 1)
    for (const key of ['thread_id', 'agentId', 'deviceId', 'deviceRepoId', 'sandboxId']) assert.equal(retry[key], first[key], key)
    for (const key of ['harness', 'model', 'modelDispatch', 'subscription', 'agentProfile', 'executionIdentity'])
      assert.deepEqual(retry.worker[key], first.worker[key], key)
    assert.equal((await claim(retry.id))?.ownerId, userId)
  })

  for (const stop of [false, true]) await t.test(stop
    ? 'stopping an answered cloud thread prevents its queued handoff and any replay'
    : 'an owner answer resumes the original cloud workspace and native session once, retaining evidence for review', async () => {
    const { emptyRunReport } = await import('@mikka/protocol/run')
    const { DEVICE_SESSION_HEADER, DEVICE_SESSION_VERSION } = await import('@mikka/protocol/device')
    const { PATCH } = await import('../app/v1/runs/[runId]/route')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { claimCloudRun } = await import('../lib/computer/claim')
    const { sendThreadMessage } = await import('../lib/thread-continue')
    const { claimQuestionWake, finishQuestionWake } = await import('../lib/factory/questions/wake')
    const { id, workspaceId, botId, issueId, connection } = await person('cloud-question', true, 38)
    const actor = { userId: id, workspaceId }
    const runtime = factoryRuntimeForBot(botId)
    let token: string
    const registered = async (worker: { token: string }) => { token = worker.token }
    threadMachines.beforeNextRegistrationAck(registered)
    const first = stop ? await dispatch(id, issueId, botId)
      : await steps.dispatchComputerThread(id, { botId, issueId }, randomUUID())
    assert.ok('runId' in first && first.runId, JSON.stringify(first))
    const originId = first.runId
    const placement = async (runId: string) => (await pool.query(`SELECT r.thread_id,r."botId",r."agentId",r."deviceId",r."deviceRepoId",
        r."baseBranch",r."agentDefinition"->>'definitionDigest' AS digest,r."agentDefinition"->'subscription' AS subscription,
        b."connectionId",repo."repoPath",m."sandboxId"
      FROM agent_runs r JOIN thread_machines m ON m."runId"=r.id JOIN device_repos repo ON repo.id=r."deviceRepoId"
      JOIN byos_bindings b ON b.id=(r."agentDefinition"#>>'{subscription,bindingId}')::uuid WHERE r.id=$1`, [runId])).rows[0]
    const original = await placement(originId)
    assert.ok(original.sandboxId && original.repoPath && original.digest)
    assert.partialDeepStrictEqual(original, { botId, connectionId: connection })
    const nativeSession = randomUUID()
    // The fake sandbox reports native progress through the authenticated device route.
    const startWorker = async (runId: string) => {
      let assignment: Record<string, unknown> = {}
      const claimed = await withProjectResourceLease(id, workspaceId, () =>
        claimCloudRun(pool, actor, runId, original.deviceId, new Date(Date.now() + 60_000), original.subscription.bindingId,
          async tx => { assignment = await runtime.claim(tx, id, original.deviceId, runId) }, undefined, false))
      assert.equal(claimed?.ownerId, id)
      assert.equal(assignment.preserveQuestionWorktree, true)
      const response = await PATCH(new Request(`https://mikka.test/v1/runs/${runId}`, {
        method: 'PATCH', headers: { authorization: `Bearer ${token}`, [DEVICE_SESSION_HEADER]: String(DEVICE_SESSION_VERSION) },
        body: JSON.stringify({ state: 'running', sessionId: runId === originId ? nativeSession : assignment.resumeSessionId, worktree: original.repoPath }),
      }), { params: Promise.resolve({ runId }) })
      assert.equal(response.status, 204)
      return assignment
    }
    await startWorker(originId)
    const { persistRunEventBatch } = await import('../lib/secrets/run-events')
    const { identityMasker } = await import('../lib/secrets/mask')
    await persistRunEventBatch(originId, 1, [
      { type: 'tool-input-available', toolName: 'shell', toolCallId: 'check', input: { command: 'wc -c REPORT.md' } },
      { type: 'tool-output-available', toolCallId: 'check', output: { exitCode: 0, output: '52 REPORT.md' } },
    ], identityMasker)
    const questionId = randomUUID()
    await persistRunCompletion(id, originId, { stopReason: 'asked_human', report: {
      ...emptyRunReport('The report needs a format.'), question: { questionId, kind: 'decision', question: 'Which format?', options: [] },
      safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() },
    } }, original.deviceId)
    await threadMachines.park(actor, originId)
    const question = await runtime.questions.read(id, questionId)
    await runtime.questions.escalate(id, { reference: question.reference, eventId: randomUUID(), reason: 'The owner chooses the format.' })
    const sessionId = randomUUID(), requestId = randomUUID(), text = 'Use Markdown.'
    await pool.query(`INSERT INTO "session" (id,token,"userId","expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [sessionId, randomUUID(), id])
    const human = { source: 'human' as const, sessionId }
    const answer = () => sendThreadMessage(id, originId, text, human, requestId)
    const before = stageHandoffs.length
    const other = await seedUser(pool, 'other-cloud-owner')
    users.push(other)
    for (const source of ['user', 'peer', { source: 'orchestrator' }] as const)
      await assert.rejects(sendThreadMessage(id, originId, text, source), { code: 'runNotFound' })
    await assert.rejects(sendThreadMessage(other, originId, text, human, requestId), { code: 'runNotFound' })
    await assert.rejects(sendThreadMessage(id, originId, text, { source: 'human', sessionId: randomUUID() }), { code: 'factoryHumanRequired' })
    assert.equal((await runtime.questions.read(id, questionId)).status, 'waiting_user')
    const [accepted, replay] = await Promise.all([answer(), answer()])
    assert.deepEqual(accepted, { runId: originId, continued: false })
    assert.deepEqual(replay, accepted)
    await assert.rejects(sendThreadMessage(id, originId, 'Use PDF.', human, requestId), { code: 'submissionConflict' })
    const answered = await runtime.questions.read(id, questionId)
    const next = answered.continuationRunId
    assert.ok(next && answered.answerId)
    assert.partialDeepStrictEqual(answered, { status: 'resuming', answerSource: 'human', originSessionId: nativeSession })
    assert.equal(stageHandoffs.length, before + 1)
    const [owner, previous, queued, wake] = stageHandoffs[before]
    assert.deepEqual([owner, previous, queued], [actor, null, next])
    assert.ok(wake)
    assert.deepEqual(await placement(next), original)
    if (stop) {
      const { requestRunStop } = await import('../lib/agent-runs')
      assert.deepEqual(await requestRunStop(id, next, 'exact'), { stoppedRunIds: [next] })
    }
    assert.equal(await claimQuestionWake(pool, owner, queued, wake, 'synthetic-workflow'), !stop)
    if (!stop) {
      const { ensureThreadMachine, threadMachineProvider } = await import('../lib/cloud-computer/thread-machines')
      threadMachines.beforeNextRegistrationAck(registered)
      await ensureThreadMachine(pool, owner, queued, { ...threadMachineProvider, state: async () => 'paused' })
      await finishQuestionWake(pool, owner, queued, wake, 'synthetic-workflow', false)
      assert.deepEqual(await placement(next), original)
      const resumed = await startWorker(next)
      assert.partialDeepStrictEqual(resumed, { questionId, continuesRunId: originId, resumeSessionId: nativeSession, requireSessionResume: true })
      assert.ok(String(resumed.followUp).includes(text))
      const head = 'b'.repeat(40)
      await addFactoryVisualEvidence(pool, next)
      await persistRunCompletion(id, next, { stopReason: 'submitted', report: {
        ...emptyRunReport('Saved REPORT.md'), sourceCommit: 'a'.repeat(40), deliverableCommit: head,
      } }, original.deviceId)
      assert.equal((await runtime.questions.read(id, questionId)).status, 'resolved')
      const { task } = await runtime.store.read(id, question.taskId)
      assert.equal(task.stage, 'review')
      assert.ok(task.candidateId)
      const { producerCommandObservations } = await import('../lib/factory/checks')
      const candidate = { id: task.candidateId, executionSha: head, producerExecution: { runId: next, sessionId: nativeSession } }
      const observations = JSON.parse((await producerCommandObservations(pool, task, candidate)).text)
      assert.deepEqual(observations.records, [])
      assert.equal(observations.inheritedRecords.length, 1)
      assert.partialDeepStrictEqual(observations.inheritedRecords[0], { sourceRunId: originId, sourceSessionId: nativeSession,
        sourceStatus: 'stopped', questionId, answerId: answered.answerId, recoveryEventId: factoryEventId('question-resume', answered.answerId),
        candidateSha: head, output: { exitCode: 0, output: '52 REPORT.md' } })
      assert.deepEqual((await producerCommandObservations(pool, { ...task, userId: other }, candidate)).sources, [])
      assert.deepEqual((await producerCommandObservations(pool, task, { ...candidate, executionSha: 'c'.repeat(40) })).sources, [])
    }
    assert.deepEqual(await answer(), accepted)
    assert.equal(stageHandoffs.length, before + 1)
    assert.equal(await count(`SELECT count(*)::int AS n FROM agent_runs WHERE "questionContinuation"->>'originRunId'=$1`, [originId]), 1)
    assert.deepEqual((await pool.query('SELECT id,text FROM run_messages WHERE "userId"=$1', [id])).rows, [{ id: answered.answerId, text }])
  })

  await t.test('asking about one cloud message leaves the running worker and its machine alone', async () => {
    // Keep the branch distinct from cloud-grant's CLOU-7 in the same repository.
    const a = await person('cloud-question', true, 54872)
    const initial = await dispatch(a.id, a.issueId, a.botId)
    assert.ok('runId' in initial && initial.runId)
    const { runId } = initial
    const placement = await machinePlacement(runId)
    assert.ok(placement?.sandboxId)
    const messageId = randomUUID()
    await pool.query(`INSERT INTO run_messages (id,"runId","userId",text) VALUES
      ($1,$2,$3,'First deployment'),($4,$2,$3,'Unrelated deployment')`, [messageId,runId,a.id,randomUUID()])
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const { askSideQuestion } = await import('../lib/thread-lifecycle')
    const { readDeviceForemanCommand, relayForeman } = await import('../lib/threads/device-relay')
    const device = { ownerId: a.id, deviceId: randomUUID(), tokenId: randomUUID() }
    await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,enabled,"sessionOpenedAt") VALUES ($1,$2,'Foreman','local',true,now())`, [device.deviceId, a.id])
    await relayForeman(device, { action: 'configure', model: 'local' })
    const before = threadMachines.publications
    const question = 'What happened with this deployment?'
    const turn = await askSideQuestion({ id: a.id, [tokenWorkspace]: a.workspaceId }, runId, { messageId, question })
    const job = await readDeviceForemanCommand(device)
    assert.ok(job)
    assert.deepEqual([job.threadId, job.message, job.quote], [turn?.threadId, question, 'First deployment'])
    assert.deepEqual(await relayForeman(device, { action: 'finish', attemptId: job.attemptId,
      result: { kind: 'answer', text: 'It succeeded.' } }), { accepted: true })
    assert.equal(threadMachines.publications, before)
    assert.deepEqual(await machinePlacement(runId), placement)
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [a.id]), 1)
  })

  for (const [index, mode] of ['writable', 'readOnly', 'mcp'].entries()) await t.test(`the ${mode} cloud thread composer starts its next task machine and lifecycle on the same repository and model`, async t => {
    const a = await person(`cloud-composer-${mode}`)
    const issueId = await anotherTask(a.id, 34 + index)
    const first = await steps.dispatchRun(a.id, { issueId, repo: 'octo/repo', ...(mode === 'readOnly' ? { readOnly: true } : {}), requestKey: `dispatch:${randomUUID()}` }, undefined, a.botId) as unknown as { runId: string }
    if (mode === 'mcp') {
      await pool.query('UPDATE agent_runs SET "botId"=NULL,source=\'mcp\' WHERE id=$1', [first.runId])
      await pool.query('UPDATE coordinator_events SET "botId"=NULL WHERE id IN (SELECT t."sourceEventId" FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1)', [first.runId])
      await pool.query('UPDATE factory_tasks SET "botId"=NULL WHERE id IN (SELECT "taskId" FROM factory_attempts WHERE "runId"=$1)', [first.runId])
    }
    const original = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [first.runId])).rows[0]
    const originalPublication = (await pool.query('SELECT "issueId","userId",identifier,branch FROM run_publications WHERE "runId"=$1', [first.runId])).rows[0]
    if (mode === 'mcp') {
      assert.equal(original.botId, null)
      assert.equal(original.agentDefinition.repositoryAdmission.workspaceId, a.workspaceId, 'an MCP result destination does not remove the Task Workspace')
      assert.ok(originalPublication?.branch, 'the MCP continuation starts with actual publication authority')
    }
    const runtime = (await pool.query(`SELECT * FROM bot_cloud_runtimes WHERE "botId"=$1 AND harness='codex'`, [a.botId])).rows[0]
    assert.notEqual(original.deviceRepoId, runtime.repoId, 'a task runs on its own machine, not the Bot computer')
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [first.runId])
    await recordNativeExit(first.runId)
    const originalMachine = (await pool.query('SELECT "sandboxId","deviceId" FROM thread_machines WHERE "runId"=$1', [first.runId])).rows[0]
    const originalTokens = (await pool.query('SELECT id FROM device_tokens WHERE "boundDeviceId"=$1 AND "revokedAt" IS NULL', [originalMachine.deviceId])).rows.map(row => row.id)
    const before = lifecycleStarts
    const { sendThreadMessage } = await import('../lib/thread-continue')
    const text = 'Continue with the missing edge case.'
    const next = mode === 'mcp' ? await sendThreadMessage(a.id, first.runId, text)
      : await (await import('./support/hosted-thread')).resumeHostedWorker(t, pool, {
        ownerId: a.id, workspaceId: a.workspaceId, botId: a.botId, runId: first.runId, text, modelId: a.binding,
      }, mode === 'readOnly' ? 'research' : 'execution')
    assert.equal(next.continued, true)
    const run = (await pool.query(`SELECT r.*,a."taskId",repo."remoteUrl",m.state AS machine FROM agent_runs r
      JOIN factory_attempts a ON a."runId"=r.id
      JOIN device_repos repo ON repo.id=r."deviceRepoId" JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1`, [next.runId])).rows[0]
    assert.deepEqual([run.status, run.continuesRunId, run.botId, run.remoteUrl, run.machine], ['queued', first.runId, mode === 'mcp' ? null : a.botId, 'https://github.com/octo/repo.git', 'running'])
    assert.deepEqual(run.agentDefinition.subscription, original.agentDefinition.subscription)
    assert.equal(run.agentDefinition.model, original.agentDefinition.model)
    assert.equal(run.agentDefinition.readOnly, original.agentDefinition.readOnly)
    if (mode === 'mcp') {
      assert.equal(run.agentDefinition.repositoryAdmission?.authority, 'owner_credential')
      assert.equal(run.agentDefinition.repositoryAdmission?.workspaceId, run.workspaceId, 'the new unbound Run retains its canonical Workspace receipt')
      assert.deepEqual((await pool.query('SELECT "issueId","userId",identifier,branch FROM run_publications WHERE "runId"=$1', [next.runId])).rows[0], originalPublication,
        'a new worker preserves the published Task identifier and branch')
      assert.deepEqual((await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [first.runId])).rows[0].agentDefinition, original.agentDefinition,
        'host handoff does not rewrite the original frozen definition')
    }
    assert.equal((await nativeTurn(run.taskId, run.agentDefinition)).prompt, text)
    assert.equal(lifecycleStarts, before + 1)
    assert.deepEqual((await pool.query('SELECT "sandboxId","deviceId" FROM thread_machines WHERE "runId"=$1', [next.runId])).rows[0], originalMachine,
      'an immediate owner continuation reuses the still-running task VM before its idle timer')
    assert.equal(await count('SELECT count(*)::int AS n FROM device_tokens WHERE id=ANY($1::uuid[]) AND "revokedAt" IS NULL', [originalTokens]), 0,
      'the previous worker credential cannot operate after handoff')
  })

  await t.test('a computer task continues only with its own desktop, account and non-PR route', async t => {
    const { submitHostedWorker } = await import('./support/hosted-thread')
    for (const [reason, change, code] of [
      ['missing binding', `UPDATE agent_runs SET "agentDefinition"="agentDefinition"#-'{projectExecution,repositoryKey}' WHERE id=$1`, 'threadCannotContinue'],
      ['PR route', `UPDATE factory_tasks SET route=route||'{"outcome":"pull_request"}' WHERE id=(SELECT "taskId" FROM factory_attempts WHERE "runId"=$1)`, 'threadCannotContinue'],
      ['invalid outcome', `UPDATE factory_tasks SET route=route||'{"outcome":"unknown"}' WHERE id=(SELECT "taskId" FROM factory_attempts WHERE "runId"=$1)`, 'threadCannotContinue'],
      ['lost sandbox', `UPDATE thread_machines SET "sandboxId"=NULL WHERE "runId"=$1`, 'executionPlaceInvalid'],
      ['different workspace', `UPDATE device_repos SET "repoPath"='/unrelated' WHERE id=(SELECT "deviceRepoId" FROM agent_runs WHERE id=$1)`, 'executionPlaceInvalid'],
      ['different payer', `UPDATE agent_runs SET "agentDefinition"=jsonb_set("agentDefinition",'{executionIdentity,billingAccount,model,resourceId}','"other"') WHERE id=$1`, 'executionAccountUnavailable'],
    ] as const) await t.test(reason, async t => {
      const { id, workspaceId, botId, issueId, binding } = await person('desktop-composer')
      const first = await steps.dispatchComputerThread(id, { botId, issueId }, randomUUID())
      assert.ok('runId' in first, JSON.stringify(first))
      await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [first.runId])
      await recordNativeExit(first.runId)
      assert.equal((await pool.query(change, [first.runId])).rowCount, 1)
      const turn = await submitHostedWorker(t, pool, { ownerId: id, workspaceId, botId, runId: first.runId,
        text: 'Update the document on this desktop.', modelId: binding })
      assert.partialDeepStrictEqual(turn, { outcome: 'failed', failure_code: code, worker_run_id: null })
      assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [issueId]), 1)
      assert.equal(await count('SELECT count(*)::int AS n FROM run_publications WHERE "issueId"=$1', [issueId]), 0)
    })
  })

  await t.test('the public computer API rejects manual providers before delivery and keeps its repository after parent device replacement', async () => {
    const a = await person('public-composer');
    const issueId = await anotherTask(a.id,39);
    const first = await steps.dispatchRun(a.id,{ issueId,repo:'octo/repo',readOnly:true,requestKey:`dispatch:${randomUUID()}`},undefined,a.botId) as unknown as {runId:string};
    const {POST} = await import('../app/api/bots/[botId]/computer/runs/route');
    const post = (input: object) => POST(new Request(`https://mikka.example/mikka/api/bots/${a.botId}/computer/runs`, {
      method: 'POST', headers: { origin: 'https://mikka.example', 'content-type': 'application/json' }, body: JSON.stringify({ issueId, ...input }),
    }), { params: Promise.resolve({ botId: a.botId }) })
    const rejectProvider = async () => {
      const note = `Rejected continuation ${randomUUID()}`
      const state = async () => (await pool.query(`SELECT t."attemptId",t."sourceEventId",
        (SELECT count(*) FROM coordinator_events WHERE "userId"=$2 AND "issueId"=$3 AND payload->>'text'=$4) AS events,
        (SELECT count(*) FROM run_messages WHERE "runId"=$1 AND "userId"=$2 AND text=$4) AS messages
        FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1 AND t."userId"=$2`, [first.runId, a.id, issueId, note])).rows[0]
      const before = await state()
      assert.ok(before)
      const refused = await post({ provider: 'openrouter', note })
      assert.equal(refused.status, 400)
      assert.deepEqual(await refused.json(), { error: 'Invalid request' })
      assert.deepEqual(await state(), before)
    }
    httpOwner = a.id;
    try {
      await rejectProvider()
      const { rows: [original] } = await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1 RETURNING "agentId"`, [first.runId])
      await recordNativeExit(first.runId);
      await rejectProvider()
      // Registration moves this same Agent and its workspace to the replacement computer.
      const replacement = randomUUID()
      await pool.query(`WITH device AS (INSERT INTO devices (id,"ownerId",name,kind) VALUES ($1,$2,'Replacement','cloud') RETURNING id)
        UPDATE cloud_machines SET "deviceId"=device.id FROM device WHERE "ownerId"=$2`, [replacement, a.id])
      const response = await post({ harness: 'codex', note: 'Check the next edge case.' })
      const result = await response.json();assert.equal(response.status,202,JSON.stringify(result));
      const { rows: [run] } = await pool.query(`SELECT r."agentId",r."continuesRunId",r."agentDefinition",repo."remoteUrl",m.state
        FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId" JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1`, [result.runId])
      assert.deepEqual([run.agentId, run.continuesRunId, run.remoteUrl, run.agentDefinition.readOnly, run.state],
        [original.agentId, first.runId, 'https://github.com/octo/repo.git', true, 'running'])
      assert.equal(await count('SELECT count(*)::int AS n FROM device_repos WHERE "deviceId"=$1 AND "remoteUrl"=$2', [replacement, run.remoteUrl]), 1)

      await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [result.runId])
      await recordNativeExit(result.runId)
      // A task's own VM repository cannot stand in for the parent workspace.
      const { rows: [wrong] } = await pool.query(`UPDATE bot_cloud_runtimes b SET "repoId"=r."deviceRepoId" FROM agent_runs r
        WHERE r.id=$1 AND b."agentId"=r."agentId" RETURNING b."repoId"`, [result.runId])
      const refused = async () => {
        const response = await post({ harness: 'codex', note: 'Retry on the same repository.' })
        assert.equal(response.status, 409)
        assert.deepEqual(await response.json(), { error: 'Bot computer task is unavailable' })
        assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [issueId]), 2)
      }
      await refused()
      assert.deepEqual((await pool.query('DELETE FROM bot_cloud_runtimes WHERE "agentId"=$1 RETURNING "repoId"', [run.agentId])).rows, [wrong])
      await refused()
      assert.equal(await count(`SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1 AND harness='codex'`, [a.botId]), 0)
    } finally { httpOwner=null; }
  });

  for (const repository of [true, false]) await t.test(`a submitted answer keeps its verified Worker and read-only authority across further inspections (repository: ${repository})`, async t => {
    const { emptyRunReport } = await import('@mikka/protocol/run')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { resumeHostedWorker } = await import('./support/hosted-thread')
    const a = await person('cloud-answered-' + repository)
    const { runId } = (repository
      ? await steps.dispatchRun(a.id, {
        issueId: a.issueId, repo: 'octo/repo',
        readOnly: true, requestKey: `dispatch:${randomUUID()}`,
      }, undefined, a.botId)
      : await steps.dispatchComputerThread(a.id, {
        botId: a.botId, issueId: a.issueId, readOnly: true,
      }, `call-${randomUUID()}`, undefined, undefined, a.botId)) as unknown as { runId: string }
    const runtime = factoryRuntimeForBot(a.botId)
    const state = async (id:string) => (await pool.query(`SELECT r."agentDefinition" AS worker,r."continuesRunId",r.thread_id,t.id,
        t.status,t.stage,t.route,t."candidateId",att.output->'blueprint' AS path,m.state AS machine,i.status AS board
      FROM agent_runs r JOIN factory_attempts att ON att."runId"=r.id
      JOIN factory_tasks t ON t.id=att."taskId" JOIN issues i ON i.id=t."issueId"
      JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1 AND r."userId"=$2`, [id,a.id])).rows[0]
    const original = await state(runId)
    const complete = async (previous:string) => {
      await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=clock_timestamp()-interval '1 second' WHERE id=$1`,
        [previous, 'read-' + previous])
      await persistRunCompletion(a.id, previous, { stopReason:'submitted', report: emptyRunReport('I traced the call.') })
      await runtime.reconcile.run(a.id, previous)
      await recordNativeExit(previous)
      const done = await state(previous)
      assert.deepEqual([done.status, done.stage, done.route.outcome, done.candidateId], ['passed','execute','answer',null])
      assert.equal(done.board, 'done')
      return done
    }
    let previous = runId
    for (const text of ['Check the other call site.', 'Inspect the desktop caller too.']) await t.test(text, async step => {
      const done = await complete(previous)
      if (previous === runId && repository) {
        const { threadForemanHost } = await import('../lib/threads/foreman-intake')
        const { deviceModelMenu } = await import('../lib/threads/device-models')
        const { relayForeman } = await import('../lib/threads/device-relay')
        const actor = {ownerId:a.id,workspaceId:a.workspaceId,deviceId:randomUUID(),tokenId:randomUUID()}
        await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,"sessionOpenedAt") VALUES($1,$2,'Local','local',now())`,[actor.deviceId,a.id])
        await relayForeman(actor,{action:'configure',model:'device-eve'})
        step.after(async()=>{await relayForeman(actor,{action:'configure',model:null})})
        const host = await threadForemanHost(actor,a.botId,done.thread_id)
        assert.equal(await deviceModelMenu(actor,a.botId,{host}),null,
          'unrelated registrations cannot replace or block a first hosted choice')
      }
      const next = await resumeHostedWorker(step, pool, {
        ownerId: a.id, workspaceId: a.workspaceId, botId: a.botId, runId: previous, text, modelId: a.binding,
      }, 'research')
      const started = await state(next.runId)
      assert.deepEqual([started.machine,started.board], ['running','todo'])
      assert.deepEqual([started.id, started.thread_id, started.continuesRunId], [original.id, original.thread_id, previous])
      assert.deepEqual([started.route.outcome, started.worker.readOnly, started.worker.subscription], ['answer', true, original.worker.subscription])
      assert.deepEqual((await state(previous)).path, done.path, 'the completed path is immutable')
      previous = next.runId
    })
    await complete(previous)
    const { rows: versions } = await pool.query(`SELECT status,actor_type FROM issue_versions WHERE "issueId"=$1 AND revision>1 ORDER BY revision`,[a.issueId])
    assert.deepEqual(versions.map(v=>[v.status,v.actor_type]),[
      ['done','system'],['todo','user'],['done','system'],['todo','user'],['done','system'],
    ])
    // The owner touched the board after the automated close. A stale request
    // has no right to overwrite the newer revision or to allocate a machine.
    const status = repository ? 'canceled' : 'done'
    await pool.query(`UPDATE issues SET status=$2,revision=revision+1 WHERE id=$1`, [a.issueId,status])
    const { submitHostedWorker } = await import('./support/hosted-thread')
    const refused = await submitHostedWorker(t,pool,{
      ownerId:a.id,workspaceId:a.workspaceId,botId:a.botId,runId:previous,text:'Check it again.',modelId:a.binding,
    },{kind:'research',text:'Check it again.'})
    assert.partialDeepStrictEqual(refused,{outcome:'failed',failure_code:'threadCannotContinue',worker_run_id:null})
    assert.equal((await state(previous)).board,status)
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE thread_id=$1',[original.thread_id]),3)
  })

  const postComputer = async ({ id, botId }: { id: string; botId: string }, body: object) => {
    const { POST } = await import('../app/api/bots/[botId]/computer/runs/route')
    httpOwner = id
    try {
      return await POST(new Request(`https://mikka.example/mikka/api/bots/${botId}/computer/runs`, {
        method: 'POST', headers: { origin: 'https://mikka.example', 'content-type': 'application/json' }, body: JSON.stringify(body),
      }), { params: Promise.resolve({ botId }) })
    } finally { httpOwner = null }
  }

  await t.test('the public computer API refuses a harness that conflicts with the assigned Worker', async () => {
    const a = await person('worker-harness-conflict')
    const response = await postComputer(a, { issueId: a.issueId, harness: 'claude_code' })
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { error: 'agentProfilePinConflict' })
    assert.equal(await desktops(a.botId), 0, 'a conflicting harness cannot register a runtime')
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [a.id]), 0)
  })

  await t.test('the public computer API and Bot computer tool honor a saved Worker without a caller-supplied Agent', async () => {
    const { id, connection, workspaceId, issueId, botId } = await person('worker-computer')
    const { POST } = await import('../app/api/bots/[botId]/computer/runs/route')
    const { writeTransaction } = await import('../lib/operations/write-transaction')
    const { saveWorkerRoute } = await import('../lib/factory/worker-route')
    const efforts = (levels: string[]) => pool.query(`UPDATE byos_connections SET "modelCatalog"="modelCatalog"||$2::jsonb WHERE id=$1`,
      [connection, { effortSupport: { 'gpt-5': levels } }])
    await efforts(['high'])
    await writeTransaction(pool, tx => saveWorkerRoute(tx, { ownerId: id, workspaceId }, 'implementer',
      { harness: 'codex', model: 'gpt-5', effort: 'high', place: 'cloud', provider: null, source: { kind: 'subscription', connectionId: connection } }))
    const post = (input: object) => POST(new Request(`https://mikka.example/mikka/api/bots/${botId}/computer/runs`, {
      method: 'POST', headers: { origin: 'https://mikka.example', 'content-type': 'application/json' }, body: JSON.stringify({ issueId, ...input }),
    }), { params: Promise.resolve({ botId }) })
    httpOwner = id
    try {
      for (const choice of [{ harness: 'claude_code' }, { profileId: randomUUID() }]) {
        const refused = await post(choice)
        assert.equal(refused.status, 409)
        assert.deepEqual(await refused.json(), { error: 'agentProfilePinConflict' })
      }
      for (const manual of [{ deviceId: randomUUID() }, { provider: 'openrouter', model: 'other' }, { model: 'other' }, { effort: 'low' }])
        assert.equal((await post(manual)).status, 400)
      await efforts(['low'])
      const unavailable = await post({})
      assert.equal(unavailable.status, 409)
      assert.deepEqual(await unavailable.json(), { error: 'agentProfileModelUnavailable' })
      assert.equal(await desktops(botId), 0)
      await efforts(['high'])
      const response = await post({})
      const result = await response.json()
      assert.equal(response.status, 202, JSON.stringify(result))
      const tool = await steps.dispatchComputerThread(id, { botId, issueId: await anotherTask(id, 43) }, randomUUID())
      assert.ok('runId' in tool, JSON.stringify(tool))
      const { rows } = await pool.query(`SELECT a.stage,r."agentDefinition" AS definition FROM agent_runs r
        JOIN factory_attempts a ON a."runId"=r.id WHERE r.id=ANY($1::uuid[])`, [[result.runId, tool.runId]])
      assert.equal(rows.length, 2)
      for (const row of rows) assert.partialDeepStrictEqual(row,
        { stage: 'execute', definition: { harness: 'codex', model: 'gpt-5', modelDispatch: { effort: 'high' } } })
      const switched = await post({ provider: 'openrouter', model: 'other', note: 'Change the active provider' })
      assert.equal(switched.status, 400)
      assert.deepEqual(await switched.json(), { error: 'Invalid request' })
      assert.equal((await post({ harness: 'claude_code', note: 'Change the current Agent' })).status, 409)
      assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [id]), 2)
    } finally { httpOwner = null }
  })

  const profiles = new AgentProfileStore(pool)
  const role = { name: 'Editor', description: 'Edit reports', instructions: 'Private editing instructions', skills: [] }
  const toolCall = () => ({ toolCallId: randomUUID(), messages: [], context: {} })
  const repository = { repo: 'octo/repo' }
  await t.test('the public computer API preserves the assigned implementer and refuses another authorized profile', async () => {
    const who = await person('assigned-implementer')
    const { id, workspaceId, botId } = who
    const scope = { ownerId: id, workspaceId }
    const assigned = await profiles.create(scope, role, undefined, undefined,
      { harness: 'codex', model: 'gpt-5', effort: null, place: 'cloud', provider: null, source: { kind: 'subscription', connectionId: who.connection } })
    const other = await profiles.create(scope, { ...role, name: 'Other' }, undefined, undefined,
      { harness: 'codex', model: 'gpt-5', effort: null, place: 'cloud', provider: null, source: { kind: 'subscription', connectionId: who.connection } })
    await pool.query('UPDATE bots SET "defaultProfileId"=$2 WHERE id=$1', [botId, other.id])
    const title = 'Edit the report with the selected implementer.'
    const { eventId } = await recordPersonalSubmission(db, id, title, { botId, submissionId: randomUUID(), profileId: assigned.id })
    const { issueId } = await createIssueFromRequest(id, { sourceEventId: eventId, title })
    await markEventAccepted({ ...scope, botId, surface: 'web' }, eventId)
    const denied = await postComputer(who, { issueId, profileId: other.id, harness: 'codex' })
    assert.equal(denied.status, 409)
    assert.deepEqual(await denied.json(), { error: 'agentProfilePinConflict' })
    assert.equal(await desktops(botId), 0)
    await pool.query(`UPDATE coordinator_events SET payload=payload||'{"stopRequested":true}' WHERE id=$1`, [eventId])
    const stopped = await postComputer(who, { issueId })
    assert.equal(stopped.status, 409)
    assert.deepEqual(await stopped.json(), { error: 'factorySourceMismatch' })
    assert.equal(await desktops(botId), 0)
    await pool.query(`UPDATE coordinator_events SET payload=(payload-'stopRequested')||'{"schedule":null}' WHERE id=$1`, [eventId])
    const reserved = await postComputer(who, { issueId })
    assert.equal(reserved.status, 409)
    assert.deepEqual(await reserved.json(), { error: 'factorySourceMismatch' })
    await pool.query(`UPDATE coordinator_events SET payload=payload-'schedule' WHERE id=$1`, [eventId])
    const allowed = await postComputer(who, { issueId })
    const result = await allowed.json()
    assert.equal(allowed.status, 202, JSON.stringify(result))
    const run = await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [result.runId])
    assert.partialDeepStrictEqual(run.rows[0].agentDefinition, { model: 'gpt-5', harness: 'codex', agentProfile: { profileId: assigned.id } })
    const byDefault = await postComputer(who, { issueId: await anotherTask(id, 51) })
    const defaultRun = await byDefault.json()
    assert.equal(byDefault.status, 202, JSON.stringify(defaultRun))
    const tool = await steps.dispatchComputerThread(id, { botId, issueId: await anotherTask(id, 52) }, randomUUID())
    assert.ok('runId' in tool, JSON.stringify(tool))
    const repositoryRun = await steps.dispatchRun(id, { issueId: await anotherTask(id, 53), repo: 'octo/repo' }, undefined, botId)
    assert.ok('runId' in repositoryRun, JSON.stringify(repositoryRun))
    const selected = await pool.query(`SELECT "agentDefinition"#>>'{agentProfile,profileId}' AS profile FROM agent_runs
      WHERE "userId"=$1 AND id=ANY($2::uuid[])`, [id, [defaultRun.runId, tool.runId, repositoryRun.runId]])
    assert.deepEqual(selected.rows.map(row => row.profile), [other.id, other.id, other.id])
  })
  for (const mode of ['cloud', 'worker-only', 'desktop'] as const) await t.test(`a personal message retains its Profile and ${mode} placement`, async () => {
    const { id, workspaceId, botId, connection, issueId: existing } = await person(`source-${mode}`)
    const scope = { ownerId: id, workspaceId }
    const profile = await profiles.create(scope, role, undefined, undefined,
      { harness: 'codex', model: 'gpt-5', effort: null, place: 'cloud', provider: null, source: { kind: 'subscription', connectionId: connection } })
    const pinned = mode === 'cloud'
    const title = 'Edit the report.'
    const { eventId } = await recordPersonalSubmission(db, id, title, { botId, submissionId: randomUUID(),
      profileId: profile.id, ...(pinned ? { taskDestination: { kind: 'cloud' } } : {}) })
    const issueId = pinned ? (await createIssueFromRequest(id, { sourceEventId: eventId, title })).issueId : existing
    await markEventAccepted({ ownerId: id, workspaceId, botId, surface: 'web' }, eventId)
    if (pinned) await order.changeOrder(pool, scope, { kind: 'location', location: 'local' })
    const tools = coordinatorTools(id, botId, undefined, { sourceEventId: eventId, computerEnabled: true })
    // A chat model and the assigned Worker are independent choices.
    if (mode === 'worker-only') {
      await pool.query(`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","creditsModel") VALUES ($1,$2,$3,'openai/gpt')`, [id, workspaceId, botId])
      assert.deepEqual(await tools.dispatch_bot_computer!.execute!({ issueId, botId: randomUUID() }, toolCall()), { error: 'botMismatch' })
      assert.equal(await desktops(botId), 0)
    }
    const starts = lifecycleStarts
    const result = mode === 'desktop'
      ? await tools.dispatch_bot_computer!.execute!({ issueId }, toolCall())
      : await tools.dispatch_run!.execute!({ issueId, repo: repository.repo }, toolCall())
    const { rows } = await pool.query(`SELECT r.id,r.thread_id,r."agentDefinition",t."sourceEventId",t."botId",m.state
      FROM agent_runs r JOIN factory_attempts a ON a."runId"=r.id JOIN factory_tasks t ON t.id=a."taskId"
      JOIN thread_machines m ON m."runId"=r.id WHERE r."issueId"=$1`, [issueId])
    assert.equal(rows.length, 1, JSON.stringify(result))
    assert.equal(await desktops(botId), 1)
    const [run] = rows
    assert.partialDeepStrictEqual(result, { runId: run.id, threadId: run.thread_id, thread: 'new' })
    assert.deepEqual([run.botId, run.sourceEventId, run.state, lifecycleStarts], [botId, eventId, 'running', starts + 1])
    const { model, modelDispatch, agentProfile } = run.agentDefinition
    assert.deepEqual([model, modelDispatch.followed, agentProfile.profileId], ['gpt-5', undefined, profile.id])
    assert.equal(modelDispatch.location, 'cloud')
  })

  await t.test('both tools reject an invalid or foreign task destination before preparation', async () => {
    const { id, workspaceId, botId, issueId: other } = await person('invalid-source')
    const title = 'Inspect the report.'
    const cloud = { kind: 'cloud' } as const
    const { eventId } = await recordPersonalSubmission(db, id, title, { botId, submissionId: randomUUID(), taskDestination: cloud })
    const reject = async (issueId: string, sourceEventId = eventId, userId = id, bot = botId) => {
      const tools = coordinatorTools(userId, bot, undefined, { sourceEventId, computerEnabled: true })
      const mismatch = { error: 'runInvalid', reason: 'taskDestinationMismatch' }
      assert.partialDeepStrictEqual(await tools.dispatch_run!.execute!({ ...repository, issueId }, toolCall()), mismatch)
      assert.partialDeepStrictEqual(await tools.dispatch_bot_computer!.execute!({ issueId }, toolCall()), mismatch)
    }
    await reject(other, randomUUID())
    const { issueId } = await createIssueFromRequest(id, { sourceEventId: eventId, title })
    await reject(issueId) // Bound, not yet delivered.
    await markEventAccepted({ ownerId: id, workspaceId, botId, surface: 'web' }, eventId)
    await reject(other)
    await reject(issueId, eventId, id, await seedBoundBot(pool, workspaceId, id))
    const foreign = await person('foreign-source')
    await reject(foreign.issueId, eventId, foreign.id, foreign.botId)
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_desktops WHERE "ownerId"=ANY($1)', [[id, foreign.id]]), 0)
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=ANY($1)', [[id, foreign.id]]), 0)
    assert.equal(await count('SELECT count(*)::int AS n FROM byos_bindings WHERE "ownerId"=$1 AND "consumerId"<>\'catalogue\'', [id]), 0)
  })

  for (const route of ['desktop', 'repository']) await t.test(`${route} automation dispatch uses its assigned Worker and replays across both tools`, async () => {
    const { id, workspaceId, botId, connection, issueId: otherIssueId } = await person(`${route}-command`)
    const { entries: [entry] } = await order.readOrder(pool, { ownerId: id, workspaceId })
    await pool.query('UPDATE byos_connections SET "modelCatalog"=$2::jsonb WHERE id=$1', [connection,
      JSON.stringify({ revision: '1', models: [entry.model], effortSupport: { [entry.model]: ['high'] } })])
    await seedWorkerAssignments(pool, { ownerId: id, workspaceId },
      { place: 'cloud', harness: 'codex', model: entry.model, effort:'high', source: { kind: 'subscription', connectionId: connection } })
    const description = 'Prepare the release notes.'
    const { eventId } = await recordPersonalSubmission(db, id, description, { botId, submissionId: randomUUID(),
      schedule: { scheduleId: randomUUID(), occurrenceId: randomUUID(), event: true, evidence: 'Release notes requested.' },
      taskCommand: { version: 1, intent: 'create_and_dispatch', description } })
    const { issueId } = await createIssueFromRequest(id, { sourceEventId: eventId, title: description })
    await markEventAccepted({ ownerId: id, workspaceId, botId, surface: 'web' }, eventId)
    const tools = coordinatorTools(id, botId, undefined, { taskEventId: eventId, computerEnabled: true })
    const call = toolCall()
    const dispatch = (issueId: string) => route === 'desktop'
      ? tools.dispatch_bot_computer!.execute!({ issueId }, call)
      : tools.dispatch_run!.execute!({ issueId, repo: 'octo/repo' }, call)
    assert.equal(await desktops(botId), 0)
    const result = await dispatch(issueId)
    const { rows } = await pool.query('SELECT id,thread_id,"agentDefinition" FROM agent_runs WHERE "issueId"=$1', [issueId])
    assert.equal(rows.length, 1, JSON.stringify(result))
    const { model, modelDispatch } = rows[0].agentDefinition
    assert.deepEqual([model, modelDispatch.mode, modelDispatch.effort, modelDispatch.entry.harness, modelDispatch.entry.source],
      [entry.model, 'picked', 'high', 'codex', { kind: 'subscription', connectionId: connection }])
    assert.deepEqual(await dispatch(otherIssueId), { error: 'issueNotFound' })
    const duplicate = { thread: 'existing', runId: rows[0].id, threadId: rows[0].thread_id }
    const starts = lifecycleStarts
    assert.partialDeepStrictEqual(await dispatch(issueId), duplicate)
    const retry = { ...call, toolCallId: randomUUID() }
    assert.partialDeepStrictEqual(await (route === 'desktop'
      ? tools.dispatch_run!.execute!({ issueId, repo: 'octo/repo' }, retry)
      : tools.dispatch_bot_computer!.execute!({ issueId }, retry)), duplicate)
    assert.equal(lifecycleStarts, starts)
  })

  await t.test('a device-pinned task rejects both cloud tools before preparation and keeps its own Agent', async () => {
    const { id, workspaceId, botId, connection } = await person('device-command')
    const description = 'Build on the laptop.'
    const deviceId = randomUUID(), agentId = randomUUID()
    const { eventId } = await recordPersonalSubmission(db, id, description, { botId, submissionId: randomUUID(),
      taskDestination: { kind: 'device', deviceId, agentId },
      taskCommand: { version: 1, intent: 'create_and_dispatch', description } })
    const { issueId } = await createIssueFromRequest(id, { sourceEventId: eventId, title: description })
    await markEventAccepted({ ownerId: id, workspaceId, botId, surface: 'web' }, eventId)
    const tools = coordinatorTools(id, botId, undefined, { taskEventId: eventId, computerEnabled: true })
    const call = toolCall()
    const mismatch = { error: 'runInvalid', reason: 'taskDestinationMismatch' }
    assert.partialDeepStrictEqual(await tools.dispatch_bot_computer!.execute!({ issueId }, call), mismatch)
    const denied = await postComputer({ id, botId }, { issueId, harness: 'codex' })
    assert.equal(denied.status, 409)
    assert.deepEqual(await denied.json(), { error: 'taskDestinationMismatch' })
    assert.partialDeepStrictEqual(await tools.dispatch_run!.execute!({ issueId, repo: 'octo/repo' }, call), { error: 'agentProfilePinConflict' })
    assert.equal(await desktops(botId), 0)
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [issueId]), 0)
    const other = await seedBoundBot(pool, workspaceId, id)
    const foreign = await person('another-owner')
    for (const actor of [{ id, botId: other, issueId }, foreign])
      assert.partialDeepStrictEqual(await steps.dispatchComputerThread(actor.id,
        { botId: actor.botId, issueId: actor.issueId, sourceEventId: eventId }, call.toolCallId), mismatch)
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType",enabled,"lastSeenAt",harnesses,"sessionOpenedAt")
      VALUES ($1,$2,'Laptop','local','laptop',true,now(),$3,now())`, [deviceId, id, JSON.stringify([
      { harness: 'codex', installed: true, subscriptionBroker: true, modelSlots: [{ slot: 'gpt-5', model: 'gpt-5', name: 'gpt-5' }] },
    ])])
    await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex','Laptop Codex')`, [agentId, id, deviceId])
    await seedWorkerAssignments(pool, { ownerId: id, workspaceId },
      { place: 'device', deviceId, agentId, harness: 'codex', model: 'gpt-5', source: { kind: 'subscription', connectionId: connection } })
    const result = await tools.dispatch_run!.execute!({ issueId, repo: 'octo/repo' }, call)
    const { rows: [run] } = await pool.query(`SELECT id,"deviceId","agentId","agentDefinition"->>'model' AS model FROM agent_runs WHERE "issueId"=$1`, [issueId])
    assert.ok(run, JSON.stringify(result))
    assert.partialDeepStrictEqual(run, { deviceId, agentId, model: 'gpt-5' })
    assert.partialDeepStrictEqual(await tools.dispatch_bot_computer!.execute!({ issueId }, call), mismatch)
    const follow = (botId: string) => steps.dispatchComputerThread(id, { botId, issueId, note: 'Continue this task.' }, randomUUID())
    const wrongThread = { error: 'threadProfileMismatch', issueId }
    assert.deepEqual(await follow(other), wrongThread)
    await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now() WHERE id=$1`, [run.id])
    assert.deepEqual(await follow(botId), wrongThread)
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [issueId]), 1)
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_desktops WHERE "ownerId"=ANY($1)', [[id, foreign.id]]), 0)
  })

  const { bindAgentToConnection } = await import('../lib/model-dispatch')
  const prepareDesktop = async ({ id, workspaceId, botId, issueId, connection }: Awaited<ReturnType<typeof person>>) => {
    const runtime = await ensureBotCloudRuntime(pool, { userId: id, workspaceId }, botId, { harness: 'codex' })
    assert.ok(runtime)
    const subscriptionBindingId = await bindAgentToConnection(pool, { ownerId: id, workspaceId }, runtime.agentId, 'codex', connection, 'gpt-5')
    return { botId, issueId, harness: 'codex' as const, model: 'gpt-5', subscriptionBindingId }
  }
  const addKey = async (id: string, provider: 'openai' | 'anthropic' = 'openai', model = 'gpt-5') => {
    const keyId = randomUUID()
    await pool.query(`INSERT INTO model_api_keys (id,"ownerId",provider,protocol,ciphertext,iv,"keyVersion",last4,models,"responsesApi")
      VALUES ($1,$2,$3,$3,'synthetic-unopened','synthetic-unopened',1,'test',$4,true)`, [keyId, id, provider, JSON.stringify([model])])
    return keyId
  }

  await t.test('desktop access, policy and selected credential are checked before runtime registration', async () => {
    const who = await person('desktop-authority'), other = await person('other-owner')
    const { id, workspaceId, botId } = who
    const unavailable = { error: 'cloudComputerUnavailable' }
    const task = (input: Parameters<typeof steps.dispatchComputerTask>[1], owner = id) => steps.dispatchComputerTask(owner, input, randomUUID())
    assert.deepEqual(await task({ botId, issueId: who.issueId, harness: 'codex', model: 'gpt-5' }), unavailable)
    const input = await prepareDesktop(who)
    await pool.query('DELETE FROM bot_desktops WHERE "botId"=$1', [botId])
    assert.deepEqual(await task(input, other.id), unavailable)
    assert.deepEqual(await task({ ...input, issueId: other.issueId }), { error: 'issueNotFound' })
    assert.deepEqual(await task({ ...input, suggestionId: randomUUID() }), { error: 'suggestionUnavailable' })
    assert.deepEqual(await task({ ...input, subscriptionBindingId: randomUUID() }), unavailable)
    await addKey(id)
    assert.deepEqual(await task({ ...input, subscriptionBindingId: undefined, apiKeyId: randomUUID() }), unavailable)
    await pool.query(`INSERT INTO workspace_computer_policies ("workspaceId",permission,version) VALUES ($1,'deny',1)`, [workspaceId])
    assert.deepEqual(await task(input), unavailable)
    await pool.query('DELETE FROM workspace_computer_policies WHERE "workspaceId"=$1', [workspaceId])
    // An invalid model must not reveal catalogue information before issue or workspace access.
    const proposal = { ...input, model: 'not-offered' }
    assert.deepEqual(await steps.dispatchComputerThread(id, { ...proposal, issueId: other.issueId }, randomUUID()), { error: 'issueNotFound' })
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1`, [workspaceId])
    assert.deepEqual(await steps.dispatchComputerThread(id, proposal, randomUUID()), unavailable)
    assert.deepEqual(await task(input), unavailable)
    assert.equal(await desktops(botId), 0)
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [id]), 0)
  })

  // Wait until dispatch actually blocks in Postgres before changing its authorization.
  const duringLock = async <T,>(sql: string, key: string, dispatch: () => Promise<T>, change: () => Promise<unknown>) => {
    const control = await pool.connect()
    let pending: Promise<T>
    try {
      await control.query('BEGIN')
      await control.query(sql, [key])
      const { rows: [{ pid }] } = await control.query('SELECT pg_backend_pid() AS pid')
      pending = dispatch()
      await t.waitFor(async () => assert.ok((await pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))`, [pid])).rowCount), { timeout: 5000 })
      await change()
    } finally {
      try { await control.query('ROLLBACK') } finally { control.release() }
    }
    return pending
  }
  const registrationLock = 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))'
  for (const phase of ['selection', 'admission']) await t.test(`a Profile edit during ${phase} returns safe guidance and starts no worker`, async () => {
    const { id, workspaceId, botId, issueId, connection } = await person('desktop-profile')
    const scope = { ownerId: id, workspaceId }
    const profile = await profiles.create(scope, role, undefined, undefined,
      { harness: 'codex', model: 'gpt-5', effort: null, place: 'cloud', provider: null, source: { kind: 'subscription', connectionId: connection } })
    const { eventId } = await recordPersonalSubmission(db, id, 'Run on this Worker.', { botId, submissionId: randomUUID(), profileId: profile.id })
    const tools = coordinatorTools(id, botId, undefined, { computerEnabled: true, sourceEventId: eventId })
    const starts = lifecycleStarts
    const result = await duringLock(
      phase === 'selection' ? 'SELECT id FROM byos_connections WHERE id=$1 FOR UPDATE' : registrationLock,
      phase === 'selection' ? connection : `bot-runtime:${botId}`,
      async () => tools.dispatch_bot_computer!.execute!({ issueId }, toolCall()),
      () => profiles.update(scope, profile.id, profile.version, { ...role, instructions: 'Private revision' }))
    assert.deepEqual(result, phase === 'selection'
      ? { error: 'agentProfileVersionConflict', detail: 'No run was dispatched. The selected Factory profile is unavailable or no eligible profile fits this request.' }
      : { error: 'agentProfileUnavailable', detail: 'The profile or its authorized execution source changed before admission. Select an available profile again.' })
    assert.equal(await desktops(botId), phase === 'selection' ? 0 : 1)
    assert.equal(lifecycleStarts, starts)
    assert.equal(await count(`SELECT count(*)::int AS n FROM byos_bindings WHERE "ownerId"=$1 AND "consumerId"<>'catalogue'`, [id]), phase === 'selection' ? 0 : 1)
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [id]), 0)
    assert.equal(await count('SELECT count(*)::int AS n FROM factory_tasks WHERE "userId"=$1', [id]), 0)
  })

  for (const race of ['workspace', 'subscription', 'Agent', 'quota reset']) await t.test(`desktop rechecks ${race} after registration`, async () => {
    const who = await person('desktop-resample')
    const { id, workspaceId, botId, connection } = who
    const input = await prepareDesktop(who)
    await pool.query('DELETE FROM bot_desktops WHERE "botId"=$1', [botId])
    if (race === 'quota reset') {
      await addKey(id)
      await pool.query(`UPDATE byos_connections SET quota=jsonb_set(quota,'{windows,0,used}','1') WHERE id=$1`, [connection])
    }
    const result = await duringLock(registrationLock, `bot-runtime:${botId}`, () => steps.dispatchComputerTask(id, input, randomUUID()), async () => {
      if (race === 'workspace') await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1`, [workspaceId])
      if (race === 'subscription') await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [connection])
      if (race === 'Agent') await pool.query(`WITH replacement AS (
        INSERT INTO agents (id,"userId","deviceId",harness,name)
        SELECT $2,"ownerId","deviceId",'codex','Replacement' FROM cloud_machines WHERE "ownerId"=$1 RETURNING id)
        UPDATE bot_cloud_runtimes SET "agentId"=replacement.id FROM replacement WHERE "botId"=$3 AND harness='codex'`, [id, randomUUID(), botId])
      if (race === 'quota reset') {
        await pool.query(`UPDATE byos_connections SET quota=jsonb_set(quota,'{windows,0,used}','0') WHERE id=$1`, [connection])
        // Registration moves the same Agent to a replacement computer and its own repository.
        await pool.query(`WITH replacement AS (INSERT INTO devices (id,"ownerId",name,kind) VALUES ($1,$2,'Replacement','cloud') RETURNING id)
          UPDATE cloud_machines SET "deviceId"=replacement.id FROM replacement WHERE "ownerId"=$2`, [randomUUID(), id])
      }
    })
    const { rows } = await pool.query('SELECT id,"agentDefinition" FROM agent_runs WHERE "userId"=$1', [id])
    if (race === 'quota reset') {
      assert.equal(rows.length, 1, JSON.stringify(result))
      assert.partialDeepStrictEqual(result, { runId: rows[0].id, status: 'queued' })
      assert.equal(rows[0].agentDefinition.subscription.bindingId, input.subscriptionBindingId)
      assert.equal(rows[0].agentDefinition.apiKey, undefined, 'preparation cannot freeze its temporary quota fallback')
    } else {
      assert.deepEqual(result, { error: 'cloudComputerUnavailable' })
      assert.deepEqual(rows, [])
    }
  })

  for (const harness of ['codex', 'claude_code'] as const) for (const source of ['subscription', 'api_key'])
    await t.test(`desktop registration keeps the selected ${harness} ${source} when preferences change`, async t => {
      const { templateModelsFixture } = await import('./support/template-models')
      if (source === 'api_key') gatewayCatalog(t)
      const model = harness === 'codex' ? 'gpt-5' : 'claude-haiku-5-5'
      const templates = templateModelsFixture([model, 'another-model'])
      t.after(() => templates.restore())
      const { id, workspaceId, botId, issueId, connection } = await person('desktop-credential')
      const scope = { ownerId: id, workspaceId }
      if (harness === 'claude_code') {
        await pool.query(`UPDATE byos_connections SET provider='claude',"modelCatalog"=$2,
          quota=jsonb_set(quota,'{vendor}','"claude_code"') WHERE id=$1`, [connection, { revision: '1', models: [model] }])
        await pool.query(`UPDATE byos_bindings SET route='claude_cpa',"modelId"=$2 WHERE "connectionId"=$1`, [connection, model])
      }
      const provider = harness === 'codex' ? 'openai' : 'anthropic'
      const keyId = source === 'api_key' ? await addKey(id, provider, model) : undefined
      if (keyId) await order.changeOrder(pool, scope, { kind: 'add', at: 0, entries: [{ harness, model, source: { kind: 'api_key', keyId } }] })
      await seedWorkerAssignments(pool, scope, { place: 'cloud', harness, model, source: keyId
        ? { kind: 'api_key', keyId } : { kind: 'subscription', connectionId: connection } })
      const result = await duringLock(registrationLock, `bot-runtime:${botId}`, () =>
        steps.dispatchComputerThread(id, { issueId, botId }, randomUUID()), async () => {
        const replacement = await addKey(id, provider, 'another-model')
        await order.changeOrder(pool, scope, { kind: 'add', at: 0, entries: [{ harness, model: 'another-model', source: { kind: 'api_key', keyId: replacement } }] })
      })
      const { rows } = await pool.query(`SELECT r.id,r."agentDefinition",b.id AS binding FROM agent_runs r
        LEFT JOIN byos_bindings b ON b."consumerId"=r."agentId"::text AND b."connectionId"=$2 WHERE r."issueId"=$1`, [issueId, connection])
      assert.equal(rows.length, 1, JSON.stringify(result))
      assert.partialDeepStrictEqual(result, { status: 'queued', runId: rows[0].id })
      const { agentDefinition: frozen, binding } = rows[0]
      assert.deepEqual([frozen.harness, frozen.model, frozen.apiKey?.keyId], [harness, model, keyId])
      assert.equal(frozen.subscription?.bindingId, binding ?? undefined)
      assert.equal(Boolean(binding), source === 'subscription')
    })

  await t.test('desktop placement and the original dispatch event survive an idempotent replay', async () => {
    const who = await person('desktop-recovery')
    const input = await prepareDesktop(who)
    await pool.query('DELETE FROM bot_desktops WHERE "botId"=$1', [who.botId])
    const key = randomUUID()
    const request = () => steps.dispatchComputerTask(who.id, input, key)
    const first = await request()
    assert.ok('runId' in first, JSON.stringify(first))
    assert.partialDeepStrictEqual(await request(), { runId: first.runId })
    assert.equal(await desktops(who.botId), 1)
    const { rows } = await pool.query(`SELECT r.id,
      e.payload->>'source' AS source,e."dedupeKey" FROM agent_runs r JOIN factory_attempts a ON a."runId"=r.id
      JOIN factory_tasks t ON t.id=a."taskId" JOIN coordinator_events e ON e.id=t."sourceEventId" WHERE r."issueId"=$1`, [who.issueId])
    const source = factoryEventId('dispatch-source', `${who.id}:coordinator:${key}`)
    assert.deepEqual(rows, [{ id: first.runId, source: 'host_dispatch', dedupeKey: `factory-dispatch:${source}` }])
  })

  for (const failure of ['create', 'lifecycle', 'competing lease']) await t.test(`desktop startup failure at ${failure} respects current worker ownership`, async () => {
    const who = await person('desktop-startup')
    const input = await prepareDesktop(who)
    const starts = start.mock.callCount(), workers = threadMachines.publications
    if (failure === 'lifecycle') start.mock.mockImplementationOnce(async () => { throw new Error('Workflow launch failed') })
    else threadMachines.beforeNextCreate(async () => {
      if (failure === 'competing lease') await pool.query(`UPDATE agent_runs SET "leaseExpiresAt"=clock_timestamp()+interval '1 minute'
        WHERE "issueId"=$1 AND status='queued'`, [who.issueId])
      throw new Error('Sandbox creation failed')
    })
    const result = await steps.dispatchComputerTask(who.id, input, randomUUID())
    const { rows } = await pool.query(`SELECT id,status,"stopReason","stopRequestedAt","agentDefinition"->>'model' AS model,
      "agentDefinition"#>>'{subscription,bindingId}' AS binding FROM agent_runs WHERE "issueId"=$1`, [who.issueId])
    assert.equal(rows.length, 1, JSON.stringify(result))
    const [run] = rows
    assert.deepEqual([run.model, run.binding, run.stopRequestedAt], ['gpt-5', input.subscriptionBindingId, null])
    const lost = failure === 'competing lease'
    assert.deepEqual(result, lost ? { runId: run.id, replayed: true } : { error: 'cloudComputerUnavailable', failedRunId: run.id })
    assert.deepEqual([run.status, run.stopReason], lost ? ['queued', null] : ['failed', 'device_lost'])
    assert.deepEqual([threadMachines.publications - workers, start.mock.callCount() - starts], failure === 'lifecycle' ? [1, 1] : [0, 0])
  })

  const startingSuggestion = async (t: test.TestContext, id: string, workspaceId: string) => {
    const key = randomUUID(), suggestionId = randomUUID()
    t.after(() => pool.query('DELETE FROM suggestions WHERE id=$1', [suggestionId]))
    await pool.query(`INSERT INTO suggestions (id,"userId",source,"externalId",action,title,shown,"decidedBy","occurredAt")
      VALUES ($1,$2,'github',$3,'read','Document review',false,'rule',now())`, [suggestionId, id, key])
    await pool.query(`INSERT INTO suggestion_executions ("suggestionId","ownerId","workspaceId",instruction)
      VALUES ($1,$2,$3,'Check the document.')`, [suggestionId, id, workspaceId])
    return suggestionId
  }

  await t.test('a suggestion keeps its committed desktop even when the tool call ID changes', async t => {
    const { id, workspaceId, botId, issueId } = await person('queued-before-start')
    const { eventId: sourceEventId } = await recordPersonalSubmission(db, id, 'Check the document.', { botId, submissionId: randomUUID() })
    const suggestionId = await startingSuggestion(t, id, workspaceId)
    const retry = (note?: string, event = sourceEventId) => steps.dispatchComputerThread(id, {
      issueId, botId, sourceEventId: event, suggestionId, note,
    }, randomUUID())
    const result = await retry()
    assert.ok('runId' in result && 'threadId' in result, JSON.stringify(result))
    const starts = lifecycleStarts
    assert.partialDeepStrictEqual(await retry(), { thread: 'existing', runId: result.runId, threadId: result.threadId })
    const different = await recordPersonalSubmission(db, id, 'Review a different document.', { botId, submissionId: randomUUID() })
    assert.partialDeepStrictEqual(await retry('A different request'), { error: 'factoryReplayMismatch' })
    assert.partialDeepStrictEqual(await retry(undefined, different.eventId), { error: 'factoryReplayMismatch' })
    assert.equal(lifecycleStarts, starts)
  })

  await t.test('a repeated desktop dispatch keeps the active machine and leaves the owner message channel untouched', async () => {
    const { id, botId, issueId } = await person('active-desktop')
    const input = { issueId, botId, harness: 'codex' as const }
    const first = await steps.dispatchComputerThread(id, input, randomUUID())
    assert.ok('runId' in first && 'threadId' in first, JSON.stringify(first))
    const starts = lifecycleStarts, machines = threadMachines.publications
    const result = await steps.dispatchComputerThread(id, { ...input, note: 'Start over', brief: 'Another task' }, randomUUID())
    assert.partialDeepStrictEqual(result, { thread: 'working', status: 'alreadyWorking', threadId: first.threadId, runId: first.runId })
    assert.deepEqual([lifecycleStarts, threadMachines.publications], [starts, machines])
    const { rows } = await pool.query(`SELECT id,"stopRequestedAt",brief,
      (SELECT count(*)::int FROM run_messages WHERE "runId"=r.id) AS messages
      FROM agent_runs r WHERE "issueId"=$1`, [issueId])
    assert.deepEqual(rows, [{ id: first.runId, stopRequestedAt: null, brief: null, messages: 0 }])
  })

  await t.test('ordinary tasks use existing metadata without waking a sleeping or disconnected parent', async () => {
    const a = await person('sleeping-runtime')
    await dispatch(a.id, a.issueId, a.botId)
    const parent = (await pool.query('SELECT "deviceId" FROM cloud_machines WHERE "ownerId"=$1 AND "workspaceId"=$2', [a.id, a.workspaceId])).rows[0]
    const parentState = async () => (await pool.query(`SELECT row_to_json(m) AS machine,row_to_json(d) AS device FROM cloud_machines m JOIN devices d ON d.id=m."deviceId" WHERE m."ownerId"=$1 AND m."workspaceId"=$2`, [a.id, a.workspaceId])).rows[0]
    for (const [index, state] of ['sleeping', 'running'].entries()) {
      await pool.query('UPDATE cloud_machines SET state=$2 WHERE "ownerId"=$1', [a.id, state])
      await pool.query(`UPDATE devices SET "lastSeenAt"=now()-interval '2 minutes',"sessionClosedAt"=clock_timestamp() WHERE id=$1`, [parent.deviceId])
      const before = await parentState()
      const result = await dispatch(a.id, await anotherTask(a.id, 80 + index), a.botId) as unknown as { status: string }
      assert.equal(result.status, 'queued')
      assert.deepEqual(await parentState(), before, 'ordinary dispatch leaves the parent machine and device unchanged')
    }
    await pool.query(`UPDATE cloud_machines SET state='sleeping' WHERE "ownerId"=$1`, [a.id])
    await pool.query('UPDATE devices SET enabled=false WHERE id=$1', [parent.deviceId])
    const disabled = await parentState(), workers = threadMachines.publications, starts = lifecycleStarts
    const issueId = await anotherTask(a.id, 82)
    assert.partialDeepStrictEqual(await dispatch(a.id, issueId, a.botId), { error: 'machineUnavailable', reason: 'cloudTemporarilyUnavailable' })
    assert.deepEqual(await parentState(), disabled)
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [issueId]), 0)
    assert.deepEqual([threadMachines.publications, lifecycleStarts], [workers, starts])
  })

  await t.test('concurrent dispatches of one task create only one thread', async () => {
    const a = await person('concurrent-runtime')
    const results = await Promise.all([dispatch(a.id, a.issueId, a.botId), dispatch(a.id, a.issueId, a.botId)]) as unknown as { runId: string; thread: string }[]
    assert.deepEqual(results.map(result => result.thread).sort(), ['new', 'working'])
    assert.equal(results[0].runId, results[1].runId)
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [a.issueId]), 1)
  })

  await t.test('a cloud run gets its task branch like a local run, with no grant; a read-only run gets none', async () => {
    // octo/repo is shared by the fixtures. A different issue already owns task 7’s publication branch.
    const g = await person('cloud-grant', true, 8713)
    // No push grant is recorded or read (decision 2026-11-02-1600).
    await pool.query('DELETE FROM github_repository_installations WHERE "userId"=$1', [g.id])
    const queued = await dispatch(g.id, g.issueId, g.botId) as unknown as { runId: string; status: string }
    assert.equal(queued.status, 'queued', JSON.stringify(queued))
    const admitted = (await pool.query(`SELECT r."agentDefinition",p.branch FROM agent_runs r JOIN devices d ON d.id=r."deviceId" AND d.kind='cloud'
      LEFT JOIN run_publications p ON p."runId"=r.id WHERE r.id=$1`, [queued.runId])).rows[0]
    assert.equal(admitted.agentDefinition.repositoryAdmission.authority, 'owner_credential')
    assert.equal(admitted.agentDefinition.repositoryAdmission.targetBranch, admitted.branch)

    const readOnly = await steps.dispatchRun(g.id, { issueId: await anotherTask(g.id, 9), repo: 'octo/repo', readOnly: true, requestKey: `dispatch:${randomUUID()}` }, undefined, g.botId) as unknown as { runId: string; status: string }
    assert.equal(readOnly.status, 'queued')
    const definition = (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [readOnly.runId])).rows[0].agentDefinition
    assert.equal(definition.readOnly, true)
    assert.equal(definition.repositoryAdmission, undefined)
    assert.equal(await count('SELECT count(*)::int AS n FROM pending_actions WHERE "userId"=$1', [g.id]), 0, 'no approval card')
  })

  await t.test('read-only sticks when a cloud thread continues: a read-only ask on a writable thread, and a read-only thread asked again', async t => {
    const r = await person('cloud-readonly-thread')
    const definitionOf = async (runId: string) => (await pool.query(`SELECT r."agentDefinition",r.thread_id,d.kind,(SELECT count(*)::int FROM run_publications p WHERE p."runId"=r.id) AS publications
      FROM agent_runs r JOIN devices d ON d.id=r."deviceId" WHERE r.id=$1`, [runId])).rows[0]
    type Continued = { runId: string; thread: string; threadId: string }
    // Its own task numbers: another person's task 7 on octo/repo already holds that publication branch.
    const work = await anotherTask(r.id, 31)
    const writable = await dispatch(r.id, work, r.botId) as unknown as Continued
    assert.equal((await definitionOf(writable.runId)).agentDefinition.repositoryAdmission?.authority, 'owner_credential', 'the thread starts writable')
    await pool.query('UPDATE agent_runs SET status=\'failed\',"finishedAt"=now() WHERE id=$1', [writable.runId])
    await recordNativeExit(writable.runId)
    const look = await steps.dispatchRun(r.id, { issueId: work, repo: 'octo/repo', readOnly: true, requestKey: `dispatch:${randomUUID()}` }, undefined, r.botId) as unknown as Continued
    assert.deepEqual([look.thread, look.threadId], ['continued', (await definitionOf(writable.runId)).thread_id])
    const looked = await definitionOf(look.runId)
    assert.deepEqual([looked.kind, looked.agentDefinition.readOnly, looked.agentDefinition.repositoryAdmission, looked.publications], ['cloud', true, undefined, 0])
    await pool.query('UPDATE agent_runs SET status=\'failed\',"finishedAt"=now() WHERE id=$1', [look.runId])
    await recordNativeExit(look.runId)
    const again = await dispatch(r.id, work, r.botId) as unknown as Continued
    assert.deepEqual([again.thread, again.threadId], ['continued', (await definitionOf(writable.runId)).thread_id])
    const kept = await definitionOf(again.runId)
    assert.deepEqual([kept.kind, kept.agentDefinition.readOnly, kept.agentDefinition.repositoryAdmission, kept.publications], ['cloud', true, undefined, 0], 'a read-only thread stays read-only')

    // dispatch_bot_computer: a read-only first run, and its continuation, stay read-only.
    const task = await anotherTask(r.id, 32)
    const first = await steps.dispatchComputerThread(r.id, { botId: r.botId, issueId: task, readOnly: true }, `call-${randomUUID()}`, undefined, undefined, r.botId) as unknown as Continued
    assert.equal(first.thread, 'new', JSON.stringify(first))
    const { agentDefinition: original, thread_id: threadId } = await definitionOf(first.runId)
    assert.equal(first.threadId, threadId)
    assert.ok(original.subscription.bindingId)
    assert.deepEqual([original.readOnly, original.repositoryAdmission], [true, undefined])
    const placement = await machinePlacement(first.runId)
    assert.ok(placement.sandboxId)
    await pool.query('DELETE FROM bot_desktops WHERE "botId"=$1', [r.botId])
    await pool.query(`UPDATE agent_runs SET status='running',"startedAt"=now() WHERE id=$1`, [again.runId])
    const tools = coordinatorTools(r.id, r.botId, undefined, { computerEnabled: true })
    const working = await tools.dispatch_bot_computer!.execute!({ issueId: work, note: 'Additional context.' }, toolCall())
    assert.partialDeepStrictEqual(working, { thread: 'working', threadId: again.threadId, runId: again.runId, status: 'alreadyWorking' })
    assert.deepEqual((await pool.query('SELECT text FROM run_messages WHERE "runId"=$1', [again.runId])).rows, [])
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [work]), 3)
    assert.equal(await desktops(r.botId), 0)

    await t.test('a live desktop accepts follow-ups only on its own allocated workspace', async () => {
      assert.equal(placement.remoteUrl, null)
      const { rows: [desktop] } = await pool.query(`UPDATE agent_runs SET status='running',"startedAt"=now() WHERE id=$1 RETURNING "deviceRepoId"`, [first.runId])
      const starts = lifecycleStarts
      const followUp = await tools.dispatch_bot_computer!.execute!({ issueId: task, note: 'Include a summary.' }, toolCall())
      assert.partialDeepStrictEqual(followUp, { thread: 'working', threadId, runId: first.runId, status: 'alreadyWorking' })
      assert.deepEqual((await pool.query('SELECT text FROM run_messages WHERE "runId"=$1', [first.runId])).rows, [])
      assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [task]), 1)
      assert.equal(lifecycleStarts, starts)
      assert.equal(await desktops(r.botId), 0)

      const { sendOwnedRunMessageInTransaction } = await import('../lib/run-control')
      const { drizzle } = await import('drizzle-orm/node-postgres')
      const otherBot = await seedBoundBot(pool, r.workspaceId, r.id)
      const client = await appPool.connect()
      try {
        await client.query('BEGIN')
        const tx = drizzle(client)
        const message = { runId: first.runId, text: 'One more detail.', messageId: randomUUID() }
        const removed = await client.query(`UPDATE device_repos SET "remoteUrl"=NULL
          WHERE id=(SELECT "deviceRepoId" FROM agent_runs WHERE id=$1) AND "remoteUrl" IS NOT NULL`, [again.runId])
        assert.equal(removed.rowCount, 1)
        await assert.rejects(sendOwnedRunMessageInTransaction(tx, r.id, { ...message, runId: again.runId }), { code: 'runInvalid' })
        assert.equal((await client.query('SELECT id FROM run_messages WHERE "runId"=$1', [again.runId])).rowCount, 0)
        for (const [change, values] of [
          ['UPDATE computer_run_bindings SET "botId"=$2 WHERE "runId"=$1', [first.runId, otherBot]],
          ['UPDATE thread_machines SET "issueId"=$2 WHERE "runId"=$1', [first.runId, work]],
          ['UPDATE thread_machines SET "sandboxId"=NULL WHERE "runId"=$1', [first.runId]],
          [`UPDATE thread_machines SET state='paused' WHERE "runId"=$1`, [first.runId]],
          ['UPDATE devices SET enabled=false WHERE id=$1', [placement.deviceId]],
          ['UPDATE threads SET issue_id=$2 WHERE id=$1', [threadId, work]],
          [`UPDATE device_repos SET "repoPath"='/unrelated' WHERE id=$1`, [desktop.deviceRepoId]],
          [`UPDATE device_repos SET "localPath"='/local' WHERE id=$1`, [desktop.deviceRepoId]],
          [`UPDATE agent_runs SET "agentDefinition"="agentDefinition"#-'{projectExecution,repositoryKey}' WHERE id=$1`, [first.runId]],
          [`UPDATE agent_runs SET "agentDefinition"=jsonb_set("agentDefinition",'{projectExecution,workspaceId}',to_jsonb($2::text)) WHERE id=$1`, [first.runId, randomUUID()]],
          [`UPDATE agent_runs SET "agentDefinition"="agentDefinition"||'{"repositoryAdmission":{}}' WHERE id=$1`, [first.runId]],
          [`INSERT INTO workspace_computer_policies ("workspaceId",permission,version) VALUES ($1,'deny',1)`, [r.workspaceId]],
        ] as const) {
          await client.query('SAVEPOINT allocation')
          assert.equal((await client.query(change, [...values])).rowCount, 1)
          await assert.rejects(sendOwnedRunMessageInTransaction(tx, r.id, message), { code: 'runInvalid' }, change)
          assert.equal((await client.query('SELECT id FROM run_messages WHERE "runId"=$1', [first.runId])).rowCount, 0)
          await client.query('ROLLBACK TO SAVEPOINT allocation')
        }
        // A runtime Bot can own the machine for a Run without its own Bot.
        await client.query('UPDATE agent_runs SET "botId"=NULL WHERE id=$1', [first.runId])
        await client.query(`UPDATE thread_machines SET state='starting' WHERE "runId"=$1`, [first.runId])
        await client.query(`UPDATE device_repos SET "baseBranch"='main' WHERE id=$1`, [desktop.deviceRepoId])
        assert.equal(await sendOwnedRunMessageInTransaction(tx, r.id, message, 'peer'), placement.deviceId)
        assert.equal(await sendOwnedRunMessageInTransaction(tx, r.id, message, 'peer'), null)
        assert.deepEqual((await client.query('SELECT origin FROM run_messages WHERE id=$1', [message.messageId])).rows, [{ origin: 'peer' }])
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    })
    await pool.query('UPDATE agent_runs SET status=\'failed\',"finishedAt"=now() WHERE id=$1', [first.runId])
    await recordNativeExit(first.runId)
    const lastBot = await seedBoundBot(pool, r.workspaceId, r.id)
    await pool.query('INSERT INTO bot_desktops ("botId","workspaceId","ownerId",display) VALUES ($1,$2,$3,999)', [lastBot, r.workspaceId, r.id])
    const starts = lifecycleStarts, workers = threadMachines.publications
    const key = randomUUID()
    const send = () => steps.dispatchComputerThread(r.id, { botId: r.botId, issueId: task, note: 'Look further.' }, key)
    assert.deepEqual(await send(), { error: 'cloudComputerUnavailable' })
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [task]), 1)
    assert.equal(await desktops(r.botId), 0)
    assert.deepEqual([threadMachines.publications, lifecycleStarts], [workers, starts])
    await pool.query('DELETE FROM bot_desktops WHERE "botId"=$1', [lastBot])
    const next = await send()
    assert.ok('runId' in next, JSON.stringify(next))
    assert.equal(await desktops(r.botId), 1)
    assert.partialDeepStrictEqual(next, { thread: 'continued', threadId, continuesRunId: first.runId })
    const { agentDefinition: frozen, thread_id: continuedId } = await definitionOf(next.runId)
    assert.equal(continuedId, threadId)
    assert.deepEqual([frozen.readOnly, frozen.repositoryAdmission, frozen.model, frozen.subscription, frozen.apiKey], [true, undefined, original.model, original.subscription, undefined])
    assert.deepEqual(await machinePlacement(next.runId), placement)
    assert.equal(await count(`SELECT count(*)::int AS n FROM factory_events WHERE request->>'key'=$1 AND result->>'runId'=$2`,
      [`coordinator:thread:${first.runId}:${key}`, next.runId]), 1)
  })

  await t.test('a cloud thread that stopped to ask continues on its own model and subscription; with none it says so and queues nothing', async () => {
    // Production (Acme): the first run ran on its subscription's model, the continuations were frozen with model null
    // and the hosted runner refused each one (subscription_hosted_runtime_unavailable).
    const m = await person('cloud-thread-model')
    type Result = { runId?: string; thread?: string; threadId?: string; error?: string; threadRunId?: string }
    const frozen = async (runId: string) => (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0].agentDefinition
    const work = await anotherTask(m.id, 41)
    const first = await dispatch(m.id, work, m.botId) as unknown as Result
    const firstDefinition = await frozen(first.runId!)
    const originalThread = (await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [first.runId])).rows[0].thread_id
    assert.ok(originalThread)
    assert.equal(firstDefinition.model, 'gpt-5')
    // The thread stops to ask the person; the Coordinator continues it.
    await pool.query('UPDATE agent_runs SET status=\'stopped\',"finishedAt"=now() WHERE id=$1', [first.runId])
    await recordNativeExit(first.runId!)
    const next = await steps.dispatchRun(m.id, { issueId: work, note: 'The person answered: use the mobile layout.', requestKey: `dispatch:${randomUUID()}` }, undefined, m.botId) as unknown as Result
    assert.deepEqual([next.thread, next.threadId], ['continued', originalThread], JSON.stringify(next))
    const nextDefinition = await frozen(next.runId!)
    assert.equal(nextDefinition.model, 'gpt-5', 'the continuation keeps the thread\'s model')
    assert.equal(nextDefinition.cliModelSelection, 'explicit')
    assert.equal(nextDefinition.subscription.bindingId, firstDefinition.subscription.bindingId, 'and its subscription')
    assert.equal(nextDefinition.subscription.modelId, nextDefinition.model, 'the hosted runner starts it: its model is the subscription context\'s')


  })
  for (const entryPoint of ['coordinator', 'desktop'] as const) await t.test(`a default thread may explicitly select another authorized model through ${entryPoint} without claiming the old native Profile origin`, async () => {
    const who = await person(`default-explicit-model-${entryPoint}`, true, entryPoint === 'coordinator' ? 801 : 802)
    const { templateModelsFixture } = await import('./support/template-models')
    const models = templateModelsFixture(['gpt-5', 'gpt-5-next'])
    try {
      await pool.query('UPDATE byos_connections SET "modelCatalog"=$2::jsonb WHERE id=$1', [who.connection, JSON.stringify({ revision: '1', models: ['gpt-5', 'gpt-5-next'], effortSupport: { 'gpt-5': ['high'] } })])
      await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5-next')`, [randomUUID(), who.id, who.workspaceId, who.connection])
      await order.changeOrder(pool, { ownerId: who.id, workspaceId: who.workspaceId }, { kind: 'add', entries: [{ harness: 'codex', model: 'gpt-5-next', source: { kind: 'subscription', connectionId: who.connection } }] })
      await seedWorkerAssignments(pool, { ownerId: who.id, workspaceId: who.workspaceId },
        { place: 'cloud', harness: 'codex', model: 'gpt-5', effort: 'high', source: { kind: 'subscription', connectionId: who.connection } })
      const { eventId } = await recordPersonalSubmission(db, who.id, 'Work on this task.', { botId: who.botId, submissionId: randomUUID(),
        threadRunSettings: { model: { id: 'gpt-5', effort: 'high' } } })
      const first = await steps.dispatchRun(who.id, { issueId: who.issueId, repo: 'octo/repo', sourceEventId: eventId }, undefined, who.botId)
      assert.ok('runId' in first, JSON.stringify(first))
      const original = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [first.runId])).rows[0]
      const originalMachine = await machinePlacement(first.runId)
      assert.equal(originalMachine.remoteUrl, 'https://github.com/octo/repo.git')
      assert.equal(original.agentDefinition.agentProfile.source, 'default')
      assert.equal(original.agentDefinition.model, 'gpt-5')
      const { mode, entry, effort } = original.agentDefinition.modelDispatch
      assert.deepEqual([mode, entry.model, entry.source, effort], ['picked', 'gpt-5', { kind: 'subscription', connectionId: who.connection }, 'high'])
      assert.equal(original.agentDefinition.subscription.modelId, 'gpt-5')
      await pool.query(`UPDATE agent_runs SET status='succeeded',"startedAt"=now(),"finishedAt"=now(),"sessionId"='native-default-original' WHERE id=$1`, [first.runId])
      await recordNativeExit(first.runId)
      const { eventId: sourceEventId } = await recordPersonalSubmission(db, who.id, 'Continue with the explicitly chosen model.', {
        botId: who.botId, submissionId: randomUUID(), threadRunSettings: { model: { id: 'gpt-5-next' } },
      })
      const next = await (entryPoint === 'coordinator'
        ? steps.dispatchRun(who.id, { issueId: who.issueId, sourceEventId, note: 'Continue with the explicitly chosen model.', requestKey: `default-model:${randomUUID()}` }, undefined, who.botId)
        : steps.dispatchComputerThread(who.id, { botId: who.botId, issueId: who.issueId, sourceEventId, note: 'Continue with the explicitly chosen model.' }, `default-model:${randomUUID()}`, undefined, undefined, who.botId)) as unknown as { runId?: string; thread?: string; error?: string }
      assert.ok(next.runId, JSON.stringify(next)); assert.equal(next.thread, 'continued')
      assert.deepEqual(await machinePlacement(next.runId), originalMachine, 'changing the selected model keeps this task\'s repository and VM')
      const run = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [next.runId])).rows[0]
      assert.equal(run.agentDefinition.model, 'gpt-5-next')
      assert.equal(run.agentDefinition.agentProfile.source, 'default')
      assert.equal(run.agentDefinition.agentProfile.targetEntry.model, 'gpt-5-next')
      assert.deepEqual(run.agentDefinition.agentProfile.targetEntry, run.agentDefinition.modelDispatch.entry)
      assert.equal(run.agentDefinition.profileOriginRunId, undefined, 'a new model does not obtain the old native session exemption')
      assert.equal(run.sessionId, null)
      await checkProfileUnderRunLock(pool, run.id)
    } finally { models.restore() }
  })

  for (const entryPoint of ['coordinator', 'desktop'] as const) await t.test(`a repeated model choice through ${entryPoint} retains the admitted Worker and session`, async () => {
    const who = await person(`same-model-${entryPoint}`, true, entryPoint === 'coordinator' ? 901 : 902)
    const first = await dispatch(who.id, who.issueId, who.botId) as { runId: string }
    const original = (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [first.runId])).rows[0].agentDefinition
    assert.equal(original.agentProfile.source, 'default')
    assert.equal(original.model, 'gpt-5')
    await pool.query(`UPDATE agent_runs SET status='succeeded',"startedAt"=now(),"finishedAt"=now(),"sessionId"='native-original' WHERE id=$1`, [first.runId])
    await recordNativeExit(first.runId)
    const { eventId: sourceEventId } = await recordPersonalSubmission(db, who.id, 'Continue on the same model.', {
      botId: who.botId, submissionId: randomUUID(), threadRunSettings: { model: { id: original.model } },
    })
    const next = await (entryPoint === 'coordinator'
      ? steps.dispatchRun(who.id, { issueId: who.issueId, sourceEventId, note: 'Continue on the same model.', requestKey: randomUUID() }, undefined, who.botId)
      : steps.dispatchComputerThread(who.id, { botId: who.botId, issueId: who.issueId, sourceEventId, note: 'Continue on the same model.' }, randomUUID(), undefined, undefined, who.botId)) as unknown as { runId?: string; thread?: string }
    assert.ok(next.runId, JSON.stringify(next))
    assert.equal(next.thread, 'continued')
    const run = (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [next.runId])).rows[0].agentDefinition
    assert.deepEqual(run.agentProfile, original.agentProfile)
    assert.equal(run.subscription.bindingId, original.subscription.bindingId)
    assert.equal(run.profileOriginRunId, first.runId)
    assert.equal((await import('../lib/factory/profile-native-session')).profileNativeSessionMatches(original, run), true)
    await checkProfileUnderRunLock(pool, next.runId)
  })

  const addServer = async (id: string) => {
    const server = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType",enabled,"lastSeenAt",harnesses,"sessionOpenedAt")
      VALUES ($1,$2,'Server','local','server',true,now(),$3,now())`, [server, id, JSON.stringify([
      { harness: 'codex', installed: true, subscriptionBroker: true, modelSlots: [{ slot: 'gpt-5', model: 'gpt-5', name: 'gpt-5' }] },
    ])])
    await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex',$4)`,
      [randomUUID(), id, server, `codex-${server.slice(0, 8)}`])
    return server
  }

  await t.test('without an E2B key the assigned cloud Worker cannot silently run on a local server', async () => {
    const n = await person('no-key', false)
    const result = await dispatch(n.id, n.issueId, n.botId) as unknown as { error: string; reason: string; card: { title: string; options: { action: string }[] } }
    assert.equal(result.error, 'machineUnavailable')
    assert.deepEqual([result.reason, result.card.title, result.card.options.map(option => option.action)], ['cloudNotConfigured', '没有能跑这个任务的模型', ['e2bKey', 'modelSettings']])
    assert.equal(await desktops(n.botId), 0)
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [n.botId]), 0)
    const server = await addServer(n.id)
    const refused = await dispatch(n.id, n.issueId, n.botId) as unknown as { error: string; reason: string }
    assert.deepEqual([refused.error, refused.reason], ['machineUnavailable', 'cloudNotConfigured'])
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1',[n.id]),0)
    const { rows: [agent] } = await pool.query('SELECT id FROM agents WHERE "userId"=$1 AND "deviceId"=$2', [n.id, server])
    await seedWorkerAssignments(pool, { ownerId: n.id, workspaceId: n.workspaceId },
      { place: 'device', deviceId: server, agentId: agent.id, harness: 'codex', model: 'gpt-5',
        source: { kind: 'subscription', connectionId: n.connection } })
    const queued = await dispatch(n.id, n.issueId, n.botId) as unknown as { runId: string; status: string }
    assert.equal(queued.status, 'queued')
    assert.equal((await pool.query('SELECT "deviceId" FROM agent_runs WHERE id=$1', [queued.runId])).rows[0].deviceId, server)
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [n.botId]), 0)
  })

  await t.test('Cloudflare without metering reports platform unavailability and never blames the balance', async t => {
    const fixture = await person('cloudflare-without-e2b', false)
    const keys = ['NODE_ENV', 'MIKKA_FLAG_OVERRIDES', 'MIKKA_TASK_MACHINE_BRIDGE_TOKEN'] as const
    const previous = keys.map(key => process.env[key])
    t.after(() => keys.forEach((key, index) => {
      const value = previous[index]
      if (value === undefined) delete process.env[key]
      else Object.assign(process.env, { [key]: value })
    }))
    Object.assign(process.env, { NODE_ENV: 'test', MIKKA_TASK_MACHINE_BRIDGE_TOKEN: 'synthetic-coordinator-fixture',
      MIKKA_FLAG_OVERRIDES: JSON.stringify({ 'mikka-task-provider': 'cloudflare' }) })
    const result = await dispatch(fixture.id, fixture.issueId, fixture.botId) as { error?: string; failedRunId?: string }
    assert.equal(result.error, 'platform_paused', JSON.stringify(result))
    assert.ok(result.failedRunId)
    const { rows: [run] } = await pool.query(`SELECT status,error,"agentDefinition"->'taskCompute'->>'provider' AS provider
      FROM agent_runs WHERE id=$1 AND "userId"=$2`, [result.failedRunId, fixture.id])
    assert.deepEqual(run, { status: 'failed', error: 'platform_paused', provider: 'cloudflare' })
  })

  await t.test('a cloud billing refusal cannot send a task to a local server', async t => {
    const keys = ['MIKKA_FLAG_OVERRIDES', 'MIKKA_CLOUDFLARE_TASK_WORKSPACES', 'MIKKA_TASK_MACHINE_BRIDGE_TOKEN'] as const
    const previous = keys.map(key => process.env[key])
    t.after(() => keys.forEach((key, index) => {
      const value = previous[index]
      if (value === undefined) delete process.env[key]
      else Object.assign(process.env, { [key]: value })
    }))
    delete process.env.MIKKA_FLAG_OVERRIDES
    process.env.MIKKA_TASK_MACHINE_BRIDGE_TOKEN = 'synthetic-legacy-coordinator-fixture'
    for (const withServer of [false, true]) {
      const fixture = await person('legacy-cloudflare-billing', withServer, withServer ? 33295 : 33294)
      const event = randomUUID()
      await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt")
        VALUES ($1,$2,$3,$4,'user_message',$1::uuid::text,'{"text":"Run this repository task."}',now())`,
      [event, fixture.id, fixture.botId, fixture.issueId])
      let server: string | undefined
      if (withServer) {
        delete process.env.MIKKA_CLOUDFLARE_TASK_WORKSPACES
        const previous = await steps.dispatchRun(fixture.id, { issueId: fixture.issueId,
          repo: 'octo/repo', sourceEventId: event, readOnly: true }, undefined, fixture.botId) as { runId?: string }
        assert.ok(previous.runId, JSON.stringify(previous))
        const previousRunId = previous.runId
        await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [previousRunId])
        await pool.query('DELETE FROM thread_machines WHERE "runId"=$1', [previousRunId])
        server = await addServer(fixture.id)
      }
      process.env.MIKKA_CLOUDFLARE_TASK_WORKSPACES = fixture.workspaceId
      const requestKey = randomUUID()
      const recover = () => steps.dispatchRun(fixture.id, { issueId: fixture.issueId,
        repo: 'octo/repo', sourceEventId: event, requestKey }, undefined, fixture.botId)
      const result = await recover() as { error?: string; failedRunId?: string; runId?: string; fallback?: string }
      const { rows } = await pool.query(`SELECT r.id,r.error,d.kind,r."agentDefinition"->>'readOnly' AS "readOnly",
        r."agentDefinition"#>>'{taskCompute,provider}' AS provider
        FROM agent_runs r JOIN devices d ON d.id=r."deviceId" WHERE r."userId"=$1 AND r."issueId"=$2`, [fixture.id,fixture.issueId])
      assert.ok(rows.every(row => row.kind === 'cloud'), JSON.stringify(result))
      if (server) {
        // A rollout cannot turn the previous E2B request into a sponsored task.
        assert.equal(rows.length, 2, JSON.stringify(result))
        assert.ok(rows.every(row=>row.provider==='e2b' && row.readOnly==='true'))
        assert.ok(result.runId)
        assert.partialDeepStrictEqual(await recover(), { thread: 'existing', runId: result.runId })
      } else {
        assert.equal(rows.length,1)
        assert.equal(result.error, 'platform_paused', JSON.stringify(result))
        assert.equal(result.failedRunId,rows[0].id)
      }
    }
  })

  await t.test('default dispatch reuses the first active Bot and only its runtime, regardless of names', async () => {
    const c = await person('coordinator')
    // The person already has a bot named Coordinator: it keeps its name and stays theirs.
    const theirs = randomUUID()
    await pool.query(`INSERT INTO bots (id,"workspaceId","ownerId",name) VALUES ($1,$2,$3,'Coordinator')`, [theirs, c.workspaceId, c.id])
    const { coordinatorBot } = await import('../lib/coordinator/coordinator-bot')
    // Dispatched from the web in c's workspace: that workspace's Coordinator.
    const coordinator = (await coordinatorBot(c.id, c.workspaceId)).botId
    const dispatchAsCoordinator = (issueId = c.issueId) => steps.dispatchRun(c.id, { issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, coordinator)
    const first = await dispatchAsCoordinator() as unknown as { runId: string; status: string }
    assert.equal(first.status, 'queued', JSON.stringify(first))
    assert.equal(coordinator, c.botId, 'a later Bot named Coordinator cannot change the default')
    const run = (await pool.query(`SELECT r."botId" AS "runBotId",b."botId" FROM agent_runs r JOIN computer_run_bindings b ON b."runId"=r.id WHERE r.id=$1`, [first.runId])).rows[0]
    assert.deepEqual(run, { runBotId: coordinator, botId: coordinator })
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [theirs]), 0, 'the other Bot never lends its runtime')
    const second = await dispatchAsCoordinator(await anotherTask(c.id, 8)) as unknown as { status: string }
    assert.equal(second.status, 'queued')
    assert.equal(await desktops(coordinator), 1)
    assert.equal(await count('SELECT count(*)::int AS n FROM bots WHERE "ownerId"=$1 AND "workspaceId"=$2',[c.id,c.workspaceId]), 2, 'no hidden Bot was created')
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [coordinator]), 2, 'one runtime per harness')
    // An ordinary bot row: it is listed with the workspace's bots.
    const { workspaceBots } = await import('../lib/workspace-admin/bots')
    assert.ok((await workspaceBots(c.workspaceId)).some(bot => bot.id === coordinator))
    const { agentRuns, agents } = await import('../lib/db/schema')
    const { runBotId } = await import('../lib/run-bot-name')
    const { eq } = await import('drizzle-orm')
    const [row] = await db.select({ botId: runBotId }).from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId)).where(eq(agentRuns.id, first.runId))
    assert.equal(row.botId, coordinator, 'the thread belongs to the Coordinator bot row, which the left column opens as the Coordinator chat')
  })

  await t.test('MIKKA_CLOUD_COMPUTER_TASKS=0: no runtime is created and the bot shows the card', async () => {
    const b = await person('kill-switch')
    process.env.MIKKA_CLOUD_COMPUTER_TASKS = '0'
    try {
      const result = await dispatch(b.id, b.issueId, b.botId) as unknown as { error: string; reason: string; card: { title: string } }
      assert.equal(result.error, 'machineUnavailable')
      assert.deepEqual([result.reason, result.card.title], ['cloudTemporarilyUnavailable', '没有能跑这个任务的模型'])
      assert.equal(await desktops(b.botId), 0)
      assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [b.botId]), 0)
      assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [b.id]), 0)
    } finally { delete process.env.MIKKA_CLOUD_COMPUTER_TASKS }
  })

  const refuseStartup = async () => { throw new Error('synthetic capacity refusal') }
  for (const location of ['local', 'cloud'] as const) await t.test(`a cloud-only continuation stops after refused startup under ${location} scheduling`, async () => {
    const { id, workspaceId, botId, issueId } = await person('blocked-recovery')
    await addServer(id)
    await order.changeOrder(pool, { ownerId: id, workspaceId }, { kind: 'location', location })
    const refusedTurn = async (text: string) => {
      const { eventId } = await recordPersonalSubmission(db, id, text, { botId, submissionId: randomUUID() })
      await markEventAccepted({ ownerId: id, workspaceId, botId, surface: 'web' }, eventId)
      threadMachines.beforeNextCreate(refuseStartup)
      return coordinatorTools(id, botId, undefined, { sourceEventId: eventId, computerEnabled: true }).dispatch_run!
    }
    const first = await refusedTurn('Review this repository in the cloud.')
    assert.partialDeepStrictEqual(await first.execute!({ ...repository, issueId, readOnly: true }, toolCall()), { error: 'machineUnavailable' })
    const next = await refusedTurn('Please continue.')
    const call = toolCall()
    const deliver = () => next.execute!({ issueId, note: 'Please continue.' }, call)
    const result = await deliver()
    const replay = await deliver()
    const { rows } = await pool.query(`SELECT r.id,r."continuesRunId",r.status,r."stopReason",d.kind
      FROM agent_runs r JOIN devices d ON d.id=r."deviceId" WHERE r."issueId"=$1 ORDER BY r."createdAt"`, [issueId])
    assert.equal(rows.length, 2, JSON.stringify({ result, replay, rows }))
    assert.partialDeepStrictEqual(rows[1], { continuesRunId: rows[0].id, status: 'failed', stopReason: 'device_lost', kind: 'cloud' })
    assert.partialDeepStrictEqual(result, { error: 'cloudComputerUnavailable', failedRunId: rows[1].id })
    assert.partialDeepStrictEqual(replay, { thread: 'existing', runId: rows[1].id })
  })

  await t.test('a cloud startup refusal with an existing E2B key does not say the key is missing', async () => {
    const a = await person('cloud-start-refused')
    const starts = lifecycleStarts, workers = threadMachines.publications
    threadMachines.beforeNextCreate(refuseStartup)
    const result = await dispatch(a.id, a.issueId, a.botId) as unknown as { error: string; reason: string; card: { description: string; options: { action: string }[] } }
    assert.equal(result.reason, 'cloudTemporarilyUnavailable')
    assert.equal(result.card.description, '云端暂时无法启动')
    assert.deepEqual(result.card.options.map(option => option.action), ['modelSettings'], 'do not ask to fill a key that is already present')
    const { rows } = await pool.query(`SELECT r.status,r."stopReason",m.state FROM agent_runs r JOIN thread_machines m ON m."runId"=r.id WHERE r."userId"=$1`, [a.id])
    assert.deepEqual(rows, [{ status: 'failed', stopReason: 'device_lost', state: 'ended' }])
    assert.deepEqual([threadMachines.publications, lifecycleStarts], [workers, starts])
  })

  // The 电脑 policy governs computer use only: a repository task (octo/repo has a remote) runs on a task machine without a desktop.
  await t.test('a workspace whose 电脑 policy is deny still runs a repository task in the cloud', async () => {
    const c = await person('policy-deny')
    await pool.query(`INSERT INTO workspace_computer_policies ("workspaceId",permission,version) VALUES ($1,'deny',1) ON CONFLICT ("workspaceId") DO UPDATE SET permission='deny'`, [c.workspaceId])
    const result = await dispatch(c.id, c.issueId, c.botId) as unknown as { runId: string; status: string; botId: string }
    assert.equal(result.status, 'queued', JSON.stringify(result))
    assert.equal(result.botId, c.botId)
    const run = (await pool.query(`SELECT r.status,d.kind,repo."remoteUrl" FROM agent_runs r JOIN devices d ON d.id=r."deviceId" JOIN device_repos repo ON repo.id=r."deviceRepoId" WHERE r.id=$1`, [result.runId])).rows[0]
    assert.equal(run.status, 'queued')
    assert.equal(run.kind, 'cloud')
    assert.ok(run.remoteUrl, 'the queued run is a repository task')
  })
  for (const parentState of ['running', 'sleeping']) await t.test(`ordinary queues and Factory checks share owned metadata admission with a ${parentState} parent`, async () => {
    const personState = await person('factory-stage-admission')
    await dispatch(personState.id, personState.issueId, personState.botId)
    const issueId = await seedIssue(pool, personState.id)
    const producer = await steps.dispatchComputerThread(personState.id, { botId: personState.botId, issueId }, `admission:${randomUUID()}`) as { runId: string }
    const [{ factoryRuntimeForBot }, { factoryBinding }, { queueCloudRun }, { configureFactoryCheck }] = await Promise.all([
      import('../lib/factory/runtime'), import('../lib/factory/dispatch'), import('../lib/computer/queue-run'), import('../lib/factory/checks'),
    ])
    const runtime = factoryRuntimeForBot(personState.botId)
    const source = (await pool.query(`SELECT r.*,repo."repoPath" FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId" WHERE r.id=$1`, [producer.runId])).rows[0]
    const parent = (await pool.query('SELECT * FROM bot_cloud_runtimes WHERE "botId"=$1 AND harness=\'codex\'', [personState.botId])).rows[0]
    const task = (await pool.query('SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE a."runId"=$1', [producer.runId])).rows[0]
    const actor = { userId: personState.id, workspaceId: personState.workspaceId }
    const beforeHandoffs = stageHandoffs.length, workers = threadMachines.publications
    await withProjectResourceLease(personState.id, personState.workspaceId, async () => {
      const client = await appPool.connect()
      try {
        await client.query('BEGIN')
        await client.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"sessionId"='producer-session',report=$2,"startedAt"=COALESCE("startedAt",clock_timestamp()-interval '1 second'),"finishedAt"=clock_timestamp() WHERE id=$1`, [producer.runId, JSON.stringify({ sourceCommit:'a'.repeat(40), deliverableCommit:'b'.repeat(40), verify:{status:'not_run'} })])
        await addFactoryVisualEvidence(client, producer.runId)
        const candidate = await runtime.store.apply(personState.id, factoryBinding(task), randomUUID(), { action:'candidate',runId:producer.runId,
          candidate:{kind:'deliverable',sha:null,repository:source.repoPath,environment:`device:${source.deviceId}`,scope:`issue:${issueId}`} }, client)
        const finished = await runtime.store.apply(personState.id, factoryBinding(candidate.task), randomUUID(), { action:'finish',status:'passed',reason:'Synthetic completed delivery',output:{runId:producer.runId},
          evidence:[{artifact:`run-report:${producer.runId}`,kind:'report',runId:producer.runId,sessionId:'producer-session',candidateId:candidate.task.candidateId,sha:null,environment:`device:${source.deviceId}`,recordedAt:new Date().toISOString()}] }, client)
        const pending = await runtime.store.apply(personState.id, factoryBinding(finished.task), randomUUID(), {action:'advance',stage:'review',reason:'Independent inspection'}, client)
        const input = { botId:personState.botId,issueId,agentId:parent.agentId,deviceRepoId:parent.repoId,title:'Inspect delivery',body:'Read the existing result.',
          model:source.agentDefinition.model,subscriptionBindingId:source.agentDefinition.subscription.bindingId,readOnly:true,idempotencyKey:`factory:${pending.task.attemptId}` }
        await client.query(`UPDATE cloud_machines SET state=$3 WHERE "workspaceId"=$1 AND "ownerId"=$2`, [actor.workspaceId, actor.userId, parentState])
        const otherBot = randomUUID(), otherDevice = randomUUID(), unmappedRepo = randomUUID()
        await client.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath") SELECT $1,"deviceId",$2,$3 FROM agents WHERE id=$4`, [unmappedRepo,actor.userId,`/fixture/unmapped/${unmappedRepo}`,parent.agentId])
        await client.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled) VALUES ($1,$2,'Other device','cloud',true)`, [otherDevice,actor.userId])
        await client.query('INSERT INTO bots (id,"workspaceId","ownerId",name) VALUES ($1,$2,$3,$4)', [otherBot,actor.workspaceId,actor.userId,'Another Bot'])
        await client.query('INSERT INTO bot_desktops ("botId","workspaceId","ownerId",display) VALUES ($1,$2,$3,2)', [otherBot,actor.workspaceId,actor.userId])
        const before = (await client.query(`SELECT (SELECT count(*) FROM agent_runs WHERE "userId"=$1)::int AS runs,(SELECT count(*) FROM thread_machines WHERE "ownerId"=$1)::int AS machines`, [actor.userId])).rows[0]
        await assert.rejects(queueCloudRun(appPool, {...actor,userId:'foreign-owner'}, input, client), {status:409})
        await assert.rejects(queueCloudRun(appPool, {...actor,workspaceId:randomUUID()}, input, client), {status:409})
        await assert.rejects(queueCloudRun(appPool, actor, {...input,botId:otherBot}, client), {status:409}, 'a different Bot cannot borrow this runtime')
        for (const [label, sql, values] of [
          ['missing Bot runtime', 'DELETE FROM bot_cloud_runtimes WHERE "botId"=$1', [personState.botId]],
          ['unmapped private repository', 'UPDATE bot_cloud_runtimes SET "repoId"=$2 WHERE "botId"=$1', [personState.botId,unmappedRepo]],
          ['disabled device', 'UPDATE devices SET enabled=false WHERE id=(SELECT "deviceId" FROM agents WHERE id=$1)', [parent.agentId]],
          ['different repository device', 'UPDATE device_repos SET "deviceId"=$2 WHERE id=$1', [parent.repoId, otherDevice]],
          ['archived Bot', 'UPDATE bots SET "archivedAt"=now() WHERE id=$1', [personState.botId]],
          ['computer policy', `INSERT INTO workspace_computer_policies ("workspaceId",permission,version) VALUES ($1,'deny',1) ON CONFLICT ("workspaceId") DO UPDATE SET permission='deny'`, [actor.workspaceId]],
        ] as const) {
          await client.query('SAVEPOINT unavailable_target')
          await client.query(sql, [...values])
          await assert.rejects(queueCloudRun(appPool, actor, input, client), {status:409}, label)
          await client.query('ROLLBACK TO SAVEPOINT unavailable_target')
        }
        assert.deepEqual((await client.query(`SELECT (SELECT count(*) FROM agent_runs WHERE "userId"=$1)::int AS runs,(SELECT count(*) FROM thread_machines WHERE "ownerId"=$1)::int AS machines`, [actor.userId])).rows[0], before)
        const parentBefore = (await client.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2', [actor.workspaceId,actor.userId])).rows[0].value
        const ordinary = await queueCloudRun(appPool, actor, {...input,idempotencyKey:`ordinary:${randomUUID()}`}, client)
        assert.equal((await client.query('SELECT status FROM agent_runs WHERE id=$1',[ordinary.runId])).rows[0].status,'queued')
        const queued = await queueCloudRun(appPool, actor, input, client)
        await client.query('SAVEPOINT mismatched_check')
        await client.query('UPDATE computer_run_bindings SET "botId"=$2 WHERE "runId"=$1', [queued.runId,otherBot])
        await assert.rejects(configureFactoryCheck(client, pending.task, queued.runId), /factoryCheckHarnessUnavailable/, 'Factory checks cannot borrow another Bot runtime')
        await client.query('ROLLBACK TO SAVEPOINT mismatched_check')
        await configureFactoryCheck(client, pending.task, queued.runId)
        const check = (await client.query('SELECT kind,"agentDefinition","sessionId" FROM agent_runs WHERE id=$1',[queued.runId])).rows[0]
        assert.equal(check.kind,'acceptance')
        assert.equal(check.sessionId,null,'the checker receives an independent native session')
        assert.deepEqual(check.agentDefinition.subscription,source.agentDefinition.subscription)
        assert.equal(check.agentDefinition.apiKey,undefined)
        assert.equal(check.agentDefinition.model,source.agentDefinition.model)
        assert.equal(check.agentDefinition.executionIdentity.requester,actor.userId)
        assert.deepEqual((await client.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2',[actor.workspaceId,actor.userId])).rows[0].value,parentBefore)
        assert.equal(threadMachines.publications, workers)
        assert.equal(stageHandoffs.length,beforeHandoffs,'only the existing after-commit callback may start the separate thread')
      } finally { try { await client.query('ROLLBACK') } finally { client.release() } }
    })
  })

  for (const parentState of ['running', 'sleeping'] as const) await t.test(`a no-repository desktop deliverable gets independent checks and human acceptance with its parent ${parentState}`, async t => {
    const personState = await person(`factory-desktop-${parentState}`)
    await dispatch(personState.id, personState.issueId, personState.botId)
    const issueId = await seedIssue(pool, personState.id)
    await pool.query('UPDATE cloud_machines SET state=$3 WHERE "workspaceId"=$1 AND "ownerId"=$2', [personState.workspaceId,personState.id,parentState])
    const executeParentBefore = (await pool.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2', [personState.workspaceId,personState.id])).rows[0].value
    const result = await steps.dispatchComputerThread(personState.id, { botId: personState.botId, issueId }, `desktop:${randomUUID()}`) as { runId?: string; error?: string }
    assert.ok(result.runId, JSON.stringify(result))
    assert.deepEqual((await pool.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2', [personState.workspaceId,personState.id])).rows[0].value,executeParentBefore,'execute leaves the parent unchanged')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { factoryCheckAssignment } = await import('../lib/factory/checks')
    const { factoryBinding } = await import('../lib/factory/dispatch')
    const runtime = factoryRuntimeForBot(personState.botId)
    const sha = 'b'.repeat(40)
    const { isCurrentFactoryDeliverable } = await import('../lib/factory/execution-kind')
    assert.equal(await isCurrentFactoryDeliverable(pool, personState.id, result.runId!),true)
    assert.equal(await isCurrentFactoryDeliverable(pool, 'another-owner', result.runId!),false)
    const complete = async (runId: string, check = false) => {
      const assignment = check ? await factoryCheckAssignment(pool as never, personState.id, runId) : null
      if (assignment) { assert.equal(assignment.factoryCheck.reportOnly, true); assert.equal(assignment.baseBranch, sha, 'the checker inspects the actual delivery snapshot, not the original source commit') }
      await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=clock_timestamp()-interval '1 second' WHERE id=$1`, [runId, `desktop-${runId}`])
      if (!check) await addFactoryVisualEvidence(pool, runId)
      const { persistRunCompletion } = await import('../lib/run-publications')
      await persistRunCompletion(personState.id, runId, { stopReason:'submitted', report: {
        sourceCommit: assignment ? assignment.baseBranch : 'a'.repeat(40), ...(!check ? { deliverableCommit: sha } : {}), summary: 'Inspected the desktop delivery and its evidence.', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null,
        criteria: [{ text: 'Requested desktop result exists', passed: true, evidence: 'Inspected the persisted delivery report.' }],
        ...(assignment ? { check: { sha: assignment.baseBranch, readOnly: true } } : {}),
      } })
      assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1',[runId])).rows[0].status,'succeeded','the real server completion path agrees with the daemon for a no-build delivery')
      await runtime.reconcile.run(personState.id, runId)
    }
    const current = async () => (await pool.query(`SELECT t.*,a."runId",c.kind AS "candidateKind",c.sha FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" LEFT JOIN factory_candidates c ON c.id=t."candidateId" WHERE t."issueId"=$1 AND t."userId"=$2 ORDER BY t."createdAt" DESC LIMIT 1`, [issueId, personState.id])).rows[0]
    const { withDeviceDatabaseAuthority, withDeviceUnitFence } = await import('../lib/db/device-scope')
    const { factoryAutomaticRuntime } = await import('../lib/factory/automatic-dispatch')
    const { handoffFactoryCloudStage } = await import('../lib/factory/cloud-stage-handoff')
    const completeFromDevice = async (sourceRunId: string, check: boolean, unit: boolean, expectsHandoff = true) => {
      if (parentState === 'sleeping') await pool.query(`UPDATE cloud_machines SET state='sleeping' WHERE "workspaceId"=$1 AND "ownerId"=$2`, [personState.workspaceId, personState.id])
      const parentBefore = (await pool.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2', [personState.workspaceId,personState.id])).rows[0].value
      const sourceToken = (await pool.query(`SELECT token.id FROM device_tokens token JOIN agent_runs r ON r."deviceId"=token."boundDeviceId" WHERE r.id=$1 AND token."revokedAt" IS NULL`, [sourceRunId])).rows[0]
      assert.ok(sourceToken)
      const realEnqueue = factoryAutomaticRuntime.enqueue, beforeHandoffs = stageHandoffs.length, workers = threadMachines.publications
      factoryAutomaticRuntime.enqueue = threadMachines.enqueueDurable
      try {
        const fence = unit ? withDeviceUnitFence : withDeviceDatabaseAuthority
        await fence({ tokenId:sourceToken.id, userId:personState.id }, () => complete(sourceRunId,check))
      } finally { factoryAutomaticRuntime.enqueue = realEnqueue }
      assert.equal((await pool.query('SELECT "revokedAt" FROM device_tokens WHERE id=$1',[sourceToken.id])).rows[0].revokedAt,null,'the device request only queues host work; it does not revoke itself')
      assert.equal(threadMachines.publications, workers, 'no worker starts inside the device unit fence')
      if (!expectsHandoff) {
        assert.equal(stageHandoffs.length, beforeHandoffs, 'v2 review enters approval without enqueueing a Verify run')
        assert.deepEqual((await pool.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2', [personState.workspaceId, personState.id])).rows[0].value, parentBefore)
        return
      }
      assert.equal(stageHandoffs.length,beforeHandoffs+1,'production enqueue registers durable host work rather than calling provider I/O in the device request')
      const [actor,previous,runId] = stageHandoffs.at(-1)!
      assert.equal(await handoffFactoryCloudStage(appPool,{...actor,userId:'foreign-owner'},previous,runId),false)
      assert.equal(await handoffFactoryCloudStage(appPool,actor,randomUUID(),runId),false,'a mismatched completed source cannot authorize the handoff')
      assert.equal(await handoffFactoryCloudStage(appPool,actor,previous,runId),true,'the separate host step starts the independent checker after revoking the source worker')
      assert.ok((await pool.query('SELECT "revokedAt" FROM device_tokens WHERE id=$1',[sourceToken.id])).rows[0].revokedAt)
      assert.deepEqual((await pool.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2',[personState.workspaceId,personState.id])).rows[0].value,parentBefore,'the separate stage preserves the original parent machine')
    }
    await completeFromDevice(result.runId!, false, false)
    const review = await current()
    const reviewDevice = (await pool.query('SELECT "deviceId" FROM agent_runs WHERE id=$1',[review.runId])).rows[0].deviceId
    assert.equal(reviewDevice,(await pool.query('SELECT "deviceId" FROM thread_machines WHERE "runId"=$1',[review.runId])).rows[0].deviceId)

    assert.equal(review.stage, 'review', JSON.stringify(review))
    assert.equal(review.status, 'running')
    const { readOwnedThread } = await import('../lib/thread-lifecycle-owner')
    const chain = await readOwnedThread(pool, { ownerId: personState.id, workspaceId: personState.workspaceId, runId: review.runId })
    assert.partialDeepStrictEqual(chain, { rootRunId: result.runId, latestRunId: review.runId,
      attempts: [{ runId: result.runId, stage: 'execute' }, { runId: review.runId, stage: 'review' }] })
    const { rows: [check] } = await pool.query('SELECT "sessionId","continuesRunId","retryOf" FROM agent_runs WHERE id=$1', [review.runId])
    assert.deepEqual(check, { sessionId: null, continuesRunId: null, retryOf: null })
    assert.equal(review.candidateKind, 'deliverable')
    assert.equal(review.sha, null, 'no invented Git commit')
    await completeFromDevice(review.runId, true, true, false)
    const pending = await current()
    assert.deepEqual([pending.stage, pending.status], ['approval', 'pending'])
    const checks = (await pool.query(`SELECT stage,count(*)::int AS count FROM factory_attempts WHERE "taskId"=$1 AND stage IN ('review','verify') GROUP BY stage ORDER BY stage`, [pending.id])).rows
    assert.deepEqual(checks, [{ stage: 'review', count: 1 }], 'new v2 deliveries use one independent review and no automatic Verify')
    const sessionId = randomUUID()
    await pool.query(`INSERT INTO "session" (id,token,"userId","expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [sessionId, randomUUID(), personState.id])
    const { createFactoryMerges } = await import('../lib/factory/merge')
    const noGitHub = async () => { throw new Error('A deliverable must not call GitHub') }
    const { createFactoryHumanStore } = await import('../lib/factory/human-store')
    const { handleFactory, handleFactoryList } = await import('../lib/factory/http')
    const humanStore = createFactoryHumanStore(pool, id => factoryRuntimeForBot(id).store)
    const discovered = await handleFactoryList(humanStore, { userId: personState.id, issueId })
    assert.equal(discovered.status, 200)
    assert.ok((discovered.body as {tasks:{id:string}[]}).tasks.some(task => task.id === pending.id))
    const request = { userId: personState.id, method:'GET', taskId:pending.id, origin:null, url:`http://localhost/api/factory/tasks/${pending.id}` }
    assert.equal((await handleFactory(humanStore, request)).status, 200)
    assert.equal((await handleFactory(humanStore, {...request,userId:'another-owner'})).status, 404)
    assert.equal((await handleFactory(factoryRuntimeForBot(null).store, request)).status, 404, 'runtime scope stays fixed; only human APIs resolve the persisted Bot')
    await recordNativeExit(review.runId)
    const { submitHostedWorker, resumeHostedWorker } = await import('./support/hosted-thread')
    const { conversationDirectory } = await import('../lib/conversation-directory')
    const { conversationOrganization } = await import('../lib/conversation-organization')
    const { inbox } = await import('../lib/inbox/runtime')
    const { listNeedsYou } = await import('../lib/needs-you')
    const { readWorkspaceBlueprints } = await import('../lib/factory/blueprint-http')
    const { id: ownerId, workspaceId, botId, binding: modelId } = personState
    const { threadId } = chain!
    const directory = async () => (await conversationDirectory(pool, ownerId, workspaceId, { botId })).items
      .filter(row => row.threadId === threadId)
    const needs = async () => (await listNeedsYou({ id: ownerId })).filter(row => row.threadId === threadId)
    const pendingItems = async () => (await inbox().list(ownerId, workspaceId, 'pending', 50, undefined, botId)).items
      .filter(row => row.threadId === threadId)
    const graph = () => readWorkspaceBlueprints(pool, { ownerId, workspaceId, botId })
    const target = { ownerId, workspaceId, botId, runId: review.runId, modelId }
    await t.test('explaining a pending delivery preserves the human decision', async step => {
      const answer = await submitHostedWorker(step, pool, { ...target, text: 'What does this delivery contain?' },
        { kind: 'answer', text: 'It contains the desktop setup guide.' })
      assert.equal(answer.outcome, 'answer')
      assert.deepEqual((await directory()).map(row => [row.state, row.attentionKind]), [['waiting', 'pr_review']])
      assert.deepEqual((await needs()).map(row => row.detail), ['pr_review'])
      assert.deepEqual((await pendingItems()).map(row => [row.factoryTaskId, row.factoryRevision, row.attentionKind]),
        [[pending.id, pending.revision, 'pr_review']])
      assert.deepEqual((await graph()).recentRuns.filter(row => row.threadId === threadId).map(row => [row.id, row.workStatus]),
        [[pending.id, 'needs_you']])
    })
    const merges = createFactoryMerges(pool, async () => true, humanStore, { pullRequest: noGitHub, mergeMethods: noGitHub, merge: noGitHub })
    const accepted = await withFactoryBackgroundWorkspace(pool, personState.id, { kind: 'task', id: pending.id }, () =>
      merges.accept({ userId: personState.id, sessionId }, { binding: factoryBinding(pending), eventId: randomUUID() }))
    assert.equal(accepted.status, 'accepted')
    assert.deepEqual([(await current()).stage, (await current()).status], ['approval', 'passed'])
    await t.test('clarifying an accepted delivery asks for attention on its original thread', async step => {
      // A continuation still follows its root even when their clocks differ.
      if (parentState === 'running') await pool.query(`UPDATE agent_runs review
        SET "createdAt"=producer."createdAt"-interval '1 second' FROM agent_runs producer
        WHERE review.id=$1 AND producer.id=$2`, [review.runId, result.runId])
      const [done] = await directory()
      assert.equal(done.workStatus, 'done')
      const question = await submitHostedWorker(step, pool, { ...target, text: 'Explain the desktop delivery.' },
        { kind: 'question', text: 'Which section?' })
      assert.equal(question.outcome, 'question')
      const waiting = await directory()
      assert.deepEqual(waiting.map(row => [row.id, row.issueId, row.state, row.workStatus, row.attentionKind]),
        [[result.runId, issueId, 'waiting', 'needs_you', 'question']])
      assert.ok(waiting[0].at > done.at)
      assert.deepEqual((await needs()).map(row => [row.issueId, row.kind, row.detail]), [[issueId, 'question', 'question']])
      assert.deepEqual((await pendingItems()).map(row => [row.id, row.source, row.reason, row.canReply]),
        [[question.attempt_id, 'foreman', 'needsReply', true]])
      const view = await graph()
      assert.deepEqual(view.recentRuns.filter(row => row.threadId === threadId).map(row => [row.issueId, row.stage, row.workStatus]),
        [[issueId, 'triage', 'needs_you']])
      assert.equal(view.needsYouCount, 1)
      const visibility = (hidden: boolean) => parentState === 'running'
        ? conversationOrganization(pool, ownerId, workspaceId, review.runId, { field: 'archived', value: hidden })
        : pool.query("UPDATE resource_access_policies SET visibility=$2 WHERE kind='task' AND id=$1", [issueId, hidden ? 'quarantined' : 'private'])
      await visibility(true)
      try {
        assert.deepEqual(await directory(), [])
        assert.deepEqual(await needs(), [])
        assert.deepEqual(await pendingItems(), [])
        assert.equal((await graph()).needsYouCount, 0)
      } finally { await visibility(false) }
      assert.equal((await needs()).length, 1)
    })
    if (parentState === 'sleeping') {
      const original = await current()
      const placement = await machinePlacement(review.runId)
      const text = 'Update the desktop delivery with another section.'
      const next = await resumeHostedWorker(t, pool, { ...target, text })
      const { rows: [fresh] } = await pool.query(`SELECT n.thread_id,n."issueId",n."continuesRunId",n."sessionId",n."retryOf",n."agentDefinition",
        t.id AS "taskId",t.stage,t.route,t."candidateId",t."sourceEventId",e.payload,b."connectionId"
        FROM agent_runs n JOIN factory_attempts a ON a."runId"=n.id
        JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id
        JOIN coordinator_events e ON e.id=t."sourceEventId"
        JOIN byos_bindings b ON b.id=(n."agentDefinition"#>>'{subscription,bindingId}')::uuid
        WHERE n.id=$1 AND n."userId"=$2 AND n."workspaceId"=$3 AND n."botId"=$4`, [next.runId, ownerId, workspaceId, botId])
      assert.ok(fresh)
      assert.notEqual(fresh.thread_id, threadId)
      assert.ok(fresh.issueId && fresh.issueId !== issueId)
      assert.notEqual(fresh.taskId, original.id)
      assert.notEqual(fresh.sourceEventId, original.sourceEventId)
      assert.equal(fresh.payload.text, text)
      assert.equal(fresh.payload.previousRunId, undefined)
      assert.partialDeepStrictEqual(fresh.payload.acceptedWork, {
        issueId, runId: result.runId, summary: 'Inspected the desktop delivery and its evidence.',
      })
      const input = await nativeTurn(fresh.taskId, fresh.agentDefinition)
      assert.equal(input.prompt, text)
      const acceptedRunId = result.runId
      const reference = input.inputContext.filter(block => block.kind==='evidence' && block.text.includes(acceptedRunId))
      assert.equal(reference.length,1)
      assert.ok(reference[0].text.includes(fresh.payload.acceptedWork.summary))
      assert.equal(fresh.connectionId, personState.connection)
      assert.deepEqual([fresh.stage, fresh.route.outcome], ['execute', 'deliverable'])
      assert.deepEqual([fresh.continuesRunId, fresh.retryOf, fresh.sessionId, fresh.candidateId], [null, null, null, null])
      const machine = await machinePlacement(next.runId)
      assert.equal(machine.remoteUrl, null)
      assert.ok(machine.sandboxId && machine.sandboxId !== placement.sandboxId)
      assert.deepEqual(await current(), original, 'a new request cannot reopen or replace an accepted delivery')
      assert.equal((await directory())[0].workStatus, 'done')
    } else {
      const answer = await submitHostedWorker(t, pool, { ...target, text: 'The introduction.' },
        { kind: 'answer', text: 'It describes the desktop setup.' })
      assert.equal(answer.outcome, 'answer')
      assert.equal((await directory())[0].workStatus, 'done')
      assert.deepEqual((await graph()).recentRuns.filter(row => row.threadId === threadId).map(row => [row.id, row.workStatus]),
        [[pending.id, 'done']])
    }
    assert.deepEqual(await needs(), [])
    assert.deepEqual(await pendingItems(), [])
    assert.deepEqual((await directory()).map(row => row.attentionKind), [null])
    const view = await graph()
    assert.equal(view.needsYouCount, 0)
    assert.equal(view.recentRuns.filter(row => row.threadId === threadId).length, 1)
  })

  // These regressions drive the ordinary cloud entry points. The real PG
  // lifecycle is exercised with explicit synthetic native completions; they
  // do not claim that a provider executed a plan or a browser signed in.
  type SpecPerson = Awaited<ReturnType<typeof person>>
  const specRequest = 'Plan this small repository change and wait for human approval.'
  const specSummary = 'APPROVED_SPEC_CONTEXT_1276: use the two-section document plan. Synthetic native specification result in an isolated PG regression.'
  const ownerSpecRequest = async (who: SpecPerson, text = specRequest) => {
    return (await recordPersonalSubmission(db, who.id, text, { botId: who.botId, submissionId: randomUUID() })).eventId
  }
  const specState = async (who: SpecPerson) => {
    const { rows: [task] } = await pool.query(`SELECT t.*,a."runId",a.status AS "attemptStatus" FROM factory_tasks t
      JOIN factory_attempts a ON a.id=t."attemptId" WHERE t."userId"=$1 AND t."issueId"=$2 AND t."botId"=$3 ORDER BY t."createdAt" DESC,t.id DESC LIMIT 1`, [who.id, who.issueId, who.botId])
    const { rows: [counts] } = await pool.query(`SELECT
      (SELECT count(*)::int FROM factory_tasks WHERE "userId"=$1 AND "issueId"=$2) AS tasks,
      (SELECT count(*)::int FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE t."userId"=$1 AND t."issueId"=$2) AS attempts,
      (SELECT count(*)::int FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE t."userId"=$1 AND t."issueId"=$2 AND a.stage='execute') AS executions,
      (SELECT count(*)::int FROM agent_runs WHERE "userId"=$1 AND "issueId"=$2) AS runs,
      (SELECT count(*)::int FROM run_publications WHERE "userId"=$1 AND "runId" IN (SELECT id FROM agent_runs WHERE "issueId"=$2)) AS publications,
      (SELECT count(*)::int FROM factory_spec_approvals s JOIN factory_tasks t ON t.id=s."taskId" WHERE t."userId"=$1 AND t."issueId"=$2) AS approvals`, [who.id, who.issueId])
    const run = task?.runId ? (await pool.query(`SELECT r.*,d.kind AS "deviceKind",repo."remoteUrl",m.state AS "machineState"
      FROM agent_runs r JOIN devices d ON d.id=r."deviceId" JOIN device_repos repo ON repo.id=r."deviceRepoId"
      LEFT JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1`, [task.runId])).rows[0] : null
    return { task, counts, run }
  }
  const completeSpec = async (who: SpecPerson, runId: string) => {
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    await persistRunCompletion(who.id, runId, { stopReason: 'submitted', report: {
      summary: specSummary, filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null,
    } })
    assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1', [runId])).rows[0].status, 'succeeded')
    await factoryRuntimeForBot(who.botId).reconcile.run(who.id, runId)
    const ready = await specState(who)
    assert.deepEqual([ready.task.stage, ready.task.status, ready.counts.executions, ready.counts.publications, ready.counts.approvals], ['spec', 'passed', 0, 0, 0])
    return ready
  }
  for (const [index, entry] of ['coordinator', 'desktop', 'http', 'expiry'].entries()) await t.test(entry === 'expiry'
    ? 'the watchdog ends an expired approved queue without a worker'
    : `normal ${entry} cloud needsSpec starts a genuine plan without publication authority`, async () => {
    // The writable executor must receive its own branch; changing document
    // metadata after creation cannot rename the already issued CLOU-7.
    const who = await person(`cloud-spec-${entry}`, true, 1201 + index)
    const { rows: [taskIdentity] } = await pool.query('SELECT "issuedIdentifier" FROM issues WHERE id=$1', [who.issueId])
    assert.equal(taskIdentity.issuedIdentifier, `CLOU-${1201 + index}`)
    // With custom Profiles present, nothing chooses one: both stages run with none.
    await profiles.create({ ownerId: who.id, workspaceId: who.workspaceId }, { name: 'spec', description: 'An unchosen role', instructions: 'FIXTURE_ROLE_spec', skills: [] })
    try {
      let result: { runId?: string; error?: string }
      let sourceEventId: string | undefined
      if (entry === 'http') {
        const { POST } = await import('../app/api/bots/[botId]/computer/runs/route')
        httpOwner = who.id
        try {
          const response = await POST(new Request(`https://mikka.example/mikka/api/bots/${who.botId}/computer/runs`, {
            method: 'POST', headers: { origin: 'https://mikka.example', 'content-type': 'application/json' },
            body: JSON.stringify({ issueId: who.issueId, needsSpec: true, harness: 'codex', note: 'Plan before implementation; wait for the human spec approval.' }),
          }), { params: Promise.resolve({ botId: who.botId }) })
          result = await response.json(); assert.equal(response.status, 202, JSON.stringify(result))
        } finally { httpOwner = null }
      } else {
        sourceEventId = await ownerSpecRequest(who)
        result = await (entry !== 'desktop'
          ? steps.dispatchRun(who.id, { issueId: who.issueId, repo: 'octo/repo', needsSpec: true, sourceEventId, requestKey: `spec:${randomUUID()}` }, undefined, who.botId)
          : steps.dispatchComputerThread(who.id, { botId: who.botId, issueId: who.issueId, needsSpec: true, sourceEventId }, `spec:${randomUUID()}`, undefined, undefined, who.botId)) as typeof result
      }
      assert.ok(result.runId, JSON.stringify(result))
      const planned = await specState(who)
      assert.deepEqual([planned.task.stage, planned.task.status, planned.task.route.needsSpec], ['spec', 'running', true])
      if (sourceEventId) assert.equal(planned.task.sourceEventId, sourceEventId)
      assert.deepEqual(planned.counts, { tasks: 1, attempts: 1, executions: 0, runs: 1, publications: 0, approvals: 0 })
      assert.deepEqual([planned.run.id, planned.run.kind, planned.run.deviceKind, planned.run.machineState], [result.runId, 'plan', 'cloud', 'running'])
      assert.equal(planned.run.agentDefinition.readOnly, true)
      assert.equal(planned.run.agentDefinition.repositoryAdmission, undefined, 'a spec cannot acquire implementation publication authority')
      assert.equal(planned.run.agentDefinition.agentProfile.profileId, 'default', 'no Profile is chosen automatically')
      const planner = await nativeTurn(planned.task.id, planned.run.agentDefinition)
      if (sourceEventId) assert.equal(planner.prompt, specRequest)
      assert.doesNotMatch(planner.prompt, /FIXTURE_ROLE_/)
      assert.ok(planner.inputContext.every(block => block.kind !== 'plan' && !block.text.includes('FIXTURE_ROLE_')))
      assert.equal(planned.run.agentDefinition.model, 'gpt-5')
      assert.equal(planned.run.agentDefinition.apiKey, undefined)
      assert.equal(planned.run.agentDefinition.subscription.route, 'codex_cli')
      assert.equal(planned.run.agentDefinition.executionIdentity.requester, who.id)
      assert.equal(planned.run.agentDefinition.executionIdentity.billingAccount.model.kind, 'subscription')
      assert.equal(planned.run.agentDefinition.executionIdentity.billingAccount.model.ownerId, who.id)
      if (entry === 'desktop' || entry === 'http') return

      const { rows: [plannerMachine] } = await pool.query(`SELECT m."sandboxId",m."deviceId",m."repoId",token.id AS "tokenId"
        FROM thread_machines m JOIN device_tokens token ON token."boundDeviceId"=m."deviceId" AND token."revokedAt" IS NULL
        WHERE m."runId"=$1`, [result.runId])
      assert.ok(plannerMachine?.sandboxId && plannerMachine.tokenId)
      const { sendThreadMessage } = await import('../lib/thread-continue')
      const clarification = 'OWNER_PLAN_CONTEXT_1276: keep the original acceptance criteria and the exact final newline in the plan.'
      // The running Codex planner accepts an explicit steer. Ordinary owner
      // replies wait in the thread queue and cannot alter this specification.
      await pool.query(`UPDATE devices SET harnesses='[{"harness":"codex","installed":true,"activeTurnSteer":true}]'
        WHERE id=$1 AND "ownerId"=$2`, [plannerMachine.deviceId, who.id])
      await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=clock_timestamp()-interval '1 second' WHERE id=$1`,
        [result.runId, `isolated-planner-${result.runId}`])
      const ownerNote = await sendThreadMessage(who.id, result.runId!, clarification, 'user', randomUUID(), 'steer')
      assert.deepEqual(ownerNote, { runId: result.runId, continued: false })
      const messages = (await pool.query('SELECT id,origin,"deliveredAt" FROM run_messages WHERE "runId"=$1 AND "userId"=$2 AND text=$3', [result.runId, who.id, clarification])).rows
      assert.equal(messages.length, 1)
      assert.equal(messages[0].origin, 'owner')
      assert.equal(messages[0].deliveredAt, null, 'the planner must acknowledge the steer')
      const { ackCommands } = await import('../lib/device-link')
      await ackCommands(plannerMachine.deviceId, [messages[0].id])
      const afterNote = await specState(who)
      assert.deepEqual([afterNote.task.id, afterNote.task.attemptId, afterNote.task.sourceEventId, afterNote.task.stage], [planned.task.id, planned.task.attemptId, planned.task.sourceEventId, 'spec'])
      assert.equal(afterNote.counts.executions, 0)
      assert.equal(afterNote.run.stopRequestedAt, null, 'an Owner plan clarification does not cancel its planner or start execution')

      const ready = await completeSpec(who, result.runId!)
      const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
      const { factoryBinding } = await import('../lib/factory/dispatch')
      const runtime = factoryRuntimeForBot(who.botId)
      await assert.rejects(runtime.store.apply(who.id, factoryBinding(ready.task), randomUUID(), { action: 'advance', stage: 'execute', reason: 'A model may not approve the plan' }), { code: 'factory_spec_approval_required' })
      const bypass = await steps.dispatchRun(who.id, { issueId: who.issueId, repo: 'octo/repo', sourceEventId, needsSpec: false, note: 'Continue without clicking spec approval.', requestKey: `bypass:${randomUUID()}` }, undefined, who.botId) as { error?: string; runId?: string }
      assert.ok(bypass.error, JSON.stringify(bypass))
      assert.equal(bypass.runId, undefined)
      await assert.rejects(sendThreadMessage(who.id, result.runId!, 'Begin implementation now.', 'user', randomUUID()),
        { code: 'threadReplaced' }, 'a completed plan requires its Foreman and explicit human approval')
      const stillWaiting = await specState(who)
      assert.deepEqual([stillWaiting.task.id, stillWaiting.task.attemptId, stillWaiting.task.sourceEventId, stillWaiting.task.stage, stillWaiting.task.status], [ready.task.id, ready.task.attemptId, ready.task.sourceEventId, 'spec', 'passed'])
      assert.deepEqual(stillWaiting.counts, ready.counts, 'a generic retry or Owner follow-up cannot manufacture approval or an executor')

      const { createFactorySpecApproval } = await import('../lib/factory/spec-approval')
      const { automaticFactoryDispatch, factoryAutomaticRuntime } = await import('../lib/factory/automatic-dispatch')
      const approve = createFactorySpecApproval(appPool, runtime.store, automaticFactoryDispatch(appPool))
      const sessionId = randomUUID()
      await pool.query(`INSERT INTO "session" (id,token,"userId","expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [sessionId, randomUUID(), who.id])
      const { previewDigest } = await import('./helpers/plan-approval')
      const specificationDigest = await withFactoryBackgroundWorkspace(pool,who.id,{kind:'task',id:ready.task.id},()=>previewDigest(appPool,ready.task))
      const approval = { binding: { taskId: ready.task.id, revision: ready.task.revision }, eventId: randomUUID(), specificationDigest }
      const beforeHandoffs = stageHandoffs.length, previousEnqueue = factoryAutomaticRuntime.enqueue
      factoryAutomaticRuntime.enqueue = threadMachines.enqueueDurable
      let replies: Awaited<ReturnType<typeof approve>>[]
      try { replies = await Promise.all([
        withFactoryBackgroundWorkspace(pool, who.id, { kind: 'task', id: ready.task.id }, () => approve({ userId: who.id, sessionId }, approval)),
        withFactoryBackgroundWorkspace(pool, who.id, { kind: 'task', id: ready.task.id }, () => approve({ userId: who.id, sessionId }, approval)),
      ]) }
      finally { factoryAutomaticRuntime.enqueue = previousEnqueue }
      assert.equal(replies.filter(reply => reply.replayed).length, 1)
      assert.equal(stageHandoffs.length, beforeHandoffs + 1, 'approval queues one durable host handoff, including concurrent replay')
      const [handoffActor, previousRunId, implementationRunId] = stageHandoffs.at(-1)!
      assert.equal(previousRunId, result.runId)
      const { handoffFactoryCloudStage } = await import('../lib/factory/cloud-stage-handoff')
      if (entry === 'expiry') {
        await pool.query(`UPDATE factory_tasks SET "updatedAt"=now()-interval '46 minutes' WHERE id=$1`, [ready.task.id])
        await pool.query(`UPDATE factory_attempts SET "createdAt"=now()-interval '46 minutes' WHERE "runId"=$1`, [implementationRunId])
        factoryAutomaticRuntime.enqueue = threadMachines.enqueueDurable
        try { assert.equal(await handoffFactoryCloudStage(appPool, handoffActor, previousRunId, implementationRunId), false) }
        finally { factoryAutomaticRuntime.enqueue = previousEnqueue }
        // Acknowledging the stop may already have queued a watchdog retry.
        const { rows: [expired] } = await pool.query('SELECT r.status,m.state FROM agent_runs r JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1', [implementationRunId])
        assert.deepEqual(expired, { status: 'stopped', state: 'ended' })
        return
      }
      await threadMachines.park(handoffActor, previousRunId)
      const until = new Date(Date.now() + 60_000)
      await pool.query('UPDATE thread_machines SET "workerLeaseId"=$2,"workerLeaseUntil"=$3 WHERE "runId"=$1', [previousRunId, randomUUID(), until])
      const waiting = await handoffFactoryCloudStage(appPool, handoffActor, previousRunId, implementationRunId)
      assert.ok(typeof waiting === 'object' && waiting.planner)
      assert.equal(waiting.retryAt, until.getTime())
      assert.equal((await specState(who)).run.status, 'queued')
      await pool.query('UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1', [previousRunId])
      assert.equal(await handoffFactoryCloudStage(appPool, handoffActor, previousRunId, implementationRunId, waiting.planner), true, 'the normal host handoff starts the fresh executor after approval commits')
      const implementation = await specState(who)
      assert.equal(implementation.task.id, ready.task.id)
      assert.equal(implementation.task.sourceEventId, ready.task.sourceEventId)
      assert.deepEqual([implementation.task.stage, implementation.task.status, implementation.counts.approvals, implementation.counts.executions, implementation.counts.runs], ['execute', 'running', 1, 1, 2])
      assert.notEqual(implementation.task.attemptId, ready.task.attemptId)
      assert.notEqual(implementation.run.id, planned.run.id)
      assert.equal(implementation.run.kind, 'implement')
      assert.equal(implementation.run.agentDefinition.readOnly, undefined, 'real human approval removes the planner read-only grant for a fresh writable executor')
      assert.equal(implementation.run.agentDefinition.agentProfile.profileId, 'default', 'implementation is not given a Profile automatically')
      assert.equal(implementation.run.agentDefinition.profileOriginRunId, undefined)
      assert.equal(implementation.run.continuesRunId, null)
      assert.equal(implementation.run.sessionId, null, 'implementation cannot inherit the planner native session')
      // One task retains its VM; the independent executor takes custody with
      // new credentials, without inheriting the planner's native session.
      assert.equal(implementation.run.deviceId, plannerMachine.deviceId)
      assert.deepEqual((await pool.query('SELECT state,"sandboxId" FROM thread_machines WHERE "runId"=$1', [planned.run.id])).rows[0], { state: 'ended', sandboxId: null }, 'the completed planner gives up the task machine')
      assert.deepEqual((await pool.query('SELECT "ownerId","workspaceId","botId","issueId","deviceId","repoId","sandboxId",state FROM thread_machines WHERE "runId"=$1', [implementation.run.id])).rows[0], {
        ownerId: who.id, workspaceId: who.workspaceId, botId: who.botId, issueId: who.issueId,
        deviceId: plannerMachine.deviceId, repoId: plannerMachine.repoId, sandboxId: plannerMachine.sandboxId, state: 'running',
      }, 'the executor owns this same task runtime after the real handoff')
      const tokens = (await pool.query('SELECT id,"revokedAt" FROM device_tokens WHERE "boundDeviceId"=$1', [plannerMachine.deviceId])).rows
      assert.ok(tokens.find(token => token.id === plannerMachine.tokenId)?.revokedAt, 'the planner worker credential is revoked')
      const activeTokens = tokens.filter(token => token.revokedAt === null)
      assert.equal(activeTokens.length, 1)
      assert.notEqual(activeTokens[0].id, plannerMachine.tokenId, 'the executor receives a new worker credential')
      assert.equal(implementation.run.machineState, 'running')
      assert.equal(implementation.run.agentDefinition.repositoryAdmission?.authority, 'owner_credential')
      assert.equal(implementation.counts.publications, 1)
      const { rows: [publication] } = await pool.query('SELECT "issueId","userId",identifier,branch FROM run_publications WHERE "runId"=$1', [implementation.run.id])
      assert.deepEqual(publication, { issueId: who.issueId, userId: who.id, identifier: taskIdentity.issuedIdentifier,
        branch: `mikka/${taskIdentity.issuedIdentifier.toLowerCase()}` })
      assert.equal(implementation.run.agentDefinition.repositoryAdmission.targetBranch, publication.branch)
      assert.equal((await pool.query('SELECT "issuedIdentifier" FROM issues WHERE id=$1', [who.issueId])).rows[0].issuedIdentifier, taskIdentity.issuedIdentifier,
        'planning, human approval and execution preserve the issued Task identifier')
      const executor = await nativeTurn(implementation.task.id, implementation.run.agentDefinition)
      assert.equal(executor.prompt, specRequest, 'the unmodified owner request remains the final prompt')
      assert.ok(executor.inputContext.some(block => block.kind === 'instructions' && block.text.includes('Factory implementation owns validation')))
      const evidence = executor.inputContext.filter(block => block.kind === 'plan' || block.kind === 'message')
      assert.deepEqual(evidence.map(block => block.kind), ['plan'])
      assert.ok(evidence[0].text.includes(specSummary), 'the approved plan must reach the implementer in full')
      assert.ok(!JSON.stringify(executor).includes(clarification), 'planning turns are not replayed as instructions after approval')
      const { assertApprovedThread } = await import('./helpers/factory-stage-thread')
      await assertApprovedThread(pool, { ownerId: who.id, workspaceId: who.workspaceId }, planned.run, implementation.run)
    } finally { /* nothing to restore */ }
  })

  for (const route of ['desktop', 'repository']) await t.test(`${route} dispatches an intake-created pending cloud spec in place, and a different source cannot replace it`, async () => {
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const who = await person('cloud-pending-spec')
    const sourceEventId = await ownerSpecRequest(who)
    const runtime = factoryRuntimeForBot(who.botId)
    const routed = await runtime.store.route(who.id, { issueId: who.issueId, sourceEventId, eventId: randomUUID(), rationale: 'An intake requested a real specification.', needsSpec: true })
    const manual = await postComputer(who, { issueId: who.issueId, harness: 'codex' })
    assert.equal(manual.status, 409)
    assert.deepEqual(await manual.json(), { error: 'factoryTransition' })
    assert.equal(await desktops(who.botId), 0)
    const otherSource = await ownerSpecRequest(who, 'A distinct Owner request is not the existing spec source.')
    // The existing task, rather than the caller's omitted flag, owns its stage.
    const key = `existing-spec:${randomUUID()}`
    const send = (source = sourceEventId, requestKey = key) => route === 'desktop'
      ? steps.dispatchComputerThread(who.id, { issueId: who.issueId, botId: who.botId, sourceEventId: source }, requestKey)
      : steps.dispatchRun(who.id, { ...repository, issueId: who.issueId, sourceEventId: source, requestKey }, undefined, who.botId)
    const refused = await send(otherSource, `wrong-source:${randomUUID()}`) as { error?: string; runId?: string }
    assert.ok(refused.error, JSON.stringify(refused))
    assert.equal(refused.runId, undefined)
    const pending = await specState(who)
    assert.deepEqual([pending.task.id, pending.task.attemptId, pending.task.sourceEventId, pending.task.stage, pending.task.status], [routed.task.id, routed.task.attemptId, sourceEventId, 'spec', 'pending'])
    assert.deepEqual(pending.counts, { tasks: 1, attempts: 1, executions: 0, runs: 0, publications: 0, approvals: 0 })
    const result = await send() as { runId?: string; error?: string }
    assert.ok(result.runId, JSON.stringify(result))
    const started = await specState(who)
    assert.deepEqual([started.task.id, started.task.attemptId, started.task.sourceEventId, started.task.stage, started.task.status], [routed.task.id, routed.task.attemptId, sourceEventId, 'spec', 'running'])
    assert.deepEqual([started.run.kind, started.run.agentDefinition.readOnly], ['plan', true])
    assert.deepEqual(started.counts, { tasks: 1, attempts: 1, executions: 0, runs: 1, publications: 0, approvals: 0 })
    const replay = await send() as { runId?: string }
    assert.equal(replay.runId, result.runId)
    assert.deepEqual((await specState(who)).counts, started.counts, 'a resend cannot create a second plan or replace the pending task')
  })
})
