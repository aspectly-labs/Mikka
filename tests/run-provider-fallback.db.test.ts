import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { Pool } from 'pg'
import {
  MIN_DAEMON_VERSION, MODEL_CREDENTIAL_HEADER, PROJECT_ENVIRONMENT_HEADER, RECOVERY_WORKTREE_HEADER,
  REPO_ORIGIN_HEADER, RUN_INPUT_CONTEXT_HEADER, THREAD_WORKTREES_HEADER, STANDALONE_THREAD_HEADER, runAssignmentSchema,
} from '@mikka/protocol/device'
import { emptyRunReport } from '@mikka/protocol/run'
import { dbUrl } from './support/workspace-admin-db'
import { cleanLocalRunFixture, localRunFixture } from './support/local-run-fixture'
import { isolateCoordinatorWakes } from './support/coordinator-wake'

test('a device Worker reports provider failures to the same Factory thread', { skip: !dbUrl }, async t => {
  t.mock.property(process, 'env', { ...process.env, MIKKA_EDITION: 'community', MIKKA_BYOS_ENABLED: '1',
    MIKKA_LITELLM_URL: 'https://models.example.test/v1', MIKKA_LITELLM_MASTER_KEY: 'synthetic-local-provider',
    WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'), BETTER_AUTH_SECRET: randomBytes(32).toString('hex') })
  const next = await import('../lib/server-runtime/server')
  mock.module('../lib/server-runtime/server', { namedExports: { ...next, after: () => {} } })
  const coordinator = await isolateCoordinatorWakes(t)
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const users: string[] = []
  t.after(async () => {
    try {
      await coordinator.flush()
      await pool.query('DELETE FROM run_messages WHERE "userId"=ANY($1)', [users])
      await pool.query('DELETE FROM model_order_entries WHERE "ownerId"=ANY($1)', [users])
      await pool.query('DELETE FROM model_order_settings WHERE "ownerId"=ANY($1)', [users])
      await cleanLocalRunFixture(pool, users)
    } finally { await Promise.all([pool.end(), appPool.end(), workspacePool.end()]) }
  })
  const { pairForeman, finishNativeDelegation, resumeNativeWorker } = await import('./support/native-thread')
  const { startFactoryThread } = await import('../lib/threads/foreman-intake')
  const { AgentProfileStore } = await import('../lib/factory/agent-profile-store')
  const { createWorkspaceWorker, updateWorkspaceWorker, getWorkspaceWorker } = await import('../lib/factory/worker-service')
  const { persistRunCompletion } = await import('../lib/run-publications')
  const { changeOrder } = await import('../lib/model-order')
  const { POST } = await import('../app/v1/devices/[deviceId]/runs/[runId]/claim/route')
  const { PATCH } = await import('../app/v1/runs/[runId]/route')
  const { person, addKey } = await localRunFixture(pool, users, 'provider-failure')
  const profiles = new AgentProfileStore(pool)
  const safePoint = () => ({ session: 'exited' as const, checkpoint: 'unavailable' as const, observedAt: new Date().toISOString() })

  async function setup(harness: 'codex' | 'claude_code') {
    const { id: ownerId, workspaceId, botId, deviceId, agents, token } = await person('local-provider')
    const owner = { ownerId, workspaceId }
    const model = harness === 'codex' ? 'gpt-5' : 'claude-sonnet-4-6'
    const alternative = model + '-second'
    const key = await addKey(ownerId, harness === 'codex' ? 'openai' : 'anthropic', [model, alternative])
    const source = { kind: 'api_key' as const, keyId: key.id }
    await changeOrder(pool, owner, { kind: 'add', entries: [model, alternative].map(model => ({ model, source, harness })) })
    const routing = { place: 'device' as const, deviceId, agentId: agents[harness], harness, model, source }
    const worker = await updateWorkspaceWorker(profiles, owner, 'implementer', { version: 1, routing })
    await pairForeman(ownerId, deviceId)
    const start = async (message: string, brief?: string) => {
      const { threadId } = await startFactoryThread(owner, {
        expectedOwnerId: ownerId, expectedWorkspaceId: workspaceId, requestId: randomUUID(), botId, message,
        foremanModel: { id: 'device:' + deviceId + ':test-foreman' },
      })
      const { runId } = await finishNativeDelegation(ownerId, threadId, deviceId, message, brief)
      return { threadId, runId }
    }
    const headers = { 'x-mikka-device-session': '1', 'x-mikka-client-version': MIN_DAEMON_VERSION,
      authorization: 'Bearer ' + token, [MODEL_CREDENTIAL_HEADER]: '1', [PROJECT_ENVIRONMENT_HEADER]: '1',
      [RECOVERY_WORKTREE_HEADER]: '1', [REPO_ORIGIN_HEADER]: '1', [RUN_INPUT_CONTEXT_HEADER]: '1', [STANDALONE_THREAD_HEADER]: '1', [THREAD_WORKTREES_HEADER]: '1' }
    const claim = async (runId: string) => {
      const response = await POST(new Request(`https://mikka.test/v1/devices/${deviceId}/runs/${runId}/claim`, {
        method: 'POST', headers,
      }), { params: Promise.resolve({ deviceId, runId }) })
      const body = await response.text()
      assert.equal(response.status, 200, body)
      return runAssignmentSchema.parse(JSON.parse(body))
    }
    const running = async (runId: string, sessionId: string) => {
      const response = await PATCH(new Request(`https://mikka.test/v1/runs/${runId}`, {
        method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'running', sessionId }),
      }), { params: Promise.resolve({ runId }) })
      assert.equal(response.status, 204)
    }
    const runs = async () => (await pool.query(`SELECT id,status,"stopReason",report,"agentId","deviceId","retryOf","leaseExpiresAt",
      "agentDefinition" AS worker FROM agent_runs WHERE "userId"=$1 ORDER BY "createdAt",id`, [ownerId])).rows
    return { owner, ownerId, workspaceId, botId, deviceId, routing, worker, alternative, start, claim, running, runs }
  }

  for (const harness of ['codex', 'claude_code'] as const) await t.test(`${harness} receives the assigned role once on a new direct thread`, async () => {
    const { updateOwnedBot } = await import('../lib/bot-update')
    const f = await setup(harness)
    const instructions = 'Use the local release checklist.\nKeep the final section intact.'
    const worker = await createWorkspaceWorker(profiles, f.owner, { name: 'Release writer', instructions, routing: f.routing })
    await updateOwnedBot(f.owner, { botId: f.botId, defaultProfileId: worker.id })
    const message = 'Prepare release notes.'
    const brief = harness === 'codex' ? undefined : 'Include only public changes.'
    const { runId } = await f.start(message, brief)
    await updateOwnedBot(f.owner, { botId: f.botId, defaultProfileId: null })
    const initial = await f.claim(runId)
    const role = { kind: 'instructions', text: instructions }
    assert.equal(initial.prompt, message)
    assert.deepEqual(initial.inputContext, brief ? [role, { kind: 'brief', text: brief }] : [role])
    const sessionId = randomUUID()
    await f.running(runId, sessionId)
    await persistRunCompletion(f.ownerId, runId, {
      stopReason: 'submitted', report: { ...emptyRunReport('Notes ready'), safePoint: safePoint() },
    }, f.deviceId)
    const next = 'Add the upgrade steps.\nDo not change the title.'
    const resumed = await f.claim((await resumeNativeWorker(f.ownerId, runId, next)).runId)
    assert.equal(resumed.resumeSessionId, sessionId)
    assert.equal(resumed.followUp, next)
    assert.equal(resumed.followUpContext, undefined)
    assert.equal(resumed.prompt, next)
    assert.deepEqual(resumed.inputContext, [role], 'a fresh session uses the original role without the previous brief')
  })

  for (const harness of ['codex', 'claude_code'] as const) await t.test(`${harness} retains its checkout and stops at the first provider failure`, async () => {
    const f = await setup(harness)
    const { ownerId, deviceId, routing } = f
    const { runId, threadId } = await f.start('Inspect the workspace')
    const initial = await f.claim(runId)
    assert.equal(initial.threadId, threadId)
    assert.equal(initial.issueId, null)
    assert.equal(initial.pushBranch, undefined)
    assert.equal(initial.remoteUrl, undefined)
    assert.equal(initial.harness, harness)
    const sessionId = randomUUID()
    await f.running(runId, sessionId)
    const done = await persistRunCompletion(ownerId, runId, {
      stopReason: 'submitted', report: { ...emptyRunReport('Inspected'), safePoint: safePoint() },
    }, deviceId)
    assert.equal(done?.publicationPending, false)
    const message = 'Continue\n\n## More work in this thread\n\nQuoted text\n\n---\n\nKeep this too'
    const second = await resumeNativeWorker(ownerId, runId, message)
    const resumed = await f.claim(second.runId)
    assert.equal(resumed.threadId, threadId)
    assert.equal(resumed.repoId, initial.repoId)
    assert.equal(resumed.harness, harness)
    assert.equal(resumed.continuesRunId, runId)
    assert.equal(resumed.resumeSessionId, sessionId)
    assert.equal(resumed.followUp, message)
    await f.running(second.runId, sessionId)

    const failure = harness === 'codex'
      ? { kind: 'unavailable', retryable: true, status: 503, code: 'server_error' } as const
      : { kind: 'model', retryable: false, status: 404, code: 'model_not_found' } as const
    const report = { ...emptyRunReport('The provider declined the request.'), providerFailure: failure, safePoint: safePoint() }
    const complete = () => persistRunCompletion(ownerId, second.runId, { stopReason: 'provider_failure', report }, deviceId)
    await complete()
    await complete()
    const rows = await f.runs()
    assert.deepEqual(rows.map(row => row.id), [runId, second.runId])
    const [first, failed] = rows
    assert.equal(first.status, 'succeeded')
    assert.equal(first.leaseExpiresAt, null)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.stopReason, 'provider_failure')
    assert.deepEqual(failed.report.providerFailure, failure)
    assert.equal(failed.retryOf, null)
    assert.equal(failed.deviceId, deviceId)
    assert.equal(failed.agentId, routing.agentId)
    assert.equal(failed.worker.model, routing.model)
    assert.deepEqual(failed.worker.modelDispatch.entry.source, routing.source)
    assert.deepEqual((await getWorkspaceWorker(profiles, f.owner, 'implementer')).routing, f.worker.routing)
    const { rows: attempts } = await pool.query(`SELECT a."runId", a.status FROM factory_tasks t JOIN factory_attempts a
      ON a."taskId"=t.id WHERE t."threadId"=$1 AND t."userId"=$2 AND a.stage='execute' ORDER BY a.position`, [threadId, ownerId])
    assert.deepEqual(attempts.map(a => a.runId), [runId, second.runId])
    assert.equal(attempts[0].status, 'passed')
    assert.ok(['blocked', 'failed'].includes(attempts[1].status))
    assert.equal((await pool.query('SELECT 1 FROM run_publications WHERE "userId"=$1', [ownerId])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM issues WHERE "workspaceId"=$1', [f.workspaceId])).rowCount, 0)

    // An owner changes the saved Worker for a new task. A late delivery of the
    // previous report cannot move the failed run or create another attempt.
    await updateWorkspaceWorker(profiles, f.owner, 'implementer', {
      version: f.worker.version, routing: { ...routing, model: f.alternative },
    })
    const next = await f.start('Create a short summary')
    await complete()
    const after = await f.runs()
    assert.deepEqual(after.map(run => [run.id, run.worker.model]), [
      [runId, routing.model], [second.runId, routing.model], [next.runId, f.alternative],
    ])
  })

  for (const stop of [false, true]) await t.test(stop ? 'a cancellation wins a late provider failure' : 'a tool error cannot report a provider failure', async () => {
    const f = await setup('codex')
    const { runId } = await f.start('Check the failing test')
    await f.claim(runId)
    await f.running(runId, randomUUID())
    if (stop) await (await import('../lib/agent-runs')).requestRunStop(f.ownerId, runId, 'exact')
    await persistRunCompletion(f.ownerId, runId, {
      stopReason: stop ? 'provider_failure' : 'error',
      report: { ...emptyRunReport('HTTP 502 in the application test'), safePoint: safePoint(),
        providerFailure: { kind: 'balance', retryable: false, status: 402, code: 'payment_required' } },
    }, f.deviceId)
    const rows = await f.runs()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].stopReason, stop ? 'cancelled' : 'error')
    assert.equal(rows[0].report.providerFailure, undefined)
  })
})
