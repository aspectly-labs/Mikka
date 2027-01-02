// Production resolver, cloud queue, stage dispatcher and worker freeze on real
// PostgreSQL. Reports, subscriptions and the model-routing transport are synthetic;
// provider lifecycle is observed at its boundary, never called or claimed live.
import { checkProfileUnderRunLock } from '../../tests/helpers/claim-profile'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile, readdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { Pool } from 'pg'
import { observePoolCommits } from '../db/commit-effects'
import { isolateCoordinatorWakes } from '../../tests/support/coordinator-wake'
import { dbUrl, seedUser, seedPersonalWorkspace, seedBoundBot, seedIssue } from '../../tests/support/workspace-admin-db'
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database'
import { templateModelsFixture } from '../../tests/support/template-models'
import { seedWorkerAssignments } from '../../tests/support/worker-routing'
import { gatewayCatalog } from '../../tests/support/gateway-catalog'
import type { TaskRunSettings } from '../task-run-settings-schema'
import { addFactoryPublicationEvidence, addFactoryVisualEvidence } from '../../tests/helpers/factory-visual-evidence'
import { nativeBatchFixture } from '../../tests/support/native-review-batch'
import { nativeFeedbackGitHub } from '../../tests/support/native-feedback-github'
import type { NativeReviewBatch, StoredReviewBatch } from '../coding-workspace/diff/batch-store'
import { reviewDisplayText } from '../coding-workspace/diff/feedback'
import { orderMigrations } from '../../scripts/migration-order.mjs'
import { entryKey, type OrderHarness } from '../model-order-plan'
import type { FactorySnapshot } from './store'
import type { ReviewActor } from '../coding-workspace/diff/authority'
import type { DiffFileMetadata, ReviewBatchRequest } from '@mikka/protocol/coding-workspace-review'

process.env.MIKKA_BYOS_ENABLED = '1'
process.env.MIKKA_BYOS_VALIDATED_MODEL_ROUTES = 'claude_cpa,codex_cpa'

// This parent includes all migrations and the sequential Profile/recovery
// matrix. Give the expanded matrix its own total budget; per-query statement
// (15s) and lock (5s) deadlines below remain unchanged. A parent timeout runs
// teardown while the current child is still unwinding, obscuring that failure.
test('real PG: independent cross-Harness Profile stages and recorded cloud runtimes', { skip: !dbUrl, timeout: 240_000 }, async t => {
  assert.ok(dbUrl)
  await isolateCoordinatorWakes(t)
  const admin = new Pool({ connectionString: dbUrl })
  const database = `factory_profile_dispatch_${randomUUID().replaceAll('-', '')}_e2e`
  await createTestDatabase(admin, database)
  const isolated = new URL(dbUrl); isolated.pathname = `/${database}`
  const url = isolated.toString()
  const old = { E2E_DATABASE_URL: process.env.E2E_DATABASE_URL, MIKKA_DATABASE_URL: process.env.MIKKA_DATABASE_URL, DATABASE_URL: process.env.DATABASE_URL, MIKKA_EDITION: process.env.MIKKA_EDITION }
  Object.assign(process.env, { E2E_DATABASE_URL: url, MIKKA_DATABASE_URL: url, DATABASE_URL: url, MIKKA_EDITION: 'community' })
  const pool = new Pool({ connectionString: url, max: 12, options: '-c statement_timeout=15000 -c lock_timeout=5000' })
  observePoolCommits(pool)
  let appPool: Pool | undefined, workspacePool: Pool | undefined
  t.after(async () => {
    await dropTestDatabase(admin, database, pool, appPool, workspacePool)
    await admin.end()
    for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value
  })
  assert.equal(Math.floor(Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num) / 10000), 17)
  const migrations = new URL('../../drizzle/', import.meta.url)
  for (const file of orderMigrations((await readdir(migrations)).filter(f => f.endsWith('.sql')))) await pool.query(await readFile(new URL(file, migrations), 'utf8'))

  const subscriptionModule = await import('../subscription-runtime')
  let usageProbe: (ownerId: string, connectionId: string, signal: AbortSignal) => Promise<void> = async () => { throw new Error('Unexpected subscription usage probe') }
  let useServiceUsage = false
  const usageCalls: { ownerId: string; connectionId: string }[] = []
  // Only existing provider usage I/O is replaced. Membership, authorization,
  // queue admission, frozen definitions and the final claim use real SQL.
  t.mock.module(new URL('../subscription-runtime.ts', import.meta.url).href, { namedExports: {
    ...subscriptionModule,
    subscriptionRuntime: () => useServiceUsage ? subscriptionModule.subscriptionRuntime() : ({
      workspace: subscriptionModule.authorizeSubscriptionWorkspace,
      allowance: async (ownerId: string, connectionId: string, signal: AbortSignal) => {
        usageCalls.push({ ownerId, connectionId })
        assert.equal(signal.aborted, false)
        await usageProbe(ownerId, connectionId, signal)
      },
    }),
  } })
  const decisionInputs: { purpose: string; input: unknown; questions: unknown }[] = []
  const decisionCounts = () => ({
    profile: decisionInputs.filter(call => call.purpose === 'factory-agent-profile').length,
    model: decisionInputs.filter(call => call.purpose === 'task-model-routing').length,
  })
  // Only model routing may reach the transport; a Profile is never selected by
  // a Decision (decision 2026-11-15-1630). Every call answers "unavailable" so
  // routing exercises its fallback deliberately.
  t.mock.module(new URL('../coordinator/decide.ts', import.meta.url).href, { namedExports: {
    invokeDecision: async (purpose: string, input: unknown, questions: unknown) => {
      decisionInputs.push({ purpose, input, questions })
      return null
    },
  } })
  const modules = await Promise.all([
    import('../db'), import('../workspace-db'), import('./agent-profile'), import('../model-dispatch'),
    import('../computer/queue-run'), import('./store'), import('./dispatch'), import('./reconcile'),
    import('./automatic-dispatch'), import('./checks'), import('./check-independence'),
    import('../agent-kit/worker-digest'), import('../computer/bot-runtime-records'),
  ])
  appPool = modules[0].pool; workspacePool = modules[1].workspacePool
  const [, , profiles, { bindAgentToConnection, resolveModelDispatch }, { queueCloudRun }, { createFactoryStore }, { createFactoryDispatch: rawDispatch, factoryBinding },
    { createFactoryReconciler: rawReconciler }, { automaticFactoryDispatch, factoryAutomaticRuntime }, { factoryCheckGates }, { factoryCheckIndependent },
    { workerDefinitionDigest }, { ensureRecordedBotHarnessRuntime }] = modules
  const { resourceBoundFactoryDispatch, factoryResourceWorkspace, seedFactoryDevice } = await import('../../tests/helpers/factory-resource-boundary')
  const { bindFactoryQuestionsWorkspace, bindFactoryStoreWorkspace } = await import('./background-workspace')
  const createFactoryDispatch: typeof rawDispatch = (...args) => resourceBoundFactoryDispatch(args[0], rawDispatch(...args))
  const createFactoryReconciler: typeof rawReconciler = (source, store, questions, consumers, botId, automatic, boundary) =>
    rawReconciler(source, store, questions, consumers, botId, automatic, boundary ?? factoryResourceWorkspace(source))
  const handoffs: { previous: string | null; runId: string }[] = []
  t.mock.method(factoryAutomaticRuntime, 'enqueue', async (_pool: Pool, _actor: unknown, previous: string | null, runId: string) => { handoffs.push({ previous, runId }) })
  t.mock.method(factoryAutomaticRuntime, 'park', async () => { throw new Error('Provider park must stay outside dispatch') })
  t.mock.method(factoryAutomaticRuntime, 'start', async () => { throw new Error('Provider start must stay outside dispatch') })
  const model = { claude_code: 'claude-haiku-5-5', codex: 'gpt-6-luna' } as const
  const caps = () => (['claude_code', 'codex'] as const).map(harness => ({ harness, installed: true, models: [model[harness]], subscriptionBroker: true, computerBroker: true }))
  const template = templateModelsFixture(Object.values(model)); t.after(() => template.restore())
  const fixture = async (withProfiles = true, missingCodex = false, inherit = false, profileId?: 'default', needsSpec = false) => {
    const ownerId = await seedUser(pool, 'profile-stage')
    const workspaceId = await seedPersonalWorkspace(pool, ownerId)
    const botId = await seedBoundBot(pool, workspaceId, ownerId), issueId = await seedIssue(pool, ownerId, workspaceId)
    const scope = { ownerId, workspaceId, botId }, actor = { userId: ownerId, workspaceId }
    const submissionId = randomUUID()
    const submitted = profileId ? await (await import('../coordinator-submission')).recordPersonalSubmission(modules[0].db, ownerId, 'Create a checked deliverable', { botId, submissionId, profileId }) : null
    const sourceEventId = submitted?.eventId ?? randomUUID(), deviceId = randomUUID(), repoId = randomUUID()
    const agents = { claude_code: randomUUID(), codex: randomUUID() }, connections = { claude_code: randomUUID(), codex: randomUUID() }
    if (!submitted) await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload) VALUES ($1::uuid,$2,$3,$4,'user_message',$1::text,'{"text":"Create a checked deliverable"}')`, [sourceEventId, ownerId, botId, issueId])
    await pool.query(`INSERT INTO user_e2b_keys ("userId",ciphertext,iv,"keyVersion",last4) VALUES ($1,'synthetic-unopened','synthetic-unopened',1,'test')`, [ownerId])
    await pool.query(`INSERT INTO model_order_settings ("ownerId","workspaceId",location,customized) VALUES ($1,$2,'cloud',true)`, [ownerId, workspaceId])
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"lastSeenAt",harnesses,"sessionOpenedAt") VALUES ($1,$2,'Prepared cloud fixture','cloud',true,now(),$3,now())`, [deviceId, ownerId, JSON.stringify(caps())])
    await pool.query(`INSERT INTO cloud_machines ("workspaceId","ownerId","deviceId","sandboxId","operationId",state,"runtimeReady") VALUES ($1,$2,$3,$4,$5,'running',true)`, [workspaceId, ownerId, deviceId, `synthetic-machine-${deviceId}`, randomUUID()])
    await pool.query(`INSERT INTO bot_desktops ("botId","workspaceId","ownerId",display) VALUES ($1,$2,$3,1)`, [botId, workspaceId, ownerId])
    await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","baseBranch") VALUES ($1,$2,$3,$4,'main')`, [repoId, deviceId, ownerId, `/home/user/.mikka/bot-workspaces/${botId}`])
    for (const [position, harness] of (['codex', 'claude_code'] as const).entries()) {
      const provider = harness === 'codex' ? 'codex' : 'claude'
      const quota = { vendor: harness, source: 'official', status: 'ok', plan: null, observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .1, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] }
      await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota) VALUES ($1,$2,$3,$4,'connected',1,$5,$6,'synthetic-subject',$7,$8)`, [connections[harness], ownerId, workspaceId, provider, `synthetic-subscription-${connections[harness]}`, 'a'.repeat(64), JSON.stringify({ revision: '1', models: [model[harness]] }), JSON.stringify(quota)])
      await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,$5,$6)`, [randomUUID(), ownerId, workspaceId, connections[harness], harness === 'codex' ? 'codex_cpa' : 'claude_cpa', model[harness]])
      await pool.query(`INSERT INTO model_order_entries (id,"ownerId","workspaceId",position,harness,model,"sourceKind","sourceId") VALUES ($1,$2,$3,$4,$5,$6,'subscription',$7)`, [randomUUID(), ownerId, workspaceId, position, harness, model[harness], connections[harness]])
      if (missingCodex && harness === 'codex') continue
      await pool.query('INSERT INTO agents (id,"userId",name,harness,"deviceId") VALUES ($1,$2,$3,$4,$5)', [agents[harness], ownerId, `Cloud ${harness} ${botId}`, harness, deviceId])
      await pool.query('INSERT INTO bot_cloud_runtimes ("botId","workspaceId","ownerId",harness,"agentId","repoId") VALUES ($1,$2,$3,$4,$5,$6)', [botId, workspaceId, ownerId, harness, agents[harness], repoId])
    }
    const profileStore = new profiles.AgentProfileStore(pool)
    const definition = (harness: OrderHarness, role: string) => ({ name: role, description: `${role} public capability`, roles: [role], harness, model: { mode: 'fixed', harness, model: model[harness], source: { kind: 'subscription', connectionId: connections[harness] } }, instructions: `PRIVATE_PROFILE_${role}`, skills: ['systematic-debugging'], effort: 'low' })
    const implement = withProfiles ? await profileStore.create(scope, inherit ? {
      name: 'Frontend', description: 'Implement responsive frontend behavior and validate it.', roles: ['execute', 'frontend'],
      harness: 'claude_code', model: { mode: 'inherit' },
      instructions: 'PRIVATE_PROFILE_frontend-v1\nImplement the requested UI and report concrete validation.',
      skills: ['implementation-evidence'],
    } : definition('claude_code', 'Implement')) : null
    const other = withProfiles && !needsSpec ? await profileStore.create(scope, definition('codex', 'Alternate')) : null
    const planner = needsSpec
      ? await profileStore.create(scope, definition('codex', 'Planner'), undefined, undefined, undefined, 'spec') : null
    const assign = (harness: OrderHarness, ...workers: string[]) => seedWorkerAssignments(pool, scope, {
      place: 'cloud', harness, model: model[harness], source: { kind: 'subscription', connectionId: connections[harness] },
    }, workers)
    await assign('codex', 'implementer', 'planner', ...(planner ? [planner.id] : []), ...(other ? [other.id] : []))
    await assign('claude_code', 'reviewer', ...(implement ? [implement.id] : []))
    const store = createFactoryStore(pool, async (userId, id, tx) => (await tx.query('SELECT 1 FROM issues WHERE id=$1 AND "userId"=$2', [id, userId])).rowCount === 1, botId, { independent: factoryCheckIndependent, gates: factoryCheckGates })
    const routed = await store.route(ownerId, { issueId, sourceEventId, eventId: randomUUID(), rationale: 'Synthetic subscription profile stage fixture', needsSpec })
    return { scope, actor, ownerId, workspaceId, botId, issueId, sourceEventId, deviceId, repoId, agents, connections, implement, other, planner, assign, store, task: routed.task }
  }
  const { requestedTaskSelection } = await import('./profile-request')
  await t.test('a single authenticated request supplies the owner’s choices. Message text cannot choose a Worker', async t => {
    const { recordPersonalSubmission } = await import('../coordinator-submission')
    const { createIssueFromRequest } = await import('../coordinator/issue-create')
    const { markEventAccepted } = await import('../eve/submission')
    const f = await fixture(), scope = { ...f.scope, issueId: f.issueId }
    const { ownerId, deviceId, botId } = f, profileId = f.implement!.id
    const source = { botId, submissionId: randomUUID() }
    const plain = await recordPersonalSubmission(modules[0].db, ownerId, JSON.stringify({ profileId, taskDestination: { kind: 'cloud' } }), source)
    assert.deepEqual(await requestedTaskSelection(pool, scope, plain.eventId), {})
    assert.deepEqual(await requestedTaskSelection(pool, scope, undefined), {})
    await assert.rejects(requestedTaskSelection(pool, scope, randomUUID()), { code: 'runInvalid' })
    for (const other of [{ ...scope, ownerId: randomUUID() }, { ...scope, botId: randomUUID() }, { ...scope, workspaceId: randomUUID() }])
      await assert.rejects(requestedTaskSelection(pool, other, plain.eventId), { code: 'runInvalid' })
    const client = await pool.connect()
    const reads = t.mock.method(client, 'query')
    t.after(() => {
      reads.mock.restore()
      client.release()
    })
    for (const taskDestination of [{ kind: 'cloud' }, { kind: 'device', deviceId }, { kind: 'device', deviceId, agentId: f.agents.codex }] as const) {
      const title = 'Create a checked deliverable'
      const { eventId } = await recordPersonalSubmission(modules[0].db, ownerId, title, { botId, submissionId: randomUUID(), profileId, taskDestination })
      const { issueId } = await createIssueFromRequest(ownerId, { sourceEventId: eventId, title })
      const read = () => requestedTaskSelection(client, { ...f.scope, issueId }, eventId)
      await assert.rejects(read(), { code: 'runInvalid', params: { reason: 'taskDestinationMismatch' } })
      await markEventAccepted({ ...f.scope, surface: 'web' }, eventId)
      reads.mock.resetCalls()
      assert.deepEqual(await read(), { profileId, taskDestination })
      assert.equal(reads.mock.callCount(), 1)
      await assert.rejects(requestedTaskSelection(pool, scope, eventId), { code: 'runInvalid' })
    }
  })
  await t.test('task models stay on their issue and explicit dispatch requires a delivered creation receipt in this workspace', async () => {
    const { recordPersonalSubmission } = await import('../coordinator-submission')
    const { createIssueFromRequest } = await import('../coordinator/issue-create')
    const { markEventAccepted } = await import('../eve/submission')
    const f = await fixture(false), model = { id: 'future', effort: 'high' } as const
    const requestId = randomUUID(), description = 'Check the release notes'
    const { eventId } = await recordPersonalSubmission(modules[0].db, f.ownerId, description, {
      botId: f.botId, submissionId: requestId, schedule: { scheduleId: randomUUID(), occurrenceId: requestId, event: true,
        evidence: '<github_event>Release notes requested</github_event>' },
      taskCommand: { version: 1, intent: 'create_and_dispatch', description },
    })
    const { issueId } = await createIssueFromRequest(f.ownerId, { sourceEventId: eventId, title: description })
    const scope = { ...f.scope, issueId }
    const read = (target = scope) => requestedTaskSelection(pool, target, eventId)
    await assert.rejects(read(), { code: 'factorySourceMismatch' })
    await markEventAccepted({ ...f.scope, surface: 'web' }, eventId)
    const dispatch = { workspaceId: f.workspaceId, botId: f.botId, eventId, key: `task-command:${eventId}`, creation: true }
    assert.deepEqual(await read(), { dispatch })
    await assert.rejects(read({ ...scope, issueId: f.issueId }), { code: 'issueNotFound' })
    await assert.rejects(read({ ...scope, workspaceId: randomUUID() }), { code: 'factorySourceMismatch' })
    const regular = await recordPersonalSubmission(modules[0].db, f.ownerId, description, {
      botId: f.botId, submissionId: randomUUID(), threadRunSettings: { model },
    })
    const created = await createIssueFromRequest(f.ownerId, { sourceEventId: regular.eventId, title: description })
    assert.deepEqual(await requestedTaskSelection(pool, { ...f.scope, issueId: created.issueId }, regular.eventId), { model })
    assert.deepEqual(await requestedTaskSelection(pool, scope, regular.eventId), {})
  })
  await t.test('a fixed seat uses its own current effort list and rechecks a pause', async () => {
    const f = await fixture(false)
    const { entries: [exactEntry] } = await (await import('../model-order')).readOrder(pool, f.scope)
    await pool.query(`UPDATE model_order_settings SET "defaultEffort"='high' WHERE "ownerId"=$1`, [f.ownerId])
    await pool.query(`UPDATE byos_connections SET "modelCatalog"="modelCatalog" || $2::jsonb WHERE id=$1`,
      [f.connections.codex, JSON.stringify({ effortSupport: { [model.codex]: ['medium', 'high'] } })])
    const resolve = (requestedModel?: TaskRunSettings['model']) => resolveModelDispatch(pool, f.scope, undefined, 'cloud', undefined,
      { exactEntry, requestedModel, skipCatalogueRefresh: true, probeQuota: false })
    const effort = async (request?: TaskRunSettings['model']) => {
      const target = await resolve(request)
      assert.equal(target.kind, 'cloud')
      assert.deepEqual(target.entry, exactEntry)
      return target.effort
    }
    assert.equal(await effort(), 'high')
    assert.equal(await effort({ id: model.codex, effort: 'medium' }), 'medium')
    assert.equal(await effort({ id: model.codex, effort: 'low' }), undefined)
    assert.equal(await effort({ id: model.claude_code, effort: 'medium' }), 'high')
    await pool.query(`UPDATE byos_connections SET "modelCatalog"="modelCatalog" || '{"revision":"0"}' WHERE id=$1`, [f.connections.codex])
    assert.equal(await effort(), undefined)
    await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [f.connections.codex])
    assert.equal((await resolve()).kind, 'none')
  })

  await t.test('qualified picks keep their authorized source and current capabilities through device recovery', async t => {
    const f = await fixture(false)
    const { runCredentialSource } = await import('../run-credential-source')
    const { modelDetails } = await import('../model-catalog')
    const { SELF_HOSTED_DEFAULT_CATALOG_ID } = await import('../model-gateway/config')
    const qualified = 'openai/future', personal = randomUUID(), workspace = randomUUID()
    const gateway = gatewayCatalog(t, [SELF_HOSTED_DEFAULT_CATALOG_ID, qualified])
    process.env.MIKKA_EDITION = 'community'
    const local = await seedFactoryDevice(pool, f.ownerId, f.workspaceId)
    await pool.query('UPDATE "user" SET "hostedModelEnabled"=false WHERE id=$1', [f.ownerId])
    await pool.query(`UPDATE model_order_settings SET "preferredHarness"='codex',"defaultEffort"='high',"defaultServiceTier"='fast' WHERE "ownerId"=$1`, [f.ownerId])
    const metadata = { autoEnable: true, models: {}, speedModes: { future: ['fast'] },
      modelInfo: { future: modelDetails({ reasoning_options: [{ values: ['high'] }] }) } }
    await pool.query(`INSERT INTO model_api_keys (id,"ownerId","workspaceId",provider,protocol,ciphertext,iv,"keyVersion",last4,models,"modelSettings","responsesApi")
      VALUES ($1,$2,NULL,'openai','openai','synthetic-unopened','synthetic-unopened',1,'test','["future"]',$3,true),
             ($4,NULL,$5,'openai','openai','synthetic-unopened','synthetic-unopened',1,'test',$6,NULL,false)`,
      [personal, f.ownerId, JSON.stringify(metadata), workspace, f.workspaceId, JSON.stringify(['future', qualified])])
    const options = { skipCatalogueRefresh: true, probeQuota: false }
    const resolve = (id = qualified, effort: 'high' | 'low' = 'high') => resolveModelDispatch(pool, f.scope,
      { harness: 'codex', model: id }, 'cloud', undefined, { ...options, requestedModel: { id, effort } })
    const target = await resolve()
    assert.equal(target.kind, 'cloud')
    assert.deepEqual([target.matchedCatalogId, target.entry.source, target.model, target.serviceTier],
      [qualified, { kind: 'api_key', keyId: personal }, 'future', 'fast'])
    assert.equal((await resolve('deepseek/future')).kind, 'none')
    for (const model of [undefined, qualified]) {
      const conflict = await resolveModelDispatch(pool, f.scope, { harness: 'codex', model }, 'cloud', undefined, { ...options, exactEntry: target.entry })
      assert.equal(conflict.kind, 'none', 'an exact source cannot replace a different preferred or requested ID')
    }
    const retry = (effort: 'high' | 'low') => resolveModelDispatch(pool, f.scope, target.entry, undefined, undefined,
      { ...options, exactEntry: target.entry, withoutCloud: true, requestedModel: { id: target.model, effort } })
    for (const effort of ['high', 'low'] as const) {
      const cloud = await resolve(qualified, effort)
      const device = await retry(effort)
      assert.equal(cloud.kind, 'cloud')
      assert.equal(device.kind, 'device')
      assert.equal(cloud.effort, effort === 'high' ? effort : undefined)
      assert.deepEqual([device.entry, device.effort], [cloud.entry, cloud.effort])
    }
    await pool.query('UPDATE model_api_keys SET "responsesApi"=true WHERE id=$1', [workspace])
    const savedId = randomUUID()
    await pool.query(`INSERT INTO model_order_entries (id,"ownerId","workspaceId",position,harness,model,"sourceKind","sourceId")
      VALUES ($1,$2,$3,2,'codex','future','api_key',$4)`, [savedId, f.ownerId, f.workspaceId, workspace])
    const direct = await resolve()
    assert.equal(direct.kind, 'cloud')
    assert.deepEqual([direct.entry.source, direct.model, direct.matchedCatalogId, direct.effort, direct.serviceTier],
      [{ kind: 'api_key', keyId: workspace }, qualified, undefined, undefined, undefined])
    await pool.query(`UPDATE model_api_keys SET models='["future"]' WHERE id=$1`, [workspace])
    const native = await resolve('future'), named = await resolve()
    assert.equal(native.kind, 'cloud')
    assert.equal(named.kind, 'cloud')
    assert.equal(native.entry.id, savedId)
    assert.deepEqual([named.entry, named.matchedCatalogId], [native.entry, qualified])
    const excluded = await resolveModelDispatch(pool, f.scope, { harness: 'codex', model: qualified }, 'cloud', undefined,
      { ...options, excludeEntryKeys: [entryKey(named.entry)] })
    assert.equal(excluded.kind, 'cloud')
    assert.deepEqual(excluded.entry, target.entry)
    await pool.query(`UPDATE model_api_keys SET "modelSettings"='{"models":{"future":{"enabled":false}}}' WHERE id=$1`, [personal])
    assert.equal((await retry('high')).kind, 'none', 'another key cannot replace the withdrawn selection')
    const source = (workspaceId: string) => runCredentialSource(pool, { ownerId: f.ownerId, workspaceId,
      harness: 'codex', model: qualified, subscription: null })
    assert.deepEqual((await source(f.workspaceId)).apiKey, { keyId: workspace, model: 'future' })
    assert.equal((await source(randomUUID())).apiKey, undefined)
    await pool.query('UPDATE model_api_keys SET "responsesApi"=false WHERE id=$1', [workspace])
    assert.equal((await resolve()).kind, 'none')
    assert.equal(gateway.mock.callCount(), 0)
    await pool.query('UPDATE "user" SET "hostedModelEnabled"=true WHERE id=$1', [f.ownerId])
    const paid = await resolve(SELF_HOSTED_DEFAULT_CATALOG_ID)
    assert.equal(paid.kind, 'cloud')
    assert.equal(paid.entry.source.kind, 'credits')
    assert.equal(gateway.mock.callCount(), 1)
    process.env.MIKKA_EDITION = 'cloud'
    const choose = () => resolveModelDispatch(pool, f.scope, { harness: 'codex', model: qualified }, 'cloud', undefined,
      { ...options, cloudPurpose: 'repository_admission' })
    const cloud = await choose()
    assert.equal(cloud.kind, 'cloud')
    assert.equal(cloud.entry.source.kind, 'credits')
    await pool.query('UPDATE model_api_keys SET "responsesApi"=true WHERE id=$1', [workspace])
    const competing = await choose()
    assert.equal(competing.kind, 'cloud')
    assert.deepEqual(competing.entry.source, { kind: 'api_key', keyId: workspace })
    const retryPaid = (asked?: typeof cloud.entry) => resolveModelDispatch(pool, f.scope, asked, undefined, undefined,
      { ...options, exactEntry: cloud.entry, withoutCloud: true, requestedModel: { id: cloud.model, effort: 'low' } })
    gateway.mock.mockImplementationOnce(async () => Response.json({ data: [{
      id: cloud.model, owned_by: 'openai', type: 'language', tags: ['tool-use'], pricing: { input: 0.000001, output: 0.000002 },
      reasoning_options: [{ values: ['low'] }], service_tiers: ['priority'],
    }] }))
    const recovered = await retryPaid(cloud.entry)
    assert.equal(recovered.kind, 'device')
    assert.deepEqual([recovered.entry, recovered.model, recovered.effort, recovered.serviceTier], [cloud.entry, cloud.model, 'low', 'fast'])
    assert.equal(gateway.mock.callCount(), 3)
    const { queueFactoryRun } = await import('../agent-runs')
    const { workerModelDispatchFromTarget } = await import('../agent-kit/worker')
    const selection = { model: recovered.model, agentProfile: profiles.builtinAgentProfileSelection(f.scope, recovered.entry),
      modelDispatch: workerModelDispatchFromTarget(recovered, { mode: 'picked', location: 'local' }) }
    const dispatch = createFactoryDispatch(pool, f.store, (tx, owner, input, bot, context) =>
      queueFactoryRun(tx, owner, input, bot, context, undefined, selection))
    const { runId } = await dispatch(f.ownerId, { binding: factoryBinding(f.task), agentId: recovered.agentId, deviceRepoId: local.repoId })
    const { rows: [{ agentDefinition: frozen }] } = await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [runId])
    assert.deepEqual([frozen.modelSource, frozen.credits, frozen.apiKey, frozen.modelDispatch.entry], ['credits', { model: qualified }, undefined, cloud.entry])
    await checkProfileUnderRunLock(pool, runId)
    gateway.mock.mockImplementationOnce(async () => Response.json({ data: [] }))
    assert.partialDeepStrictEqual(await retryPaid(), { kind: 'none', reason: 'notOffered' })
    assert.equal(gateway.mock.callCount(), 4)
    await pool.query('UPDATE "user" SET "hostedModelEnabled"=false WHERE id=$1', [f.ownerId])
    assert.partialDeepStrictEqual(await retryPaid(cloud.entry), { kind: 'none', reason: 'notOffered' })
    assert.equal(gateway.mock.callCount(), 4)
  })

  for (const withProfile of [false, true]) await t.test(`group intent preserves stale allowance without admission or refresh (${withProfile ? 'fixed Profile' : 'Default'})`, async () => {
    const f = await fixture(withProfile)
    const now = Date.now(), request = { location: 'cloud' as const, cloudPurpose: 'desktop' as const, ...(f.implement ? { profileId: f.implement.id } : {}) }
    await pool.query('UPDATE model_order_settings SET "preferredHarness"=\'claude_code\' WHERE "ownerId"=$1 AND "workspaceId"=$2', [f.ownerId, f.workspaceId])
    const storedQuota = (age: number, used = .1) => ({ vendor: 'claude_code', source: 'official', status: 'ok', plan: null, observedAt: new Date(now - age).toISOString(), windows: [{ kind: 'five_hour', used, resetsAt: new Date(now + 3_600_000).toISOString() }] })
    await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1', [f.connections.claude_code, JSON.stringify(storedQuota(94_000))])
    await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1', [f.connections.codex, JSON.stringify({ ...storedQuota(23_000), vendor: 'codex' })])
    const before = (await pool.query('SELECT id,epoch,state,paused,quota FROM byos_connections WHERE "ownerId"=$1 ORDER BY id', [f.ownerId])).rows
    const bindings = (await pool.query('SELECT * FROM byos_bindings WHERE "ownerId"=$1 ORDER BY id', [f.ownerId])).rows
    const beforeUsage = usageCalls.length
    assert.deepEqual(await profiles.agentProfileDispatchAvailability(pool, f.scope, request), { available: false, reason: 'checking' })
    assert.deepEqual(await profiles.agentProfileDispatchAvailability(pool, f.scope, request, { deferStaleQuota: true }), { available: true, reason: 'quota_check_required' })
    const target = await modules[3].resolveModelDispatch(pool, f.scope, undefined, 'cloud', undefined, {
      cloudPurpose: 'desktop', skipCatalogueRefresh: true, probeQuota: false, bindSubscription: false, deferStaleQuota: true,
    })
    assert.equal(target.kind, 'cloud')
    if (target.kind !== 'cloud') assert.fail('The authorized cloud destination remains available for admission')
    assert.equal(target.entry.source.kind, 'subscription'); assert.equal(target.harness, 'claude_code')
    assert.equal(target.model, model.claude_code); assert.equal(target.quotaCheckPending, true)
    assert.deepEqual(target.entry.source, { kind: 'subscription', connectionId: f.connections.claude_code }, 'a fresh later Codex entry cannot displace the unchecked preferred Claude entry')
    const strict = await modules[3].resolveModelDispatch(pool, f.scope, undefined, 'cloud', undefined, {
      cloudPurpose: 'desktop', skipCatalogueRefresh: true, probeQuota: false, deferStaleQuota: true,
    })
    assert.equal(strict.kind, 'none', 'omitting the no-binding fence cannot enable the group-only preview')
    assert.equal(usageCalls.length, beforeUsage)
    assert.deepEqual((await pool.query('SELECT id,epoch,state,paused,quota FROM byos_connections WHERE "ownerId"=$1 ORDER BY id', [f.ownerId])).rows, before)
    assert.deepEqual((await pool.query('SELECT * FROM byos_bindings WHERE "ownerId"=$1 ORDER BY id', [f.ownerId])).rows, bindings)
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 0)
    const unreported = templateModelsFixture([model.codex])
    try {
      assert.deepEqual(await profiles.agentProfileDispatchAvailability(pool, f.scope, request, { deferStaleQuota: true }), { available: true, reason: 'quota_check_required' }, 'a template probe cannot veto the credential model or displace its pending allowance')
      const unreportedTarget = await modules[3].resolveModelDispatch(pool, f.scope, undefined, 'cloud', undefined, {
        cloudPurpose: 'desktop', skipCatalogueRefresh: true, probeQuota: false, bindSubscription: false, deferStaleQuota: true,
      })
      assert.equal(unreportedTarget.kind, 'cloud')
      if (unreportedTarget.kind !== 'cloud') assert.fail('An unreported credential model remains eligible for quota admission')
      assert.equal(unreportedTarget.harness, 'claude_code')
      assert.equal(unreportedTarget.model, model.claude_code)
      assert.equal(unreportedTarget.quotaCheckPending, true)
      assert.deepEqual(unreportedTarget.entry.source, { kind: 'subscription', connectionId: f.connections.claude_code }, 'the unchecked preferred source still fences the later Codex entry')
      // Remove the actual Agent, rather than one ID from its shortcut list.
      // An unresolved preferred allowance still cannot be bypassed for Codex.
      const catalogue = JSON.parse(process.env.MIKKA_CLOUD_TEMPLATE_MODELS!)
      catalogue.templates.desktop.models = catalogue.templates.desktop.models.filter((info: { harness: string }) => info.harness !== 'claude_code')
      process.env.MIKKA_CLOUD_TEMPLATE_MODELS = JSON.stringify(catalogue)
      assert.equal((await profiles.agentProfileDispatchAvailability(pool, f.scope, request, { deferStaleQuota: true })).available, false, 'a pending preferred allowance cannot be skipped for a later supported source')
    } finally { unreported.restore() }
    const pinned = { ...request, asked: { harness: 'claude_code' as const, model: model.claude_code } }
    for (const quota of [null, {}, { ...storedQuota(94_000), status: 'unknown' }, { ...storedQuota(94_000), source: 'local_credentials' }, storedQuota(94_000, 1)]) {
      await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1', [f.connections.claude_code, JSON.stringify(quota)])
      assert.equal((await profiles.agentProfileDispatchAvailability(pool, f.scope, pinned, { deferStaleQuota: true })).available, false)
    }
    await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1', [f.connections.claude_code, JSON.stringify(storedQuota(94_000))])
    for (const state of ['paused', 'removed', 'disconnected'] as const) {
      await pool.query('UPDATE byos_connections SET paused=$2,"removedAt"=CASE WHEN $3 THEN now() END,state=$4 WHERE id=$1', [f.connections.claude_code, state === 'paused', state === 'removed', state === 'paused' ? 'connected' : 'disconnected'])
      assert.equal((await profiles.agentProfileDispatchAvailability(pool, f.scope, pinned, { deferStaleQuota: true })).available, false, state)
    }
    await pool.query('UPDATE byos_connections SET paused=false,"removedAt"=NULL,state=\'connected\' WHERE id=$1', [f.connections.claude_code])
    await pool.query('UPDATE user_e2b_keys SET "lastErrorCode"=\'invalid\' WHERE "userId"=$1', [f.ownerId])
    assert.equal((await profiles.agentProfileDispatchAvailability(pool, f.scope, pinned, { deferStaleQuota: true })).available, false, 'no cloud destination remains a real denial')
    await pool.query('UPDATE user_e2b_keys SET "lastErrorCode"=NULL WHERE "userId"=$1', [f.ownerId])
    const bindingId = await bindAgentToConnection(pool, f.scope, f.agents.claude_code, 'claude_code', f.connections.claude_code, model.claude_code)
    await pool.query(`INSERT INTO agent_runs (id,"userId","botId","issueId","agentId","deviceId",status,"stopReason",prompt,"agentDefinition",report,"startedAt","finishedAt")
      VALUES ($1,$2,$3,$4,$5,$6,'failed','provider_failure','Synthetic provider failure',$7,$8,now()-interval '1 second',now())`,
    [randomUUID(), f.ownerId, f.botId, f.issueId, f.agents.claude_code, f.deviceId, JSON.stringify({ harness: 'claude_code', model: model.claude_code, subscription: { bindingId, modelId: model.claude_code }, executionIdentity: { workspaceId: f.workspaceId } }), JSON.stringify({ providerFailure: { kind: 'auth', retryable: false, status: 401, code: 'authentication_failed' } })])
    assert.equal((await profiles.agentProfileDispatchAvailability(pool, f.scope, pinned, { deferStaleQuota: true })).available, false, 'provider failure memory wins over a positive old allowance')
    assert.equal(usageCalls.length, beforeUsage)
  })
  const exercise = async (withProfiles: boolean, missingCodex: boolean, autoModelRouting = true, explicitDefault = false, parentMode: 'prepared' | 'metadata-only' = 'prepared') => {
    const f = await fixture(withProfiles, missingCodex, false, explicitDefault ? 'default' : undefined)
    await f.assign('claude_code', 'implementer')
    const readParent = async () => (await pool.query(`
      SELECT to_jsonb(m) AS machine, to_jsonb(d) AS device
      FROM cloud_machines m
      JOIN devices d ON d.id=m."deviceId" AND d."ownerId"=m."ownerId"
      WHERE m."workspaceId"=$1 AND m."ownerId"=$2 AND m."deviceId"=$3
    `, [f.workspaceId, f.ownerId, f.deviceId])).rows[0]
    if (parentMode === 'metadata-only') {
      await pool.query(`UPDATE devices SET harnesses='[]'::jsonb,"lastSeenAt"=NULL WHERE id=$1 AND "ownerId"=$2`, [f.deviceId, f.ownerId])
      await pool.query(`UPDATE cloud_machines SET state='sleeping',"sandboxId"=NULL,"runtimeReady"=false WHERE "workspaceId"=$1 AND "ownerId"=$2 AND "deviceId"=$3`, [f.workspaceId, f.ownerId, f.deviceId])
    }
    const parentBefore = parentMode === 'metadata-only' ? await readParent() : undefined
    if (parentMode === 'metadata-only') {
      assert.ok(parentBefore)
      assert.deepEqual([parentBefore.machine.state, parentBefore.machine.sandboxId, parentBefore.machine.runtimeReady, parentBefore.device.lastSeenAt, parentBefore.device.harnesses], ['sleeping', null, false, null, []])
    }
    if (!autoModelRouting) await pool.query('UPDATE model_order_settings SET "autoModelRouting"=false WHERE "ownerId"=$1 AND "workspaceId"=$2', [f.ownerId, f.workspaceId])
    const originalRequest = 'ORIGINAL_IMPLEMENTATION_REQUEST: implement the backend; do not reinterpret this as the current review assignment.'
    await pool.query('UPDATE issues SET title=$2,content=$3 WHERE id=$1', [f.issueId, 'Build the requested backend deliverable', JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: originalRequest }] }] })])
    const profileId = explicitDefault
      ? (await requestedTaskSelection(pool, { ...f.scope, issueId: f.issueId }, f.sourceEventId)).profileId
      : f.implement?.id
    if (explicitDefault) assert.equal(profileId, 'default')
    const selected = await profiles.resolveAgentProfileDispatch(pool, f.scope, {
      issueId: f.issueId, stage: 'execute', profileId, location: 'cloud', cloudPurpose: 'desktop',
    })
    assert.equal(selected.target.kind, 'cloud')
    const subscriptionBindingId = await bindAgentToConnection(pool, f.scope, f.agents.claude_code, 'claude_code', f.connections.claude_code, model.claude_code)
    const dispatch = createFactoryDispatch(pool, f.store, (tx, _owner, _input, _bot, context) => queueCloudRun(pool, f.actor, {
      botId: f.botId, issueId: f.issueId, agentId: f.agents.claude_code, deviceRepoId: f.repoId,
      title: 'Create a checked deliverable', body: 'Synthetic actual-queue fixture', model: model.claude_code, subscriptionBindingId,
      agentProfile: selected.agentProfile,
      idempotencyKey: `factory:${context.attemptId}`, sourceEventId: context.sourceEventId,
    }, tx))
    const source = await dispatch(f.ownerId, { binding: factoryBinding(f.task), agentId: f.agents.claude_code, deviceRepoId: f.repoId })
    const sha = 'a'.repeat(40), deliverySha = 'b'.repeat(40), nativeSession = `claude-native-${source.runId}`
    await pool.query(`UPDATE agent_runs SET status='succeeded',"startedAt"=now(),"finishedAt"=now(),"sessionId"=$2,"stopReason"='submitted',report=$3 WHERE id=$1`, [source.runId, nativeSession, JSON.stringify({ sourceCommit: sha, deliverableCommit: deliverySha, summary: 'PRIVATE_PRODUCER_REPORT Synthetic successful implementation and validation report', runtime: { observedModel: model.claude_code } })])
    await addFactoryVisualEvidence(pool, source.runId)
    if (parentMode === 'metadata-only') {
      assert.equal((await pool.query('DELETE FROM computer_run_bindings WHERE "runId"=$1 AND "ownerId"=$2', [source.runId, f.ownerId])).rowCount, 1)
    }
    const sourceBefore = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [source.runId])).rows[0]
    if (missingCodex && parentMode === 'prepared') await pool.query(`UPDATE cloud_machines SET state='sleeping' WHERE "workspaceId"=$1 AND "ownerId"=$2`, [f.workspaceId, f.ownerId])
    const beforeReview = decisionCounts()
    const reconciler = createFactoryReconciler(pool, f.store, undefined, {}, f.botId, automaticFactoryDispatch(pool))
    await reconciler.run(f.ownerId, source.runId)
    const current = (await pool.query('SELECT * FROM factory_tasks WHERE id=$1', [f.task.id])).rows[0]
    assert.equal(current.stage, 'review', current.reason); assert.equal(current.status, 'running', current.reason)
    const attempt = (await pool.query('SELECT * FROM factory_attempts WHERE id=$1', [current.attemptId])).rows[0]
    const candidate = (await pool.query('SELECT * FROM factory_candidates WHERE id=$1', [current.candidateId])).rows[0]
    const run = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [attempt.runId])).rows[0]
    // Both roles have explicit assignments to this account. The checker starts its own native session.
    const expectedHarness = 'claude_code' as const
    const runtime = (await pool.query('SELECT * FROM bot_cloud_runtimes WHERE "botId"=$1 AND harness=$2', [f.botId, expectedHarness])).rows[0]
    assert.equal(run.agentId, runtime.agentId); assert.equal(run.issueId, f.issueId); assert.equal(run.botId, f.botId)
    assert.equal(attempt.taskId, f.task.id); assert.equal(attempt.candidateId, candidate.id)
    assert.equal(candidate.runId, source.runId); assert.equal(candidate.taskId, f.task.id)
    assert.equal(run.baseBranch, deliverySha); assert.equal(run.status, 'queued')
    for (const key of ['sessionId', 'continuesRunId', 'retryOf', 'questionContinuation']) assert.equal(run[key], null, key)
    assert.equal(run.agentDefinition.profileOriginRunId, undefined)
    assert.equal(run.agentDefinition.harness, expectedHarness); assert.equal(run.agentDefinition.model, model[expectedHarness])
    assert.equal(run.agentDefinition.modelSource, 'subscription'); assert.equal(run.agentDefinition.readOnly, true)
    assert.equal(run.agentDefinition.definitionDigest, workerDefinitionDigest(run.agentDefinition))
    const binding = (await pool.query('SELECT * FROM byos_bindings WHERE id=$1', [run.agentDefinition.subscription.bindingId])).rows[0]
    assert.equal(binding.connectionId, f.connections[expectedHarness]); assert.equal(binding.consumerId, runtime.agentId)
    const frozen = run.agentDefinition.agentProfile
    assert.equal(frozen.profileId, 'default'); assert.equal(frozen.source, 'default')
    assert.ok(!String(run.prompt).includes('PRIVATE_PROFILE_'), 'no custom Profile is chosen for Review automatically')
    if (withProfiles) assert.equal(sourceBefore.agentDefinition.agentProfile.profileId, explicitDefault ? 'default' : f.implement!.id)
    // Decision 2026-11-15-1630: no model routing and no Profile selection, whatever the old routing column says.
    assert.deepEqual(decisionCounts(), beforeReview, 'Review asks no Decision to choose a model or a Profile')
    assert.equal(run.agentDefinition.modelDispatch.routing, undefined, 'no routing snapshot is recorded')
    assert.deepEqual(handoffs.at(-1), { previous: source.runId, runId: run.id })
    assert.deepEqual((await pool.query('SELECT * FROM agent_runs WHERE id=$1', [source.runId])).rows[0], sourceBefore)
    const afterDecisions = decisionCounts()
    await reconciler.run(f.ownerId, source.runId)
    assert.deepEqual(decisionCounts(), afterDecisions, 'reconciling the same source again does not repeat either Decision')
    const stages = await pool.query('SELECT stage FROM factory_attempts WHERE "taskId"=$1 ORDER BY position', [f.task.id])
    assert.deepEqual(stages.rows.map(row => row.stage), ['execute', 'review'])
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 2)
    if (missingCodex) { assert.notEqual(runtime.agentId, f.agents.codex); assert.equal(runtime.repoId, f.repoId) }
    if (parentBefore) assert.deepEqual(await readParent(), parentBefore, 'producer and independent Review must not prepare, wake or change the parent')
    return { ...f, source, current, attempt, candidate, run }
  }
  await t.test('CC implementation with a custom Profile reviews with the built-in role on its own Agent and subscription', async () => { await exercise(true, false) })
  await t.test('a prepared sleeping parent with missing Codex metadata still reviews without provider I/O', async () => { await exercise(true, true) })
  await t.test('after cloud binding release the recorded Bot can review without preparing its parent or selecting a Profile', async () => {
    const before = decisionInputs.length
    await exercise(true, true, true, false, 'metadata-only')
    assert.equal(decisionInputs.slice(before).filter(call => call.purpose === 'factory-agent-profile').length, 0)
  })
  await t.test('no configured Profile retains CC despite Codex being first in model preference', async () => { await exercise(false, false) })
  await t.test('an owner Default task keeps the built-in role for its Review stage', async () => {
    const before = decisionInputs.length
    await exercise(true, false, true, true)
    assert.equal(decisionInputs.slice(before).filter(call => call.purpose === 'factory-agent-profile').length, 0)
  })
  const profileRefusal = 'The selected Agent Profile changed or is no longer available. Select an available Profile for a new run.'
  const unclaimedReview = async (withRouting = false) => {
    const f = await exercise(false, false, withRouting)
    // Persist the exact host claim-refusal shape. No worker claim, session,
    // model invocation or question exists; the producer and its artifact stay real.
    await pool.query(`UPDATE agent_runs SET status='failed',"stopReason"='blocked',error=$2,
      report=$3,"finishedAt"=now(),"updatedAt"=now() WHERE id=$1 AND status='queued'`,
    [f.run.id, profileRefusal, JSON.stringify({ summary: profileRefusal, filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null })])
    const { createFactoryQuestions } = await import('./questions/store')
    const { reconcileFactoryCheck } = await import('./reconcile-check')
    const questions = createFactoryQuestions(pool, f.store, async () => { throw new Error('An unclaimed refusal cannot start a question continuation') })
    const reconcile = createFactoryReconciler(pool, f.store, questions, { review: reconcileFactoryCheck }, f.botId)
    await reconcile.run(f.ownerId, f.run.id)
    return { ...f, blocked: await f.store.read(f.ownerId, f.task.id) }
  }
  const { createFactoryHumanStore } = await import('./human-store')
  const humanStore = (dispatch = automaticFactoryDispatch(pool)) => createFactoryHumanStore(pool, botId => bindFactoryStoreWorkspace(pool, createFactoryStore(pool,
    async (owner, issueId, tx) => (await tx.query('SELECT 1 FROM issues WHERE id=$1 AND "userId"=$2', [issueId, owner])).rowCount === 1,
    botId, { independent: factoryCheckIndependent, gates: factoryCheckGates }), botId), dispatch)
  const unsubmittedReview = async (snapshot = false) => {
    const f = await exercise(false, false, false)
    // The daemon boundary is synthetic; queue, immutable completion receipt,
    // original candidate, Owner API, authorization and fresh dispatch are real.
    // Legacy workers did not attach a check snapshot to an unsubmitted turn.
    const report = { summary: 'Session ended without a submission summary.', filesChanged: [], verify: { status: 'not_run' },
      openQuestions: [], nextStep: null, ...(snapshot ? { check: { sha: f.run.baseBranch, readOnly: true } } : {}) }
    await pool.query(`UPDATE agent_runs SET status='stopped',"stopReason"='turn_ended',error=NULL,
      "startedAt"=clock_timestamp()-interval '1 second',"finishedAt"=clock_timestamp(),"sessionId"=$2,report=$3 WHERE id=$1 AND status='queued'`,
      [f.run.id, `independent-unsubmitted-${f.run.id}`, JSON.stringify(report)])
    const { reconcileFactoryCheck } = await import('./reconcile-check')
    const reconciler = createFactoryReconciler(pool, f.store, undefined, { review: reconcileFactoryCheck }, f.botId)
    await reconciler.run(f.ownerId, f.run.id)
    const blocked = await f.store.read(f.ownerId, f.task.id)
    assert.equal(blocked.task.status, 'blocked'); assert.equal(blocked.task.stage, 'review')
    const attempt = (await pool.query('SELECT * FROM factory_attempts WHERE id=$1', [blocked.task.attemptId])).rows[0]
    assert.equal(attempt.output.completion.stopReason, 'turn_ended')
    assert.equal(attempt.output.completion.trustedFailureProvenance, snapshot)
    assert.equal(attempt.sessionId, `independent-unsubmitted-${f.run.id}`)
    return { ...f, blocked, attempt }
  }
  for (const snapshot of [false, true]) await t.test(`Owner finishes the one unsubmitted review with a fresh independent checker (daemon snapshot: ${snapshot})`, async () => {
    const f = await unsubmittedReview(snapshot), human = humanStore()
    const { handleFactory } = await import('./http')
    const { factoryEventId } = await import('./event-id')
    const binding = { taskId: f.task.id, revision: f.blocked.task.revision }, eventId = randomUUID()
    const request = { userId: f.ownerId, method: 'POST', taskId: f.task.id, origin: 'https://app.example',
      url: `https://app.example/api/factory/tasks/${f.task.id}`, body: { binding, eventId, action: 'retry', reason: 'Finish the unsubmitted independent review of this same candidate.' } }
    const beforeRun = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.run.id])).rows[0]
    const beforeProducer = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.source.runId])).rows[0]
    const beforeAttempt = (await pool.query('SELECT * FROM factory_attempts WHERE id=$1', [f.attempt.id])).rows[0]
    const beforeCandidate = (await pool.query('SELECT * FROM factory_candidates WHERE id=$1', [f.candidate.id])).rows[0]
    const beforeFinish = (await pool.query('SELECT * FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2',
      [f.task.id, factoryEventId('check-completion', f.run.id)])).rows[0]
    const beforeHandoffs = handoffs.length, beforeDecisions = decisionCounts()
    const detail = await handleFactory(human, { ...request, method: 'GET' })
    assert.equal(detail.status, 200)
    assert.deepEqual((detail.body as { checkSubmissionRecovery?: unknown }).checkSubmissionRecovery, { binding })
    assert.equal((detail.body as { checkStartRecovery?: unknown }).checkStartRecovery, undefined, 'an executed turn is never described as unstarted')
    await assert.rejects(f.store.apply(f.ownerId, binding, randomUUID(), { action: 'retry', reason: 'A model cannot acquire the Owner capability' }), { code: 'factoryTransition' })
    assert.equal((await handleFactory(human, { ...request, userId: null })).status, 401)
    assert.equal((await handleFactory(human, { ...request, origin: 'https://other.example' })).status, 403)
    assert.equal((await handleFactory(human, { ...request, userId: await seedUser(pool, 'foreign-review-owner') })).status, 404)
    const [response, duplicate] = await Promise.all([handleFactory(human, request), handleFactory(human, request)])
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.deepEqual(duplicate, response)
    const result = response.body as FactorySnapshot, nextAttempt = result.attempts.find(a => a.id === result.task.attemptId)!
    assert.equal(result.task.stage, 'review'); assert.equal(result.task.status, 'running')
    assert.equal(result.task.revision, binding.revision + 2)
    assert.equal(result.task.candidateId, f.candidate.id); assert.equal(result.task.sourceEventId, f.sourceEventId)
    assert.notEqual(nextAttempt.id, f.attempt.id); assert.ok(nextAttempt.runId)
    const next = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [nextAttempt.runId])).rows[0]
    assert.equal(next.status, 'queued'); assert.equal(next.kind, 'acceptance'); assert.equal(next.baseBranch, beforeRun.baseBranch)
    for (const key of ['harness', 'model', 'subscription', 'agentProfile', 'modelDispatch'])
      assert.deepEqual(next.agentDefinition[key], beforeRun.agentDefinition[key], key)
    assert.equal(next.agentDefinition.readOnly, true)
    for (const key of ['sessionId', 'startedAt', 'leaseExpiresAt', 'continuesRunId', 'retryOf', 'questionContinuation']) assert.equal(next[key], null, key)
    assert.equal(next.agentDefinition.profileOriginRunId, undefined)
    const nextOutput = (await pool.query('SELECT output FROM factory_attempts WHERE id=$1', [nextAttempt.id])).rows[0].output
    for (const key of ['stage', 'candidateId', 'sha', 'repository', 'candidateEnvironment', 'requestEpoch', 'command', 'inferCommand', 'reportOnly', 'policy'])
      assert.deepEqual(nextOutput.check[key], beforeAttempt.output.check[key], key)
    assert.deepEqual(decisionCounts(), beforeDecisions)
    assert.equal(handoffs.length, beforeHandoffs + 1)
    assert.deepEqual(handoffs.at(-1), { previous: f.run.id, runId: next.id })
    assert.deepEqual((await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.run.id])).rows[0], beforeRun)
    assert.deepEqual((await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.source.runId])).rows[0], beforeProducer)
    assert.deepEqual((await pool.query('SELECT * FROM factory_attempts WHERE id=$1', [f.attempt.id])).rows[0], beforeAttempt)
    assert.deepEqual((await pool.query('SELECT * FROM factory_candidates WHERE id=$1', [f.candidate.id])).rows[0], beforeCandidate)
    assert.deepEqual((await pool.query('SELECT * FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, beforeFinish.eventId])).rows[0], beforeFinish)
    const receipt = (await pool.query('SELECT request FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, eventId])).rows[0]
    assert.equal(receipt.request.kind, 'owner_check_submission_recovery')
    assert.equal(receipt.request.runId, f.run.id); assert.equal(receipt.request.attemptId, f.attempt.id)
    assert.deepEqual(await handleFactory(human, request), response)
    assert.equal(handoffs.length, beforeHandoffs + 1)
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 3)
    assert.equal(result.attempts.filter(a => a.stage === 'execute').length, 1)
    // A further unsubmitted execution does not authorize an unbounded series
    // of independent reviews. The one explicit completion opportunity is spent.
    await pool.query(`UPDATE agent_runs SET status='stopped',"stopReason"='turn_ended',error=NULL,
      "startedAt"=clock_timestamp()-interval '1 second',"finishedAt"=clock_timestamp(),"sessionId"=$2,report=$3 WHERE id=$1`,
      [next.id, `fresh-independent-${next.id}`, beforeRun.report])
    const { reconcileFactoryCheck } = await import('./reconcile-check')
    await createFactoryReconciler(pool, f.store, undefined, { review: reconcileFactoryCheck }, f.botId).run(f.ownerId, next.id)
    const ended = await f.store.read(f.ownerId, f.task.id)
    assert.equal(ended.task.status, 'blocked'); assert.equal(ended.checkSubmissionRecovery, undefined)
    assert.equal((await handleFactory(human, { ...request, body: { ...request.body, eventId: randomUUID(),
      binding: { taskId: f.task.id, revision: ended.task.revision } } })).status, 409)
    assert.equal(handoffs.length, beforeHandoffs + 1)
  })
  await t.test('an unsubmitted-review capability refuses verdicts, changed receipts, cancellation, active work and stale custody', async t => {
    const f = await unsubmittedReview(), human = humanStore(), { handleFactory } = await import('./http')
    const { factoryEventId } = await import('./event-id')
    const beforeRun = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.run.id])).rows[0]
    const beforeAttempt = (await pool.query('SELECT * FROM factory_attempts WHERE id=$1', [f.attempt.id])).rows[0]
    const beforeHandoffs = handoffs.length, binding = { taskId: f.task.id, revision: f.blocked.task.revision }
    const runChange = (column: string, value: unknown) => async () => {
      await pool.query(`UPDATE agent_runs SET "${column}"=$2 WHERE id=$1`, [f.run.id, value])
      return async () => { await pool.query(`UPDATE agent_runs SET "${column}"=$2 WHERE id=$1`, [f.run.id, beforeRun[column]]) }
    }
    const cases: [string, () => Promise<() => Promise<void>>, (404 | 409)?][] = [
      ['submitted result', runChange('stopReason', 'submitted')],
      ['verdict criteria', runChange('report', { ...beforeRun.report, criteria: [{ text: 'A completed finding', passed: false, evidence: 'Synthetic verdict' }] })],
      ['verification result', runChange('report', { ...beforeRun.report, verify: { status: 'passed', command: 'node check.mjs', exitCode: 0 } })],
      ['stop request', runChange('stopRequestedAt', new Date())],
      ['live lease', runChange('leaseExpiresAt', new Date(Date.now() + 60_000))],
      ['mismatched native session', runChange('sessionId', 'another-check-session')],
      ['native continuation', runChange('continuesRunId', f.source.runId)],
      ['provider lineage', runChange('retryOf', f.source.runId)],
      ['changed immutable completion data', async () => {
        await pool.query(`UPDATE factory_attempts SET output=jsonb_set(output,'{completion,summary}','"rewritten"') WHERE id=$1`, [f.attempt.id])
        return async () => { await pool.query('UPDATE factory_attempts SET output=$2 WHERE id=$1', [f.attempt.id, beforeAttempt.output]) }
      }],
      ['missing completion receipt', async () => {
        const replacement = randomUUID(), eventId = factoryEventId('check-completion', f.run.id)
        await pool.query('UPDATE factory_events SET "eventId"=$3 WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, eventId, replacement])
        return async () => { await pool.query('UPDATE factory_events SET "eventId"=$3 WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, replacement, eventId]) }
      }],
      ['request epoch changed', async () => {
        await pool.query('UPDATE factory_tasks SET "sourceEventId"=$2 WHERE id=$1', [f.task.id, randomUUID()])
        return async () => { await pool.query('UPDATE factory_tasks SET "sourceEventId"=$2 WHERE id=$1', [f.task.id, f.sourceEventId]) }
      }, 404],
      ['candidate removed', async () => {
        await pool.query('UPDATE factory_tasks SET "candidateId"=NULL WHERE id=$1', [f.task.id])
        return async () => { await pool.query('UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1', [f.task.id, f.candidate.id]) }
      }],
      ['Owner cancellation', async () => {
        await pool.query("UPDATE factory_tasks SET status='cancelled' WHERE id=$1", [f.task.id])
        return async () => { await pool.query("UPDATE factory_tasks SET status='blocked' WHERE id=$1", [f.task.id]) }
      }],
      ['unresolved question', async () => {
        const id = randomUUID()
        await pool.query(`INSERT INTO factory_questions (id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision","waitingBinding",kind,question,request,status,reason,"sourceEventId")
          VALUES ($1,$2,$3,$4,$5,'review',$6,$7,$8,$9,'context','Synthetic unresolved review question','{}','waiting_user','Needs an Owner answer',$10)`,
          [id, f.ownerId, f.issueId, f.task.id, f.attempt.id, f.run.id, beforeRun.sessionId, f.blocked.task.revision,
            JSON.stringify(factoryBinding(f.blocked.task)), f.sourceEventId])
        return async () => { await pool.query('DELETE FROM factory_questions WHERE id=$1', [id]) }
      }],
      ['another live run', async () => {
        await pool.query("UPDATE agent_runs SET status='running' WHERE id=$1", [f.source.runId])
        return async () => { await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [f.source.runId]) }
      }],
    ]
    for (const [name, change, expectedStatus = 409] of cases) await t.test(name, async () => {
      const undo = await change()
      try {
        const request = { userId: f.ownerId, method: 'POST', taskId: f.task.id,
          origin: 'https://app.example', url: `https://app.example/api/factory/tasks/${f.task.id}`,
          body: { binding, eventId: randomUUID(), action: 'retry', reason: 'Retry only if host custody is still valid' } }
        const detail = await handleFactory(human, { ...request, method: 'GET' })
        assert.equal(detail.status, expectedStatus === 404 ? 404 : 200)
        assert.equal((detail.body as { checkSubmissionRecovery?: unknown }).checkSubmissionRecovery, undefined)
        const response = await handleFactory(human, request)
        assert.equal(response.status, expectedStatus)
        assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 2)
        assert.equal(handoffs.length, beforeHandoffs)
      } finally { await undo() }
    })
    const { readFactoryCheckFailure } = await import('./check-recovery-evidence')
    const tx = await pool.connect()
    try { await assert.rejects(readFactoryCheckFailure(tx, f.blocked.task), { code: 'factoryCheckBindingMismatch' }) }
    finally { tx.release() }
  })
  await t.test('an unclaimed Profile refusal stays an independent-check block, not a question-recovery mismatch', async () => {
    const f = await unclaimedReview()
    assert.equal(f.blocked.task.status, 'blocked')
    assert.equal(f.blocked.task.stage, 'review')
    assert.equal(f.blocked.task.candidateId, f.candidate.id)
    assert.equal(f.blocked.task.sourceEventId, f.sourceEventId)
    assert.equal(f.blocked.task.reason, `Independent check blocked: ${profileRefusal}`)
    assert.deepEqual(f.blocked.checkStartRecovery, { binding: { taskId: f.task.id, revision: f.blocked.task.revision } })
    assert.equal((await pool.query('SELECT 1 FROM factory_questions WHERE "taskId"=$1', [f.task.id])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 2)
    assert.equal(f.blocked.attempts.filter(a => a.stage === 'execute').length, 1)
  })
  for (const withRouting of [false]) await t.test(`Owner retry preserves the ${withRouting ? 'routed' : 'legacy without routing'} review source without a new execution or model selection`, async () => {
    const f = await unclaimedReview(withRouting)
    assert.equal(f.run.agentDefinition.modelDispatch.routing !== undefined, withRouting)
    // New defaults and a different preferred Harness cannot reinterpret an
    // already frozen check, including one recorded before routing existed.
    await pool.query('UPDATE model_order_settings SET "autoModelRouting"=true,"preferredHarness"=\'codex\' WHERE "ownerId"=$1 AND "workspaceId"=$2', [f.ownerId, f.workspaceId])
    // Existing production rows retain the old question-mismatch reason and no
    // check-completion receipt. Eligibility must not require a backfill.
    const legacyReason = 'Question recovery blocked: factoryQuestionRunMismatch'
    await pool.query('UPDATE factory_tasks SET reason=$2 WHERE id=$1', [f.task.id, legacyReason])
    await pool.query('UPDATE factory_attempts SET reason=$2,output=$3 WHERE id=$1',
      [f.attempt.id, legacyReason, JSON.stringify({ ...f.attempt.output, runId: f.run.id })])
    const { factoryEventId } = await import('./event-id')
    await pool.query('DELETE FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, factoryEventId('check-completion', f.run.id)])
    assert.deepEqual((await f.store.read(f.ownerId, f.task.id)).checkStartRecovery, f.blocked.checkStartRecovery)
    // Production's prepared parent can already be parked. The same producer
    // must still authorize its runtime; a failed check cannot impersonate it.
    await pool.query("UPDATE cloud_machines SET state='sleeping' WHERE \"workspaceId\"=$1 AND \"ownerId\"=$2", [f.workspaceId, f.ownerId])
    // A newly preferred independent role must not replace the source already
    // frozen for this acceptance case when the person asks to retry it.
    await new profiles.AgentProfileStore(pool).create(f.scope, {
      name: 'Different review source', description: 'Synthetic independent role introduced after refusal', roles: ['Review'],
      harness: 'codex', model: { mode: 'fixed', harness: 'codex', model: model.codex, source: { kind: 'subscription', connectionId: f.connections.codex } },
      instructions: 'PRIVATE_PROFILE_Different_review', skills: ['independent-review'], effort: 'low',
    })
    const human = humanStore()
    const beforeCalls = decisionCounts(), beforeHandoffs = handoffs.length
    const beforeRun = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.run.id])).rows[0]
    const beforeProducer = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.source.runId])).rows[0]
    const eventId = randomUUID(), binding = { taskId: f.task.id, revision: f.blocked.task.revision }
    const change = { action: 'retry' as const, reason: 'Retry the same independent review after its allowance is available.' }
    const { handleFactory } = await import('./http')
    // The same authenticated-session adapter input used by the Owner route:
    // identity stays outside the JSON body, and the same-origin POST owns retry.
    const request = { userId: f.ownerId, method: 'POST', taskId: f.task.id, origin: 'https://app.example',
      url: `https://app.example/api/factory/tasks/${f.task.id}`, body: { binding, eventId, ...change } }
    const detail = await handleFactory(human, { ...request, method: 'GET' })
    assert.equal(detail.status, 200)
    assert.deepEqual((detail.body as { checkStartRecovery?: unknown }).checkStartRecovery, f.blocked.checkStartRecovery)
    assert.deepEqual(await handleFactory(human, { ...request, userId: null }), { status: 401, body: { error: 'authRequired' } })
    assert.deepEqual(await handleFactory(human, { ...request, origin: 'https://other.example' }), { status: 403, body: { error: 'originRejected' } })
    assert.deepEqual(await handleFactory(human, { ...request, body: { ...request.body, binding: { ...binding, taskId: randomUUID() } } }),
      { status: 422, body: { error: 'factoryInvalid' } })
    const [response, duplicate] = await Promise.all([handleFactory(human, request), handleFactory(human, request)])
    assert.equal(response.status, 200)
    assert.deepEqual(duplicate, response, 'concurrent copies of one Owner POST commit only one queue receipt')
    const result = response.body as FactorySnapshot
    assert.equal(result.task.stage, 'review')
    assert.equal(result.task.status, 'running', 'the Owner action must queue and bind work, not leave an orphan pending attempt')
    assert.equal(result.task.revision, f.blocked.task.revision + 2)
    assert.equal(result.task.candidateId, f.candidate.id)
    assert.equal(result.task.sourceEventId, f.sourceEventId)
    assert.notEqual(result.task.attemptId, f.attempt.id)
    assert.equal(result.attempts.filter(a => a.stage === 'execute').length, 1)
    const nextAttempt = result.attempts.find(a => a.id === result.task.attemptId)
    assert.ok(nextAttempt?.runId)
    const next = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [nextAttempt.runId])).rows[0]
    assert.equal(next.status, 'queued')
    assert.equal(next.kind, 'acceptance')
    assert.equal(next.baseBranch, f.run.baseBranch)
    assert.ok(beforeRun.thread_id)
    assert.equal(next.thread_id, beforeRun.thread_id)
    const { readOwnedThread } = await import('../thread-lifecycle-owner')
    const chain = await readOwnedThread(pool, { ...f.scope, runId: f.run.id })
    assert.equal(chain?.latestRunId, next.id)
    assert.deepEqual(chain?.attempts.slice(-2).map(attempt => attempt.runId), [f.run.id, next.id])
    assert.equal(next.agentDefinition.harness, 'claude_code')
    assert.equal(next.agentDefinition.model, model.claude_code)
    assert.deepEqual(next.agentDefinition.subscription, f.run.agentDefinition.subscription)
    assert.deepEqual(next.agentDefinition.agentProfile, f.run.agentDefinition.agentProfile)
    assert.deepEqual(next.agentDefinition.modelDispatch, f.run.agentDefinition.modelDispatch)
    assert.equal(next.agentDefinition.readOnly, true)
    for (const key of ['sessionId', 'startedAt', 'leaseExpiresAt', 'continuesRunId', 'retryOf', 'questionContinuation']) assert.equal(next[key], null, key)
    assert.equal(next.agentDefinition.profileOriginRunId, undefined)
    assert.deepEqual(decisionCounts(), beforeCalls, 'an explicit retry asks neither Profile nor difficulty Decision to choose another source')
    assert.equal(handoffs.length, beforeHandoffs + 1)
    assert.deepEqual(handoffs.at(-1), { previous: f.run.id, runId: next.id })
    assert.deepEqual((await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.run.id])).rows[0], beforeRun)
    assert.deepEqual((await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.source.runId])).rows[0], beforeProducer)
    assert.deepEqual(await handleFactory(human, request), response, 'the same Owner event replays its bound queue receipt')
    assert.deepEqual(await handleFactory(human, { ...request, body: { ...request.body, reason: 'Changed intent' } }),
      { status: 409, body: { error: 'factoryReplayMismatch' } })
    assert.equal(handoffs.length, beforeHandoffs + 1, 'a replay cannot start another handoff')
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 3)
  })
  await t.test('claimed, continued, stale or active work never acquires unstarted-review recovery', async t => {
    const f = await unclaimedReview(), human = humanStore(), binding = factoryBinding(f.blocked.task)
    const beforeRun = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.run.id])).rows[0]
    const beforeAttempt = (await pool.query('SELECT * FROM factory_attempts WHERE id=$1', [f.attempt.id])).rows[0]
    const beforeHandoffs = handoffs.length
    const runChange = (column: string, value: unknown) => async () => {
      await pool.query(`UPDATE agent_runs SET "${column}"=$2 WHERE id=$1`, [f.run.id, value])
      return async () => { await pool.query(`UPDATE agent_runs SET "${column}"=$2 WHERE id=$1`, [f.run.id, beforeRun[column]]) }
    }
    const cases: [string, () => Promise<() => Promise<void>>][] = [
      ['claimed start', runChange('startedAt', new Date())],
      ['native session', runChange('sessionId', 'synthetic-existing-session')],
      ['worker lease', runChange('leaseExpiresAt', new Date(Date.now() + 60_000))],
      ['native thread continuation', runChange('continuesRunId', f.source.runId)],
      ['provider retry lineage', runChange('retryOf', f.source.runId)],
      ['question continuation', runChange('questionContinuation', { originRunId: f.source.runId, requireSessionResume: true })],
      ['native Profile origin grant', runChange('agentDefinition', { ...beforeRun.agentDefinition, profileOriginRunId: f.source.runId })],
      ['attempt session', async () => {
        await pool.query('UPDATE factory_attempts SET "sessionId"=$2 WHERE id=$1', [f.attempt.id, 'synthetic-attempt-session'])
        return async () => { await pool.query('UPDATE factory_attempts SET "sessionId"=NULL WHERE id=$1', [f.attempt.id]) }
      }],
      ['actual native tool observation', async () => {
        const id = randomUUID()
        await pool.query('INSERT INTO run_chunks (id,"runId",seq,chunk) VALUES ($1,$2,1,$3)',
          [id, f.run.id, JSON.stringify({ type: 'tool-output-available', toolCallId: 'synthetic-observation', output: 'A command already ran' })])
        return async () => { await pool.query('DELETE FROM run_chunks WHERE id=$1', [id]) }
      }],
      ['changed request epoch', async () => {
        await pool.query(`UPDATE factory_attempts SET output=jsonb_set(output,'{requestEpoch}',to_jsonb($2::text)) WHERE id=$1`, [f.attempt.id, randomUUID()])
        return async () => { await pool.query('UPDATE factory_attempts SET output=$2 WHERE id=$1', [f.attempt.id, beforeAttempt.output]) }
      }],
      ['changed candidate SHA assignment', async () => {
        await pool.query(`UPDATE factory_attempts SET output=jsonb_set(output,'{check,sha}',to_jsonb($2::text)) WHERE id=$1`, [f.attempt.id, 'c'.repeat(40)])
        return async () => { await pool.query('UPDATE factory_attempts SET output=$2 WHERE id=$1', [f.attempt.id, beforeAttempt.output]) }
      }],
      ['another live task run', async () => {
        await pool.query("UPDATE agent_runs SET status='running' WHERE id=$1", [f.source.runId])
        return async () => { await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [f.source.runId]) }
      }],
      ['a real question on the producer attempt', async () => {
        const id = randomUUID()
        await pool.query(`INSERT INTO factory_questions (id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision","waitingBinding",kind,question,request,status,reason,"sourceEventId")
          VALUES ($1,$2,$3,$4,$5,'execute',$6,$7,1,$8,'context','Synthetic unresolved question','{}','waiting_user','Needs an Owner answer',$9)`,
        [id,f.ownerId,f.issueId,f.task.id,f.source.task.attemptId,f.source.runId,`claude-native-${f.source.runId}`,JSON.stringify(binding),f.sourceEventId])
        return async () => { await pool.query('DELETE FROM factory_questions WHERE id=$1', [id]) }
      }],
      ['ordinary failed check keeps its separate retry semantics', async () => {
        await pool.query("UPDATE factory_tasks SET status='failed' WHERE id=$1", [f.task.id])
        await pool.query("UPDATE factory_attempts SET status='failed' WHERE id=$1", [f.attempt.id])
        return async () => {
          await pool.query("UPDATE factory_tasks SET status='blocked' WHERE id=$1", [f.task.id])
          await pool.query("UPDATE factory_attempts SET status='blocked' WHERE id=$1", [f.attempt.id])
        }
      }],
    ]
    for (const [name, set] of cases) await t.test(name, async () => {
      const undo = await set()
      try {
        assert.equal((await f.store.read(f.ownerId, f.task.id)).checkStartRecovery, undefined)
        await assert.rejects(human.apply(f.ownerId, binding, randomUUID(), { action: 'retry', reason: 'Retry this same review' }),
          (error: { code?: string }) => ['factoryTransition','factoryStale'].includes(error.code ?? ''))
        assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 2)
        assert.equal((await pool.query('SELECT 1 FROM factory_attempts WHERE "taskId"=$1', [f.task.id])).rowCount, f.blocked.attempts.length)
        assert.equal(handoffs.length, beforeHandoffs)
      } finally { await undo() }
    })
  })
  await t.test('paused or revoked sources return 409, while unknown receipt failure still rolls back and throws', async () => {
    const f = await unclaimedReview(), human = humanStore(), binding = { taskId: f.task.id, revision: f.blocked.task.revision }
    const before = await f.store.read(f.ownerId, f.task.id), beforeHandoffs = handoffs.length
    const beforeEvents = (await pool.query('SELECT 1 FROM factory_events WHERE "taskId"=$1', [f.task.id])).rowCount
    const change = { action: 'retry' as const, reason: 'Retry only the existing review' }
    const { handleFactory } = await import('./http')
    const request = () => ({ userId: f.ownerId, method: 'POST', taskId: f.task.id, origin: 'https://app.example',
      url: `https://app.example/api/factory/tasks/${f.task.id}`, body: { binding, eventId: randomUUID(), ...change } })
    for (const sourceState of ['paused', 'revoked'] as const) {
      await pool.query('UPDATE byos_connections SET paused=$2,state=$3 WHERE id=$1',
        [f.connections.claude_code, sourceState === 'paused', sourceState === 'revoked' ? 'disconnected' : 'connected'])
      assert.deepEqual(await handleFactory(human, request()), { status: 409, body: { error: 'agentProfileUnavailable' } })
      await assert.rejects(human.apply(f.ownerId, binding, randomUUID(), change),
        (error: { code?: string; cause?: { status?: number; message?: string } }) => error.code === 'agentProfileUnavailable' &&
          error.cause?.status === 409 && error.cause?.message === 'Bot subscription unavailable')
      await pool.query("UPDATE byos_connections SET paused=false,state='connected' WHERE id=$1", [f.connections.claude_code])
      assert.deepEqual(await f.store.read(f.ownerId, f.task.id), before)
      assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 2)
      assert.equal((await pool.query('SELECT 1 FROM factory_events WHERE "taskId"=$1', [f.task.id])).rowCount, beforeEvents)
      assert.equal(handoffs.length, beforeHandoffs)
    }
    await pool.query(`CREATE FUNCTION reject_check_start_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.request->>'kind'='owner_check_start_recovery' THEN RAISE EXCEPTION 'synthetic check retry receipt failure'; END IF; RETURN NEW; END $$`)
    await pool.query('CREATE TRIGGER reject_check_start_receipt BEFORE INSERT ON factory_events FOR EACH ROW EXECUTE FUNCTION reject_check_start_receipt()')
    try {
      await assert.rejects(handleFactory(human, request()), /synthetic check retry receipt failure/)
      assert.deepEqual(await f.store.read(f.ownerId, f.task.id), before)
      assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 2)
      assert.equal((await pool.query(`SELECT 1 FROM factory_events WHERE "taskId"=$1 AND request->>'kind'='owner_check_start_recovery'`, [f.task.id])).rowCount, 0)
      assert.equal((await pool.query('SELECT 1 FROM factory_events WHERE "taskId"=$1', [f.task.id])).rowCount, beforeEvents)
      assert.equal(handoffs.length, beforeHandoffs)
    } finally {
      await pool.query('DROP TRIGGER reject_check_start_receipt ON factory_events')
      await pool.query('DROP FUNCTION reject_check_start_receipt()')
    }
  })
  await t.test('Owner frozen-check recovery holds membership through commit and refuses the next request after revocation', async () => {
    const f = await unclaimedReview(), dispatch = automaticFactoryDispatch(pool)
    const before = await f.store.read(f.ownerId, f.task.id), beforeHandoffs = handoffs.length, beforeDecisions = decisionCounts()
    const beforeEvents = (await pool.query('SELECT 1 FROM factory_events WHERE "taskId"=$1', [f.task.id])).rowCount
    assert.ok(beforeEvents !== null)
    const previousRuns = (await pool.query('SELECT * FROM agent_runs WHERE "issueId"=$1 ORDER BY id', [f.issueId])).rows
    const revoker = await pool.connect()
    const pid = (await revoker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    let queued = false, revoked = false, revocation: Promise<unknown> | undefined
    const human = humanStore(async (tx, store, task, run, recovery) => {
      const start = await dispatch(tx, store, task, run, recovery)
      assert.equal((await tx.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 3)
      queued = true
      // The current member lease serializes a real concurrent revocation after
      // the already admitted APP commit. It cannot slip between queue and commit.
      revocation = revoker.query("UPDATE mikka_workspace_members SET status='suspended' WHERE \"workspaceId\"=$1 AND \"userId\"=$2", [f.workspaceId, f.ownerId])
        .then(() => { revoked = true })
      const deadline = Date.now() + 1_000
      let blocked = false
      while (Date.now() < deadline) {
        blocked = (await pool.query('SELECT cardinality(pg_blocking_pids($1))>0 AS blocked', [pid])).rows[0].blocked
        if (blocked) break
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.equal(blocked, true, 'the real revocation waits on the held Workspace member')
      assert.equal(revoked, false)
      return start
    })
    const { handleFactory } = await import('./http')
    const request = { userId: f.ownerId, method: 'POST', taskId: f.task.id, origin: 'https://app.example',
      url: `https://app.example/api/factory/tasks/${f.task.id}`, body: { binding: { taskId: f.task.id, revision: f.blocked.task.revision },
        eventId: randomUUID(), action: 'retry', reason: 'Retry only the frozen independent review' } }
    try {
      const response = await handleFactory(human, request)
      assert.equal(response.status, 200, JSON.stringify(response.body))
      assert.equal(queued, true)
      await revocation
      assert.equal(revoked, true)
      assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 3)
      assert.equal((await pool.query('SELECT 1 FROM factory_attempts WHERE "taskId"=$1', [f.task.id])).rowCount, before.attempts.length + 1)
      assert.equal(handoffs.length, beforeHandoffs + 1)
      const admitted = await f.store.read(f.ownerId, f.task.id)
      const runHistory = (await pool.query('SELECT * FROM agent_runs WHERE "issueId"=$1 ORDER BY id', [f.issueId])).rows
      const eventHistory = (await pool.query('SELECT * FROM factory_events WHERE "taskId"=$1 ORDER BY "eventId"', [f.task.id])).rows
      assert.ok(eventHistory.length > beforeEvents)
      assert.equal(eventHistory.filter(event => event.request.kind === 'owner_check_start_recovery').length, 1)
      assert.deepEqual(runHistory.filter(run => previousRuns.some(previous => previous.id === run.id)), previousRuns,
        'a newly admitted retry preserves both the producer and failed check history')
      assert.deepEqual(await handleFactory(human, request), { status: 404, body: { error: 'factoryNotFound' } },
        'receipt replay after revocation cannot inherit the earlier admission')
      assert.deepEqual(await f.store.read(f.ownerId, f.task.id), admitted)
      assert.deepEqual((await pool.query('SELECT * FROM agent_runs WHERE "issueId"=$1 ORDER BY id', [f.issueId])).rows, runHistory)
      assert.deepEqual((await pool.query('SELECT * FROM factory_events WHERE "taskId"=$1 ORDER BY "eventId"', [f.task.id])).rows, eventHistory)
      assert.equal(handoffs.length, beforeHandoffs + 1)
      assert.deepEqual(decisionCounts(), beforeDecisions, 'neither an admitted retry nor a refused replay reselects the frozen model')
    } finally {
      await revocation
      revoker.release()
      await pool.query("UPDATE mikka_workspace_members SET status='active' WHERE \"workspaceId\"=$1 AND \"userId\"=$2", [f.workspaceId, f.ownerId])
    }
  })
  for (const quotaResult of ['fresh', 'available', 'exhausted', 'unknown', 'disconnect', 'pause', 'epoch'] as const) await t.test({
    fresh: 'default Profile admits explicitly named Codex after another preferred Harness',
    available: 'default Profile refreshes the same Codex quota after cloud preparation outlives its 60-second observation',
    exhausted: 'a refreshed exhausted allowance still refuses the original Profile without switching sources',
    unknown: 'a failed allowance read remains unknown and cannot admit the original Profile',
    disconnect: 'a disconnect during allowance refresh wins over the stale selected binding',
    pause: 'a pause during allowance refresh still prevents the selected subscription from running',
    epoch: 'a new connection revision during allowance refresh cannot refresh or reuse the old binding',
  }[quotaResult], async t => {
    const slowPreparation = quotaResult !== 'fresh'
    const f = await fixture(false, false), beforeDecisions = decisionCounts()
    const chatBotId = await seedBoundBot(pool, f.workspaceId, f.ownerId), issueId = await seedIssue(pool, f.ownerId, f.workspaceId), sourceEventId = randomUUID()
    await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload) VALUES ($1::uuid,$2,$3,$4,'user_message',$1::text,'{"text":"Run the explicit Codex task"}')`, [sourceEventId, f.ownerId, chatBotId, issueId])
    await pool.query('UPDATE model_order_settings SET "preferredHarness"=\'claude_code\' WHERE "ownerId"=$1 AND "workspaceId"=$2', [f.ownerId, f.workspaceId])
    await pool.query('UPDATE model_order_entries SET position=position+100 WHERE "ownerId"=$1 AND "workspaceId"=$2', [f.ownerId, f.workspaceId])
    await pool.query('UPDATE model_order_entries SET position=CASE WHEN harness=\'claude_code\' THEN 0 ELSE 1 END WHERE "ownerId"=$1 AND "workspaceId"=$2', [f.ownerId, f.workspaceId])
    assert.equal((await pool.query('SELECT 1 FROM factory_agent_profiles WHERE "ownerId"=$1 AND "workspaceId"=$2', [f.ownerId, f.workspaceId])).rowCount, 0)
    const selected = await profiles.resolveAgentProfileDispatch(pool, f.scope, {
      issueId, stage: 'execute', location: 'cloud', cloudPurpose: 'desktop',
      asked: { harness: 'codex', model: model.codex },
    })
    const target = selected.target
    assert.equal(target.kind, 'cloud')
    if (target.kind !== 'cloud') assert.fail('The named Codex source must resolve on the prepared fixture')
    assert.equal(target.harness, 'codex'); assert.equal(target.model, model.codex)
    assert.equal(selected.agentProfile?.profileId, 'default'); assert.equal(selected.agentProfile?.source, 'default')
    assert.equal(selected.selectionMode, 'picked')
    assert.deepEqual(target.entry.source, { kind: 'subscription', connectionId: f.connections.codex })
    const subscriptionBindingId = await bindAgentToConnection(pool, f.scope, f.agents.codex, 'codex', f.connections.codex, model.codex)
    const { SubscriptionWorkerClient } = await import('../subscription-worker-client')
    const syntheticRuntime = {
      MIKKA_BYOS_INFISICAL_ORIGIN: 'http://127.0.0.1:1', MIKKA_BYOS_INFISICAL_PROJECT: 'synthetic-quota',
      MIKKA_BYOS_INFISICAL_ENVIRONMENT: 'test', MIKKA_BYOS_INFISICAL_PATH: '/synthetic-custody',
      MIKKA_BYOS_ACCESS_INFISICAL_PATH: '/synthetic-access', MIKKA_BYOS_INFISICAL_TOKEN: 'synthetic-custody-token',
      MIKKA_BYOS_ACCESS_INFISICAL_TOKEN: 'synthetic-distinct-access-token', MIKKA_BYOS_SHARED_CUSTODY_IDENTITY: '0',
    }
    const originalRuntime = Object.fromEntries(Object.keys(syntheticRuntime).map(key => [key, process.env[key]]))
    Object.assign(process.env, syntheticRuntime)
    t.after(() => { for (const [key, value] of Object.entries(originalRuntime)) if (value === undefined) delete process.env[key]; else process.env[key] = value })
    let quotaReads = 0, preflightUnlocked = false
    t.mock.method(SubscriptionWorkerClient.prototype, 'call', async function<T>(method: string, input: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
      assert.equal(method, 'allowance', 'the quota preflight cannot send inference or acquire a new binding')
      assert.equal(input.revision, 1); assert.ok(signal); assert.equal(signal.aborted, false)
      quotaReads++
      // The actual service/repository parse and save the synthetic provider
      // response. No provider process runs; all authorization stays real.
      assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [issueId])).rowCount, 0)
      assert.equal((await pool.query('SELECT 1 FROM factory_tasks WHERE "issueId"=$1', [issueId])).rowCount, 0)
      const probe = await pool.connect()
      try {
        await probe.query('BEGIN')
        await probe.query('SELECT 1 FROM byos_connections WHERE id=$1 FOR UPDATE NOWAIT', [f.connections.codex])
        preflightUnlocked = true
      } finally { await probe.query('ROLLBACK'); probe.release() }
      if (quotaResult === 'disconnect') await pool.query(`UPDATE byos_connections SET state='disconnected',epoch=epoch+1 WHERE id=$1`, [f.connections.codex])
      if (quotaResult === 'pause') await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [f.connections.codex])
      if (quotaResult === 'epoch') await pool.query('UPDATE byos_connections SET epoch=epoch+1 WHERE id=$1', [f.connections.codex])
      if (quotaResult === 'unknown') return { status: 503, body: {} } as T
      return { status: 200, body: { plan_type: 'plus', credits: { has_credits: false, unlimited: false },
        rate_limit: { primary_window: { used_percent: quotaResult === 'exhausted' ? 100 : 10, limit_window_seconds: 18_000, reset_at: Math.floor(Date.now() / 1000) + 3600 } } } } as T
    })
    if (slowPreparation) {
      const observedAt = new Date(Date.now() - 60_001).toISOString()
      await pool.query(`UPDATE byos_connections SET quota=jsonb_set(quota,'{observedAt}',to_jsonb($2::text)) WHERE id=$1`, [f.connections.codex, observedAt])
      const { quota } = (await pool.query('SELECT quota FROM byos_connections WHERE id=$1', [f.connections.codex])).rows[0]
      assert.equal((await import('../subscription-quota')).subscriptionAvailability(quota, model.codex, 'codex').status, 'checking')
      assert.deepEqual(await profiles.agentProfileDispatchAvailability(pool, f.scope, {
        profileId: 'default', location: 'cloud', cloudPurpose: 'desktop', asked: { harness: 'codex', model: model.codex },
      }, { deferStaleQuota: true }), { available: true, reason: 'quota_check_required' })
      assert.equal(quotaReads, 0, 'group intent never refreshes or admits a subscription')
      await assert.rejects(profiles.assertProfileSelection(pool, f.scope, selected.agentProfile!), { code: 'agentProfileModelUnavailable' })
    }
    const { queueFactoryCloudRun } = await import('./queue-cloud')
    // These queue cases replace worker I/O above; retain the real service's
    // quota parser and revision-fenced save without the final-claim stub.
    useServiceUsage = true
    t.after(() => { useServiceUsage = false })
    const resultPending = queueFactoryCloudRun(pool, f.actor, {
      botId: f.botId, factoryBotId: chatBotId, issueId, agentId: f.agents.codex, deviceRepoId: f.repoId,
      title: 'Synthetic default Codex task', body: 'Validate original default Profile admission without provider I/O.',
      model: model.codex, subscriptionBindingId, agentProfile: selected.agentProfile,
      modelDispatch: { mode: 'picked', location: 'cloud', entry: target.entry },
      idempotencyKey: `coordinator:${randomUUID()}`, sourceEventId,
    })
    if (quotaResult !== 'fresh' && quotaResult !== 'available') {
      await assert.rejects(resultPending, ['disconnect', 'pause', 'epoch'].includes(quotaResult) ? { message: 'Bot subscription unavailable' } : { name: 'AgentProfileAdmissionError', message: 'agentProfileUnavailable' })
      assert.equal(quotaReads, 1); assert.equal(preflightUnlocked, true)
      assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [issueId])).rowCount, 0)
      assert.equal((await pool.query('SELECT 1 FROM factory_tasks WHERE "issueId"=$1', [issueId])).rowCount, 0)
      assert.deepEqual(selected.agentProfile?.targetEntry.source, { kind: 'subscription', connectionId: f.connections.codex })
      if (quotaResult === 'disconnect' || quotaResult === 'epoch') {
        const { quota } = (await pool.query('SELECT quota FROM byos_connections WHERE id=$1', [f.connections.codex])).rows[0]
        assert.equal((await import('../subscription-quota')).subscriptionAvailability(quota, model.codex, 'codex').status, 'checking', 'the old-revision provider response cannot save a new quota observation')
      }
      assert.deepEqual(decisionCounts(), beforeDecisions)
      return
    }
    const result = await resultPending
    const run = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [result.runId])).rows[0]
    assert.equal(run.status, 'queued'); assert.equal(run.agentId, f.agents.codex)
    assert.equal(run.agentDefinition.harness, 'codex'); assert.equal(run.agentDefinition.model, model.codex)
    assert.equal(run.agentDefinition.modelSource, 'subscription')
    assert.equal(run.agentDefinition.subscription.bindingId, subscriptionBindingId)
    assert.equal(run.agentDefinition.agentProfile.profileId, 'default')
    assert.equal(run.agentDefinition.agentProfile.source, 'default')
    assert.deepEqual(run.agentDefinition.agentProfile.targetEntry.source, { kind: 'subscription', connectionId: f.connections.codex })
    await checkProfileUnderRunLock(pool, result.runId)
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [issueId])).rowCount, 1)
    assert.equal((await pool.query('SELECT 1 FROM factory_tasks WHERE "issueId"=$1 AND "botId"=$2', [issueId, chatBotId])).rowCount, 1)
    assert.deepEqual(decisionCounts(), beforeDecisions, 'The zero-configuration named model requires neither Profile nor model Decision')
    assert.equal(quotaReads, slowPreparation ? 1 : 0, 'only the selected stale subscription needs one real service refresh')
    assert.equal(preflightUnlocked, slowPreparation, 'no source row is locked across the provider usage read')
  })
  await t.test('record initialization rejects foreign scope, unreported Harness and unprepared workspace', async () => {
    const f = await fixture(false, true)
    const invoke = async (actor = f.actor, harness = 'codex') => {
      const tx = await pool.connect()
      try { await tx.query('BEGIN'); const value = await ensureRecordedBotHarnessRuntime(tx, actor, f.botId, harness); await tx.query('COMMIT'); return value }
      catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
    }
    assert.equal(await invoke({ ...f.actor, userId: 'foreign-owner' }), null)
    assert.equal(await invoke({ ...f.actor, workspaceId: randomUUID() }), null)
    assert.equal(await invoke(f.actor, 'unknown-harness'), null)
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [f.deviceId, JSON.stringify(caps().filter(h => h.harness !== 'codex'))])
    assert.equal(await invoke(), null)
    await pool.query('UPDATE devices SET harnesses=$2,enabled=false WHERE id=$1', [f.deviceId, JSON.stringify(caps())])
    assert.equal(await invoke(), null)
    await pool.query('UPDATE devices SET enabled=true WHERE id=$1', [f.deviceId])
    await pool.query('UPDATE device_repos SET "repoPath"=\'/not-the-prepared-bot-workspace\' WHERE id=$1', [f.repoId])
    assert.equal(await invoke(), null)
    assert.equal((await pool.query("SELECT 1 FROM bot_cloud_runtimes WHERE \"botId\"=$1 AND harness='codex'", [f.botId])).rowCount, 0)
  })
  const { claimCloudRun } = await import('../computer/claim')
  const { AgentProfileAdmissionError, admitProfileSelection } = await import('./profile-admission')
  const { rebindExecutionDevice } = await import('../execution-identity')
  const claimFixture = async (inherit = false) => {
    const f = await fixture(true, false, inherit)
    // A Profile is used only when named; the person picks it in both modes.
    const selected = await profiles.resolveAgentProfileDispatch(pool, f.scope, { issueId: f.issueId, stage: 'execute', profileId: f.implement!.id, location: 'cloud', cloudPurpose: 'desktop' })
    if (selected.target.kind !== 'cloud') assert.fail(JSON.stringify(selected.target))
    const subscriptionBindingId = await bindAgentToConnection(pool, f.scope, f.agents.claude_code, 'claude_code', f.connections.claude_code, model.claude_code)
    const queue: typeof queueCloudRun = async (db, actor, input) => {
      const dispatch = createFactoryDispatch(db, f.store, tx => queueCloudRun(db, actor, input, tx))
      return dispatch(f.ownerId, { binding: factoryBinding(f.task), agentId: f.agents.claude_code, deviceRepoId: f.repoId })
    }
    const { runId } = await queue(pool, f.actor, {
      botId: f.botId, issueId: f.issueId, agentId: f.agents.claude_code, deviceRepoId: f.repoId,
      title: 'Claim the frozen Profile', body: 'Synthetic freshness boundary', model: model.claude_code,
      sourceEventId: f.sourceEventId,
      subscriptionBindingId, agentProfile: selected.agentProfile, readOnly: !inherit,
      ...(inherit ? { modelDispatch: { mode: selected.selectionMode ?? 'preference', location: 'cloud', entry: selected.target.entry } } : {}),
    })
    // The same handoff as provisioning, with no provider or model call.
    const threadDevice = randomUUID()
    await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,enabled) VALUES ($1,$2,'Prepared thread fixture','cloud',true)`, [threadDevice, f.ownerId])
    await pool.query(`UPDATE thread_machines SET state='running',"deviceId"=$2,"sandboxId"=$3 WHERE "runId"=$1`, [runId, threadDevice, `synthetic-thread-${runId}`])
    const source = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [runId])).rows[0]
    const definition = await rebindExecutionDevice(pool, source, threadDevice, pool)
    assert.ok(definition)
    await pool.query('UPDATE agent_runs SET "deviceId"=$2,"agentDefinition"=$3 WHERE id=$1', [runId, threadDevice, JSON.stringify(definition)])
    {
      const threadRepo = randomUUID()
      await pool.query(`INSERT INTO device_repos(id,"deviceId","userId","repoPath","baseBranch")
        SELECT $1,$2,"userId","repoPath","baseBranch" FROM device_repos WHERE id=$3`, [threadRepo, threadDevice, f.repoId])
      await pool.query('UPDATE agent_runs SET "deviceRepoId"=$2 WHERE id=$1', [runId, threadRepo])
      await pool.query('UPDATE thread_machines SET "repoId"=$2 WHERE "runId"=$1', [runId, threadRepo])
    }
    return { ...f, runId, threadDevice, subscriptionBindingId, definition, inherit }
  }
  const claim = async (f: Awaited<ReturnType<typeof claimFixture>>) => {
    const lease = new Date(Date.now() + 30_000)
    const beforeClaim = f.inherit ? async (tx: import('pg').PoolClient) => {
      const queries = t.mock.method(tx, 'query')
      try {
        const result = await (await import('./runtime')).guardFactoryClaim(tx, f.ownerId, f.threadDevice, f.runId)
        assert.equal(result.preserveQuestionWorktree, true)
        const lineageReads = queries.mock.calls.filter(call => {
          const query = call.arguments[0]
          return typeof query === 'string' && query.includes('WITH RECURSIVE lineage AS') && query.includes('FROM lineage l')
        })
        assert.equal(lineageReads.length, 1, 'the lease claim resolves its Factory task lineage once')
      } finally {
        queries.mock.restore()
      }
    } : undefined
    return factoryResourceWorkspace(pool)(f.ownerId, f.task.id, () =>
      claimCloudRun(pool, f.actor, f.runId, f.threadDevice, lease, f.subscriptionBindingId, beforeClaim, undefined, false))
  }
  const refreshQuota = async (connectionId: string, used = .1) => {
    await pool.query(`UPDATE byos_connections SET quota=jsonb_set(jsonb_set(quota,'{observedAt}',$2::jsonb),'{windows,0,used}',$3::jsonb) WHERE id=$1`, [connectionId, JSON.stringify(new Date().toISOString()), JSON.stringify(used)])
  }
  const unchangedRun = async (f: Awaited<ReturnType<typeof claimFixture>>, status = 'queued') => {
    const rows = (await pool.query('SELECT * FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rows
    assert.equal(rows.length, 1, 'freshness does not dispatch a replacement run')
    assert.equal(rows[0].id, f.runId); assert.equal(rows[0].status, status)
    assert.deepEqual(rows[0].agentDefinition, f.definition, 'the exact Profile, model and credential remain frozen')
  }
  await t.test('a previous routing tier cannot authorize a different model on a Factory retry', async () => {
    const f = await claimFixture(true)
    assert.ok(await claim(f))
    const selection = f.definition.agentProfile!, harness = 'claude_code', nextModel = 'claude-sonnet-5-5'
    const routing = { version: 2, required: 'light', tier: 'light', model: model.claude_code, harness, reason: 'difficulty_fit' }
    const source = { ...f.definition, modelDispatch: { ...f.definition.modelDispatch, mode: 'preference', routing } }
    await pool.query(`UPDATE agent_runs SET status='failed',"stopReason"='error',"finishedAt"=now(),"leaseExpiresAt"=NULL,
      "sessionId"=$2,"agentDefinition"=$3 WHERE id=$1`, [f.runId, randomUUID(), { ...source, definitionDigest: workerDefinitionDigest(source) }])
    const { task } = await f.store.read(f.ownerId, f.task.id)
    const failed = await f.store.apply(f.ownerId, factoryBinding(task), randomUUID(), {
      action: 'finish', status: 'failed', reason: 'Execution failed', evidence: [], output: { reasonCode: 'run_failed' },
    })
    const retry = await f.store.apply(f.ownerId, factoryBinding(failed.task), randomUUID(), { action: 'retry', reason: 'Retry execution' })
    assert.deepEqual([retry.task.stage, retry.task.status, retry.task.sourceEventId], ['execute', 'pending', f.sourceEventId])
    const origin = { sourceRunId: f.runId, factoryContext: { attemptId: retry.task.attemptId, sourceEventId: f.sourceEventId } }
    const input = { ...f.scope, issueId: f.issueId, harness, model: model.claude_code, selection, subscriptionBindingId: f.subscriptionBindingId }
    assert.equal(await admitProfileSelection(pool, { ...input, ...origin }), f.runId)
    await assert.rejects(admitProfileSelection(pool, { ...input, ...origin, model: nextModel }), { detail: 'target_mismatch' })
    await assert.rejects(admitProfileSelection(pool, { ...input, ...origin, subscriptionBindingId: randomUUID() }), { detail: 'binding_unavailable' })
    await assert.rejects(admitProfileSelection(pool, { ...input, ...origin, selection: { ...selection, digest: 'changed' } }), { detail: 'continuation_mismatch' })

    const connection = f.connections.claude_code
    await pool.query(`UPDATE byos_connections SET "modelCatalog"=jsonb_set("modelCatalog",'{models}', $2) WHERE id=$1`,
      [connection, JSON.stringify([model.claude_code, nextModel])])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
      VALUES ($1,$2,$3,'catalogue',$4,1,'claude_cpa',$5)`, [randomUUID(), f.ownerId, f.workspaceId, connection, nextModel])
    const subscriptionBindingId = await bindAgentToConnection(pool, f.scope, f.agents.claude_code, harness, connection, nextModel)
    const switched = { ...input, model: nextModel, subscriptionBindingId, selection: { ...selection, targetEntry: { ...selection.targetEntry, model: nextModel } } }
    assert.equal(await admitProfileSelection(pool, switched), undefined, 'the new model and binding are independently valid for fresh work')
    await assert.rejects(admitProfileSelection(pool, { ...switched, ...origin, subscriptionBindingId: f.subscriptionBindingId }), { detail: 'binding_unavailable' })
    await assert.rejects(admitProfileSelection(pool, { ...switched, ...origin }), { code: 'agentProfileUnavailable', detail: 'continuation_mismatch' })
  })
  const planQuestionFixture = async () => {
    const [{ createFactoryQuestions }, { queueCloudQuestionContinuation }, { createFactoryClaim }, { factoryEventId }] = await Promise.all([
      import('./questions/store'), import('./questions/queue-continuation'), import('./claim'), import('./event-id'),
    ])
    const f = await fixture(true, false, false, undefined, true)
    assert.equal(f.task.stage, 'spec'); assert.equal(f.task.candidateId, null)
    // The selected Planner has its own Codex account and model.
    const selected = await profiles.resolveAgentProfileDispatch(pool, f.scope, {
      issueId: f.issueId, stage: 'spec', profileId: f.planner!.id, location: 'cloud', cloudPurpose: 'desktop',
      asked: { harness: 'codex', model: model.codex },
    })
    assert.equal(selected.agentProfile?.contentOnly, true); assert.equal(selected.agentProfile?.source, 'explicit')
    const target = selected.target
    if (target.kind !== 'cloud') assert.fail('the plan requires its recorded cloud Codex destination')
    assert.equal(target.harness, 'codex'); assert.equal(target.model, model.codex)
    const subscriptionBindingId = await bindAgentToConnection(pool, f.scope, f.agents.codex, 'codex', f.connections.codex, model.codex)
    const queued: string[] = [], preparations: { ownerId: string; runId: string; workspaceId: string }[] = []
    const dispatch = createFactoryDispatch(pool, f.store, async (tx, owner, input, bot, context) => {
      assert.equal(context.stage, 'spec'); assert.equal(context.sourceEventId, f.sourceEventId)
      if (context.questionOriginRunId) {
        const continued = await queueCloudQuestionContinuation(tx, owner, input, bot, context)
        assert.ok(continued, 'a plan answer must use the strict original-session queue')
        queued.push(continued.runId)
        return continued
      }
      return queueCloudRun(pool, f.actor, {
        botId: f.botId, issueId: f.issueId, agentId: f.agents.codex, deviceRepoId: f.repoId,
        title: 'Read-only plan before implementation', body: 'Inspect the repository, then submit a plan for human approval.',
        model: model.codex, subscriptionBindingId, agentProfile: selected.agentProfile, readOnly: true,
        modelDispatch: { mode: 'picked', location: 'cloud', entry: target.entry },
        idempotencyKey: `factory:${context.attemptId}`, sourceEventId: context.sourceEventId,
      }, tx)
    })
    const questions = bindFactoryQuestionsWorkspace(pool, createFactoryQuestions(pool, f.store, dispatch, { beforeRecovery: async (ownerId, scope) => {
      // Observe only the existing provider boundary. No VM or model is called.
      assert.equal(ownerId, f.ownerId); assert.equal(scope.workspaceId, f.workspaceId)
      preparations.push({ ownerId, ...scope })
    } }), f.botId)
    const factoryClaim = createFactoryClaim(f.store)
    let metadata: Record<string, unknown> = {}
    const claimRun = (runId: string) => {
      const lease = new Date(Date.now() + 30_000)
      return factoryResourceWorkspace(pool)(f.ownerId, f.task.id, () =>
        claimCloudRun(pool, f.actor, runId, f.deviceId, lease, subscriptionBindingId,
          async tx => { metadata = await factoryClaim(tx, f.ownerId, f.deviceId, runId) }, undefined, false))
    }
    const first = await dispatch(f.ownerId, { binding: factoryBinding(f.task), agentId: f.agents.codex, deviceRepoId: f.repoId })
    const sandboxId = `synthetic-plan-thread-${first.runId}`
    await pool.query(`UPDATE thread_machines SET state='running',"deviceId"=$2,"issueId"=$3,"repoId"=$4,"sandboxId"=$5,"snapshotId"='synthetic-codex' WHERE "runId"=$1`, [first.runId, f.deviceId, f.issueId, f.repoId, sandboxId])
    assert.equal((await claimRun(first.runId))?.ownerId, f.ownerId)
    const nativeSession = `synthetic-plan-native-${first.runId}`, questionId = randomUUID()
    await pool.query(`UPDATE agent_runs SET status='stopped',"stopReason"='blocked',"sessionId"=$2,"leaseExpiresAt"=NULL,"finishedAt"=now(),report=$3 WHERE id=$1`, [first.runId, nativeSession, JSON.stringify({
      summary: 'Synthetic read-only inspection blocker', question: { questionId, kind: 'external', question: 'Read-only repository inspection is unavailable.' },
    })])
    const origin = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [first.runId])).rows[0]
    assert.equal(origin.kind, 'plan'); assert.ok(origin.startedAt); assert.equal(origin.agentDefinition.readOnly, true)
    const question = await questions.record(f.ownerId, first.runId)
    const humanSessionId = randomUUID()
    await pool.query(`INSERT INTO "session" (id,"userId",token,"expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [humanSessionId, f.ownerId, `fixture-${randomUUID()}`])
    const human = { source: 'human' as const, userId: f.ownerId, sessionId: humanSessionId }
    const answer = { reference: question.reference, answerId: randomUUID(), text: 'Use the restored read-only repository tools, then submit the plan for approval.' }
    const resumed = await questions.answer(human, answer)
    assert.equal((await questions.answer(human, answer)).continuationRunId, resumed.continuationRunId)
    assert.equal(queued.length, 1, 'answer replay never queues a second native continuation')
    const child = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [resumed.continuationRunId])).rows[0]
    assert.equal(child.kind, 'plan'); assert.equal(child.status, 'queued')
    assert.equal(child.startedAt, null); assert.equal(child.sessionId, null); assert.equal(child.leaseExpiresAt, null)
    assert.equal(child.agentDefinition.readOnly, true)
    assert.deepEqual(child.agentDefinition.agentProfile, origin.agentDefinition.agentProfile)
    assert.deepEqual(child.agentDefinition.subscription, origin.agentDefinition.subscription)
    assert.equal(child.questionContinuation.originSessionId, nativeSession)
    assert.equal(child.questionContinuation.requiredSandboxId, sandboxId)
    const receiptId = factoryEventId('question-resume', answer.answerId)
    const expireQuota = () => pool.query(`UPDATE byos_connections SET quota=jsonb_set(quota,'{observedAt}',$2::jsonb) WHERE id=$1`, [f.connections.codex, JSON.stringify(new Date(Date.now() - 61_000).toISOString())])
    const failBeforeClaim = async (runId = child.id) => {
      // The actual Profile refusal rolls back claim before this completion is
      // persisted: no startedAt, lease, SID, native binding or provider output.
      await pool.query(`UPDATE agent_runs SET status='failed',"stopReason"='blocked',error='Synthetic preclaim refusal',report=$2,"finishedAt"=now() WHERE id=$1`, [runId, JSON.stringify({ summary: 'Synthetic preclaim refusal', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null })])
      await questions.settle(f.ownerId, runId)
      const current = await questions.read(f.ownerId, questionId)
      assert.ok(current.recoverReference)
      return { requestId: randomUUID(), ...current.recoverReference }
    }
    const rows = async () => ({
      task: (await pool.query('SELECT * FROM factory_tasks WHERE id=$1', [f.task.id])).rows,
      attempts: (await pool.query('SELECT * FROM factory_attempts WHERE "taskId"=$1 ORDER BY position', [f.task.id])).rows,
      runs: (await pool.query('SELECT * FROM agent_runs WHERE "issueId"=$1 ORDER BY id', [f.issueId])).rows,
      questions: (await pool.query('SELECT * FROM factory_questions WHERE "taskId"=$1 ORDER BY id', [f.task.id])).rows,
      receipts: (await pool.query('SELECT * FROM factory_events WHERE "taskId"=$1 ORDER BY "eventId"', [f.task.id])).rows,
      machines: (await pool.query('SELECT * FROM thread_machines WHERE "issueId"=$1 ORDER BY "runId"', [f.issueId])).rows,
      messages: (await pool.query('SELECT m.* FROM run_messages m JOIN agent_runs r ON r.id=m."runId" WHERE r."issueId"=$1 ORDER BY m.id', [f.issueId])).rows,
      native: (await pool.query('SELECT n.* FROM byos_native_runs n JOIN agent_runs r ON r.id=n."runId" WHERE r."issueId"=$1 ORDER BY n."runId"', [f.issueId])).rows,
    })
    return { ...f, selected, subscriptionBindingId, first, origin, child, questions, human, answer, resumed, nativeSession, sandboxId,
      receiptId, queued, preparations, claimRun, claimMetadata: () => metadata, expireQuota, failBeforeClaim, rows }
  }
  await t.test('spec question claim keeps the frozen read-only Codex Profile after the quota observation becomes checking', async () => {
    const before = decisionCounts(), f = await planQuestionFixture(), beforeUsage = usageCalls.length
    const { questionExecutionContinuation, questionPlanContinuation } = await import('./questions/execution-continuation')
    await f.expireQuota()
    await assert.rejects(profiles.assertProfileSelection(pool, f.scope, f.selected.agentProfile!), { code: 'agentProfileModelUnavailable', detail: 'checking' }, 'a fresh selection still cannot use the stale observation')
    await pool.query('UPDATE agent_runs SET "questionContinuation"=NULL WHERE id=$1', [f.child.id])
    await assert.rejects(checkProfileUnderRunLock(pool, f.child.id), error =>
      error instanceof AgentProfileAdmissionError && error.code === 'agentProfileUnavailable' && error.detail === 'current_profile' &&
      error.cause instanceof profiles.AgentProfileError && error.cause.code === 'agentProfileModelUnavailable' && error.cause.detail === 'checking')
    await pool.query('UPDATE agent_runs SET "questionContinuation"=$2 WHERE id=$1', [f.child.id, f.child.questionContinuation])
    assert.equal(await questionExecutionContinuation(pool, f.resumed.task, f.resumed.task.attemptId), null, 'a plan receipt is not implementation evidence')
    assert.equal((await questionPlanContinuation(pool, f.resumed.task, f.resumed.task.attemptId))?.questionOriginRunId, f.first.runId)
    await checkProfileUnderRunLock(pool, f.child.id)
    assert.equal((await f.claimRun(f.child.id))?.ownerId, f.ownerId)
    const claimed = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [f.child.id])).rows[0]
    assert.equal(claimed.status, 'preparing'); assert.ok(claimed.startedAt)
    assert.deepEqual(claimed.agentDefinition, f.child.agentDefinition)
    assert.equal(f.claimMetadata().resumeSessionId, f.nativeSession)
    assert.equal(f.claimMetadata().continuesRunId, f.first.runId)
    assert.equal(f.claimMetadata().requireSessionResume, true); assert.equal(f.claimMetadata().preserveQuestionWorktree, true)
    assert.equal((await pool.query('SELECT "bindingId" FROM byos_native_runs WHERE "runId"=$1', [f.child.id])).rows[0].bindingId, f.subscriptionBindingId)
    assert.equal(usageCalls.length, beforeUsage, 'an existing native session is not a fresh quota/model selection')
    assert.deepEqual(decisionCounts(), before)
  })
  await t.test('spec question resume preserves its admitted role after a Profile edit while a fresh selection remains fenced', async () => {
    const f = await planQuestionFixture()
    await pool.query('UPDATE factory_agent_profiles SET version=version+1 WHERE id=$1', [f.planner!.id])
    await assert.rejects(profiles.assertProfileSelection(pool, f.scope, f.selected.agentProfile!), { code: 'agentProfileVersionConflict' })
    assert.equal((await f.claimRun(f.child.id))?.ownerId, f.ownerId)
    assert.deepEqual((await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [f.child.id])).rows[0].agentDefinition, f.child.agentDefinition)
  })
  await t.test('spec question claim rejects missing receipts, stale epochs, changed targets and revoked subscriptions without consuming the run', async t => {
    const f = await planQuestionFixture()
    await f.expireQuota()
    // A different real origin in the same tenant gets past the database's
    // lineage boundary, so this still exercises the exact question receipt.
    const differentOrigin = randomUUID()
    await pool.query(`INSERT INTO agent_runs (id,"userId","issueId","agentId","deviceId","botId","workspaceId",status,"finishedAt")
      SELECT $1,"userId","issueId","agentId","deviceId","botId","workspaceId",'succeeded',now() FROM agent_runs WHERE id=$2`,
      [differentOrigin, f.first.runId])
    const receipt = (await pool.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.receiptId])).rows[0]
    const attempt = (await pool.query('SELECT output FROM factory_attempts WHERE id=$1', [f.resumed.task.attemptId])).rows[0]
    const change = (sql: string, values: unknown[], undo: string, previous: unknown[]) => async () => {
      await pool.query(sql, values)
      return async () => { await pool.query(undo, previous) }
    }
    const faults: [name: string, mutate: () => Promise<() => Promise<void>>, claimCode?: string | null, profileDetail?: string][] = [
      ['stop requested on child', change('UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1', [f.child.id], 'UPDATE agent_runs SET "stopRequestedAt"=NULL WHERE id=$1', [f.child.id]), null],
      ['origin without a native session', change('UPDATE agent_runs SET "sessionId"=NULL WHERE id=$1', [f.first.runId], 'UPDATE agent_runs SET "sessionId"=$2 WHERE id=$1', [f.first.runId, f.nativeSession]), 'factoryQuestionContinuationUnavailable'],
      ['missing host receipt', change('DELETE FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.receiptId], 'INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [f.task.id, f.receiptId, JSON.stringify(receipt.request), JSON.stringify(receipt.result)])],
      ['receipt owner mismatch', change('UPDATE factory_events SET result=$3 WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.receiptId, JSON.stringify({ ...receipt.result, task: { ...receipt.result.task, userId: 'foreign-owner' } })], 'UPDATE factory_events SET result=$3 WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.receiptId, JSON.stringify(receipt.result)])],
      ['stale request epoch', change('UPDATE factory_attempts SET output=$2 WHERE id=$1', [f.resumed.task.attemptId, JSON.stringify({ ...attempt.output, requestEpoch: randomUUID() })], 'UPDATE factory_attempts SET output=$2 WHERE id=$1', [f.resumed.task.attemptId, JSON.stringify(attempt.output)]), null],
      ['different question origin', change('UPDATE agent_runs SET "questionContinuation"=$2 WHERE id=$1', [f.child.id, JSON.stringify({ ...f.child.questionContinuation, originRunId: differentOrigin })], 'UPDATE agent_runs SET "questionContinuation"=$2 WHERE id=$1', [f.child.id, JSON.stringify(f.child.questionContinuation)]), 'factoryQuestionContinuationUnavailable'],
      ['writable plan', change('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [f.child.id, JSON.stringify({ ...f.child.agentDefinition, readOnly: false })], 'UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [f.child.id, JSON.stringify(f.child.agentDefinition)])],
      ['different model', change('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [f.child.id, JSON.stringify({ ...f.child.agentDefinition, model: 'changed-model' })], 'UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [f.child.id, JSON.stringify(f.child.agentDefinition)])],
      ['different Profile snapshot', change('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [f.child.id, JSON.stringify({ ...f.child.agentDefinition, agentProfile: { ...f.child.agentDefinition.agentProfile, digest: 'changed-role' } })], 'UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [f.child.id, JSON.stringify(f.child.agentDefinition)]), 'agentProfileUnavailable', 'continuation_mismatch'],
      ['paused subscription', change('UPDATE byos_connections SET paused=true WHERE id=$1', [f.connections.codex], 'UPDATE byos_connections SET paused=false WHERE id=$1', [f.connections.codex]), null],
      ['disconnected subscription', change("UPDATE byos_connections SET state='disconnected' WHERE id=$1", [f.connections.codex], "UPDATE byos_connections SET state='connected' WHERE id=$1", [f.connections.codex]), null],
      ['revoked connection epoch', change('UPDATE byos_connections SET epoch=epoch+1 WHERE id=$1', [f.connections.codex], 'UPDATE byos_connections SET epoch=epoch-1 WHERE id=$1', [f.connections.codex]), null],
    ]
    for (const [name, mutate, code = 'agentProfileUnavailable', detail = 'question_receipt'] of faults) await t.test(name, async () => {
      const restore = await mutate(), before = await f.rows()
      try {
        await assert.rejects(checkProfileUnderRunLock(pool, f.child.id), { code: 'agentProfileUnavailable', detail })
        if (code === null) assert.equal(await f.claimRun(f.child.id), null, 'the claim refuses a stale Blueprint or revoked credential before admission')
        else await assert.rejects(f.claimRun(f.child.id), { code })
        assert.deepEqual(await f.rows(), before, 'denied claim cannot consume a receipt, advance the task or allocate a native binding')
      } finally { await restore() }
    })
    assert.equal((await f.claimRun(f.child.id))?.ownerId, f.ownerId, 'restoring the actual authorization makes this same queued run claimable')
  })
  await t.test('spec question recovery resumes the original SID after an unclaimed failed child and never duplicates the answer or recovery', async () => {
    const before = decisionCounts(), f = await planQuestionFixture(), beforeUsage = usageCalls.length
    await f.expireQuota()
    const request = await f.failBeforeClaim(), beforeRecovery = await f.rows()
    const failed = beforeRecovery.runs.find(run => run.id === f.child.id)
    assert.ok(failed); assert.equal(failed.status, 'failed'); assert.equal(failed.startedAt, null); assert.equal(failed.sessionId, null)
    assert.equal(beforeRecovery.native.some(run => run.runId === failed.id), false)
    const recovered = await f.questions.recover(f.human, request)
    assert.notEqual(recovered.continuationRunId, failed.id)
    assert.equal(recovered.task.stage, 'spec'); assert.equal(recovered.task.sourceEventId, f.sourceEventId)
    assert.equal(recovered.task.candidateId, null)
    const replay = await f.questions.recover(f.human, request)
    assert.equal(replay.replayed, true); assert.equal(replay.continuationRunId, recovered.continuationRunId)
    assert.deepEqual(f.queued, [f.child.id, recovered.continuationRunId])
    assert.deepEqual(f.preparations, [{ ownerId: f.ownerId, runId: failed.id, workspaceId: f.workspaceId }])
    const next = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [recovered.continuationRunId])).rows[0]
    assert.equal(next.continuesRunId, failed.id, 'the immutable failed-child audit edge is retained')
    assert.equal(next.status, 'queued'); assert.equal(next.startedAt, null); assert.equal(next.sessionId, null)
    assert.deepEqual(next.agentDefinition.agentProfile, f.origin.agentDefinition.agentProfile)
    assert.deepEqual(next.agentDefinition.subscription, f.origin.agentDefinition.subscription)
    assert.equal(next.agentDefinition.readOnly, true); assert.equal(next.agentDefinition.model, model.codex)
    assert.equal((await f.claimRun(next.id))?.ownerId, f.ownerId)
    assert.equal(f.claimMetadata().continuesRunId, f.first.runId, 'resume native history from the original run, not the child that never started')
    assert.equal(f.claimMetadata().resumeSessionId, f.nativeSession)
    assert.equal(f.claimMetadata().requireSessionResume, true); assert.equal(f.claimMetadata().preserveQuestionWorktree, true)
    assert.ok(String(f.claimMetadata().followUp).includes(f.answer.text), 'the never-delivered answer still reaches its original native session')
    assert.ok(JSON.stringify(f.claimMetadata().followUpContext).includes(f.answer.answerId), 'the existing authenticated answer source is preserved')
    const after = await f.rows()
    assert.deepEqual(after.runs.find(run => run.id === failed.id), failed, 'recovery never rewrites the original failure as a success')
    assert.deepEqual(after.messages, beforeRecovery.messages); assert.equal(after.messages.filter(message => message.id === f.answer.answerId).length, 1)
    assert.equal(after.runs.length, 3); assert.deepEqual(after.attempts.map(attempt => attempt.stage), ['spec', 'spec', 'spec'])
    assert.equal(after.native.filter(run => run.runId === next.id && run.bindingId === f.subscriptionBindingId).length, 1)
    assert.equal(after.native.some(run => run.runId === failed.id), false)
    assert.equal(usageCalls.length, beforeUsage); assert.deepEqual(decisionCounts(), before)
    const secondReplay = await f.questions.recover(f.human, request)
    assert.equal(secondReplay.continuationRunId, next.id); assert.equal(secondReplay.replayed, true)
    assert.deepEqual(await f.rows(), after, 'replaying recovery after claim also leaves all durable state untouched')
  })
  await t.test('spec question recovery skips unclaimed gaps but keeps the latest claimed history without redelivering an answered message', async () => {
    const f = await planQuestionFixture()
    assert.equal((await f.claimRun(f.child.id))?.ownerId, f.ownerId)
    const beforeUsage = usageCalls.length
    await f.expireQuota()
    // B really crossed the SQL claim boundary and obtained its native binding;
    // the following same-SID failure is synthetic provider completion data.
    await pool.query(`UPDATE agent_runs SET status='failed',"stopReason"='error',"sessionId"=$2,"leaseExpiresAt"=NULL,error='Synthetic claimed continuation failure',"finishedAt"=now() WHERE id=$1`, [f.child.id, f.nativeSession])
    await f.questions.settle(f.ownerId, f.child.id)
    const view = await f.questions.read(f.ownerId, f.answer.reference.questionId)
    assert.ok(view.recoverReference)
    const firstRecovery = await f.questions.recover(f.human, { requestId: randomUUID(), ...view.recoverReference })
    const gap = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [firstRecovery.continuationRunId])).rows[0]
    assert.equal(gap.startedAt, null); assert.equal(gap.sessionId, null); assert.equal(gap.continuesRunId, f.child.id)
    const secondRequest = await f.failBeforeClaim(gap.id), before = await f.rows()
    const secondRecovery = await f.questions.recover(f.human, secondRequest)
    const next = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [secondRecovery.continuationRunId])).rows[0]
    assert.equal(next.continuesRunId, gap.id, 'the database retains the immediate failed-child audit edge')
    assert.equal((await f.claimRun(next.id))?.ownerId, f.ownerId)
    assert.equal(f.claimMetadata().continuesRunId, f.child.id, 'the native history is B, beyond the unclaimed C gap, rather than the original A')
    assert.equal(f.claimMetadata().resumeSessionId, f.nativeSession)
    assert.equal(f.claimMetadata().requireSessionResume, true)
    assert.equal(String(f.claimMetadata().followUp).includes(f.answer.text), false, 'B already received the accepted answer; D must not deliver it again')
    const after = await f.rows()
    for (const id of [f.child.id, gap.id]) assert.deepEqual(after.runs.find(run => run.id === id), before.runs.find(run => run.id === id), 'both failures stay unchanged')
    assert.deepEqual(after.messages, before.messages); assert.equal(after.messages.filter(message => message.id === f.answer.answerId).length, 1)
    assert.equal(after.runs.length, 4); assert.deepEqual(after.attempts.map(attempt => attempt.stage), ['spec', 'spec', 'spec', 'spec'])
    assert.equal(after.native.some(run => run.runId === gap.id), false)
    assert.equal(after.native.filter(run => run.runId === next.id && run.bindingId === f.subscriptionBindingId).length, 1)
    assert.deepEqual(f.queued, [f.child.id, gap.id, next.id]); assert.equal(f.preparations.length, 2)
    assert.equal(usageCalls.length, beforeUsage)
  })
  await t.test('spec question unclaimed recovery refuses execution evidence, stale receipts and lost custody before provider preparation', async t => {
    const f = await planQuestionFixture(), request = await f.failBeforeClaim()
    const receipt = (await pool.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.receiptId])).rows[0]
    const attempt = (await pool.query('SELECT output FROM factory_attempts WHERE id=$1', [f.resumed.task.attemptId])).rows[0]
    const change = (sql: string, values: unknown[], undo: string, previous: unknown[]) => async () => {
      await pool.query(sql, values)
      return async () => { await pool.query(undo, previous) }
    }
    const chunkId = randomUUID()
    const faults: [string, () => Promise<() => Promise<void>>][] = [
      ['already started child', change('UPDATE agent_runs SET "startedAt"=now() WHERE id=$1', [f.child.id], 'UPDATE agent_runs SET "startedAt"=NULL WHERE id=$1', [f.child.id])],
      ['wrong native SID', change("UPDATE agent_runs SET \"sessionId\"='different-session' WHERE id=$1", [f.child.id], 'UPDATE agent_runs SET "sessionId"=NULL WHERE id=$1', [f.child.id])],
      ['existing native binding', change('INSERT INTO byos_native_runs ("runId","bindingId") VALUES ($1,$2)', [f.child.id, f.subscriptionBindingId], 'DELETE FROM byos_native_runs WHERE "runId"=$1', [f.child.id])],
      ['existing native output', change('INSERT INTO run_chunks (id,"runId",seq,chunk) VALUES ($1,$2,1,$3)', [chunkId, f.child.id, JSON.stringify({ type: 'text', text: 'Synthetic execution observation' })], 'DELETE FROM run_chunks WHERE id=$1', [chunkId])],
      ['missing answer receipt', change('DELETE FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, f.receiptId], 'INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [f.task.id, f.receiptId, JSON.stringify(receipt.request), JSON.stringify(receipt.result)])],
      ['stale attempt epoch', change('UPDATE factory_attempts SET output=$2 WHERE id=$1', [f.resumed.task.attemptId, JSON.stringify({ ...attempt.output, requestEpoch: randomUUID() })], 'UPDATE factory_attempts SET output=$2 WHERE id=$1', [f.resumed.task.attemptId, JSON.stringify(attempt.output)])],
      ['changed original SID', change("UPDATE agent_runs SET \"sessionId\"='different-origin' WHERE id=$1", [f.first.runId], 'UPDATE agent_runs SET "sessionId"=$2 WHERE id=$1', [f.first.runId, f.nativeSession])],
      ['lost sandbox custody', change("UPDATE thread_machines SET \"sandboxId\"='different-sandbox' WHERE \"runId\"=$1", [f.child.id], 'UPDATE thread_machines SET "sandboxId"=$2 WHERE "runId"=$1', [f.child.id, f.sandboxId])],
      ['active worker lease', change('UPDATE thread_machines SET "workerLeaseUntil"=now()+interval \'1 hour\' WHERE "runId"=$1', [f.child.id], 'UPDATE thread_machines SET "workerLeaseUntil"=NULL WHERE "runId"=$1', [f.child.id])],
      ['paused subscription', change('UPDATE byos_connections SET paused=true WHERE id=$1', [f.connections.codex], 'UPDATE byos_connections SET paused=false WHERE id=$1', [f.connections.codex])],
      ['revoked connection epoch', change('UPDATE byos_connections SET epoch=epoch+1 WHERE id=$1', [f.connections.codex], 'UPDATE byos_connections SET epoch=epoch-1 WHERE id=$1', [f.connections.codex])],
    ]
    for (const [name, mutate] of faults) await t.test(name, async () => {
      const restore = await mutate(), before = await f.rows()
      try {
        await assert.rejects(f.questions.recover(f.human, request), { code: 'factoryQuestionContinuationUnavailable' }, name)
        assert.equal(f.preparations.length, 0, 'invalid custody or execution history is refused before provider preparation')
        assert.deepEqual(await f.rows(), before, 'refused recovery does not consume the answer or create another run')
      } finally { await restore() }
    })
    assert.equal(f.queued.length, 1)
  })
  await t.test('request Default reaches real queue and claim, then the owner answer resumes the same frozen native Profile', async () => {
    const [{ createFactoryQuestions }, { queueCloudQuestionContinuation }, { createFactoryClaim }, { factoryEventId }] = await Promise.all([
      import('./questions/store'), import('./questions/queue-continuation'), import('./claim'), import('./event-id'),
    ])
    const f = await fixture(true, false, false, 'default'), beforeDecisions = decisionCounts()
    const producerContract = 'Produce the requested artifact, ask the Owner once, and submit it. Do not self-review: the host arranges a separate independent Review after submission.'
    const contractDocument = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: producerContract }] }] }
    await pool.query('UPDATE issues SET content=$2 WHERE id=$1', [f.issueId, JSON.stringify(contractDocument)])
    const originalEvent = (await pool.query('SELECT * FROM coordinator_events WHERE id=$1', [f.sourceEventId])).rows[0]
    assert.equal(originalEvent.kind, 'user_message'); assert.equal(originalEvent.payload.profileId, 'default')
    const profileId = (await requestedTaskSelection(pool, { ...f.scope, issueId: f.issueId }, f.sourceEventId)).profileId
    assert.equal(profileId, 'default', 'the model cannot replace the stored choice with another implementer')
    const selected = await profiles.resolveAgentProfileDispatch(pool, f.scope, {
      issueId: f.issueId, stage: 'execute', profileId, location: 'cloud', cloudPurpose: 'desktop',
      asked: { harness: 'codex', model: model.codex },
    })
    const target = selected.target
    if (target.kind !== 'cloud') assert.fail('the selected Default must use the prepared cloud destination')
    assert.equal(target.harness, 'codex'); assert.equal(target.model, model.codex)
    assert.equal(selected.selectionMode, 'picked')
    assert.equal(selected.agentProfile?.profileId, 'default'); assert.equal(selected.agentProfile?.version, 1)
    assert.equal(selected.agentProfile?.source, 'default'); assert.equal(selected.agentProfile?.reason, 'default')
    assert.equal(selected.agentProfile?.decision, undefined); assert.equal(selected.agentProfile?.instructions, '')
    assert.deepEqual(selected.agentProfile?.targetEntry.source, { kind: 'subscription', connectionId: f.connections.codex })
    const subscriptionBindingId = await bindAgentToConnection(pool, f.scope, f.agents.codex, 'codex', f.connections.codex, model.codex)
    const originRef = { kind: 'api', clientId: randomUUID() } as const
    let firstQueues = 0, nativeQueues = 0
    const dispatch = createFactoryDispatch(pool, f.store, async (tx, owner, input, bot, context) => {
      assert.equal(context.sourceEventId, f.sourceEventId)
      assert.equal((await requestedTaskSelection(tx, { ...f.scope, issueId: f.issueId }, context.sourceEventId)).profileId, 'default')
      if (context.questionOriginRunId) {
        const continued = await queueCloudQuestionContinuation(tx, owner, input, bot, context)
        assert.ok(continued, 'the answer must use the original native session adapter')
        nativeQueues++
        return continued
      }
      firstQueues++
      return queueCloudRun(pool, f.actor, {
        botId: f.botId, issueId: f.issueId, agentId: f.agents.codex, deviceRepoId: f.repoId,
        title: 'Owner-selected Default', body: producerContract, origin: 'api', originRef,
        model: model.codex, subscriptionBindingId, agentProfile: selected.agentProfile,
        modelDispatch: { mode: 'picked', location: 'cloud', entry: target.entry },
        idempotencyKey: `factory:${context.attemptId}`, sourceEventId: context.sourceEventId,
      }, tx)
    })
    const questions = bindFactoryQuestionsWorkspace(pool, createFactoryQuestions(pool, f.store, dispatch), f.botId)
    const factoryClaim = createFactoryClaim(f.store)
    const first = await dispatch(f.ownerId, { binding: factoryBinding(f.task), agentId: f.agents.codex, deviceRepoId: f.repoId })
    const sandboxId = `synthetic-default-thread-${first.runId}`
    // Provider preparation and completion are synthetic. The production queue,
    // Factory claim, question store and native continuation all use real SQL.
    await pool.query(`UPDATE thread_machines SET state='running',"deviceId"=$2,"issueId"=$3,"repoId"=$4,"sandboxId"=$5,"snapshotId"='synthetic-codex' WHERE "runId"=$1`, [first.runId, f.deviceId, f.issueId, f.repoId, sandboxId])
    const lease = new Date(Date.now() + 30_000)
    let claimMetadata: Record<string, unknown> = {}
    const claimRun = (runId: string) => factoryResourceWorkspace(pool)(f.ownerId, f.task.id, () =>
      claimCloudRun(pool, f.actor, runId, f.deviceId, lease, subscriptionBindingId,
        async tx => { claimMetadata = await factoryClaim(tx, f.ownerId, f.deviceId, runId) }, undefined, false))
    assert.equal((await claimRun(first.runId))?.ownerId, f.ownerId)
    const origin = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [first.runId])).rows[0]
    assert.equal(origin.status, 'preparing'); assert.ok(origin.startedAt)
    assert.deepEqual(origin.agentDefinition.agentProfile, selected.agentProfile)
    assert.equal(origin.agentDefinition.definitionDigest, workerDefinitionDigest(origin.agentDefinition))
    const nativeSession = `synthetic-codex-native-${first.runId}`, questionId = randomUUID()
    await pool.query(`UPDATE agent_runs SET status='stopped',"stopReason"='asked_human',"sessionId"=$2,"finishedAt"=now(),report=$3 WHERE id=$1`, [first.runId, nativeSession, JSON.stringify({
      summary: 'Synthetic native question hand-in', question: { questionId, kind: 'decision', question: 'Continue this same task?', options: ['Continue'] },
    })])
    const question = await questions.record(f.ownerId, first.runId)
    const humanSessionId = randomUUID()
    await pool.query(`INSERT INTO "session" (id,"userId",token,"expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [humanSessionId, f.ownerId, `fixture-${randomUUID()}`])
    const actor = { source: 'human' as const, userId: f.ownerId, sessionId: humanSessionId }
    const answer = { reference: question.reference, answerId: randomUUID(), text: 'Continue the same task in the original session.' }
    for (const [entry, ref] of [[null, null], ['web', originRef]] as const) {
      await pool.query('UPDATE agent_runs SET origin=$2,"originRef"=$3 WHERE id=$1', [first.runId, entry, ref])
      await assert.rejects(questions.answer(actor, answer), { code: 'factoryQuestionContinuationUnavailable' })
      assert.equal(nativeQueues, 0)
    }
    await pool.query('UPDATE agent_runs SET origin=$2,"originRef"=$3 WHERE id=$1', [first.runId, origin.origin, origin.originRef])
    const resumed = await questions.answer(actor, answer)
    assert.equal((await questions.answer(actor, answer)).continuationRunId, resumed.continuationRunId)
    assert.equal(resumed.task.sourceEventId, f.sourceEventId)
    assert.equal(firstQueues, 1); assert.equal(nativeQueues, 1)
    const child = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [resumed.continuationRunId])).rows[0]
    assert.equal(child.status, 'queued'); assert.equal(child.sessionId, null)
    assert.equal(child.origin, 'api'); assert.deepEqual(child.originRef, originRef)
    assert.deepEqual(child.agentDefinition.agentProfile, origin.agentDefinition.agentProfile)
    assert.equal(child.agentDefinition.definitionDigest, origin.agentDefinition.definitionDigest)
    assert.equal(child.agentDefinition.subscription.bindingId, subscriptionBindingId)
    assert.equal(child.questionContinuation.originRunId, first.runId)
    assert.equal(child.questionContinuation.originSessionId, nativeSession)
    assert.equal(child.questionContinuation.requiredSandboxId, sandboxId)
    const receiptId = factoryEventId('question-resume', answer.answerId)
    const receipt = (await pool.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, receiptId])).rows[0]
    await pool.query('DELETE FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [f.task.id, receiptId])
    try { await assert.rejects(claimRun(child.id), AgentProfileAdmissionError, 'the Default pin cannot replace the native continuation receipt') }
    finally { await pool.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [f.task.id, receiptId, JSON.stringify(receipt.request), JSON.stringify(receipt.result)]) }
    await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [f.connections.codex])
    try { assert.equal(await claimRun(child.id), null, 'the frozen Default role cannot bypass current subscription authorization') }
    finally { await pool.query('UPDATE byos_connections SET paused=false WHERE id=$1', [f.connections.codex]) }
    assert.equal((await claimRun(child.id))?.ownerId, f.ownerId)
    assert.equal(claimMetadata.resumeSessionId, nativeSession); assert.equal(claimMetadata.continuesRunId, first.runId)
    assert.equal(claimMetadata.requireSessionResume, true); assert.equal(claimMetadata.preserveQuestionWorktree, true)
    const claimed = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [child.id])).rows[0]
    assert.equal(claimed.status, 'preparing')
    assert.deepEqual(claimed.agentDefinition, child.agentDefinition)
    assert.equal((await pool.query('SELECT "bindingId" FROM byos_native_runs WHERE "runId"=$1', [child.id])).rows[0].bindingId, subscriptionBindingId)
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 2)
    assert.deepEqual((await pool.query('SELECT * FROM coordinator_events WHERE id=$1', [f.sourceEventId])).rows[0], originalEvent)
    assert.deepEqual(decisionCounts(), beforeDecisions, 'a named model on Default does not invoke either Decision during first dispatch or same-session answer')

    // Review uses its own Claude Code assignment after the Codex implementation.
    const deliverySha = 'b'.repeat(40)
    await pool.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"sessionId"=$2,"finishedAt"=now(),report=$3 WHERE id=$1`, [child.id, nativeSession, JSON.stringify({
      sourceCommit: 'a'.repeat(40), deliverableCommit: deliverySha, summary: 'Synthetic completed native deliverable', runtime: { observedModel: model.codex },
    })])
    await addFactoryVisualEvidence(pool, child.id)
    const producerRows = (await pool.query('SELECT * FROM agent_runs WHERE "issueId"=$1 ORDER BY id', [f.issueId])).rows
    const beforeHandoffs = handoffs.length, beforeReview = decisionCounts()
    const completion = createFactoryReconciler(pool, f.store, questions, {}, f.botId, automaticFactoryDispatch(pool))
    await completion.run(f.ownerId, child.id)
    const result = await f.store.read(f.ownerId, f.task.id)
    assert.equal(result.task.stage, 'review'); assert.equal(result.task.status, 'running', result.task.reason ?? undefined)
    assert.equal(result.task.sourceEventId, f.sourceEventId)
    const reviewAttempt = result.attempts.find(attempt => attempt.id === result.task.attemptId)!
    assert.ok(reviewAttempt.runId)
    const review = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [reviewAttempt.runId])).rows[0]
    assert.equal(review.baseBranch, deliverySha); assert.equal(review.agentDefinition.readOnly, true)
    assert.equal(review.origin, 'api'); assert.deepEqual(review.originRef, originRef)
    assert.equal(review.agentDefinition.agentProfile.profileId, 'default'); assert.equal(review.agentDefinition.agentProfile.source, 'default')
    assert.equal(review.agentDefinition.harness, 'claude_code'); assert.equal(review.agentDefinition.model, model.claude_code)
    assert.equal(review.agentId, f.agents.claude_code)
    assert.deepEqual(review.agentDefinition.agentProfile.targetEntry.source, { kind: 'subscription', connectionId: f.connections.claude_code })
    for (const key of ['sessionId', 'continuesRunId', 'retryOf', 'questionContinuation']) assert.equal(review[key], null, key)
    assert.equal(review.agentDefinition.profileOriginRunId, undefined)
    assert.equal(review.agentDefinition.definitionDigest, workerDefinitionDigest(review.agentDefinition))
    assert.equal(decisionCounts().profile, beforeReview.profile, 'Review never selects a Profile')
    const afterReview = decisionCounts()
    await completion.run(f.ownerId, child.id)
    assert.deepEqual(decisionCounts(), afterReview, 'reconciling the same producer again does not dispatch another Review')
    assert.equal((await pool.query('SELECT 1 FROM factory_candidates WHERE "taskId"=$1', [f.task.id])).rowCount, 1)
    assert.equal((await pool.query('SELECT 1 FROM factory_attempts WHERE "taskId"=$1 AND stage=\'review\' AND "runId" IS NOT NULL', [f.task.id])).rowCount, 1)
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 3)
    assert.equal(handoffs.length, beforeHandoffs + 1)
    assert.deepEqual((await pool.query('SELECT * FROM agent_runs WHERE id=ANY($1::uuid[]) ORDER BY id', [[first.runId, child.id]])).rows, producerRows)
    assert.deepEqual((await pool.query('SELECT * FROM coordinator_events WHERE id=$1', [f.sourceEventId])).rows[0], originalEvent)
  })
  await t.test('queue Available crosses 60s before claim; one exact-source usage refresh admits the original run', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const f = await claimFixture(), before = usageCalls.length
    await checkProfileUnderRunLock(pool, f.runId)
    t.mock.timers.tick(60_000)
    await checkProfileUnderRunLock(pool, f.runId)
    t.mock.timers.tick(1)
    await assert.rejects(checkProfileUnderRunLock(pool, f.runId), AgentProfileAdmissionError, 'the unchanged final gate rejects the expired snapshot')
    usageProbe = async (ownerId, connectionId) => {
      assert.equal(ownerId, f.ownerId); assert.equal(connectionId, f.connections.claude_code)
      // An independent connection must be able to write: no claim/source row
      // share lock may surround the asynchronous provider refresh.
      await refreshQuota(connectionId)
    }
    assert.ok(await claim(f))
    assert.deepEqual(usageCalls.slice(before), [{ ownerId: f.ownerId, connectionId: f.connections.claude_code }])
    await unchangedRun(f, 'preparing')
    assert.equal((await pool.query('SELECT "bindingId" FROM byos_native_runs WHERE "runId"=$1', [f.runId])).rows[0].bindingId, f.subscriptionBindingId)
  })
  await t.test('a failed final refresh preserves a still-fresh legal snapshot', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const f = await claimFixture(), before = usageCalls.length
    t.mock.timers.tick(59_000)
    const quota = (await pool.query('SELECT quota FROM byos_connections WHERE id=$1', [f.connections.claude_code])).rows[0].quota
    usageProbe = async () => { throw new Error('Synthetic usage unavailable') }
    assert.ok(await claim(f))
    assert.equal(usageCalls.length - before, 1)
    assert.deepEqual((await pool.query('SELECT quota FROM byos_connections WHERE id=$1', [f.connections.claude_code])).rows[0].quota, quota)
    await unchangedRun(f, 'preparing')
  })
  for (const fault of ['usage-error', 'still-unknown', 'quota', 'disconnect', 'pause', 'epoch', 'profile', 'model', 'stop'] as const) {
    await t.test(`final Profile claim still refuses ${fault} after its one usage probe`, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
      const f = await claimFixture(), before = usageCalls.length
      t.mock.timers.tick(60_001)
      usageProbe = async (ownerId, connectionId) => {
        assert.equal(ownerId, f.ownerId); assert.equal(connectionId, f.connections.claude_code)
        if (fault === 'usage-error') throw new Error('Synthetic usage unavailable')
        if (fault === 'still-unknown') return
        await refreshQuota(connectionId, fault === 'quota' ? 1 : .1)
        if (fault === 'disconnect') await pool.query(`UPDATE byos_connections SET state='disconnected' WHERE id=$1`, [connectionId])
        if (fault === 'pause') await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [connectionId])
        if (fault === 'epoch') await pool.query('UPDATE byos_connections SET epoch=epoch+1 WHERE id=$1', [connectionId])
        if (fault === 'profile') await pool.query('UPDATE factory_agent_profiles SET version=version+1 WHERE id=$1', [f.implement!.id])
        if (fault === 'model') await pool.query(`UPDATE byos_bindings SET "modelId"='changed-model' WHERE id=$1`, [f.subscriptionBindingId])
        if (fault === 'stop') await pool.query('UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1', [f.runId])
      }
      if (['usage-error', 'still-unknown', 'quota', 'profile'].includes(fault)) await assert.rejects(claim(f), error => {
        assert.ok(error instanceof AgentProfileAdmissionError)
        assert.equal(error.code, 'agentProfileUnavailable'); assert.equal(error.detail, 'current_profile')
        assert.ok(error.cause instanceof profiles.AgentProfileError)
        assert.equal(error.cause.code, fault === 'profile' ? 'agentProfileVersionConflict' : 'agentProfileModelUnavailable')
        if (fault !== 'profile') assert.equal(error.cause.detail, fault === 'quota' ? 'quota' : 'checking')
        return true
      })
      else assert.equal(await claim(f), null)
      assert.deepEqual(usageCalls.slice(before), [{ ownerId: f.ownerId, connectionId: f.connections.claude_code }])
      await unchangedRun(f)
      assert.equal((await pool.query('SELECT 1 FROM byos_native_runs WHERE "runId"=$1', [f.runId])).rowCount, 0)
    })
  }
  // No stage ever selects a Profile (decision 2026-11-15-1630); only model
  // routing reaches the Decision transport.
  assert.deepEqual(decisionInputs.filter(call => call.purpose === 'factory-agent-profile'), [])
  // Validate captured inputs outside the transport: model routing intentionally
  // catches transport errors, which must not swallow a privacy assertion.
  for (const call of decisionInputs) {
    const serialized = JSON.stringify(call.input)
    for (const privateText of ['PRIVATE_PROFILE_', 'PRIVATE_PRODUCER_REPORT', 'claude-native-', 'connectionId', 'synthetic-subscription-', 'providerSubject']) assert.ok(!serialized.includes(privateText), privateText)
  }
  await t.test('unchanged inherited frontend Profile survives JSONB, device handoff and expired quota at first cloud claim', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const before = decisionCounts()
    const f = await claimFixture(true)
    const frozen = f.definition.agentProfile!
    assert.equal(frozen.version, 1)
    assert.equal(frozen.profileId, f.implement!.id)
    assert.equal(frozen.digest, f.implement!.digest)
    assert.equal(frozen.source, 'explicit'); assert.equal(frozen.contentOnly, true)
    assert.equal(frozen.definition.model.mode, 'inherit')
    assert.deepEqual(frozen.definition.skills, ['implementation-evidence'])
    assert.equal(frozen.effort, undefined)
    assert.equal(frozen.targetEntry.harness, 'claude_code')
    assert.equal(frozen.targetEntry.model, model.claude_code)
    assert.deepEqual(frozen.targetEntry.source, { kind: 'subscription', connectionId: f.connections.claude_code })
    assert.deepEqual(f.definition.modelDispatch?.entry, frozen.targetEntry, 'the preferred order UUID and full source entry survive freezing and relocation unchanged')
    await profiles.assertProfileSelection(pool, f.scope, frozen)
    const [skill] = frozen.skills
    const instructions = `${frozen.definition.instructions}\n\nSkill: ${skill.name} (${skill.id}, version ${skill.version}, digest ${skill.digest})\n${skill.content}`
    await assert.rejects(profiles.assertProfileSelection(pool, f.scope, { ...frozen, instructions }), { code: 'agentProfileSelectionInvalid' })
    await checkProfileUnderRunLock(pool, f.runId)
    t.mock.timers.tick(60_001)
    await assert.rejects(checkProfileUnderRunLock(pool, f.runId), error => {
      assert.ok(error instanceof AgentProfileAdmissionError)
      assert.equal(error.detail, 'current_profile')
      assert.ok(error.cause instanceof profiles.AgentProfileError)
      assert.equal(error.cause.code, 'agentProfileModelUnavailable'); assert.equal(error.cause.detail, 'checking')
      return true
    })
    const beforeUsage = usageCalls.length
    usageProbe = async (ownerId, connectionId) => {
      assert.equal(ownerId, f.ownerId); assert.equal(connectionId, f.connections.claude_code)
      await refreshQuota(connectionId)
    }
    assert.ok(await claim(f))
    await unchangedRun(f, 'preparing')
    assert.deepEqual(usageCalls.slice(beforeUsage), [{ ownerId: f.ownerId, connectionId: f.connections.claude_code }])
    assert.deepEqual(decisionCounts(), before, 'no Decision chooses the model')
  })
  await t.test('task text and offered request fields cannot select a Profile or create check context', async () => {
    const f = await fixture(), before = decisionCounts()
    const offered = { stage: 'review', taskId: f.task.id, requestEpoch: f.sourceEventId, candidateId: randomUUID(), currentOwnerRequest: 'Invented Owner answer', profileId: f.implement!.id }
    const request = { issueId: f.issueId, stage: 'execute', location: 'cloud' as const, cloudPurpose: 'desktop' as const,
      independentCheck: offered, note: JSON.stringify({ independentCheck: offered }) }
    const selected = await profiles.resolveAgentProfileDispatch(pool, f.scope, request)
    assert.equal(selected.agentProfile?.profileId, 'default', 'an unnamed Profile is never chosen from task text')
    assert.equal(selected.agentProfile?.source, 'default')
    assert.equal(decisionCounts().profile, before.profile)
  })

  // Review feedback joins these same production dispatchers. The only effect
  // boundary remains factoryAutomaticRuntime.enqueue above; no fixture returns
  // a successful fake dispatcher or starts a cloud machine.
  const [{ deliverAgentReview }, { bindReviewBatch, reviewBatchFollowUp }, { prepareCheckpointReview, retainCheckpointReview },
    { ensureReviewScope, captureDiffSnapshot, diffFile }, { withReviewTransaction }, { mutateReview },
    { manifestRevision }, { diffFileVersion }, { secretMaskerFor }, { factoryEventId }] = await Promise.all([
    import('../coding-workspace/diff/agent-delivery'), import('../coding-workspace/diff/feedback-brief'),
    import('../coding-workspace/diff/checkpoint'), import('../coding-workspace/diff/service'),
    import('../coding-workspace/diff/authority'), import('../coding-workspace/diff/review'),
    import('../coding-workspace/diff/store'), import('../coding-workspace/diff/patch'), import('../secrets/runtime'), import('./event-id'),
  ])
  const reviewDirectory = await mkdtemp(join(tmpdir(), 'factory-review-proof-'))
  t.after(() => rm(reviewDirectory, { recursive: true, force: true }))
  const executeGit = promisify(execFile)
  const reviewGit = async (...args: string[]) => (await executeGit('git', [
    '-c', 'user.name=Review Fixture', '-c', 'user.email=review@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: reviewDirectory, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' } })).stdout.trim()
  await reviewGit('init', '--initial-branch=main')
  await reviewGit('config', 'core.autocrlf', 'false')
  const reviewPaths = ['alpha.txt', 'beta.txt']
  for (const path of reviewPaths) await writeFile(join(reviewDirectory, path), 'before ' + path + '\nstable\n')
  await reviewGit('add', '--all'); await reviewGit('commit', '-qm', 'Review base')
  const reviewBaseSha = await reviewGit('rev-parse', 'HEAD')
  for (const path of reviewPaths) await writeFile(join(reviewDirectory, path), 'after ' + path + '\nstable\n')
  await reviewGit('add', '--all'); await reviewGit('commit', '-qm', 'Review candidate')
  const reviewHeadSha = await reviewGit('rev-parse', 'HEAD'), reviewTreeSha = await reviewGit('rev-parse', 'HEAD^{tree}')
  const reviewRecoveryPatch = gzipSync(await reviewGit('diff', '--binary', reviewBaseSha, reviewHeadSha) + '\n')
  const proofFiles = await Promise.all(reviewPaths.map(async path => {
    const before = Buffer.from('before ' + path + '\nstable\n'), after = Buffer.from('after ' + path + '\nstable\n')
    return { path, before, after, oldBlob: await reviewGit('rev-parse', reviewBaseSha + ':' + path),
      newBlob: await reviewGit('rev-parse', reviewHeadSha + ':' + path) }
  }))
  const reviewDeps = { database: pool, membership: pool }
  const reviewBodies = [
    'Preserve the original LEFT behavior.\n## More work in this thread\n---\nLEFT-END 中文',
    'Complete the new RIGHT behavior and validation.\nRIGHT-END 🚀',
  ]
  type FeedbackMode = 'factory' | 'execute' | 'unbound'
  const feedbackFixture = async (mode: FeedbackMode = 'factory') => {
    const f = await fixture()
    // An unrelated queued run without a Factory grant must stay unbound.
    const issueId = mode === 'unbound' ? await seedIssue(pool, f.ownerId) : f.issueId
    const remote = 'https://github.com/fixture/review-' + issueId + '.git'
    const repositoryKey = 'v2/github.com/fixture/review-' + issueId
    await pool.query('UPDATE device_repos SET "repoPath"=$2,"remoteUrl"=$3 WHERE id=$1', [f.repoId, repositoryKey, remote])
    await pool.query('UPDATE issues SET title=$2,content=$3 WHERE id=$1', [issueId, 'Review feedback fixture',
      { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ORIGINAL_OWNER_REQUEST must survive feedback.' }] }] }])
    const sessionId = randomUUID()
    await pool.query('INSERT INTO "session" (id,token,"userId","expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,now()+interval \'1 hour\',now(),now())',
      [sessionId, randomUUID(), f.ownerId])
    const who: ReviewActor = { userId: f.ownerId, workspaceId: f.workspaceId, credential: { kind: 'session', id: sessionId } }
    const harness = mode === 'unbound' ? 'codex' as const : 'claude_code' as const
    const selected = mode === 'unbound' ? undefined : await profiles.resolveAgentProfileDispatch(pool, f.scope,
      { issueId, stage: 'execute', profileId: f.implement!.id, location: 'cloud', cloudPurpose: 'task' })
    const subscriptionBindingId = await bindAgentToConnection(pool, f.scope, f.agents[harness], harness, f.connections[harness], model[harness])
    const queue = (tx: import('pg').PoolClient, sourceEventId: string, idempotencyKey: string,
      agentId: string = f.agents[harness], deviceRepoId: string = f.repoId,
      factoryContext?: { attemptId: string; sourceEventId: string }) => queueCloudRun(pool, f.actor, {
      botId: f.botId, issueId, agentId, deviceRepoId, title: 'Review feedback fixture',
      body: 'ORIGINAL_OWNER_REQUEST must survive feedback.', model: model[harness], subscriptionBindingId,
      ...(selected?.agentProfile ? { agentProfile: selected.agentProfile } : {}), sourceEventId, idempotencyKey,
    }, tx, factoryContext)
    const dispatch = createFactoryDispatch(pool, f.store, (tx, _owner, input, _bot, context) =>
      queue(tx, context.sourceEventId, 'factory:' + context.attemptId, input.agentId, input.deviceRepoId, context))
    // Queuing with an existing APP transaction borrows the Workspace/resource
    // lease; acquire it before opening that transaction, as production callers do.
    const { withProjectResourceLease } = await import('@/lib/project-resources/store')
    const queued = <T>(work: () => Promise<T>) => withProjectResourceLease(f.ownerId, f.workspaceId, work)
    let runId: string
    if (mode === 'unbound') {
      runId = await queued(async () => {
        const tx = await pool.connect()
        try {
          await tx.query('BEGIN')
          const eventId = randomUUID()
          await tx.query('INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload) VALUES ($1::uuid,$2,$3,$4,\'user_message\',$1::text,$5)',
            [eventId, f.ownerId, f.botId, issueId, { text: 'Original legacy thread request.' }])
          const created = (await queue(tx, eventId, 'legacy-review:' + issueId)).runId
          await tx.query('COMMIT')
          return created
        } catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
      })
    } else runId = (await queued(() => dispatch(f.ownerId, { binding: factoryBinding(f.task), agentId: f.agents[harness], deviceRepoId: f.repoId }))).runId
    await pool.query('UPDATE agent_runs SET status=\'succeeded\',"startedAt"=now(),"finishedAt"=now(),"sessionId"=$2,"stopReason"=\'submitted\',report=$3 WHERE id=$1',
      [runId, 'native-review-' + runId, { sourceCommit: reviewBaseSha, publish: { commit: reviewHeadSha, pushed: true },
        verify: { status: 'passed' }, summary: 'Completed repository candidate.', runtime: { observedModel: model[harness] } }])
    // The factory handoff gate checks the candidate's producer run; this
    // review-feedback fixture exercises the repair path, not evidence capture.
    if (mode === 'factory') await addFactoryVisualEvidence(pool, runId)
    assert.ok((await pool.query('SELECT 1 FROM run_publications WHERE "runId"=$1 AND "remoteKey"=$2', [runId, repositoryKey])).rowCount,
      'the production queue freezes the repository admission and publication')
    if (mode === 'factory') {
      // Complete the real producer without scheduling the independent review:
      // an owner can request repair of this exact pending repository candidate.
      await createFactoryReconciler(pool, f.store, undefined, {}, f.botId).run(f.ownerId, runId)
      const current = (await pool.query('SELECT * FROM factory_tasks WHERE id=$1', [f.task.id])).rows[0]
      assert.equal(current.stage, 'review', current.reason); assert.equal(current.status, 'pending', current.reason)
      const candidate = (await pool.query('SELECT * FROM factory_candidates WHERE id=$1', [current.candidateId])).rows[0]
      assert.equal(candidate.runId, runId); assert.equal(candidate.sha, reviewHeadSha); assert.equal(candidate.kind, 'repository')
      // Same handoff gate as production: the producer must have ready visual
      // evidence and a public receipt before repair feedback is dispatched.
      await addFactoryPublicationEvidence(pool, f.task.id)
    }
    const scope = await ensureReviewScope(reviewDeps, who, runId, f.repoId)
    const files: DiffFileMetadata[] = proofFiles.map(file => {
      const metadata = { path: file.path, previousPath: null, status: 'modified' as const,
        oldBlob: file.oldBlob, newBlob: file.newBlob, oldMode: '100644', newMode: '100644',
        additions: 1, deletions: 1, binary: false, oldSize: file.before.length, newSize: file.after.length }
      return { ...metadata, fileVersion: diffFileVersion(f.repoId, { baseSha: reviewBaseSha, headSha: reviewHeadSha }, metadata) }
    })
    const revision = manifestRevision('checkpoint', reviewBaseSha, reviewHeadSha, reviewTreeSha, files)
    const mask = await secretMaskerFor({ workspaceId: f.workspaceId, ownerId: f.ownerId }), capturedAt = new Date()
    const checkpoint = { baseCommit: reviewBaseSha, patch: reviewRecoveryPatch.toString('base64'), files: files.length, takenAt: capturedAt.toISOString(),
      review: { version: 1, repoId: f.repoId, revision, files, reason: null,
        blobs: proofFiles.flatMap(file => [{ sha: file.oldBlob, base64: file.before.toString('base64') },
          { sha: file.newBlob, base64: file.after.toString('base64') }]) } }
    const prepared = prepareCheckpointReview(checkpoint, f.repoId, mask)
    assert.equal(prepared.reason, null, 'complete real Git blob proofs pass the production checkpoint validator')
    await withReviewTransaction(pool, pool, who, runId, f.repoId, async (tx, fresh) => {
      await tx.query('INSERT INTO run_checkpoints ("runId","userId","baseCommit",patch,files,"takenAt") VALUES ($1,$2,$3,$4,$5,$6)',
        [runId, f.ownerId, reviewBaseSha, reviewRecoveryPatch, files.length, capturedAt])
      await retainCheckpointReview(tx, fresh, prepared, capturedAt, mask)
    })
    const snapshot = await captureDiffSnapshot(reviewDeps, who, runId, f.repoId, { source: 'checkpoint' })
    assert.equal(snapshot.availability, 'available'); assert.equal(snapshot.counts.complete, true)
    const commentIds: string[] = []
    for (const [index, path] of reviewPaths.entries()) {
      const patch = await diffFile(reviewDeps, who, runId, f.repoId, snapshot.id, path)
      assert.equal(patch.format, 'text'); assert.ok(patch.hunks[0])
      const receipt = await mutateReview(reviewDeps, who, runId, f.repoId, snapshot.id, {
        action: 'create', requestId: randomUUID(), expectedRevision: index, draft: true, body: reviewBodies[index],
        anchor: { snapshotId: snapshot.id, sourceVersion: revision.version, path, side: index ? 'RIGHT' : 'LEFT',
          lineStart: 1, lineEnd: 1, hunkFingerprint: patch.hunks[0].fingerprint },
      })
      assert.ok(receipt.commentId); commentIds.push(receipt.commentId)
    }
    const current = mode === 'unbound' ? null : (await pool.query('SELECT * FROM factory_tasks WHERE id=$1', [f.task.id])).rows[0]
    const input: ReviewBatchRequest = { requestId: randomUUID(), batchId: randomUUID(), expectedRevision: 2,
      snapshotId: snapshot.id, sourceVersion: revision.version, commentIds, note: 'Apply both complete findings.',
      failedCheckRefs: ['run-report:' + runId],
      ...(current ? { factory: { taskId: current.id, revision: current.revision, attemptId: current.attemptId,
        candidateId: current.candidateId, sourceEventId: current.sourceEventId } } : {}) }
    const source = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [runId])).rows[0]
    return { ...f, issueId, runId, source, who, scope, snapshot, input, dispatch, current, harness }
  }
  type FeedbackFixture = Awaited<ReturnType<typeof feedbackFixture>>
  const deliverFeedback = (f: FeedbackFixture, input = f.input) => deliverAgentReview(reviewDeps, f.who, f.runId, f.repoId, input)
  const feedbackRuns = async (f: FeedbackFixture) => (await pool.query('SELECT * FROM agent_runs WHERE "userId"=$1 AND "issueId"=$2 ORDER BY "createdAt",id', [f.ownerId, f.issueId])).rows
  const feedbackState = async (f: FeedbackFixture) => ({
    runs: await feedbackRuns(f),
    tasks: (await pool.query('SELECT * FROM factory_tasks WHERE "userId"=$1 AND "issueId"=$2 ORDER BY id', [f.ownerId, f.issueId])).rows,
    attempts: (await pool.query('SELECT a.* FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE t."userId"=$1 AND t."issueId"=$2 ORDER BY a.id', [f.ownerId, f.issueId])).rows,
    events: (await pool.query('SELECT e.* FROM factory_events e JOIN factory_tasks t ON t.id=e."taskId" WHERE t."userId"=$1 AND t."issueId"=$2 ORDER BY e."eventId"', [f.ownerId, f.issueId])).rows,
    continuations: (await pool.query('SELECT id,payload FROM coordinator_events WHERE "userId"=$1 AND "issueId"=$2 AND payload->>\'source\'=\'thread_continuation\' ORDER BY id', [f.ownerId, f.issueId])).rows,
    messages: (await pool.query('SELECT m.* FROM run_messages m JOIN agent_runs r ON r.id=m."runId" WHERE m."userId"=$1 AND r."userId"=$1 AND r."issueId"=$2 ORDER BY m.id', [f.ownerId, f.issueId])).rows,
  })
  const assertReviewInput = async (tx: Pick<import('pg').PoolClient,'query'>,
    child: { id: string; prompt: string; agentDefinition: { inputDigest: string } }, agent: NonNullable<StoredReviewBatch['agent']>) => {
    const { readFactoryInput } = await import('./worker-input')
    const {rows:[attempt]} = await tx.query('SELECT "taskId" FROM factory_attempts WHERE "runId"=$1',[child.id])
    const input = await readFactoryInput(tx,attempt.taskId,child.agentDefinition.inputDigest)
    assert.ok(input)
    assert.ok(!('text' in agent))
    assert.ok(!child.prompt.includes(agent.note))
    assert.equal(input.prompt, agent.note)
    assert.ok(!input.inputContext.some(block => block.text === agent.note))
    const review = input.inputContext.slice(-(2 + agent.comments.length + agent.failedCheckRefs.length))
    assert.equal(review[0]!.kind, 'instructions')
    assert.ok(review.slice(1).every(block => block.kind === 'evidence'))
    assert.deepEqual(review.slice(2, 2 + agent.comments.length).map(block => JSON.parse(block.text)), agent.comments)
    return { followUp: input.prompt, followUpContext: review }
  }
  const assertCompleteFeedback = async (f: FeedbackFixture, childId: string) => {
    const batch = (await pool.query('SELECT * FROM coding_workspace_review_batches WHERE id=$1', [f.input.batchId])).rows[0]
    const child = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [childId])).rows[0]
    assert.equal(batch.state, 'accepted'); assert.equal(batch.input.agent.comments.length, 2)
    assert.equal(child.status, 'queued'); assert.equal(child.continuesRunId, f.runId)
    assert.equal(child.agentDefinition.harness, f.harness); assert.equal(child.agentDefinition.model, model[f.harness])
    assert.equal(child.agentDefinition.subscription.bindingId, f.source.agentDefinition.subscription.bindingId)
    assert.equal(child.agentDefinition.definitionDigest, workerDefinitionDigest(child.agentDefinition))
    assert.equal(child.agentDefinition.promptDigest, createHash('sha256').update(JSON.stringify(child.prompt)).digest('hex'))
    assert.ok(child.prompt.includes('ORIGINAL_OWNER_REQUEST'))
    const turn = await assertReviewInput(pool, child, batch.input.agent)
    assert.deepEqual(child.agentDefinition.workspaceReview, { batchId: f.input.batchId, fingerprint: batch.fingerprint, sourceRunId: f.runId })
    assert.deepEqual(await reviewBatchFollowUp(pool, child), turn, 'native resumption receives the same review as a fresh session')
    const [data, ...evidence] = turn.followUpContext.slice(1).map(block => JSON.parse(block.text))
    const comments = evidence.filter(item => item.anchor)
    assert.equal(data.runId, f.runId); assert.equal(data.repoId, f.repoId); assert.equal(data.snapshotId, f.snapshot.id)
    assert.equal(data.baseSha, reviewBaseSha); assert.equal(data.headSha, reviewHeadSha); assert.equal(data.source, 'checkpoint')
    assert.deepEqual(comments.map((comment: { body: string }) => comment.body).sort(), [...reviewBodies].sort())
    assert.deepEqual(comments.map((comment: { anchor: { side: string } }) => comment.anchor.side).sort(), ['LEFT', 'RIGHT'])
    for (const [index, id] of f.input.commentIds.entries()) {
      const comment = comments.find((value: { id: string }) => value.id === id)
      assert.equal(comment.body, reviewBodies[index]); assert.equal(comment.anchor.path, reviewPaths[index])
      assert.equal(comment.anchor.side, index ? 'RIGHT' : 'LEFT'); assert.equal(comment.anchor.lineStart, 1)
      assert.equal(comment.anchor.lineEnd, 1); assert.equal(comment.anchor.snapshotId, f.snapshot.id)
      assert.equal(comment.anchor.sourceVersion, f.snapshot.revision.version)
    }
    assert.deepEqual(evidence.at(-1), { failedCheckRef: 'run-report:' + f.runId })
    const messageId = factoryEventId('workspace-review-message', f.input.batchId)
    const messages = (await feedbackState(f)).messages
    assert.equal(messages.length, 1, 'the original Task thread displays exactly one owner turn across the source and child Runs')
    assert.equal(messages[0].id, messageId)
    assert.equal(messages[0].runId, childId); assert.equal(messages[0].userId, f.ownerId)
    assert.equal(messages[0].text, reviewDisplayText(batch.input.agent), 'the displayed turn retains the complete accepted feedback, including every inline finding')
    assert.equal(messages[0].origin, 'owner'); assert.equal(messages[0].mailboxWakeDepth, -1)
    assert.ok(messages[0].deliveredAt instanceof Date, 'feedback already present in the worker input is display-only and is not delivered again')
    assert.equal(batch.receipt.delivery.messageId, messageId, 'the accepted receipt and display row share the stable batch-derived message identity')
    assert.equal((await pool.query('SELECT 1 FROM coding_workspace_review_comments WHERE "boardId"=$1 AND draft', [f.scope.boardId])).rowCount, 0)
    return { child, batch, messageId }
  }

  await t.test('present invalid source evidence cannot enter the real worker prompt or native follow-up', async t => {
    const f = await feedbackFixture(), delivered = await deliverFeedback(f)
    assert.equal(delivered.state, 'accepted'); assert.ok(delivered.delivery?.runId)
    const { child, batch } = await assertCompleteFeedback(f, delivered.delivery.runId)
    assert.equal(batch.sourceEvidence, null, 'the original checkpoint path remains compatible')
    const task = (await pool.query('SELECT * FROM factory_tasks WHERE id=$1', [f.task.id])).rows[0]
    const { frozenReviewBatch } = await import('../coding-workspace/diff/batch-store')
    for (const state of ['prepared', 'accepted'] as const) await t.test(state, async () => {
      const id = randomUUID(), input = frozenReviewBatch.parse({ ...batch.input,
        agent: { ...batch.input.agent, note: batch.input.agent.note + '\nINVALID_PROOF_' + state } })
      assert.equal(input.agent!.factory!.taskId, task.id)
      assert.equal(input.agent!.factory!.sourceEventId, task.sourceEventId)
      assert.notEqual(input.agent!.factory!.attemptId, task.attemptId)
      const fingerprint = createHash('sha256').update(JSON.stringify([batch.snapshotId, 'agent', input])).digest('hex')
      await pool.query(`INSERT INTO coding_workspace_review_batches
        (id,"boardId","snapshotId","userId",fingerprint,destination,state,input,receipt,"sourceEvidence")
        VALUES($1,$2,$3,$4,$5,'agent',$6,$7,$8,$9)`, [id, batch.boardId, batch.snapshotId, batch.userId, fingerprint,
        state, input, state === 'accepted' ? { ...batch.receipt, batchId: id } : null, { version: 99 }])
      try {
        const reference = { batchId: id, fingerprint, sourceRunId: f.runId }
        if (state === 'prepared') {
          const tx = await pool.connect()
          try {
            await tx.query('BEGIN')
            await assert.rejects(() => bindReviewBatch(tx, task, child.id, { batchId: id, fingerprint }),
              (error: unknown) => error instanceof Error && 'code' in error && error.code === 'workspace_review_conflict')
            const saved = (await tx.query('SELECT prompt,"agentDefinition" FROM agent_runs WHERE id=$1', [child.id])).rows[0]
            assert.equal(saved.prompt, child.prompt); assert.deepEqual(saved.agentDefinition, child.agentDefinition)
          } finally { await tx.query('ROLLBACK'); tx.release() }
        } else await assert.rejects(() => reviewBatchFollowUp(pool, { ...child,
          agentDefinition: { ...child.agentDefinition, workspaceReview: reference } }),
        (error: unknown) => error instanceof Error && 'code' in error && error.code === 'workspace_review_conflict')
      } finally { await pool.query('DELETE FROM coding_workspace_review_batches WHERE id=$1', [id]) }
    })
  })

  await t.test('native-v2 prepared feedback crosses the real Factory dispatcher and immutable worker freeze before accepted follow-up', async () => {
    const f = await feedbackFixture(), { withProjectResourceLease } = await import('../project-resources/store')
    const { beginFactoryTransaction, commitFactoryTransaction, rollbackFactoryTransaction, forgetFactoryTransaction } = await import('./transaction')
    const { settleReviewBatch } = await import('../coding-workspace/diff/batch-store')
    const rows = (await pool.query(`SELECT c.id,c.anchor,c.body,s.metadata FROM coding_workspace_review_comments c
      JOIN coding_workspace_snapshot_files s ON s."snapshotId"=c."snapshotId" AND s.path=c.anchor->>'path'
      WHERE c."boardId"=$1 ORDER BY c.id`, [f.scope.boardId])).rows
    assert.equal(rows.length, 2)
    const sourceVersion = f.snapshot.revision.version
    const comments = rows.map(row => ({ id: row.id as string, anchor: { version: 2 as const, sourceVersion,
      fileVersion: row.metadata.fileVersion as string, path: row.anchor.path as string, side: row.anchor.side as 'LEFT' | 'RIGHT',
      lineStart: row.anchor.lineStart as number, lineEnd: row.anchor.lineEnd as number, hunkFingerprint: row.anchor.hunkFingerprint as string }, body: row.body as string }))
    const factory = { taskId: f.current.id as string, revision: f.current.revision as number, attemptId: f.current.attemptId as string,
      candidateId: f.current.candidateId as string, sourceEventId: f.current.sourceEventId as string, producerRunId: f.runId, sha: reviewHeadSha }
    const source = { kind: 'github_pull_request' as const,
      reference: { runId: f.runId, repoId: f.repoId, repositoryId: '61393725', number: 72, baseSha: reviewBaseSha, headSha: reviewHeadSha },
      diffBaseSha: reviewBaseSha, manifestComplete: true as const,
      factory: { taskId: factory.taskId, candidateId: factory.candidateId, producerRunId: f.runId, sha: reviewHeadSha } }
    const input: NativeReviewBatch = { version: 2, sourceVersion, runId: f.runId, repoId: f.repoId, source,
      commentIds: comments.map(comment => comment.id), agent: { comments, note: 'Complete native findings', failedCheckRefs: [], factory } }
    const batch = nativeBatchFixture(f.who, f.scope, input)
    await pool.query(`INSERT INTO coding_workspace_review_batches(id,"boardId","snapshotId","userId",fingerprint,destination,state,input,"sourceEvidence")
      VALUES($1,$2,NULL,$3,$4,'agent','prepared',$5,$6)`, [batch.id, batch.boardId, batch.userId, batch.fingerprint, batch.input, batch.sourceEvidence])
    const oldComments = (await pool.query('SELECT * FROM coding_workspace_review_comments WHERE "boardId"=$1 ORDER BY id', [f.scope.boardId])).rows
    const before = await feedbackState(f), handoffsBefore = handoffs.length
    async function dispatch(rollback = false) {
      return withProjectResourceLease(f.ownerId, f.workspaceId, async () => {
        const tx = await pool.connect()
        try {
          await beginFactoryTransaction(tx)
          const repaired = await f.store.apply(f.ownerId, { taskId: f.current.id, revision: f.current.revision },
            factoryEventId('native-reader-fixture-repair', batch.id), { action: 'repair', reason: 'Original admitted native feedback' }, tx)
          await tx.query('UPDATE factory_attempts SET output=output || $2::jsonb WHERE id=$1 AND "taskId"=$3',
            [repaired.task.attemptId, { workspaceReview: { batchId: batch.id, fingerprint: batch.fingerprint } }, repaired.task.id])
          const wake = await automaticFactoryDispatch(pool)(tx, f.store, repaired.task, { id: f.runId })
          assert.ok(wake, 'the real existing Factory dispatcher queued this repair')
          const child = (await tx.query('SELECT r.* FROM factory_attempts a JOIN agent_runs r ON r.id=a."runId" WHERE a.id=$1', [repaired.task.attemptId])).rows[0]
          assert.ok(child); assert.equal(child.status, 'queued'); await assertReviewInput(tx, child, input.agent!)
          const messageId = factoryEventId('workspace-review-message', batch.id)
          await tx.query(`INSERT INTO run_messages(id,"runId","userId",text,origin,"mailboxWakeDepth","deliveredAt")
            VALUES($1,$2,$3,$4,'owner',-1,clock_timestamp())`, [messageId, child.id, f.ownerId, reviewDisplayText(input.agent!)])
          await settleReviewBatch(tx, f.scope, batch, 'accepted', { kind: 'factory_repair', id: repaired.task.attemptId,
            runId: child.id, messageId, headSha: reviewHeadSha })
          if (rollback) await rollbackFactoryTransaction(tx)
          else await commitFactoryTransaction(tx)
          return child
        } catch (error) { await rollbackFactoryTransaction(tx); throw error }
        finally { forgetFactoryTransaction(tx); tx.release() }
      })
    }
    // The old-reader control must reach a valid v2 prompt before any expected
    // refusal. This first real queue transaction is explicitly rolled back.
    await dispatch(true)
    assert.deepEqual(await feedbackState(f), before)
    // Source JSON cannot attest to its own provenance. A mismatched real host
    // binding must roll back the actual queue and prompt construction.
    await pool.query('UPDATE agent_runs SET "agentDefinition"=jsonb_set("agentDefinition",\'{repositoryAdmission,remoteKey}\',$2::jsonb) WHERE id=$1',
      [f.runId, JSON.stringify('v2/github.com/fixture/wrong-retained-source')])
    await assert.rejects(() => dispatch(), (error: unknown) => ['workspace_not_found', 'workspace_review_conflict'].includes((error as { code: string }).code))
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [f.runId, f.source.agentDefinition])
    assert.deepEqual(await feedbackState(f), before, 'wrong retained source cannot create a new attempt or worker')
    const child = await dispatch()
    assert.equal(child.continuesRunId, f.runId)
    assert.equal(child.agentDefinition.definitionDigest, workerDefinitionDigest(child.agentDefinition))
    assert.equal(child.agentDefinition.promptDigest, createHash('sha256').update(JSON.stringify(child.prompt)).digest('hex'))
    assert.ok(child.prompt.includes('ORIGINAL_OWNER_REQUEST'))
    assert.deepEqual(child.agentDefinition.workspaceReview, { batchId: batch.id, fingerprint: batch.fingerprint, sourceRunId: f.runId })
    const turn = await assertReviewInput(pool, child, input.agent!)
    assert.deepEqual(await reviewBatchFollowUp(pool, child), turn)
    assert.deepEqual(JSON.parse(turn.followUpContext[1]!.text).source, source)
    assert.deepEqual(comments.map(comment => comment.body).sort(), [...reviewBodies].sort())
    assert.deepEqual((await pool.query('SELECT * FROM coding_workspace_review_comments WHERE "boardId"=$1 ORDER BY id', [f.scope.boardId])).rows, oldComments,
      'native acceptance does not publish or update the old mutable snapshot drafts')
    assert.equal(handoffs.length, handoffsBefore, 'the reader acceptance never starts a provider machine')
    const saved = await feedbackState(f)
    assert.deepEqual(await reviewBatchFollowUp(pool, child), turn)
    assert.deepEqual(await feedbackState(f), saved, 'accepted replay reads the existing facts only')
  })

  await t.test('native writer HTTP prepares the real Factory candidate, repairs once and feeds the same immutable batch to the worker', async t => {
    const f = await feedbackFixture(), beforeHandoffs = handoffs.length
    const provider = await nativeFeedbackGitHub(t, { userId: f.ownerId, runId: f.runId, repoId: f.repoId,
      fullName: 'fixture/review-' + f.issueId, number: 72, baseSha: reviewBaseSha, headSha: reviewHeadSha,
      baseTree: await reviewGit('rev-parse', reviewBaseSha + '^{tree}'), headTree: reviewTreeSha,
      files: proofFiles.map(file => ({ ...file, patch: `@@ -1,2 +1,2 @@\n-before ${file.path}\n+after ${file.path}\n stable\n` })) })
    await pool.query('UPDATE run_publications SET status=\'published\',"pullRequest"=$2 WHERE "runId"=$1', [f.runId, { url: provider.pullUrl }])
    const oldComments = (await pool.query('SELECT * FROM coding_workspace_review_comments WHERE "boardId"=$1 ORDER BY id', [f.scope.boardId])).rows
    const oldSnapshots = (await pool.query('SELECT * FROM coding_workspace_snapshots WHERE "boardId"=$1 ORDER BY id', [f.scope.boardId])).rows
    const input = { githubEvent: 'REQUEST_CHANGES', nativeRef: provider.nativeRef, sourceVersion: provider.sourceVersion, idempotencyKey: randomUUID(),
      comments: reviewPaths.map((path, index) => ({ path, line: 1, side: index ? 'new' : 'old', body: reviewBodies[index] })),
      note: 'Repair this exact Factory candidate and retain every finding.', attachedChecks: [] }
    const { POST } = await import('../../app/api/tasks/[taskId]/review/send/route')
    const { createRequestScope, runRequestScope } = await import('../../apps/api/src/context')
    const token = (await pool.query('SELECT token FROM "session" WHERE id=$1', [f.who.credential.id])).rows[0].token
    const send = async () => {
      const request = new Request(`http://127.0.0.1:3199/api/tasks/${f.issueId}/review/send`, { method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'x-mikka-workspace-id': f.workspaceId, 'content-type': 'application/json' }, body: JSON.stringify(input) })
      const response = await runRequestScope(createRequestScope(request), () => POST(request, { params: Promise.resolve({ taskId: f.issueId }) }))
      assert.equal(response.status, 200, await response.clone().text())
      return await response.json() as { state: string; agent: { batchId: string; delivery?: { kind: string; runId?: string } | null }; github: { state: string } }
    }
    const receipt = await send()
    assert.equal(receipt.state, 'sent'); assert.equal(receipt.agent.delivery?.kind, 'factory_repair'); assert.equal(receipt.github.state, 'accepted')
    const batch = (await pool.query('SELECT * FROM coding_workspace_review_batches WHERE id=$1', [receipt.agent.batchId])).rows[0]
    const child = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [receipt.agent.delivery!.runId])).rows[0]
    assert.equal(batch.input.version, 2); assert.equal(batch.snapshotId, null); assert.ok(batch.sourceEvidence)
    assert.equal(batch.input.source.factory.producerRunId, f.runId); assert.equal(batch.input.source.factory.candidateId, f.current.candidateId)
    assert.equal(child.continuesRunId, f.runId); assert.equal(child.status, 'queued')
    assert.equal(child.agentDefinition.definitionDigest, workerDefinitionDigest(child.agentDefinition))
    assert.equal(child.agentDefinition.promptDigest, createHash('sha256').update(JSON.stringify(child.prompt)).digest('hex'))
    assert.deepEqual(child.agentDefinition.workspaceReview, { batchId: batch.id, fingerprint: batch.fingerprint, sourceRunId: f.runId })
    assert.ok(child.prompt.includes('ORIGINAL_OWNER_REQUEST'))
    const turn = await assertReviewInput(pool, child, batch.input.agent)
    assert.deepEqual(await reviewBatchFollowUp(pool, child), turn)
    assert.equal(turn.followUp, input.note)
    assert.deepEqual(turn.followUpContext.slice(2).map(block => JSON.parse(block.text).body).sort(), [...reviewBodies].sort())
    assert.equal(provider.posts().length, 1); assert.equal(handoffs.length, beforeHandoffs + 1)
    assert.deepEqual((await pool.query('SELECT * FROM coding_workspace_review_comments WHERE "boardId"=$1 ORDER BY id', [f.scope.boardId])).rows, oldComments)
    assert.deepEqual((await pool.query('SELECT * FROM coding_workspace_snapshots WHERE "boardId"=$1 ORDER BY id', [f.scope.boardId])).rows, oldSnapshots)
    const before = await feedbackState(f)
    assert.deepEqual(await send(), receipt); assert.deepEqual(await feedbackState(f), before)
    assert.equal(provider.posts().length, 1); assert.equal(handoffs.length, beforeHandoffs + 1)
  })

  await t.test('Review repairs the exact Factory candidate once in the same epoch and keeps the complete native follow-up', async () => {
    const f = await feedbackFixture(), beforeHandoffs = handoffs.length
    const candidateBefore = (await pool.query('SELECT * FROM factory_candidates WHERE id=$1', [f.current.candidateId])).rows[0]
    const receipt = await deliverFeedback(f)
    assert.equal(receipt.state, 'accepted', receipt.reason); assert.equal(receipt.delivery?.kind, 'factory_repair')
    assert.ok(receipt.delivery?.runId)
    const { child, batch, messageId } = await assertCompleteFeedback(f, receipt.delivery.runId)
    assert.equal(receipt.delivery.messageId, messageId)
    const task = (await pool.query('SELECT * FROM factory_tasks WHERE id=$1', [f.task.id])).rows[0]
    assert.equal(task.stage, 'execute'); assert.equal(task.status, 'running'); assert.equal(task.sourceEventId, f.sourceEventId)
    assert.notEqual(task.attemptId, f.current.attemptId); assert.equal(task.candidateId, null)
    assert.equal(batch.input.agent.factory.candidateId, candidateBefore.id)
    assert.equal(batch.input.agent.factory.producerRunId, f.runId); assert.equal(batch.input.agent.factory.sha, reviewHeadSha)
    assert.deepEqual((await pool.query('SELECT * FROM factory_candidates WHERE id=$1', [candidateBefore.id])).rows[0], candidateBefore)
    assert.deepEqual(handoffs.slice(beforeHandoffs), [{ previous: f.runId, runId: child.id }])
    const after = await feedbackState(f)
    const replay = await deliverFeedback(f)
    const duplicate = await deliverFeedback(f, { ...f.input, requestId: randomUUID(), batchId: randomUUID() })
    for (const replayed of [replay, duplicate]) {
      assert.equal(replayed.batchId, receipt.batchId); assert.equal(replayed.state, 'accepted')
      assert.deepEqual(replayed.delivery, receipt.delivery)
    }
    assert.deepEqual(await feedbackState(f), after)
    assert.equal((await feedbackRuns(f)).length, 2); assert.equal(handoffs.length, beforeHandoffs + 1)
    assert.equal((await pool.query('SELECT 1 FROM coding_workspace_review_batches WHERE "boardId"=$1', [f.scope.boardId])).rowCount, 1)
  })

  await t.test('Review rejects a completed run with no Factory attempt and cannot create a new task', async () => {
    const f = await feedbackFixture('unbound'), beforeHandoffs = handoffs.length
    const before = await feedbackState(f)
    assert.equal(before.tasks.length, 0)
    const receipt = await deliverFeedback(f)
    assert.equal(receipt.state, 'rejected')
    assert.equal(receipt.reason, 'target_unavailable')
    assert.equal(receipt.delivery, null)
    assert.deepEqual(await feedbackState(f), before)
    assert.equal(handoffs.length, beforeHandoffs)
  })

  await t.test('Review rejects stale Factory revision and source epoch without producing a new execution', async () => {
    const f = await feedbackFixture(), before = await feedbackState(f), beforeHandoffs = handoffs.length
    assert.ok(f.input.factory)
    for (const factory of [{ ...f.input.factory, revision: f.input.factory.revision + 1 },
      { ...f.input.factory, sourceEventId: randomUUID() }]) {
      const receipt = await deliverFeedback(f, { ...f.input, requestId: randomUUID(), batchId: randomUUID(),
        expectedRevision: Number((await pool.query('SELECT revision FROM coding_workspace_review_boards WHERE id=$1', [f.scope.boardId])).rows[0].revision), factory })
      assert.equal(receipt.state, 'rejected'); assert.equal(receipt.reason, 'source_changed'); assert.equal(receipt.delivery, null)
      assert.deepEqual(await feedbackState(f), before)
    }
    assert.equal(handoffs.length, beforeHandoffs)
    assert.equal((await pool.query('SELECT 1 FROM coding_workspace_review_batches WHERE "boardId"=$1 AND state=\'accepted\'', [f.scope.boardId])).rowCount, 0)
  })

  for (const status of ['merging', 'merged'] as const) await t.test('Review cannot move the exact candidate owned by a ' + status + ' merge receipt', async () => {
    const f = await feedbackFixture(), mergeId = randomUUID(), beforeHandoffs = handoffs.length
    assert.ok(f.current.candidateId)
    await pool.query(`INSERT INTO factory_merges
      (id,"taskId","candidateId","userId","eventId","pullRequestUrl",sha,status,source,"headSha","finishedAt")
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'mikka',$9,CASE WHEN $8='merged' THEN clock_timestamp() ELSE NULL END)`,
    [mergeId, f.task.id, f.current.candidateId, f.ownerId, randomUUID(),
      'https://github.com/fixture/review-' + f.issueId + '/pull/71', reviewHeadSha, status, status === 'merged' ? reviewHeadSha : null])
    const before = await feedbackState(f), mergeBefore = (await pool.query('SELECT * FROM factory_merges WHERE id=$1', [mergeId])).rows[0]
    assert.deepEqual(before.messages, [])
    const receipt = await deliverFeedback(f)
    assert.equal(receipt.state, 'rejected'); assert.equal(receipt.reason, 'source_changed'); assert.equal(receipt.delivery, null)
    assert.deepEqual(await feedbackState(f), before, 'no message, child Run, repair, attempt advance or epoch event is committed')
    assert.deepEqual((await pool.query('SELECT * FROM factory_merges WHERE id=$1', [mergeId])).rows[0], mergeBefore)
    assert.equal(handoffs.length, beforeHandoffs, 'the claimed candidate cannot wake a repair execution')
    assert.equal((await pool.query('SELECT 1 FROM run_messages WHERE id=$1', [factoryEventId('workspace-review-message', f.input.batchId)])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM coding_workspace_review_comments WHERE "boardId"=$1 AND draft', [f.scope.boardId])).rowCount, 2)
    assert.deepEqual(await deliverFeedback(f), receipt, 'replaying rejected feedback cannot move the merge-owned candidate')
    assert.deepEqual(await feedbackState(f), before); assert.equal(handoffs.length, beforeHandoffs)
  })

  await t.test('a definitively failed merge receipt does not prevent repair of its still-current candidate', async () => {
    const f = await feedbackFixture(), mergeId = randomUUID(), beforeHandoffs = handoffs.length
    await pool.query(`INSERT INTO factory_merges
      (id,"taskId","candidateId","userId","eventId","pullRequestUrl",sha,status,source,code,"finishedAt")
      VALUES($1,$2,$3,$4,$5,$6,$7,'failed','mikka','githubMergeBlocked',clock_timestamp())`,
    [mergeId, f.task.id, f.current.candidateId, f.ownerId, randomUUID(),
      'https://github.com/fixture/review-' + f.issueId + '/pull/72', reviewHeadSha])
    const mergeBefore = (await pool.query('SELECT * FROM factory_merges WHERE id=$1', [mergeId])).rows[0]
    const receipt = await deliverFeedback(f)
    assert.equal(receipt.state, 'accepted', receipt.reason); assert.equal(receipt.delivery?.kind, 'factory_repair')
    assert.ok(receipt.delivery?.runId)
    await assertCompleteFeedback(f, receipt.delivery.runId)
    assert.equal(handoffs.length, beforeHandoffs + 1)
    assert.deepEqual((await pool.query('SELECT * FROM factory_merges WHERE id=$1', [mergeId])).rows[0], mergeBefore)
  })

  await t.test('Review cannot attach an old checkpoint to a newer candidate-less execute attempt', async () => {
    const f = await feedbackFixture('execute')
    let task = (await f.store.apply(f.ownerId, factoryBinding(f.current), randomUUID(),
      { action: 'finish', status: 'blocked', reason: 'Original execution ended.', evidence: [], output: {} })).task
    task = (await f.store.apply(f.ownerId, factoryBinding(task), randomUUID(), { action: 'retry', reason: 'Start a separate exact attempt.' })).task
    const newer = await f.dispatch(f.ownerId, { binding: factoryBinding(task), agentId: f.agents.claude_code, deviceRepoId: f.repoId })
    await pool.query('UPDATE agent_runs SET status=\'failed\',"finishedAt"=now(),"stopReason"=\'error\' WHERE id=$1', [newer.runId])
    const current = (await pool.query('SELECT * FROM factory_tasks WHERE id=$1', [task.id])).rows[0]
    assert.equal(current.candidateId, null)
    const before = await feedbackState(f), beforeHandoffs = handoffs.length
    await assert.rejects(deliverFeedback(f, { ...f.input, factory: { taskId: current.id, revision: current.revision,
      attemptId: current.attemptId, candidateId: null, sourceEventId: current.sourceEventId } }),
    (error: unknown) => (error as { code?: string }).code === 'workspace_snapshot_outdated')
    assert.deepEqual(await feedbackState(f), before); assert.equal(handoffs.length, beforeHandoffs)
    assert.equal((await pool.query('SELECT 1 FROM coding_workspace_review_batches WHERE "boardId"=$1', [f.scope.boardId])).rowCount, 0)
  })

  for (const fault of ['acceptance', 'queue'] as const) await t.test('Review ' + fault + ' failure rolls back queue and acceptance together before retry', async () => {
    const f = await feedbackFixture('factory'), before = await feedbackState(f), beforeHandoffs = handoffs.length
    assert.deepEqual(before.messages, [])
    const functionName = 'profile_review_failure_' + randomUUID().replaceAll('-', '')
    const triggerName = functionName + '_trigger'
    const table = fault === 'acceptance' ? 'coding_workspace_review_batches' : 'agent_runs'
    if (fault === 'acceptance') {
      await pool.query('CREATE FUNCTION ' + functionName + '() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ' +
        'IF NEW.id::text = TG_ARGV[0] AND NEW.state = \'accepted\' THEN RAISE EXCEPTION \'fixture acceptance failure\'; END IF; RETURN NEW; END $$')
      await pool.query('CREATE TRIGGER ' + triggerName + ' BEFORE UPDATE ON ' + table + ' FOR EACH ROW EXECUTE FUNCTION ' + functionName + '(\'' + f.input.batchId + '\')')
    } else {
      await pool.query('CREATE FUNCTION ' + functionName + '() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ' +
        'IF NEW."issueId"::text = TG_ARGV[0] THEN RAISE EXCEPTION \'fixture queue commit failure\'; END IF; RETURN NEW; END $$')
      await pool.query('CREATE CONSTRAINT TRIGGER ' + triggerName + ' AFTER INSERT ON ' + table +
        ' DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ' + functionName + '(\'' + f.issueId + '\')')
    }
    try {
      await assert.rejects(deliverFeedback(f), (error: unknown) => {
        const failure = error as { code?: string; cause?: { code?: string; message?: string } }
        assert.equal(failure.code, 'workspace_review_delivery_uncertain')
        assert.equal(failure.cause?.code, 'P0001', 'the installed SQL fault, rather than admission, caused the rollback')
        assert.equal(failure.cause?.message, fault === 'acceptance' ? 'fixture acceptance failure' : 'fixture queue commit failure')
        return true
      })
      assert.deepEqual(await feedbackState(f), before, 'the child, display message, attempt, epoch event and Factory receipt all roll back')
      assert.equal((await pool.query('SELECT 1 FROM run_messages WHERE id=$1', [factoryEventId('workspace-review-message', f.input.batchId)])).rowCount, 0,
        'a rejected COMMIT leaves no displayed turn on either the original or continuation Run')
      const batch = (await pool.query('SELECT state,receipt FROM coding_workspace_review_batches WHERE id=$1', [f.input.batchId])).rows[0]
      assert.equal(batch.state, 'prepared'); assert.equal(batch.receipt, null)
      assert.equal(handoffs.length, beforeHandoffs, 'no provider wake precedes a successful COMMIT')
      assert.equal((await pool.query('SELECT 1 FROM coding_workspace_review_comments WHERE "boardId"=$1 AND draft', [f.scope.boardId])).rowCount, 2)
    } finally {
      await pool.query('DROP TRIGGER ' + triggerName + ' ON ' + table)
      await pool.query('DROP FUNCTION ' + functionName + '()')
    }
    const accepted = await deliverFeedback(f)
    assert.equal(accepted.state, 'accepted', accepted.reason); assert.ok(accepted.delivery?.runId)
    const { messageId } = await assertCompleteFeedback(f, accepted.delivery.runId)
    assert.equal(accepted.delivery.messageId, messageId)
    assert.equal((await feedbackRuns(f)).length, 2); assert.equal(handoffs.length, beforeHandoffs + 1)
  })

  await t.test('Bot defaultReviewerId routes review to an isolated read-only custom Reviewer, repairs back to producer, and fails closed if unconfigured', async () => {
    const [{ createWorkspaceWorker }, { updateOwnedBot }, { readWorkspaceBlueprints }, { authorizeBlueprintWorker }, { lockQueuedWorker }, { assertLockedRunProfileClaim }, { reconcileFactoryCheck }, { writeTransaction }] = await Promise.all([
      import('./worker-service'), import('../bot-update'), import('./blueprint-http'),
      import('./blueprint-authority'), import('../tenant-data/blueprint-grants'), import('./profile-admission'),
      import('./reconcile-check'), import('../operations/write-transaction'),
    ])
    const f = await fixture()
    const profileStore = new profiles.AgentProfileStore(pool)
    const customReviewer = await createWorkspaceWorker(profileStore, f.scope, {
      name: 'Security Reviewer',
      capabilityRole: 'reviewer',
      stageIds: ['review'],
      instructions: 'CUSTOM_REVIEWER_CHECK_INVARIANTS',
      routing: {
        place: 'cloud', harness: 'codex', model: model.codex, effort: null, provider: null,
        source: { kind: 'subscription', connectionId: f.connections.codex },
      },
    })
    assert.equal(customReviewer.capabilityRole, 'reviewer')
    assert.deepEqual(customReviewer.stageIds, ['review'])
    assert.equal(customReviewer.conversationMode, 'isolated')
    await updateOwnedBot({ ownerId: f.ownerId, workspaceId: f.workspaceId }, { botId: f.botId, defaultReviewerId: customReviewer.id })
    assert.deepEqual((await readWorkspaceBlueprints(pool, f.scope)).workerAssignments, {
      spec: 'planner', implement: 'implementer', review: customReviewer.id,
    })

    // Dispatch implementation on Claude Code (f.implement), distinct from Codex customReviewer.
    const resolved = await profiles.resolveAgentProfileDispatch(pool, f.scope, {
      issueId: f.issueId, stage: 'execute', profileId: f.implement!.id,
    })
    const producerTarget = resolved.target
    assert.equal(producerTarget.kind, 'cloud')
    if (producerTarget.kind !== 'cloud') assert.fail('cloud target expected')
    const producerBindingId = await bindAgentToConnection(pool, f.scope, f.agents.claude_code, 'claude_code', f.connections.claude_code, model.claude_code)
    const dispatch = createFactoryDispatch(pool, f.store, (tx, _user, _input, _bot, context) => queueCloudRun(pool, f.actor, {
      botId: f.botId, issueId: f.issueId, agentId: f.agents.claude_code, deviceRepoId: f.repoId,
      title: 'Implement auth check', body: 'Enforce strict checks', model: model.claude_code,
      subscriptionBindingId: producerBindingId, agentProfile: resolved.agentProfile,
      modelDispatch: { mode: 'picked', location: 'cloud', entry: producerTarget.entry },
      idempotencyKey: `factory:${context.attemptId}`, sourceEventId: context.sourceEventId,
    }, tx, context))
    const producer = await dispatch(f.ownerId, { binding: factoryBinding(f.task), agentId: f.agents.claude_code, deviceRepoId: f.repoId })
    const deliverySha = 'c'.repeat(40)
    const producerSession = `synthetic-producer-${producer.runId}`
    await pool.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"startedAt"=now()-interval '2 seconds',"finishedAt"=now(),"sessionId"=$2,report=$3 WHERE id=$1`, [
      producer.runId, producerSession, JSON.stringify({
        sourceCommit: 'a'.repeat(40), deliverableCommit: deliverySha, summary: 'Implemented auth check.', runtime: { observedModel: model.claude_code },
      }),
    ])
    await addFactoryVisualEvidence(pool, producer.runId)

    const reconciler = createFactoryReconciler(pool, f.store, undefined, { review: reconcileFactoryCheck }, f.botId, automaticFactoryDispatch(pool))
    await reconciler.run(f.ownerId, producer.runId)

    const afterReviewDispatch = await f.store.read(f.ownerId, f.task.id)
    assert.deepEqual([afterReviewDispatch.task.stage, afterReviewDispatch.task.status], ['review', 'running'], afterReviewDispatch.task.reason ?? undefined)
    const reviewAttempt = afterReviewDispatch.attempts.find(attempt => attempt.id === afterReviewDispatch.task.attemptId)!
    assert.ok(reviewAttempt.runId)
    const reviewRun = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [reviewAttempt.runId])).rows[0]
    assert.equal(reviewRun.kind, 'acceptance')
    assert.equal(reviewRun.baseBranch, deliverySha)
    assert.equal(reviewRun.agentDefinition.readOnly, true)
    assert.equal(reviewRun.agentDefinition.harness, 'codex', 'custom reviewer route wins over built-in claude_code reviewer')
    assert.equal(reviewRun.agentDefinition.model, model.codex)
    assert.equal(reviewRun.agentId, f.agents.codex)
    assert.equal(reviewRun.agentDefinition.agentProfile.profileId, customReviewer.id)
    assert.equal(reviewRun.agentDefinition.agentProfile.source, 'explicit')
    assert.match(reviewRun.agentDefinition.agentProfile.instructions, /CUSTOM_REVIEWER_CHECK_INVARIANTS/)
    assert.equal(reviewRun.continuesRunId, null)
    assert.equal(reviewRun.sessionId, null)
    assert.equal(reviewRun.agentDefinition.profileOriginRunId, undefined)

    // Blueprint view projects the custom reviewer ID on the active review run.
    const activeBlueprint = await readWorkspaceBlueprints(pool, f.scope)
    assert.equal(activeBlueprint.recentRuns.find(item => item.id === f.task.id)?.workerId, customReviewer.id)

    // Claim authorization grants exact custom reviewer workerId and passes locked profile claim.
    await writeTransaction(pool, async tx => {
      const input = { userId: f.ownerId, workspaceId: f.workspaceId, runId: reviewRun.id, deviceId: f.deviceId }
      const grant = await authorizeBlueprintWorker(tx, input)
      assert.ok(grant)
      assert.deepEqual([grant.stage, grant.workerId], ['review', customReviewer.id])
      const locked = await lockQueuedWorker(tx, input)
      await assertLockedRunProfileClaim(tx, locked, grant)
    })

    // Custom reviewer requests changes -> repair MUST route back to the Claude Code producer, never the Codex custom reviewer.
    const reviewerSession = `synthetic-reviewer-${reviewRun.id}`
    await pool.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"startedAt"=now()-interval '1 second',"finishedAt"=now(),"sessionId"=$2,report=$3 WHERE id=$1`, [
      reviewRun.id, reviewerSession, JSON.stringify({
        summary: 'Missing rate limit check.',
        filesChanged: [],
        verify: { status: 'not_run' },
        check: { sha: deliverySha, readOnly: true },
        reviewVerdict: 'changes_requested',
        criteria: [{ text: 'Enforce strict checks', passed: false, evidence: 'Missing guard on line 12.' }],
        openQuestions: [],
        nextStep: null,
      }),
    ])
    await reconciler.run(f.ownerId, reviewRun.id)
    const afterRepair = await f.store.read(f.ownerId, f.task.id)
    assert.deepEqual([afterRepair.task.stage, afterRepair.task.status], ['execute', 'running'], afterRepair.task.reason ?? undefined)
    const repairAttempt = afterRepair.attempts.find(attempt => attempt.id === afterRepair.task.attemptId)!
    assert.ok(repairAttempt.runId)
    const repairRun = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [repairAttempt.runId])).rows[0]
    assert.equal(repairRun.agentDefinition.harness, 'claude_code', 'repair stays on producer harness')
    assert.equal(repairRun.agentDefinition.model, model.claude_code)
    assert.equal(repairRun.agentDefinition.agentProfile.profileId, f.implement!.id)
    assert.equal(repairRun.agentId, f.agents.claude_code)
    assert.equal(repairRun.agentDefinition.readOnly, undefined)

    // Unconfigured custom reviewer (harness: 'inherit') MUST fail closed with workerSetupRequired, never silently fall back to built-in reviewer.
    const f2 = await fixture()
    const unconfiguredReviewer = await createWorkspaceWorker(profileStore, f2.scope, {
      name: 'Unconfigured Reviewer',
      capabilityRole: 'reviewer',
      instructions: 'Wait for setup.',
    })
    await updateOwnedBot({ ownerId: f2.ownerId, workspaceId: f2.workspaceId }, { botId: f2.botId, defaultReviewerId: unconfiguredReviewer.id })
    const resolved2 = await profiles.resolveAgentProfileDispatch(pool, f2.scope, {
      issueId: f2.issueId, stage: 'execute', profileId: f2.implement!.id,
    })
    const producerTarget2 = resolved2.target
    assert.equal(producerTarget2.kind, 'cloud')
    if (producerTarget2.kind !== 'cloud') assert.fail('cloud target expected')
    const binding2 = await bindAgentToConnection(pool, f2.scope, f2.agents.claude_code, 'claude_code', f2.connections.claude_code, model.claude_code)
    const dispatch2 = createFactoryDispatch(pool, f2.store, (tx, _user, _input, _bot, context) => queueCloudRun(pool, f2.actor, {
      botId: f2.botId, issueId: f2.issueId, agentId: f2.agents.claude_code, deviceRepoId: f2.repoId,
      title: 'Implement check 2', body: 'Enforce strict checks', model: model.claude_code,
      subscriptionBindingId: binding2, agentProfile: resolved2.agentProfile,
      modelDispatch: { mode: 'picked', location: 'cloud', entry: producerTarget2.entry },
      idempotencyKey: `factory:${context.attemptId}`, sourceEventId: context.sourceEventId,
    }, tx, context))
    const producer2 = await dispatch2(f2.ownerId, { binding: factoryBinding(f2.task), agentId: f2.agents.claude_code, deviceRepoId: f2.repoId })
    await pool.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"startedAt"=now()-interval '1 second',"finishedAt"=now(),"sessionId"=$2,report=$3 WHERE id=$1`, [
      producer2.runId, `synthetic-producer-${producer2.runId}`, JSON.stringify({
        sourceCommit: 'a'.repeat(40), deliverableCommit: 'd'.repeat(40), summary: 'Done.', runtime: { observedModel: model.claude_code },
      }),
    ])
    await addFactoryVisualEvidence(pool, producer2.runId)
    const reconciler2 = createFactoryReconciler(pool, f2.store, undefined, { review: reconcileFactoryCheck }, f2.botId, automaticFactoryDispatch(pool))
    await assert.rejects(reconciler2.run(f2.ownerId, producer2.runId), { code: 'workerSetupRequired' })
    assert.equal((await pool.query(`SELECT 1 FROM agent_runs WHERE "issueId"=$1 AND kind='acceptance'`, [f2.issueId])).rowCount, 0)
  })
})
