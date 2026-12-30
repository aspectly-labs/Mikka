import { resourceBoundDispatchConstructor, resourceBoundReconcilerConstructor } from './helpers/factory-resource-boundary'
// Real PostgreSQL, model preference admission, completion and claim. Only the
// provider catalogue and Next's request-scoped `after` are replaced; Coordinator
// wakes are observed without running a separate inbox consumer. Provider
// signals stand for terminal adapter events after their native short retries;
// this suite never sends a paid model request or fabricates a worker snapshot.
import assert from 'node:assert/strict'
import { threadBranchMessage } from './support/thread-branch-fixture'
import { randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { runAssignmentSchema, STANDALONE_THREAD_HEADER, MODEL_CREDENTIAL_HEADER, PROJECT_ENVIRONMENT_HEADER, RECOVERY_WORKTREE_HEADER, REPO_ORIGIN_HEADER, MIN_DAEMON_VERSION } from '@mikka/protocol/device'
import { POLICY_SNAPSHOT_HEADER, POLICY_SNAPSHOT_VERSION } from '@mikka/protocol/policy-snapshot'
import type { ProviderFailure } from '@mikka/protocol/provider-failure'
import { normalizeRepository } from '@mikka/protocol/repository'
import { emptyRunReport } from '@mikka/protocol/run'
import { dbUrl, seedBoundBot, seedPersonalWorkspace, seedProjectTasks, seedWorkspace } from './support/workspace-admin-db'
import { cleanLocalRunFixture, localRunFixture } from './support/local-run-fixture'
import { ALLOWED_MODEL, codexWithModel, seedAllowedModel } from './support/allowed-model'
import { isolateCoordinatorWakes } from './support/coordinator-wake'
import { addFactoryVisualEvidence } from './helpers/factory-visual-evidence'
import { threadPromptView } from '../lib/thread-prompt'
import { assignTaskEnvironment } from './helpers/run-project-resources'

test('provider failure continues the same task through its own Agent\'s authorized preferred models, never the other Agent\'s', { skip: !dbUrl }, async t => {
  const names = ['WORKSPACE_SECRETS_KEY', 'BETTER_AUTH_SECRET', 'MIKKA_BYOS_ENABLED', 'MIKKA_CLOUD_COMPUTER_TASKS', 'MIKKA_FACTORY_ROUTING_ENABLED', 'MIKKA_LITELLM_URL', 'MIKKA_LITELLM_MASTER_KEY'] as const
  const saved = new Map(names.map(name => [name, process.env[name]]))
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  // Policy snapshots sign with this secret; CI provides one, local runs get a test-only value.
  process.env.BETTER_AUTH_SECRET ??= randomBytes(32).toString('hex')
  process.env.MIKKA_BYOS_ENABLED = '1'
  process.env.MIKKA_LITELLM_URL = 'https://models.example.test/v1'
  process.env.MIKKA_LITELLM_MASTER_KEY = 'synthetic-provider-fallback'
  delete process.env.MIKKA_CLOUD_COMPUTER_TASKS
  delete process.env.MIKKA_FACTORY_ROUTING_ENABLED
  const next = await import('@/lib/server-runtime/server')
  let captureAfter: (() => Promise<void>)[] | undefined
  mock.module('@/lib/server-runtime/server', { namedExports: { RouteRequest: next.RouteRequest, RouteResponse: next.RouteResponse,
    after: (work: () => Promise<void>) => { captureAfter?.push(work) },
  } })
  const coordinator = await isolateCoordinatorWakes(t)
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const keys = await import('../lib/model-api-keys')
  const order = await import('../lib/model-order')
  const { entryKey } = await import('../lib/model-order-plan')
  const { resolveModelDispatch } = await import('../lib/model-dispatch')
  const { chooseLocalRunModel } = await import('../lib/computer/run-model')
  const { queueRun } = await import('../lib/agent-runs')
  const { factoryRunModel } = await import('../lib/agent-runs-dispatch')
  const { AgentProfileStore, assertProfileSelection, parseAgentProfile, agentProfileDigest } = await import('../lib/factory/agent-profile')
  const { persistRunCompletion } = await import('../lib/run-publications')
  const { recoverProviderFailure, providerContinuationMatches } = await import('../lib/run-provider-fallback')
  const { providerContinuationNote } = await import('../lib/run-retry')
  const claimRoute = await import('../app/v1/devices/[deviceId]/runs/[runId]/claim/route')
  const users: string[] = []
  t.after(async () => {
    await coordinator.flush()
    for (const name of names) {
      const value = saved.get(name)
      if (value === undefined) delete process.env[name]; else process.env[name] = value
    }
    try {
      await pool.query('DELETE FROM run_messages WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM model_order_entries WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM model_order_settings WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM factory_agent_profiles WHERE "ownerId" = ANY($1)', [users])
      await cleanLocalRunFixture(pool, users)
    } finally {
      await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
    }
  })

  type Harness = 'claude_code' | 'codex'
  type Entry = { harness: Harness; model: string; source: { kind: 'api_key'; keyId: string } }
  const harnesses = (items: Harness[]) => JSON.stringify(items.map(harness => ({ harness, installed: true, toolApproval: true })))
  const { person, task, addKey } = await localRunFixture(pool, users, 'provider-fallback')
  const entry = (harness: Harness, model: string, keyId: string): Entry => ({ harness, model, source: { kind: 'api_key', keyId } })
  type Person = Awaited<ReturnType<typeof person>>
  const scope = (p: Person) => ({ ownerId: p.id, workspaceId: p.workspaceId, botId: p.botId })
  /** Use the same add/remove/reorder operations as Settings; no SQL snapshot edits. */
  const preferences = async (p: Person, entries: (Entry | { harness: Harness; model: string; source: { kind: 'subscription'; connectionId: string } })[]) => {
    await order.changeOrder(pool, scope(p), { kind: 'location', location: 'local' })
    await order.changeOrder(pool, scope(p), { kind: 'add', entries })
    const wanted = new Set(entries.map(entryKey))
    for (const existing of (await order.readOrder(pool, scope(p))).entries)
      if (!wanted.has(entryKey(existing))) await order.changeOrder(pool, scope(p), { kind: 'remove', id: existing.id })
    const stored = (await order.readOrder(pool, scope(p))).entries
    await order.changeOrder(pool, scope(p), { kind: 'reorder', ids: entries.map(item => stored.find(candidate => entryKey(candidate) === entryKey(item))!.id) })
  }
  const savedRole = async (p: Person, harness: Harness, issueId: string, kind: 'frozen' | 'contentOnly') => {
    // Current writes strip routing fields. Restore an older definition and verify its selection before admission.
    const definition = parseAgentProfile({ name: 'Saved role', harness, effort: 'high', instructions: 'Review carefully.' })
    const profile = await new AgentProfileStore(pool).create(scope(p), definition)
    await pool.query('UPDATE factory_agent_profiles SET definition=$2,digest=$3 WHERE id=$1', [profile.id, definition, agentProfileDigest(definition, [])])
    const selection = await factoryRunModel(p.id, p.botId, p.agents[harness], {}, undefined, profile.id, 'execute', issueId)
    assert.ok(selection.agentProfile)
    if (kind === 'frozen') {
      delete selection.agentProfile.contentOnly
      selection.agentProfile.effort = 'high'
    }
    await assertProfileSelection(pool, scope(p), selection.agentProfile)
    return selection
  }
  const running = async (p: Person, harness: Harness = 'claude_code', options: { asked?: string; pinned?: boolean; profile?: 'frozen' | 'contentOnly' } = {}) => {
    const issueId = await task(p.id, p.workspaceId)
    // Omitting `asked` is what makes a normal chooser preference-driven. The
    // required model argument to queueRun alone would mean an explicit pick.
    const selected = options.profile ? await savedRole(p, harness, issueId, options.profile)
      : await chooseLocalRunModel(pool, scope(p), { id: p.agents[harness], deviceId: p.deviceId, harness }, options.asked)
    assert.ok(!('error' in selected), JSON.stringify(selected))
    const { runId } = await queueRun(p.id, {
      issueId, agentId: p.agents[harness], repo: p.remote, ...selected,
      ...(options.pinned ? { pinnedDeviceId: p.deviceId } : {}),
    }, p.botId)
    // Device lifecycle fields are the only run fields seeded after admission.
    await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"worktreePath"=$3,
      "startedAt"=now(),"leaseExpiresAt"=now()+interval '5 minutes' WHERE id=$1`, [runId, `session-${runId}`, `/tmp/provider-${runId}`])
    return runId
  }
  const row = async (runId: string) => (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [runId])).rows[0]
  const children = async (runId: string) => (await pool.query('SELECT * FROM agent_runs WHERE "retryOf"=$1', [runId])).rows
  const events = async (runId: string) => (await pool.query('SELECT kind,"dedupeKey",payload FROM coordinator_events WHERE "runId"=$1 ORDER BY "createdAt"', [runId])).rows
  const end = (p: Person, runId: string, failure: ProviderFailure) => persistRunCompletion(p.id, runId, {
    stopReason: 'provider_failure', report: { ...emptyRunReport('The model provider could not serve the request.'), providerFailure: failure },
  })
  const claim = async (p: Person, runId: string, options: { snapshot?: boolean; standalone?: boolean } = {}) => {
    const response = await claimRoute.POST(new Request(`https://mikka.test/v1/devices/${p.deviceId}/runs/${runId}/claim`, {
      method: 'POST', headers: { 'x-mikka-device-session': '1', 'x-mikka-client-version': MIN_DAEMON_VERSION, authorization: `Bearer ${p.token}`,
        [REPO_ORIGIN_HEADER]: '1', [MODEL_CREDENTIAL_HEADER]: '1', [PROJECT_ENVIRONMENT_HEADER]: '1', [RECOVERY_WORKTREE_HEADER]: '1',
        ...(options.standalone ? { [STANDALONE_THREAD_HEADER]: '1' } : {}),
        ...(options.snapshot ? { [POLICY_SNAPSHOT_HEADER]: POLICY_SNAPSHOT_VERSION } : {}) },
    }), { params: Promise.resolve({ deviceId: p.deviceId, runId }) })
    const body = await response.text()
    assert.equal(response.status, 200, body)
    return options.standalone ? runAssignmentSchema.parse(JSON.parse(body)) : JSON.parse(body)
  }
  const balance: ProviderFailure = { kind: 'balance', retryable: false, status: 402, code: 'payment_required' }
  const modelFailure: ProviderFailure = { kind: 'model', retryable: false, status: 404, code: 'model_not_found' }
  const twoModels = async (label: string, sameHarness = false, anotherKey = false) => {
    const p = await person(label)
    const sharedKey = sameHarness && !anotherKey
    const first = await addKey(p.id, 'anthropic', sharedKey ? ['fixture-claude-a', 'fixture-model-b'] : ['fixture-claude-a'])
    const second = sharedKey ? first : await addKey(p.id, sameHarness ? 'deepseek' : 'openai', ['fixture-model-b'])
    const entries = [entry('claude_code', 'fixture-claude-a', first.id), entry(sameHarness ? 'claude_code' : 'codex', 'fixture-model-b', second.id)]
    await preferences(p, entries)
    return { p, first, second, entries }
  }

  for (const harness of ['codex', 'claude_code'] as const) {
    await t.test(`standalone ${harness} claims, submits and resumes an isolated workspace without a publication`, async () => {
      const { p, entries } = await twoModels('standalone-device')
      const { seedNativeThread, resumeNativeWorker } = await import('./support/native-thread')
      const { sendThreadMessage } = await import('../lib/thread-continue')
      const { requestRunStop } = await import('../lib/agent-runs')
      const { threadId } = await seedNativeThread({ id: p.id }, p.workspaceId, {
        expectedOwnerId: p.id, expectedWorkspaceId: p.workspaceId, requestId: randomUUID(),
        message: 'Inspect this workspace', machine: { kind: 'device', deviceId: p.deviceId, agentId: p.agents[harness] },
        model: { id: entries.find(item => item.harness === harness)!.model },
      })
      const { rows: [root] } = await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1 AND "userId"=$2', [threadId, p.id])
      const turns = async () => (await pool.query(`SELECT a."runId", a.status, a.stage, a.id=t."attemptId" AS current
        FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id
        WHERE t."threadId"=$1 AND t."userId"=$2 AND t."issueId" IS NULL ORDER BY a.position`, [threadId, p.id])).rows
      const delegated = { runId: null, stage: 'clarify', status: 'passed', current: false }
      assert.deepEqual(await turns(), [delegated, { runId: root.id, stage: 'execute', status: 'pending', current: true }])
      const first = await claim(p, root.id, { standalone: true })
      assert.deepEqual(await turns(), [delegated, { runId: root.id, stage: 'execute', status: 'running', current: true }])
      assert.equal(first.harness, harness)
      assert.equal(first.threadId, threadId)
      assert.equal(first.issueId, null)
      assert.equal(first.pushBranch, undefined)
      assert.equal(first.remoteUrl, undefined)
      const sessionId = randomUUID()
      const { PATCH } = await import('../app/v1/runs/[runId]/route')
      const started = await PATCH(new Request(`https://mikka.test/v1/runs/${root.id}`, {
        method: 'PATCH', headers: { 'x-mikka-device-session': '1', 'x-mikka-client-version': MIN_DAEMON_VERSION,
          authorization: `Bearer ${p.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'running', sessionId }),
      }), { params: Promise.resolve({ runId: root.id }) })
      assert.equal(started.ok, true)
      const requestId = randomUUID()
      const addNote = () => sendThreadMessage(p.id, root.id, 'Also check the output', 'user', requestId)
      assert.deepEqual(await addNote(), { runId: root.id, continued: false })
      assert.deepEqual(await addNote(), { runId: root.id, continued: false })
      const { threadDeliveryView, cancelQueuedThreadReply } = await import('../lib/thread-delivery-queue')
      const { queued } = await threadDeliveryView(appPool, p.id, root.id, root.id)
      assert.deepEqual(queued.map(item => item.text), ['Also check the output'])
      assert.equal(await cancelQueuedThreadReply(appPool, p.id, root.id, queued[0]!.id), 'cancelled')
      if (harness === 'codex') {
        await pool.query(`UPDATE devices SET harnesses=jsonb_set(harnesses,'{1,activeTurnSteer}','true') WHERE id=$1`, [p.deviceId])
        const steer = await sendThreadMessage(p.id, root.id, 'Use the existing output', 'user', randomUUID(), 'steer')
        assert.deepEqual(steer, { runId: root.id, continued: false })
      }
      const completed = await persistRunCompletion(p.id, root.id, {
        stopReason: 'submitted', report: { ...emptyRunReport('Inspected'),
          safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() } },
      }, p.deviceId)
      assert.equal(completed?.publicationPending, false)
      assert.equal((await row(root.id)).status, 'succeeded')
      assert.equal((await row(root.id)).leaseExpiresAt, null)
      const message = 'Continue\n\n## More work in this thread\n\nQuoted text\n\n---\n\nKeep this too'
      const second = await resumeNativeWorker(p.id, root.id, message, randomUUID())
      const resumed = await claim(p, second.runId, { standalone: true })
      assert.equal(resumed.threadId, threadId)
      assert.equal(resumed.repoId, first.repoId)
      assert.equal(resumed.harness, harness)
      assert.equal(resumed.continuesRunId, root.id)
      assert.equal(resumed.resumeSessionId, sessionId)
      assert.equal(resumed.followUp, message)
      const { reclaimLostRuns } = await import('../lib/run-leases')
      await pool.query(`UPDATE agent_runs SET "leaseExpiresAt"=now()-interval '1 minute' WHERE id=$1`, [second.runId])
      await Promise.all([reclaimLostRuns(p.id), reclaimLostRuns(p.id)])
      const retries = await children(second.runId)
      assert.equal(retries.length, 1)
      const retry = retries[0]
      assert.equal(retry.thread_id, threadId)
      assert.equal(retry.deviceId, p.deviceId)
      assert.equal(retry.issueId, null)
      assert.equal(retry.botId, p.botId)
      const recovered = await claim(p, retry.id, { standalone: true })
      assert.equal(recovered.continuesRunId, second.runId)
      assert.equal(recovered.repoId, first.repoId)
      assert.equal(recovered.requireWorktreeContinuation, true)
      assert.deepEqual((await requestRunStop(p.id, root.id)).stoppedRunIds, [retry.id])
      await persistRunCompletion(p.id, retry.id, { stopReason: 'cancelled' }, p.deviceId)
      assert.equal((await row(retry.id)).status, 'cancelled')
      assert.deepEqual(await turns(), [
        delegated,
        { runId: root.id, stage: 'execute', status: 'passed', current: false },
        delegated,
        { runId: second.runId, stage: 'execute', status: 'failed', current: false },
        { runId: retry.id, stage: 'execute', status: 'cancelled', current: true },
      ])
      assert.equal((await pool.query('SELECT 1 FROM run_publications WHERE "userId"=$1', [p.id])).rowCount, 0)
      assert.equal((await pool.query('SELECT 1 FROM issues WHERE "workspaceId"=$1', [p.workspaceId])).rowCount, 0)
    })
  }

  await t.test('a direct thread keeps the selected model and exposes a terminal provider failure without a phantom fallback', async () => {
    const { p, entries } = await twoModels('standalone-pinned-provider', true)
    const { seedNativeThread, resumeNativeWorker } = await import('./support/native-thread')
    const { threadId } = await seedNativeThread({ id: p.id }, p.workspaceId, {
      expectedOwnerId: p.id, expectedWorkspaceId: p.workspaceId, requestId: randomUUID(),
      message: 'Explain the last edit', machine: { kind: 'device', deviceId: p.deviceId, agentId: p.agents.claude_code },
      model: { id: entries[0].model },
    })
    const { rows: [root] } = await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1 AND "userId"=$2', [threadId, p.id])
    await claim(p, root.id, { standalone: true })
    const failed = () => persistRunCompletion(p.id, root.id, {
      stopReason: 'provider_failure',
      report: { ...emptyRunReport('Model unavailable'), providerFailure: { kind: 'unavailable', retryable: true, status: 503, code: 'server_error' } },
    }, p.deviceId)
    await failed()
    await failed()
    const original = await row(root.id)
    assert.equal(original.status, 'failed')
    assert.equal(original.report.providerFailure.status, 503)
    assert.equal(original.report.modelFallback, undefined)
    assert.equal(await recoverProviderFailure(pool, p.id, root.id), null)
    assert.deepEqual(await children(root.id), [])
    const turns = async () => (await pool.query(`SELECT t.id, t.status, a."runId"
      FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id AND a.id=t."attemptId"
      WHERE t."threadId"=$1 AND t."userId"=$2 AND t."issueId" IS NULL`, [threadId, p.id])).rows
    const [before] = await turns()
    assert.ok(['blocked', 'failed'].includes(before.status))
    assert.equal(before.runId, root.id)
    const next = await resumeNativeWorker(p.id, root.id, 'Try the same request again', randomUUID())
    assert.notEqual(next.runId, root.id)
    assert.deepEqual(await turns(), [{ id: before.id, status: 'pending', runId: next.runId }])
    assert.equal((await row(next.runId)).agentDefinition.model, original.agentDefinition.model)
    await failed()
    assert.deepEqual(await turns(), [{ id: before.id, status: 'pending', runId: next.runId }])
  })

  for (const stage of ['monitor', 'clarify', 'approval', 'publish'])
    await t.test(`provider failure cannot restart Factory ${stage} on the next preferred model`, async () => {
      const { p } = await twoModels(`provider-blocked-${stage}`, true)
      const runId = await running(p)
      const { issueId } = await row(runId)
      // The real run is already bound. Moving its existing stage out of a
      // worker stage must prevent the next model from acquiring that attempt.
      const changed = await pool.query(`WITH prior AS (
        UPDATE factory_attempts SET stage=$2 WHERE "runId"=$1 RETURNING "taskId",id
      ) UPDATE factory_tasks t SET stage=$2 FROM prior
        WHERE t.id=prior."taskId" AND t."attemptId"=prior.id AND t."userId"=$3 AND t."issueId"=$4`, [runId, stage, p.id, issueId])
      assert.equal(changed.rowCount, 1)
      await end(p, runId, balance)
      assert.equal((await row(runId)).report.modelFallback.state, 'blocked')
      assert.equal(await recoverProviderFailure(pool, p.id, runId), null)
      assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [issueId])).rowCount, 1)
    })

  for (const fault of ['missing binding', 'missing blueprint'] as const)
    await t.test(`provider recovery cannot promote a source with a ${fault}`, async () => {
      const { p } = await twoModels('provider-grant-' + fault.replace(' ', '-'), true)
      const runId = await running(p)
      const changed = fault === 'missing binding'
        ? await pool.query('UPDATE factory_attempts SET "runId"=NULL WHERE "runId"=$1', [runId])
        : await pool.query(`UPDATE factory_attempts SET output=output-'blueprint' WHERE "runId"=$1`, [runId])
      assert.equal(changed.rowCount, 1)
      await end(p, runId, balance)
      assert.equal((await row(runId)).report.modelFallback.state, fault === 'missing binding' ? 'stopped' : 'blocked')
      assert.equal(await recoverProviderFailure(pool, p.id, runId), null)
      assert.equal((await children(runId)).length, 0)
    })

  await t.test('a real Factory review keeps its candidate checkout SHA and frozen Project Environment across provider fallback', async () => {
    const { p, second } = await twoModels('provider-candidate-checkout', true)
    const [{ createFactoryStore }, { createFactoryDispatch: rawDispatch, factoryBinding }, { queueFactoryRun },
      { factoryCheckGates }, { factoryCheckIndependent }, { ensureDeviceRepository }, resources,
      { providerContinuationLaunchMatches }] = await Promise.all([
      import('../lib/factory/store'), import('../lib/factory/dispatch'), import('../lib/agent-runs'),
      import('../lib/factory/checks'), import('../lib/factory/check-independence'), import('../lib/device-repositories'),
      import('../lib/project-resources/store'), import('../lib/run-provider-fallback'),
    ])
    const issueId = await task(p.id, p.workspaceId), projectId = randomUUID(), epoch = randomUUID(), sha = 'c'.repeat(40)
    const environment = await resources.saveEnvironment(p.id, { workspaceId: p.workspaceId, name: 'Frozen candidate environment',
      configuration: { runtime: 'local', variables: { REVIEW_MODE: 'frozen' } },
      repositories: [{ key: normalizeRepository(p.remote).key, clone: 'start', baseBranch: 'environment-base', primary: true }] })
    const environmentBot = await seedBoundBot(pool, p.workspaceId, p.id, { environmentId: environment.id })
    try {
      await pool.query(`INSERT INTO workspace_projects(id,"userId","workspaceId",name,summary,description,status,priority,lead,team,"startDate","targetDate","issueIds",revision)
        VALUES($1,$2,$3,'Candidate checkout','','','planned','none','','','','','[]',1)`, [projectId, p.id, p.workspaceId])
      await (await import('../lib/resource-access/projects')).registerProjectAccess(p.id, projectId, p.workspaceId)
      await seedProjectTasks(pool, projectId, [issueId])
      await assignTaskEnvironment(pool, p.id, p.workspaceId, [issueId], environment.id)
      await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload)
        VALUES($1,$2,$3,$4,'user_message',$5,'{"text":"Review this exact candidate with the admitted environment"}')`, [epoch, p.id, environmentBot, issueId, `candidate-fallback:${epoch}`])
      const repo = await ensureDeviceRepository(p.id, p.deviceId, p.remote)
      const factory = createFactoryStore(pool, async (owner, id, tx) =>
        (await tx.query('SELECT 1 FROM issues WHERE id=$1 AND "userId"=$2', [id, owner])).rowCount === 1, environmentBot,
      { independent: factoryCheckIndependent, gates: factoryCheckGates })
      const routed = await factory.route(p.id, { issueId, sourceEventId: epoch, eventId: randomUUID(), rationale: 'Provider candidate checkout fixture' })
      const selected = await chooseLocalRunModel(pool, scope({ ...p, botId: environmentBot }), { id: p.agents.claude_code, deviceId: p.deviceId, harness: 'claude_code' })
      assert.ok(!('error' in selected))
      const dispatch = resourceBoundDispatchConstructor(rawDispatch)(pool, factory, (tx, owner, input, bot, context) =>
        queueFactoryRun(tx, owner, input, bot, context, undefined, { ...selected, readOnly: true }))
      const first = await dispatch(p.id, { binding: factoryBinding(routed.task), agentId: p.agents.claude_code, deviceRepoId: repo.id })
      const sessionId = `candidate-implementation-${first.runId}`
      await pool.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"startedAt"=now()-interval '1 second',"finishedAt"=now(),"sessionId"=$2,report=$3 WHERE id=$1`,
        [first.runId, sessionId, JSON.stringify({ ...emptyRunReport('Completed fixture candidate'), sourceCommit: sha, publish: { commit: sha }, verify: { status: 'passed' } })])
      await addFactoryVisualEvidence(pool, first.runId)
      let state = await factory.apply(p.id, first.binding, randomUUID(), { action: 'candidate', runId: first.runId,
        candidate: { sha, repository: p.remote, environment: `device:${p.deviceId}`, scope: `issue:${issueId}` } })
      state = await factory.apply(p.id, factoryBinding(state.task), randomUUID(), { action: 'finish', status: 'passed', reason: 'The implementation yielded the fixed candidate',
        evidence: [{ artifact: `run-report:${first.runId}`, kind: 'report', runId: first.runId, sessionId, candidateId: state.task.candidateId,
          sha, environment: `device:${p.deviceId}`, recordedAt: new Date().toISOString() }], output: {} })
      state = await factory.apply(p.id, factoryBinding(state.task), randomUUID(), { action: 'advance', stage: 'review', reason: 'Independent candidate review' })
      const check = await dispatch(p.id, { binding: factoryBinding(state.task), agentId: p.agents.claude_code, deviceRepoId: repo.id })
      await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=now(),"leaseExpiresAt"=now()+interval '5 minutes' WHERE id=$1`, [check.runId, `independent-review-${check.runId}`])
      const admitted = await row(check.runId)
      assert.equal(admitted.baseBranch, sha, 'real Factory dispatch selects the verified candidate, not the Project target branch')
      assert.equal(admitted.agentDefinition.projectExecution.baseBranch, 'environment-base')
      assert.equal(admitted.agentDefinition.projectExecution.environment.id, environment.id)
      await end(p, check.runId, modelFailure)
      const original = await row(check.runId)
      assert.equal(original.status, 'failed'); assert.equal(original.report.modelFallback.state, 'switched')
      const continued = await row(original.report.modelFallback.retryRunId)
      assert.equal(continued.agentDefinition.apiKey.keyId, second.id)
      assert.equal(continued.baseBranch, sha)
      assert.deepEqual(continued.agentDefinition.projectExecution, admitted.agentDefinition.projectExecution)
      assert.deepEqual(original.agentDefinition, admitted.agentDefinition)
      assert.equal(continued.retryOf, null, 'the real Factory adoption starts an independent check')
      assert.equal(continued.sessionId, null)
      assert.equal(await providerContinuationLaunchMatches(pool, original, continued), true)
      const assignment = await claim(p, continued.id)
      assert.equal(assignment.baseBranch, sha)
      assert.equal(assignment.projectEnvironment.id, environment.id)
      assert.equal(assignment.projectEnvironment.revision, environment.revision)
      assert.deepEqual(assignment.taskEnv, { REVIEW_MODE: 'frozen' })
      assert.equal(assignment.resumeSessionId, undefined)
      await recoverProviderFailure(pool, p.id, check.runId)
      assert.deepEqual((await row(check.runId)).report.modelFallback, original.report.modelFallback)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM factory_attempts WHERE "taskId"=$1 AND stage=\'review\'', [routed.task.id])).rows[0].n, 2)
    } finally {
      await workspacePool.query('DELETE FROM workspace_task_environments WHERE "environmentId"=$1', [environment.id])
      await workspacePool.query('DELETE FROM workspace_projects WHERE id=$1', [projectId])
      await workspacePool.query('DELETE FROM workspace_environments WHERE id=$1', [environment.id])
    }
  })

  await t.test('same-target automatic repair preserves a started native session after its Profile is archived', async () => {
    const [{ createFactoryStore }, { createFactoryDispatch: rawDispatch, factoryBinding }, { queueFactoryRun },
      { automaticFactoryDispatch }, { createFactoryReconciler: rawReconciler }, { factoryCheckGates }, { factoryCheckIndependent },
      { ensureDeviceRepository }] = await Promise.all([
      import('../lib/factory/store'), import('../lib/factory/dispatch'), import('../lib/agent-runs'),
      import('../lib/factory/automatic-dispatch'), import('../lib/factory/reconcile'), import('../lib/factory/checks'),
      import('../lib/factory/check-independence'), import('../lib/device-repositories'),
    ])
    const createFactoryDispatch = resourceBoundDispatchConstructor(rawDispatch)
    const createFactoryReconciler = resourceBoundReconcilerConstructor(rawReconciler)
    const p = await person('automatic-native-frozen-role'), issueId = await task(p.id, p.workspaceId), epoch = randomUUID()
    const harness = 'claude_code', light = 'claude-haiku-5-5'
    const credential = await addKey(p.id, 'anthropic', [light])
    await preferences(p, [entry(harness, light, credential.id)])
    const profiles = new AgentProfileStore(pool)
    const profile = await profiles.create(scope(p), { name: 'Native repair role', roles: ['implementation'],
      harness, model: { mode: 'inherit' }, effort: 'low', instructions: 'Keep this frozen responsibility through the existing repair path.' })
    const selected = await factoryRunModel(p.id, p.botId, p.agents[harness], {}, undefined, profile.id, 'execute', issueId)
    assert.equal(selected.model, light)
    assert.equal(selected.apiKeyId, credential.id)
    assert.equal(selected.modelDispatch?.entry?.source.kind, 'api_key')
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload)
      VALUES ($1,$2,$3,$4,'user_message',$5,'{"text":"Retry the existing implementation within its original authority"}')`,
    [epoch, p.id, p.botId, issueId, `cascade:${epoch}`])
    const repo = await ensureDeviceRepository(p.id, p.deviceId, p.remote)
    const factory = createFactoryStore(pool, async (owner, id, tx) =>
      (await tx.query('SELECT 1 FROM issues WHERE id=$1 AND "userId"=$2', [id, owner])).rowCount === 1, p.botId,
    { independent: factoryCheckIndependent, gates: factoryCheckGates })
    const routed = await factory.route(p.id, { issueId, sourceEventId: epoch, eventId: randomUUID(), rationale: 'Automatic repair transaction boundary fixture' })
    const dispatch = createFactoryDispatch(pool, factory, (tx, owner, input, bot, context) =>
      queueFactoryRun(tx, owner, input, bot, context, undefined, { ...selected, readOnly: true }))
    const first = await dispatch(p.id, { binding: factoryBinding(routed.task), agentId: p.agents[harness], deviceRepoId: repo.id })
    await pool.query(`UPDATE agent_runs SET status='failed',"stopReason"='agent_error',"startedAt"=now()-interval '1 second',
      "finishedAt"=now(),"sessionId"=$2,report=$3 WHERE id=$1`,
    [first.runId, `automatic-source-${first.runId}`, JSON.stringify(emptyRunReport('Synthetic terminal implementation failure'))])
    const original = await row(first.runId), automatic = automaticFactoryDispatch(pool)
    await profiles.archive(scope(p), profile.id, profile.version)
    const reconciler = createFactoryReconciler(pool, factory, undefined, {}, p.botId, automatic)
    await reconciler.run(p.id, first.runId)
    const { rows: [repaired] } = await pool.query(`SELECT r.* FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId"
      JOIN agent_runs r ON r.id=a."runId" WHERE t.id=$1`, [routed.task.id])
    assert.notEqual(repaired.id, first.runId)
    assert.equal(repaired.agentDefinition.model, light)
    assert.deepEqual(repaired.agentDefinition.agentProfile, original.agentDefinition.agentProfile)
    assert.equal(repaired.agentDefinition.profileOriginRunId, first.runId, 'only the DB-validated exact native origin exempts the old role')
    assert.equal(repaired.continuesRunId, first.runId)
    const { profileNativeSessionMatches } = await import('../lib/factory/profile-native-session')
    assert.equal(profileNativeSessionMatches(original.agentDefinition, repaired.agentDefinition), true)
    const assignment = await claim(p, repaired.id)
    assert.equal(assignment.effort, undefined, 'first claim still admits the frozen native role; a content-only Profile sets no effort')
  })

  await t.test('an untouched default order never moves a Claude Code thread to the Codex subscription: it stops with a coded reason', async () => {
    // Decision 2026-11-17-1800: a thread keeps one Agent for life. The default list's Codex
    // subscription is the other Agent's, so it is neither tried nor offered as a way out.
    const p = await person('provider-default-order')
    await addKey(p.id, 'anthropic', ['fixture-opus'])
    const { connectionId } = await seedAllowedModel(pool, p.id, { workspaceId: p.workspaceId })
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [p.deviceId, JSON.stringify([
      { harness: 'claude_code', installed: true, toolApproval: true }, ...codexWithModel,
    ])])
    // A location change leaves the real default preference list untouched.
    await order.changeOrder(pool, scope(p), { kind: 'location', location: 'local' })
    const preferred = await order.readOrder(pool, scope(p))
    assert.equal(preferred.customized, false)
    assert.deepEqual(preferred.entries.map(item => [item.harness, item.model]), [['claude_code', 'fixture-opus'], ['codex', ALLOWED_MODEL]])
    assert.deepEqual(preferred.entries[1].source, { kind: 'subscription', connectionId })
    assert.ok(preferred.entries.every(item => item.id.startsWith('default:') && !item.id.includes('\u0000')))

    const runId = await running(p)
    assert.deepEqual((await row(runId)).agentDefinition.modelDispatch.entry, preferred.entries[0])
    await end(p, runId, balance)
    const original = await row(runId)
    assert.equal((await children(runId)).length, 0, 'the Codex subscription is never admitted for a Claude Code thread')
    assert.equal(original.status, 'failed')
    assert.equal(original.stopReason, 'provider_failure')
    assert.equal(original.report.modelFallback.state, 'blocked')
    assert.deepEqual(original.report.modelFallback.reasons.map((item: { choice: { harness: string; model: string }; reason: string }) => [item.choice.harness, item.choice.model, item.reason]),
      [['claude_code', 'fixture-opus', 'balance']], 'the coded reason names only this thread\'s Agent')
    assert.ok(!original.report.modelFallback.card.description.includes(ALLOWED_MODEL), 'the card never offers the other Agent')
    assert.equal((await events(runId)).filter(event => event.payload.modelFallback?.state === 'blocked').length, 1, 'the person is told')
    await recoverProviderFailure(pool, p.id, runId)
    assert.equal((await children(runId)).length, 0)
    assert.deepEqual(await order.readOrder(pool, scope(p)), preferred, 'freezing and replay neither encode an id twice nor customize the list')
  })

  await t.test('402 on A with B only on the other Agent stops with a coded reason; the thread never switches Agent', async () => {
    const { p, first } = await twoModels('provider-balance-other-agent')
    const runId = await running(p)
    assert.equal((await row(runId)).agentDefinition.modelDispatch.entry.source.keyId, first.id)
    await end(p, runId, balance)
    const original = await row(runId)
    assert.equal((await children(runId)).length, 0, 'Codex never takes over a Claude Code thread')
    assert.equal(original.status, 'failed')
    assert.equal(original.stopReason, 'provider_failure')
    assert.deepEqual(original.report.providerFailure, balance)
    assert.equal(original.report.modelFallback.state, 'blocked')
    assert.equal(original.report.modelFallback.retryRunId, undefined)
    assert.deepEqual(original.report.modelFallback.reasons.map((item: { choice: { harness: string; model: string }; reason: string }) => [item.choice.harness, item.choice.model, item.reason]),
      [['claude_code', 'fixture-claude-a', 'balance']])
    assert.ok(!original.report.modelFallback.card.description.includes('fixture-model-b'))
    await Promise.all([end(p, runId, balance), recoverProviderFailure(pool, p.id, runId)])
    assert.equal((await children(runId)).length, 0, 'replay cannot switch the Agent either')
    assert.deepEqual((await row(runId)).report.modelFallback, original.report.modelFallback, 'a replay cannot replace the committed receipt')
    assert.equal((await events(runId)).filter(event => event.dedupeKey === `model_fallback:${runId}`).length, 0, 'no switch is announced')
  })

  for (const failure of [balance, modelFailure, { kind: 'auth', retryable: false, status: 401, code: 'invalid_api_key' }] as const)
    await t.test(`a ${failure.kind} failure cannot move a running Worker to another key on the same harness`, async () => {
      const { p, first, second } = await twoModels('provider-account-' + failure.kind, true, true)
      const runId = await running(p)
      assert.notEqual(first.id, second.id)
      assert.equal((await row(runId)).agentDefinition.apiKey.keyId, first.id)
      await end(p, runId, failure)
      await recoverProviderFailure(pool, p.id, runId)
      assert.equal((await row(runId)).report.modelFallback.state, 'blocked')
      assert.deepEqual(await children(runId), [])
    })

  await t.test('a model refusal follows preferences on the same key, keeps the worktree and session, and replay creates exactly one child', async () => {
    const { p, first, second } = await twoModels('provider-balance', true)
    const runId = await running(p)
    const admitted = await row(runId)
    assert.equal(admitted.agentDefinition.modelDispatch.mode, 'preference')
    assert.equal(admitted.agentDefinition.modelDispatch.entry.source.keyId, first.id)
    await end(p, runId, modelFailure)
    const original = await row(runId)
    const [continuation, ...extra] = await children(runId)
    assert.ok(continuation, 'the ordinary preference admission must produce a continuation')
    assert.equal(extra.length, 0)
    assert.equal(original.status, 'failed')
    assert.equal(original.stopReason, 'provider_failure')
    assert.deepEqual(original.report.providerFailure, modelFailure)
    assert.equal(original.report.modelFallback.state, 'switched')
    assert.equal(original.report.modelFallback.retryRunId, continuation.id)
    assert.equal(continuation.status, 'queued')
    assert.ok(original.promptTaskLength > 0)
    assert.deepEqual(threadPromptView(continuation.prompt, continuation.promptTaskStart, continuation.promptTaskLength),
      threadPromptView(original.prompt, original.promptTaskStart, original.promptTaskLength))
    for (const field of ['userId', 'botId', 'issueId', 'deviceId', 'deviceRepoId', 'attempt', 'kind', 'baseBranch'])
      assert.equal(continuation[field], original[field], field)
    assert.equal(continuation.agentDefinition.harness, 'claude_code', 'the thread keeps its Agent')
    assert.deepEqual(continuation.agentDefinition.apiKey, { keyId: second.id, model: 'fixture-model-b' })
    assert.equal(continuation.agentDefinition.modelDispatch.mode, 'preference')
    assert.equal(continuation.agentDefinition.modelDispatch.location, 'local')
    assert.equal(providerContinuationMatches(original, continuation), true)
    for (const field of ['requester', 'botId', 'botOwner', 'executionPrincipal', 'workspaceId', 'outputOwner', 'personalResourcePolicy'])
      assert.deepEqual(continuation.agentDefinition.executionIdentity[field], original.agentDefinition.executionIdentity[field], field)
    assert.equal(continuation.agentDefinition.executionIdentity.billingAccount.runtime.kind, 'local_device')
    assert.equal(continuation.agentDefinition.executionIdentity.billingAccount.runtime.resourceId, p.deviceId)

    await Promise.all([end(p, runId, modelFailure), end(p, runId, modelFailure), recoverProviderFailure(pool, p.id, runId)])
    assert.equal((await children(runId)).length, 1)
    assert.deepEqual((await row(runId)).report.modelFallback, original.report.modelFallback, 'a replay cannot replace the committed receipt')
    const switches = (await events(runId)).filter(event => event.dedupeKey === `model_fallback:${runId}`)
    assert.equal(switches.length, 1)
    assert.equal(switches[0].payload.retryRunId, continuation.id)

    const assignment = await claim(p, continuation.id)
    assert.equal(assignment.harness, 'claude_code')
    assert.equal(assignment.continuesRunId, runId)
    assert.equal(assignment.requireWorktreeContinuation, true)
    assert.equal(assignment.resumeSessionId, `session-${runId}`, 'the same Agent resumes its own session')
    assert.equal(assignment.followUp, providerContinuationNote())
    assert.ok(assignment.modelCredential, 'the continuation carries a gateway token for B')
    assert.equal(assignment.subscriptionBinding, undefined)
  })

  await t.test('the thread\'s own Agent\'s list is the only one tried; the other Agent\'s list is never a fallback', async () => {
    // Decision 2026-11-17-1800 (superseding 2026-11-05-0400): stored [codexA, codexB, claudeX]. A Claude Code thread
    // on claudeX that fails has nothing left on its own Agent, so it stops; codexA and codexB are not tried.
    const p = await person('provider-agent-order')
    const codexKey = await addKey(p.id, 'openai', ['fixture-codex-a', 'fixture-codex-b'])
    const claudeKey = await addKey(p.id, 'anthropic', ['fixture-claude-x'])
    await preferences(p, [entry('codex', 'fixture-codex-a', codexKey.id), entry('codex', 'fixture-codex-b', codexKey.id), entry('claude_code', 'fixture-claude-x', claudeKey.id)])
    await order.changeOrder(pool, scope(p), { kind: 'preferred', harness: 'claude_code' })
    const runId = await running(p)
    assert.equal((await row(runId)).agentDefinition.modelDispatch.entry.model, 'fixture-claude-x')
    await end(p, runId, balance)
    assert.equal((await children(runId)).length, 0, 'the Codex list is not a fallback')
    const receipt = (await row(runId)).report.modelFallback
    assert.equal(receipt.state, 'blocked')
    assert.deepEqual(receipt.reasons.map((item: { choice: { model: string } }) => item.choice.model), ['fixture-claude-x'])
  })

  for (const relation of ['fork', 'side'] as const) await t.test(`provider recovery stays in the ${relation} and leaves the primary Task unchanged`, async () => {
    const { spawnThread } = await import('../lib/thread-lifecycle')
    const { latestTaskRun } = await import('../lib/thread-dispatch')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const { p } = await twoModels(`provider-${relation}`, true)
    const primary = await running(p)
    const branch = await spawnThread({ id: p.id, [tokenWorkspace]: p.workspaceId }, primary, { relation,
      fromMessageId: relation === 'side' ? await threadBranchMessage(pool, p.id, primary) : undefined })
    assert.ok(branch)
    const source = await row(branch.id)
    assert.ok(source.thread_id)
    assert.notEqual(source.thread_id, (await row(primary)).thread_id)
    assert.equal(source.parentRunId, primary)
    assert.equal(source.threadRelation, relation)
    await pool.query(`UPDATE agent_runs SET status='running',"startedAt"=now() WHERE id=$1`, [branch.id])
    await end(p, branch.id, modelFailure)
    const retries = await children(branch.id)
    assert.equal(retries.length, 1)
    const [retry] = retries
    assert.equal(retry.thread_id, source.thread_id)
    assert.equal(retry.parentRunId, null)
    assert.equal((await latestTaskRun(pool, p.id, source.issueId))?.id, primary)
    assert.equal(retry.threadRelation, relation)
  })

  for (const status of [404, 429, 502]) await t.test(`terminal HTTP ${status} advances after native short retries, and the same harness resumes its session`, async () => {
    const { p, second } = await twoModels(`provider-transient-${status}`, true)
    const runId = await running(p)
    const failure: ProviderFailure = status === 404 ? { kind: 'model', retryable: false, status, code: 'model_not_found' }
      : { kind: 'unavailable', retryable: true, status, code: status === 429 ? 'rate_limit' : 'server_error' }
    await end(p, runId, failure)
    const original = await row(runId)
    const [continuation, ...extra] = await children(runId)
    assert.ok(continuation)
    assert.equal(extra.length, 0)
    assert.deepEqual(original.report.providerFailure, failure)
    if (status === 404) assert.equal((await order.orderView(pool, scope(p))).entries.find(entry => entry.model === original.agentDefinition.model)?.block, null, 'model refusal never marks the catalogue entry yellow')
    assert.equal(original.report.modelFallback.fallback, 'unavailable')
    assert.equal(continuation.agentDefinition.apiKey.keyId, second.id)
    assert.equal(continuation.attempt, original.attempt, 'provider retries do not spend the code repair budget')
    const assignment = await claim(p, continuation.id)
    assert.equal(assignment.continuesRunId, runId)
    assert.equal(assignment.resumeSessionId, `session-${runId}`)
    assert.equal(assignment.requireWorktreeContinuation, true)
  })

  await t.test('a Goal retains its original budget when an available model cannot replace its native state', async () => {
    const p = await person('provider-goal')
    const key = await addKey(p.id, 'openai', ['fixture-codex-a', 'fixture-codex-b'])
    await preferences(p, [entry('codex', 'fixture-codex-a', key.id), entry('codex', 'fixture-codex-b', key.id)])
    const runId = await running(p, 'codex')
    const goal = { id: randomUUID(), runId, objective: 'Verify the fixture', tokenBudget: 1_000 }
    await pool.query(`UPDATE agent_runs SET "agentDefinition"=jsonb_set("agentDefinition",'{codexGoal}',$2::jsonb) WHERE id=$1`, [runId, JSON.stringify(goal)])

    await end(p, runId, balance)
    assert.equal(await recoverProviderFailure(pool, p.id, runId), null)
    const stopped = await row(runId)
    assert.equal(stopped.stopReason, 'provider_failure')
    assert.deepEqual(stopped.agentDefinition.codexGoal, goal)
    assert.deepEqual(stopped.report.providerFailure, balance)
    assert.equal(stopped.report.modelFallback, undefined)
    assert.deepEqual(await children(runId), [])
  })

  const effortOffers = async (p: Person) => {
    const offer = (id: string, high: boolean) => ({ id, capabilities: { effort: { supported: true, low: { supported: true }, high: { supported: high } } } })
    const first = await addKey(p.id, 'deepseek', [offer('fixture-first', true), offer(ALLOWED_MODEL, false)])
    const second = await addKey(p.id, 'openai', [offer(ALLOWED_MODEL, true)])
    return { original: entry('codex', 'fixture-first', first.id), low: entry('codex', ALLOWED_MODEL, first.id), high: entry('codex', ALLOWED_MODEL, second.id) }
  }

  await t.test('only the owner can switch a started Profile to a fresh model and session', async t => {
    const { sendThreadMessage } = await import('../lib/thread-continue')
    const { resumeNativeWorker } = await import('./support/native-thread')
    const p = await person('manual-profile'), { original, high } = await effortOffers(p)
    await (await import('./support/github-app-stub')).connectFixtureRepository(t, pool, p.id, p.remote)
    await preferences(p, [original, high])
    const primary = await running(p, 'codex', { profile: 'contentOnly' })
    // A repairable error already has an active replacement. End this attempt
    // with exhausted recovery so the owner's model change is the next work.
    await persistRunCompletion(p.id, primary, { stopReason: 'device_lost', report: emptyRunReport('Recovery exhausted') })
    const { model, source } = high, requestId = randomUUID()
    await assert.rejects(sendThreadMessage(p.id, primary, 'Continue', 'user', requestId, undefined, { model, source }), { code: 'threadReplaced' })
    const send = () => resumeNativeWorker(p.id, primary, 'Continue', requestId, { model, source })
    const reply = await send()
    assert.deepEqual(await send(), reply)
    const next = (await row(reply.runId)).agentDefinition
    assert.deepEqual(next.agentProfile, { ...(await row(primary)).agentDefinition.agentProfile, targetEntry: next.modelDispatch.entry })
    assert.equal(next.profileOriginRunId, undefined)
    assert.equal(next.apiKey.keyId, source.keyId)
    const assigned = await claim(p, reply.runId)
    assert.equal(assigned.model, model)
    assert.equal(assigned.resumeSessionId, undefined)
  })

  await t.test('a manual switch keeps the frozen effort on the exact key despite a lower workspace default', async t => {
    const { spawnThread } = await import('../lib/thread-lifecycle')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const { sendThreadMessage } = await import('../lib/thread-continue')
    const p = await person('manual-effort')
    await (await import('./support/github-app-stub')).connectFixtureRepository(t, pool, p.id, p.remote)
    const { original, low, high } = await effortOffers(p)
    await preferences(p, [original, low, high])
    const primary = await running(p, 'codex', { profile: 'frozen' })
    const side = await spawnThread({ id: p.id, [tokenWorkspace]: p.workspaceId }, primary, { relation: 'side',
      fromMessageId: await threadBranchMessage(pool, p.id, primary) })
    assert.ok(side)
    assert.equal((await claim(p, side.id)).effort, 'high')
    await persistRunCompletion(p.id, side.id, { stopReason: 'device_lost', report: emptyRunReport('Recovery exhausted') })
    await order.changeOrder(pool, scope(p), { kind: 'effort', effort: 'low' })
    const { resumeNativeWorker } = await import('./support/native-thread')
    const pick = ({ model, source }: Entry) => resumeNativeWorker(p.id, side.id, 'Continue', randomUUID(), { model, source })
    await assert.rejects(sendThreadMessage(p.id, side.id, 'Continue', 'user', randomUUID(), undefined,
      { model: high.model, source: high.source }), { code: 'threadReplaced' })
    await assert.rejects(pick(low), { code: 'threadModelUnavailable' })
    const { runId } = await pick(high)
    assert.equal((await row(runId)).agentDefinition.apiKey.keyId, high.source.keyId)
    assert.equal((await claim(p, runId)).effort, 'high')
  })

  for (const scenario of ['key', 'content only', 'current seat', 'stale seat'] as const) await t.test(`provider switch checks the frozen effort on each exact offer (${scenario})`, async () => {
    const p = await person(`provider-effort-${scenario}`)
    const { original, low, high } = await effortOffers(p)
    const { connectionId } = await seedAllowedModel(pool, p.id, { workspaceId: p.workspaceId, deviceIds: [p.deviceId] })
    const seat = { harness: 'codex', model: ALLOWED_MODEL, source: { kind: 'subscription', connectionId } } as const
    const contentOnly = scenario === 'content only', stale = scenario === 'stale seat'
    const next = stale || scenario === 'current seat' ? seat : high
    await preferences(p, [original, low, next])
    const runId = await running(p, 'codex', { profile: contentOnly ? 'contentOnly' : 'frozen' })
    await pool.query('UPDATE byos_connections SET "modelCatalog"=$2 WHERE id=$1', [connectionId,
      { revision: stale ? '0' : '1', models: [ALLOWED_MODEL], effortSupport: { [ALLOWED_MODEL]: ['high'] } }])
    await order.changeOrder(pool, scope(p), { kind: 'effort', effort: 'low' })
    await end(p, runId, { kind: 'model', retryable: false, status: 404, code: 'model_not_found' })
    const receipt = (await row(runId)).report.modelFallback
    const retries = await children(runId)
    assert.equal((await pool.query('SELECT 1 FROM byos_bindings WHERE "consumerId"=$1', [p.agents.codex])).rowCount, 0)
    if (!contentOnly) {
      assert.equal(receipt.state, 'blocked')
      assert.deepEqual(retries, [])
      return
    }
    assert.equal(retries.length, 1)
    const [child] = retries, expected = low
    assert.deepEqual(child.agentDefinition.modelDispatch.entry.source, expected.source)
    assert.equal(child.agentDefinition.modelDispatch.effort, 'low')
    assert.equal(child.agentDefinition.agentProfile.effort, undefined)
    assert.deepEqual(receipt.attempted, [original, expected].map(item => encodeURIComponent(entryKey(item))))
    const assignment = await claim(p, child.id)
    assert.equal(assignment.model, ALLOWED_MODEL)
    assert.equal(assignment.effort, 'low')
  })

  await t.test('a provider switch rechecks Pro support on the selected key after a catalogue refresh', async () => {
    const { setChatModelSettings } = await import('../lib/bot-model-menu')
    const { NO_MODES } = await import('../lib/model-capabilities')
    const p = await person('provider-pro')
    const model = 'fixture-pro'
    const key = await addKey(p.id, 'openai', [{ id: ALLOWED_MODEL, capabilities: { effort: { supported: true, high: { supported: true } } } }, { id: model, capabilities: { pro: { supported: true } } }])
    const route = entry('codex', model, key.id)
    const capabilities = async () => (await order.orderCandidates(pool, scope(p)))
      .find(candidate => entryKey(candidate) === entryKey(route))?.capabilities
    await preferences(p, [
      { harness: 'codex', model: ALLOWED_MODEL, source: { kind: 'api_key', keyId: key.id } },
      route,
    ])
    await keys.setBotApiKeyChoice(pool, scope(p), p.botId, key.id, model)
    await setChatModelSettings(pool, scope(p), p.botId, { modes: { ...NO_MODES, pro: true } }, await capabilities())
    const runId = await running(p, 'codex')
    const pending = await running(p, 'codex')
    const frozen = await running(p, 'codex', { profile: 'frozen' })
    for (const id of [runId, pending, frozen]) {
      const before = (await row(id)).agentDefinition.modelDispatch
      assert.deepEqual(before.entry.source, route.source)
      assert.equal(before.pro, undefined)
    }
    await end(p, runId, modelFailure)
    const [continuation] = await children(runId)
    const after = continuation.agentDefinition.modelDispatch
    assert.deepEqual(after.entry.source, route.source)
    assert.equal(after.entry.model, model)
    assert.equal(after.pro, true)
    assert.equal(after.effort, undefined)
    assert.equal(after.serviceTier, undefined)
    assert.ok(providerContinuationMatches(await row(runId), continuation))
    await end(p, frozen, modelFailure)
    const [child] = await children(frozen)
    assert.equal(child.agentDefinition.agentProfile.effort, 'high')
    assert.equal(child.agentDefinition.modelDispatch.pro, true)
    assert.equal((await claim(p, child.id)).effort, undefined)

    await keys.refreshApiKeyModels(pool, p.id, key.id, {
      env: process.env, fetch: async () => Response.json({ data: [{ id: model }] }),
    })
    assert.equal((await capabilities())?.pro, false)
    await end(p, pending, modelFailure)
    assert.equal((await row(pending)).report.modelFallback.state, 'blocked')
    assert.deepEqual(await children(pending), [])
  })

  await t.test('an explicit model pick never switches automatically', async () => {
    const { p, first, entries } = await twoModels('provider-picked', true)
    await preferences(p, entries.toReversed())
    const runId = await running(p, 'claude_code', { asked: 'fixture-claude-a' })
    assert.equal((await row(runId)).agentDefinition.modelDispatch.mode, 'picked')
    await end(p, runId, balance)
    const original = await row(runId)
    assert.equal(original.report.modelFallback.state, 'picked')
    assert.deepEqual(original.report.modelFallback.attempted, [encodeURIComponent(entryKey(original.agentDefinition.modelDispatch.entry))],
      'an explicit pick cannot mark earlier preferences as attempted')
    assert.equal(original.agentDefinition.apiKey.keyId, first.id)
    assert.equal((await children(runId)).length, 0)
    assert.ok(original.report.modelFallback.card.options.some((option: { action: string }) => option.action === 'modelSettings'))
    assert.deepEqual(original.report.modelFallback.reasons, [{ choice: {
      harness: 'claude_code', model: 'fixture-claude-a', source: 'api_key',
    }, reason: 'balance' }], 'an explicit pick must not invent failure reasons for untried healthy preferences')
    assert.equal(await recoverProviderFailure(pool, p.id, runId), null)
  })

  await t.test('a model fallback inherits no restriction from a legacy workspace policy layer', async () => {
    // A workspace cli_run_policy an older build stored restricts nothing (ADR 2026-11-27-1615):
    // neither the original run nor its fallback continuation is read-only or network-capped by it.
    const { p } = await twoModels('provider-policy-ceiling', true)
    await pool.query(`INSERT INTO workspace_computer_policies ("workspaceId",permission,cli_run_policy) VALUES ($1,'allow',$2)
      ON CONFLICT ("workspaceId") DO UPDATE SET cli_run_policy=excluded.cli_run_policy`, [p.workspaceId,
      { approvalMode: 'read_only', permissions: { git_push: 'deny' }, networkAllow: ['api.example.invalid'] }])
    const runId = await running(p)
    assert.equal((await row(runId)).agentDefinition.readOnly, undefined)
    await end(p, runId, modelFailure)
    const [continuation] = await children(runId)
    assert.ok(continuation)
    assert.equal(continuation.agentDefinition.harness, 'claude_code')
    assert.notEqual(continuation.agentDefinition.policyCeiling?.readOnly, true, 'a legacy read-only layer is not inherited')
    const assignment = await claim(p, continuation.id, { snapshot: true })
    assert.notEqual(assignment.policy.readOnly, true)
    assert.equal(assignment.policy.networkCeiling, undefined)
  })

  await t.test('when every entry of the thread\'s Agent is bad, the blocked card has each of its models and its specific reason, and none of the other Agent\'s', async () => {
    const { p, entries } = await twoModels('provider-all-bad')
    const third = await addKey(p.id, 'deepseek', ['fixture-model-c'])
    await preferences(p, [...entries, entry('claude_code', 'fixture-model-c', third.id)])
    // Real earlier runs establish current credential health; they are explicit
    // picks so they do not start a separate fallback chain.
    const refused = await running(p, 'codex', { asked: 'fixture-model-b' })
    await end(p, refused, { kind: 'auth', retryable: false, status: 401, code: 'invalid_api_key' })
    const unavailable = await running(p, 'claude_code', { asked: 'fixture-model-c' })
    await end(p, unavailable, { kind: 'unavailable', retryable: true, status: 503, code: 'server_error' })
    const runId = await running(p)
    await end(p, runId, balance)
    assert.equal((await children(runId)).length, 0)
    const receipt = (await row(runId)).report.modelFallback
    assert.equal(receipt.state, 'blocked')
    assert.deepEqual(receipt.reasons.map((item: { choice: { model: string }; reason: string }) => [item.choice.model, item.reason]), [
      ['fixture-claude-a', 'balance'],
    ])
    assert.ok(receipt.card.description.includes('fixture-claude-a'))
    assert.ok(!receipt.card.description.includes('fixture-model-c'), "another key cannot supply this run's recovery")
    assert.ok(!receipt.card.description.includes('fixture-model-b'), 'the Codex model is not offered to a Claude Code thread')
    assert.ok(receipt.card.options.some((option: { action: string }) => option.action === 'modelSettings'))
    assert.equal((await events(runId)).filter(event => event.payload.modelFallback?.state === 'blocked').length, 1)
  })

  await t.test('fallback cannot take another owner\'s key or the preferences of another workspace', async () => {
    const { p, entries } = await twoModels('provider-workspace')
    // This owner has a healthy B, but chose it only in a different workspace.
    const ws = await seedWorkspace(pool, p.id, [{ userId: p.id, role: 'admin' }])
    const otherWorkspace = { ...p, workspaceId: ws.id, botId: await seedBoundBot(pool, ws.id, p.id) }
    await preferences(otherWorkspace, [entries[1]])
    await preferences(p, [entries[0]])
    const foreign = await person('provider-other-owner')
    const foreignKey = await addKey(foreign.id, 'openai', ['foreign-model'])
    await preferences(foreign, [entry('codex', 'foreign-model', foreignKey.id)])
    await assert.rejects(order.changeOrder(pool, scope(p), { kind: 'add', entries: [entry('codex', 'foreign-model', foreignKey.id)] }), { code: 'executionModelUnknown' })
    const runId = await running(p)
    await end(p, runId, balance)
    assert.equal(await recoverProviderFailure(pool, foreign.id, runId), null)
    assert.equal((await children(runId)).length, 0)
    const original = await row(runId)
    assert.equal(original.agentDefinition.executionIdentity.workspaceId, p.workspaceId)
    assert.equal(original.report.modelFallback.state, 'blocked')
    assert.deepEqual(original.report.modelFallback.reasons.map((item: { choice: { model: string } }) => item.choice.model), ['fixture-claude-a'])
  })

  await t.test('a pinned device is not replaced by another available device', async () => {
    const { p, second } = await twoModels('provider-pinned')
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [p.deviceId, harnesses(['claude_code'])])
    const deviceId = randomUUID(), agentId = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"protocolVersion","lastSeenAt",harnesses,"sessionOpenedAt")
      VALUES ($1,$2,'Other laptop','local',true,$3,now(),$4,now())`, [deviceId, p.id, DAEMON_PROTOCOL_VERSION, harnesses(['codex'])])
    await pool.query('INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,\'codex\',\'Other Codex\')', [agentId, p.id, deviceId])
    const runId = await running(p, 'claude_code', { pinned: true })
    await end(p, runId, balance)
    assert.equal((await children(runId)).length, 0)
    const original = await row(runId)
    assert.equal(original.agentDefinition.pinnedDeviceId, p.deviceId)
    assert.equal(original.report.modelFallback.state, 'blocked')
    assert.deepEqual(original.report.modelFallback.reasons.map((item: { choice: { model: string } }) => item.choice.model), ['fixture-claude-a'], 'neither another device nor another Agent')
    const unpinned = await resolveModelDispatch(pool, scope(p), null, 'local', undefined, { harness: 'codex' })
    assert.equal(unpinned.kind, 'device', 'B really is available when no device was pinned')
    if (unpinned.kind === 'device') {
      assert.equal(unpinned.deviceId, deviceId)
      assert.deepEqual(unpinned.entry.source, { kind: 'api_key', keyId: second.id })
    }
  })

  await t.test('an existing local task retains its location when the Settings default changes to cloud', async () => {
    const { p } = await twoModels('provider-location', true)
    const runId = await running(p)
    await order.changeOrder(pool, scope(p), { kind: 'location', location: 'cloud' })
    await end(p, runId, modelFailure)
    const [continuation, ...extra] = await children(runId)
    assert.ok(continuation)
    assert.equal(extra.length, 0)
    assert.equal((await order.readOrder(pool, scope(p))).location, 'cloud')
    assert.equal(continuation.deviceId, p.deviceId)
    assert.equal(continuation.agentDefinition.modelDispatch.location, 'local')
    assert.equal(continuation.agentDefinition.executionIdentity.billingAccount.runtime.kind, 'local_device')
  })

  await t.test('an ordinary code/tool HTTP error does not enter provider fallback', async () => {
    const { p } = await twoModels('provider-ordinary-error')
    const runId = await running(p)
    await persistRunCompletion(p.id, runId, { stopReason: 'error', report: emptyRunReport('The app test received HTTP 502; fixture text also says API Error: 402.') })
    const original = await row(runId)
    assert.equal(original.stopReason, 'error')
    assert.equal(original.report.providerFailure, undefined)
    assert.equal(original.report.modelFallback, undefined)
    assert.equal((await children(runId)).length, 0)
  })

  for (const stopReason of ['error', 'cancelled'] as const) await t.test(`${stopReason} strips residual provider metadata without poisoning the next dispatch`, async () => {
    const { p } = await twoModels(`provider-residual-${stopReason}`)
    const runId = await running(p)
    await persistRunCompletion(p.id, runId, { stopReason, report: { ...emptyRunReport(), providerFailure: balance, providerCheckpoint: 'unavailable' } })
    const original = await row(runId)
    assert.equal(original.report.providerFailure, undefined)
    assert.equal(original.report.providerCheckpoint, undefined)
    assert.equal(original.report.modelFallback, undefined)
    assert.equal((await children(runId)).length, 0)
    const selected = await resolveModelDispatch(pool, scope(p), null, 'local')
    assert.ok(selected.kind === 'device' && selected.model === 'fixture-claude-a')
  })

  await t.test('a cancellation racing the provider completion wins and never starts a replacement', async () => {
    const { p } = await twoModels('provider-cancelled-completion')
    const runId = await running(p)
    await pool.query('UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1', [runId])
    await end(p, runId, balance)
    const original = await row(runId)
    assert.equal(original.stopReason, 'cancelled')
    assert.equal(original.report.providerFailure, undefined)
    assert.equal(original.report.modelFallback, undefined)
    assert.equal((await children(runId)).length, 0)
  })

  await t.test('a completed issue settles the failed handoff without a false model setup card', async () => {
    const { p } = await twoModels('provider-completed-issue')
    const runId = await running(p)
    const original = await row(runId)
    await pool.query("UPDATE issues SET status='done' WHERE id=$1", [original.issueId])
    await end(p, runId, balance)
    assert.equal((await row(runId)).report.modelFallback.state, 'stopped')
    assert.equal((await children(runId)).length, 0)
    assert.equal((await events(runId)).filter(event => event.payload.noModel).length, 0)
  })

  await t.test('a failed final checkpoint can continue on the original worktree but cannot migrate to another device', async () => {
    const { p } = await twoModels('provider-checkpoint-local', true)
    const runId = await running(p)
    await persistRunCompletion(p.id, runId, { stopReason: 'provider_failure', report: {
      ...emptyRunReport(), providerFailure: modelFailure, providerCheckpoint: 'unavailable',
    } })
    const [continuation] = await children(runId)
    assert.ok(continuation)
    assert.equal(continuation.deviceId, p.deviceId)
    const assignment = await claim(p, continuation.id)
    assert.equal(assignment.continuesRunId, runId)
    assert.equal(assignment.requireWorktreeContinuation, true)
    assert.equal(assignment.checkpoint, undefined, 'a stale checkpoint is never substituted for the failed final upload')

    const { p: second } = await twoModels('provider-checkpoint-remote')
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [second.deviceId, harnesses(['claude_code'])])
    const deviceId = randomUUID(), agentId = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"protocolVersion","lastSeenAt",harnesses,"sessionOpenedAt")
      VALUES ($1,$2,'Other laptop','local',true,$3,now(),$4,now())`, [deviceId, second.id, DAEMON_PROTOCOL_VERSION, harnesses(['codex'])])
    await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex','Checkpoint Codex')`, [agentId, second.id, deviceId])
    const otherRun = await running(second)
    await persistRunCompletion(second.id, otherRun, { stopReason: 'provider_failure', report: {
      ...emptyRunReport(), providerFailure: balance, providerCheckpoint: 'unavailable',
    } })
    assert.equal((await children(otherRun)).length, 0)
    assert.equal((await row(otherRun)).report.modelFallback.state, 'blocked')
  })
  await t.test('committed provider recovery wakes its existing thread; rollback and replay stay silent', async liveTest => {
    const { observePoolCommits } = await import('../lib/db/commit-effects')
    const { liveChannelId } = await import('../lib/live/scope')
    const { pendingProviderFallback } = await import('../lib/run-provider-fallback')
    observePoolCommits(pool)
    const previous = { url: process.env.DEVICE_GATEWAY_URL, secret: process.env.DEVICE_GATEWAY_PUSH_SECRET }
    liveTest.mock.property(process, 'env', { ...process.env, MIKKA_EDITION: 'cloud' })
    process.env.DEVICE_GATEWAY_URL = 'https://provider-live.example.invalid'
    process.env.DEVICE_GATEWAY_PUSH_SECRET = 'synthetic-live-fixture'
    const scheduled: (() => Promise<void>)[] = [], sent: { path: string; events: { kind: string; id: string }[] }[] = []
    captureAfter = scheduled
    liveTest.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
      const target = new URL(String(input))
      assert.equal(target.hostname, 'provider-live.example.invalid', 'only the isolated live gateway is allowed')
      assert.match(target.pathname, /^\/v1\/live\/[^/]+\/push$/)
      // The same commit also refreshes owner lists, the bot chat and the issue's
      // thread list (lib/live/lists, chats and issue-threads DB tests cover those
      // keys); this case checks the existing thread's panel key.
      const events = (JSON.parse(String(options?.body)) as { kind: string; id: string }[]).filter(event => !event.kind.endsWith('_list') && !['bot_chat', 'issue_threads'].includes(event.kind))
      if (events.length) sent.push({ path: target.pathname, events })
      return new Response(null, { status: 204 })
    })
    const drain = async () => { await coordinator.flush(); await Promise.all(scheduled.splice(0).map(work => work())) }
    // A normal admission remains intact. This lifecycle-only fixture is the
    // durable crash boundary: completion committed pending, then the host died
    // before recoverProviderFailure. No provider call or worker success is faked.
    const interrupted = async (label: string, kind: 'preference' | 'picked' = 'preference') => {
      const setup = await twoModels(label, true)
      const home = await seedPersonalWorkspace(pool, setup.p.id)
      const runId = await running(setup.p, 'claude_code', kind === 'picked' ? { asked: 'fixture-claude-a' } : {})
      const source = await row(runId)
      await pool.query(`UPDATE agent_runs SET status='failed',"stopReason"='provider_failure',"finishedAt"=now(),report=$2 WHERE id=$1`,
        [runId, JSON.stringify({ ...emptyRunReport(), providerFailure: modelFailure, modelFallback: pendingProviderFallback(source, modelFailure) })])
      await drain(); sent.length = 0
      const { runLiveTargets } = await import('../lib/live/panels')
      assert.deepEqual(await runLiveTargets(appPool, workspacePool, runId, 'run'), [{
        scope: { ownerId: setup.p.id, workspaceId: setup.p.workspaceId }, events: [{ kind: 'run', id: runId }],
      }], 'the run keeps the task workspace channel even when its owner also has a personal home')
      assert.notEqual(setup.p.workspaceId, home)
      return { ...setup, runId, homeId: setup.p.workspaceId }
    }
    const assertSent = async (p: Person, homeId: string, runId: string, state: string) => {
      assert.equal((await row(runId)).report.modelFallback.state, state, 'independent connection sees the committed receipt')
      assert.ok(scheduled.length > 0, 'post-COMMIT work is scheduled for the existing thread')
      assert.equal(sent.length, 0, 'delivery waits for the actual Next after callback')
      await drain()
      // The continuation's own writer also wakes its new run, whose key names its parent.
      const delivered = sent.splice(0), path = `/v1/live/${liveChannelId({ ownerId: p.id, workspaceId: homeId })}/push`
      assert.ok(delivered.every(value => value.path === path && value.events.every(event =>
        ['run', 'factory_task', 'factory_issue'].includes(event.kind))), 'run and Factory keys stay in the task workspace')
      assert.ok(delivered.some(value => value.events.some(event => event.kind === 'run' && event.id === runId)), 'the existing thread is woken')
      await recoverProviderFailure(pool, p.id, runId)
      assert.equal(scheduled.length, 0, 'a replay cannot notify an unchanged receipt')
    }
    try {
      const setup = await interrupted('provider-live-switch')
      const functionName = `live_rollback_${randomUUID().replaceAll('-', '')}`
      // Force a real PG error after the receipt write and notification
      // registration, before COMMIT. Its queued effect must roll back too.
      await pool.query(`CREATE FUNCTION "${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW."runId"='${setup.runId}'::uuid THEN RAISE EXCEPTION 'fixture_provider_event_rollback'; END IF; RETURN NEW; END $$`)
      await pool.query(`CREATE TRIGGER "${functionName}" BEFORE INSERT ON coordinator_events FOR EACH ROW EXECUTE FUNCTION "${functionName}"()`)
      try {
        await assert.rejects(recoverProviderFailure(pool, setup.p.id, setup.runId), error => error instanceof Error && error.cause instanceof Error
          && error.cause.message === 'fixture_provider_event_rollback' && (error.cause as Error & { code?: string }).code === 'P0001')
        assert.equal((await row(setup.runId)).report.modelFallback.state, 'pending')
        assert.equal((await children(setup.runId)).length, 0)
        assert.equal(scheduled.length, 0, 'the failed recovery transaction emits no live event')
      } finally {
        await pool.query(`DROP TRIGGER "${functionName}" ON coordinator_events`)
        await pool.query(`DROP FUNCTION "${functionName}"()`)
      }
      const continued = await recoverProviderFailure(pool, setup.p.id, setup.runId)
      assert.ok(continued)
      await assertSent(setup.p, setup.homeId, setup.runId, 'switched')
      for (const state of ['picked', 'blocked', 'stopped'] as const) {
        const current = await interrupted(`provider-live-${state}`, state === 'picked' ? 'picked' : 'preference')
        if (state === 'blocked') await preferences(current.p, [current.entries[0]])
        if (state === 'stopped') await pool.query(`UPDATE issues SET status='done' WHERE id=$1`, [(await row(current.runId)).issueId])
        assert.equal(await recoverProviderFailure(pool, current.p.id, current.runId), null)
        assert.equal((await children(current.runId)).length, 0)
        await assertSent(current.p, current.homeId, current.runId, state)
      }
    } finally {
      captureAfter = undefined
      if (previous.url === undefined) delete process.env.DEVICE_GATEWAY_URL; else process.env.DEVICE_GATEWAY_URL = previous.url
      if (previous.secret === undefined) delete process.env.DEVICE_GATEWAY_PUSH_SECRET; else process.env.DEVICE_GATEWAY_PUSH_SECRET = previous.secret
    }
  })

})
