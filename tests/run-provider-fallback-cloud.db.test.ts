import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { Pool } from 'pg'
import { DEVICE_SESSION_HEADER, DEVICE_SESSION_VERSION, MIN_DAEMON_VERSION } from '@mikka/protocol/device'
import { emptyRunReport } from '@mikka/protocol/run'
import { dbUrl, seedBoundBot, seedIssue, seedPersonalWorkspace, seedUser } from './support/workspace-admin-db'
import { ALLOWED_MODEL, cleanAllowedModels, codexWithModel, seedAllowedModel } from './support/allowed-model'
import { isolateCoordinatorWakes } from './support/coordinator-wake'
import { connectFixtureRepository } from './support/github-app-stub'
import { seedLocalRunKey } from './support/local-run-fixture'
import { fakeThreadMachines } from './support/thread-machine-fake'
import { seedWorkerAssignments } from './support/worker-routing'

test('a provider failure ends the cloud Worker on its admitted account and sandbox', { skip: !dbUrl }, async t => {
  t.mock.property(process, 'env', {
    ...process.env, MIKKA_EDITION: 'community', MIKKA_CLOUD_COMPUTER_TASKS: '1', MIKKA_BYOS_ENABLED: '1',
    MIKKA_FACTORY_ROUTING_ENABLED: '1', MIKKA_FACTORY_LIFECYCLE_ENABLED: '1',
    MIKKA_LITELLM_URL: 'https://models.example.test/v1', MIKKA_LITELLM_MASTER_KEY: 'synthetic-cloud-provider',
    WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'), BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    MIKKA_BYOS_INFISICAL_ORIGIN: 'http://127.0.0.1:1', MIKKA_BYOS_INFISICAL_PROJECT: 'synthetic-threads',
    MIKKA_BYOS_INFISICAL_ENVIRONMENT: 'test', MIKKA_BYOS_INFISICAL_PATH: '/synthetic-custody',
    MIKKA_BYOS_ACCESS_INFISICAL_PATH: '/synthetic-access', MIKKA_BYOS_INFISICAL_TOKEN: 'synthetic-custody-token',
    MIKKA_BYOS_ACCESS_INFISICAL_TOKEN: 'synthetic-distinct-access-token', MIKKA_BYOS_SHARED_CUSTODY_IDENTITY: '0',
  })
  const next = await import('../lib/server-runtime/server')
  mock.module('../lib/server-runtime/server', { namedExports: { ...next, after: () => {} } })
  const coordinator = await isolateCoordinatorWakes(t)
  // The sandbox transport and workflow launcher are synthetic. The normal
  // task dispatch, Factory stage, machine binding and cloud claim run in PG.
  const start = mock.fn(async () => ({ runId: 'synthetic-workflow' }))
  mock.module('workflow/api', { namedExports: { start } })
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const machines = await fakeThreadMachines(pool, codexWithModel)
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const userId = await seedUser(pool, 'cloud-provider')
  const workspaceId = await seedPersonalWorkspace(pool, userId)
  const actor = { userId, workspaceId }
  t.after(async () => {
    try {
      await coordinator.flush()
      machines.restore()
      await pool.query('DELETE FROM factory_tasks WHERE "userId"=$1', [userId])
      await pool.query('DELETE FROM coordinator_events WHERE "userId"=$1', [userId])
      await pool.query('DELETE FROM agent_runs WHERE "userId"=$1', [userId])
      await cleanAllowedModels(pool, [userId])
      await pool.query('DELETE FROM model_api_keys WHERE "ownerId"=$1', [userId])
      await pool.query('DELETE FROM cloud_machines WHERE "ownerId"=$1', [userId])
      await pool.query('DELETE FROM agents WHERE "userId"=$1', [userId])
      await pool.query('DELETE FROM devices WHERE "ownerId"=$1', [userId])
      await pool.query('DELETE FROM repository_settings WHERE "userId"=$1', [userId])
    } finally { await Promise.all([pool.end(), appPool.end(), workspacePool.end()]) }
  })

  const { dispatchRun } = await import('../workflows/coordinator/steps')
  const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
  const { claimCloudRun } = await import('../lib/computer/claim')
  const { withProjectResourceLease } = await import('../lib/project-resources/store')
  const { persistRunCompletion } = await import('../lib/run-publications')
  const { PATCH } = await import('../app/v1/runs/[runId]/route')
  const { changeOrder } = await import('../lib/model-order')
  const { setE2BKey } = await import('../lib/secrets/e2b')
  const repo = 'octo/repo'
  await connectFixtureRepository(t, pool, userId, repo)
  await setE2BKey(userId, workspaceId, { apiKey: 'e2b-fixture-' + randomUUID() }, { verify: async () => ({ ok: true }) })
  const issueId = await seedIssue(pool, userId, workspaceId)
  const botId = await seedBoundBot(pool, workspaceId, userId)
  const scope = { ownerId: userId, workspaceId, botId }
  const { connectionId } = await seedAllowedModel(pool, userId, { workspaceId })
  const source = { kind: 'subscription' as const, connectionId }
  const alternative = await seedLocalRunKey(pool, userId, 'openai', [ALLOWED_MODEL])
  await changeOrder(pool, scope, { kind: 'location', location: 'cloud' })
  await changeOrder(pool, scope, { kind: 'add', entries: [
    { harness: 'codex', model: ALLOWED_MODEL, source: { kind: 'api_key', keyId: alternative.id } },
  ] })
  await seedWorkerAssignments(pool, scope, { place: 'cloud', harness: 'codex', model: ALLOWED_MODEL, source })
  let token: string | undefined
  machines.beforeNextRegistrationAck(async worker => { token = worker.token })
  const dispatched = await dispatchRun(userId, {
    issueId, repo, requestKey: 'dispatch:' + randomUUID(),
  }, undefined, botId)
  assert.ok('runId' in dispatched && dispatched.runId, JSON.stringify(dispatched))
  const runId = dispatched.runId
  const runs = async () => (await pool.query(`SELECT r.id,r.status,r."stopReason",r.report,r."agentId",r."deviceId",r."retryOf",
      r."agentDefinition" AS worker,m."sandboxId",repo."repoPath"
    FROM agent_runs r LEFT JOIN thread_machines m ON m."runId"=r.id
    LEFT JOIN device_repos repo ON repo.id=r."deviceRepoId" WHERE r."userId"=$1`, [userId])).rows
  const [queued] = await runs()
  assert.equal(queued.id, runId)
  assert.equal(queued.status, 'queued')
  assert.ok(queued.sandboxId && queued.repoPath && token)
  assert.equal(queued.worker.harness, 'codex')
  assert.equal(queued.worker.model, ALLOWED_MODEL)
  assert.deepEqual(queued.worker.modelDispatch.entry.source, source)
  const runtime = factoryRuntimeForBot(botId)
  const { deviceId } = queued
  const claimed = await withProjectResourceLease(userId, workspaceId, () =>
    claimCloudRun(pool, actor, runId, deviceId, new Date(Date.now() + 60_000), queued.worker.subscription.bindingId,
      async tx => { await runtime.claim(tx, userId, deviceId, runId) }, undefined, false))
  assert.equal(claimed?.ownerId, userId)
  const response = await PATCH(new Request(`https://mikka.test/v1/runs/${runId}`, {
    method: 'PATCH', headers: { authorization: 'Bearer ' + token, [DEVICE_SESSION_HEADER]: String(DEVICE_SESSION_VERSION),
      'x-mikka-client-version': MIN_DAEMON_VERSION, 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'running', sessionId: randomUUID(), worktree: queued.repoPath }),
  }), { params: Promise.resolve({ runId }) })
  assert.equal(response.status, 204)
  const launches = start.mock.callCount(), boots = machines.publications
  const providerFailure = { kind: 'balance', retryable: false, status: 402, code: 'payment_required' } as const
  const report = { ...emptyRunReport('The provider declined the request.'), providerFailure,
    safePoint: { session: 'exited' as const, checkpoint: 'unavailable' as const, observedAt: new Date().toISOString() } }
  const complete = () => persistRunCompletion(userId, runId, { stopReason: 'provider_failure', report }, deviceId)
  await complete()
  await complete()
  const rows = await runs()
  assert.equal(rows.length, 1)
  const [failed] = rows
  assert.equal(failed.id, runId)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.stopReason, 'provider_failure')
  assert.deepEqual(failed.report.providerFailure, providerFailure)
  assert.equal(failed.retryOf, null)
  const { rows: attempts } = await pool.query(`SELECT a."runId",a.status,a.output->>'providerFailure' AS failure
    FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id
    WHERE t."userId"=$1 AND t."issueId"=$2 AND a."runId" IS NOT NULL`, [userId, issueId])
  assert.deepEqual(attempts, [{ runId, status: 'blocked', failure: providerFailure.kind }])
  assert.deepEqual(failed.worker.modelDispatch, queued.worker.modelDispatch)
  assert.deepEqual(failed.worker.subscription, queued.worker.subscription)
  assert.equal(failed.agentId, queued.agentId)
  assert.equal(failed.deviceId, deviceId)
  assert.equal(failed.sandboxId, queued.sandboxId)
  assert.equal(machines.publications, boots)
  assert.equal(start.mock.callCount(), launches)
})

test('plan limits still select the allowed size on either cloud provider', { skip: !dbUrl }, async () => {
  const { taskComputeSku, configuredTaskMachinePlanLimits } = await import('../lib/cloud-computer/task-provider-admission')
  const limits = configuredTaskMachinePlanLimits({
    MIKKA_TASK_MACHINE_PLAN_LIMITS: JSON.stringify({ free: { vcpu: 1, ramGib: 4 }, enterprise: { vcpu: 2, ramGib: 8 } }),
  })
  assert.ok(limits)
  for (const provider of ['e2b', 'cloudflare'] as const) assert.equal(taskComputeSku(provider, {}, false, null), null)
  assert.equal(taskComputeSku('e2b', {}, false, limits.free)?.size, 'small')
  assert.equal(taskComputeSku('cloudflare', {}, false, limits.free)?.size, 'standard-1')
  assert.equal(taskComputeSku('e2b', {}, false, limits.enterprise)?.size, 'medium')
  assert.equal(taskComputeSku('cloudflare', {}, false, limits.enterprise)?.size, 'standard-3')
  assert.equal(taskComputeSku('e2b', {}, false, { vcpu: 0.5, ramGib: 4 }), null)
})
