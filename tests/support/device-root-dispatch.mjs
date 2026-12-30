import assert from 'node:assert/strict'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, factoryAttempts } from '../../lib/db/schema.ts'
import { randomUUID } from 'node:crypto'
import { normalizeRepository } from '@mikka/protocol/repository'
import { orderCandidates } from '../../lib/model-order.ts'
import { connectFixtureRepository } from './github-app-stub.ts'
import { seedLocalRunKey } from './local-run-fixture.ts'

async function configureWorkers(owner, routing) {
  const query = '?workspaceId=' + encodeURIComponent(owner.workspace)
  const listing = await owner.request('factory/workers' + query)
  assert.equal(listing.status, 200, 'read the workspace blueprint')
  const { workers } = await listing.json()
  for (const role of ['planner', 'implementer', 'reviewer']) {
    const worker = workers.find(item => item.id === role && item.kind === 'builtin')
    assert.ok(worker?.version, role)
    const response = await owner.request('factory/workers/' + role + query, 'PATCH', { version: worker.version, routing })
    assert.equal(response.status, 200, 'configure ' + role)
    const { worker: saved } = await response.json()
    assert.equal(saved.routing.agentId, routing.agentId)
    assert.equal(saved.routing.deviceId, routing.deviceId)
    assert.equal(saved.routing.model, routing.model)
    assert.equal(saved.routing.source.keyId, routing.source.keyId)
  }
}

// The real daemon link authenticates each device request. Only the model's
// decision is scripted. The application owns thread, task and run creation.
export async function dispatchDeviceRoot(t, { owner, rpc, pool, deviceId, link, remote }) {
  const { rows: registrations } = await pool.query(`SELECT id FROM agents
    WHERE "userId"=$1 AND "deviceId"=$2 AND harness='codex'`, [owner.id, deviceId])
  assert.equal(registrations.length, 1)
  const agentId = registrations[0].id
  await connectFixtureRepository(t, pool, owner.id, remote)
  const repositoryKey = normalizeRepository(remote).key
  const model = 'gpt-5'
  const key = await seedLocalRunKey(pool, owner.id, 'openai', [model])
  const source = { kind: 'api_key', keyId: key.id }
  const entry = { harness: 'codex', model, source }
  await rpc('model-order.changeModelOrder', [{ kind: 'add', at: 0, entries: [entry] }, owner.workspace])
  const candidates = await orderCandidates(pool, { ownerId: owner.id, workspaceId: owner.workspace })
  const selected = candidates.find(item => item.harness === entry.harness && item.model === model
    && item.source.kind === source.kind && item.source.keyId === key.id)
  assert.ok(selected, 'the configured Codex model is available')
  await configureWorkers(owner, { ...entry, place: 'device', deviceId, agentId, effort: selected.capabilities?.efforts?.length ? 'low' : null })

  const bots = await rpc('bots.listBotsForWorkspace', [owner.workspace])
  const bot = bots.find(item => item.coordinator)
  assert.ok(bot?.environmentId)
  const foreman = request => link.foreman(deviceId, request, AbortSignal.timeout(10_000))
  const localModel = 'fixture-foreman'
  assert.equal((await foreman({ action: 'configure', model: localModel })).configured, true)
  const message = 'Inspect the checked-out repository and WAIT for me to stop.'
  const { threadId, duplicate } = await rpc('agents.startThread', [{
    expectedOwnerId: owner.id, expectedWorkspaceId: owner.workspace, requestId: randomUUID(),
    botId: bot.id, environmentId: bot.environmentId, repositoryKey, delivery: 'report',
    foremanModel: { id: 'device:' + deviceId + ':' + localModel }, message,
  }])
  assert.ok(threadId && !duplicate)
  const { foreman: job } = await link.fetchCommands(deviceId, { signal: AbortSignal.timeout(10_000) })
  assert.equal(job?.ownerId, owner.id)
  assert.equal(job.workspaceId, owner.workspace)
  assert.equal(job.botId, bot.id)
  assert.equal(job.model, localModel)
  assert.equal(job.threadId, threadId)
  assert.equal(job.message, message)
  const finished = await foreman({ action: 'finish', attemptId: job.attemptId,
    result: { kind: 'execution', text: message } })
  assert.equal(finished.accepted, true)
  const { rows: [turn] } = await pool.query(`SELECT outcome,failure_code,worker_run_id FROM factory_thread_turns
    WHERE attempt_id=$1 AND owner_id=$2 AND workspace_id=$3 AND execution_device_id=$4 AND thread_id=$5`,
    [job.attemptId, owner.id, owner.workspace, deviceId, threadId])
  assert.equal(turn?.outcome, 'execution', turn?.failure_code ?? 'Foreman execution')
  const [run] = await drizzle(pool).select({ id: agentRuns.id, issueId: agentRuns.issueId, definition: agentRuns.agentDefinition, stage: factoryAttempts.stage })
    .from(agentRuns).innerJoin(factoryAttempts, eq(factoryAttempts.runId, agentRuns.id))
    .where(and(eq(agentRuns.id, turn.worker_run_id), eq(agentRuns.userId, owner.id), eq(agentRuns.workspaceId, owner.workspace),
      eq(agentRuns.threadId, threadId), eq(agentRuns.deviceId, deviceId)))
  assert.equal(run.stage, 'execute')
  assert.equal(run.definition.harness, entry.harness)
  assert.equal(run.definition.model, model)
  assert.ok(run.issueId)
  return { threadId, runId: run.id, taskId: run.issueId, agentId }
}
