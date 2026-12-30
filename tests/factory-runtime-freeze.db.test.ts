import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { runInputTextLimit } from '@mikka/protocol/device'
import { normalizeRepository } from '@mikka/protocol/repository'
import { dbUrl, seedBot, seedBoundBot, seedUser, seedWorkspace } from './support/workspace-admin-db'

process.env.MIKKA_BYOS_ENABLED = '1'
process.env.MIKKA_BYOS_VALIDATED_MODEL_ROUTES = 'claude_cpa,codex_cpa'

const REPO = 'acme-corp/storefront'
const sentinel = 'PRIVATE_PROFILE_SENTINEL_ROLE_INSTRUCTION_9f27'
const codexHarness = [{ harness: 'codex', installed: true, subscriptionBroker: true, modelSlots: [{ slot: 'gpt-5', model: 'gpt-5', name: 'gpt-5' }] }]

function issueDocument(text: string) {
  return JSON.stringify({
    type: 'doc',
    attrs: { mikka: { number: Math.floor(Math.random() * 1_000_000_000) } },
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  })
}

test('factoryRuntimeForBot uses the shared post-stage freeze contract on real PostgreSQL', { skip: !dbUrl, timeout: 90_000 }, async t => {
  assert.ok(dbUrl)
  const { overrideDeploymentSwitch } = await import('../lib/deployment-switches')
  overrideDeploymentSwitch('factoryRouting', true)
  overrideDeploymentSwitch('factoryLifecycle', true)
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const [{ pool: appPool, db }, { workspacePool }, { factoryRuntimeForBot }, { factoryBinding }, { AgentProfileStore }] = await Promise.all([
    import('../lib/db'), import('../lib/workspace-db'), import('../lib/factory/runtime'), import('../lib/factory/dispatch'), import('../lib/factory/agent-profile'),
  ])
  const owners: string[] = []
  t.after(async () => {
    overrideDeploymentSwitch('factoryRouting', undefined)
    overrideDeploymentSwitch('factoryLifecycle', undefined)
    for (const owner of owners) {
      await pool.query('DELETE FROM factory_events WHERE "taskId" IN (SELECT id FROM factory_tasks WHERE "userId"=$1)', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM factory_attempts WHERE "taskId" IN (SELECT id FROM factory_tasks WHERE "userId"=$1)', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM factory_tasks WHERE "userId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM coordinator_events WHERE "userId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM run_publications WHERE "userId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM agent_runs WHERE "userId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM factory_agent_profile_versions WHERE "ownerId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM factory_agent_profiles WHERE "ownerId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM byos_bindings WHERE "ownerId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM byos_connections WHERE "ownerId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM device_repos WHERE "userId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM agents WHERE "userId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM devices WHERE "ownerId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM issues WHERE "userId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM bots WHERE "ownerId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM mikka_workspace_members WHERE "userId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM mikka_workspaces WHERE "userId"=$1', [owner]).catch(() => undefined)
      await pool.query('DELETE FROM "user" WHERE id=$1', [owner]).catch(() => undefined)
    }
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })

  async function fixture(text: string, createBot: (db: Pool, workspaceId: string, ownerId: string) => Promise<string> = seedBoundBot) {
    const userId = await seedUser(pool, 'factory-freeze')
    owners.push(userId)
    const workspace = await seedWorkspace(pool, userId, [{ userId, role: 'admin' }], 'Factory freeze fixture')
    const botId = await createBot(pool, workspace.id, userId)
    const connection = randomUUID()
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota)
      VALUES ($1,$2,$3,'codex','connected',1,$4,$5,'synthetic-subject',$6,$7)`, [
      connection, userId, workspace.id, `synthetic-${connection}`, 'a'.repeat(64), JSON.stringify({ revision: '1', models: ['gpt-5'] }),
      JSON.stringify({ vendor: 'codex', source: 'official', status: 'ok', plan: null, observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .1, resetsAt: null }] }),
    ])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
      VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5')`, [randomUUID(), userId, workspace.id, connection])
    const deviceId = randomUUID()
    const agentId = randomUUID()
    const deviceRepoId = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType",enabled,"lastSeenAt",harnesses,"sessionOpenedAt")
      VALUES ($1,$2,'factory-freeze-device','local','server',true,now(),$3,now())`, [deviceId, userId, JSON.stringify(codexHarness)])
    await pool.query('INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,\'codex\',\'Factory freeze Codex\')', [agentId, userId, deviceId])
    const repository = normalizeRepository(REPO)
    await pool.query('INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl","baseBranch") VALUES ($1,$2,$3,$4,$5,\'main\')', [deviceRepoId, deviceId, userId, repository.key, repository.remoteUrl])
    const issueId = randomUUID()
    await pool.query(`INSERT INTO issues (id,"userId","workspaceId","ownershipState",scope,title,content,status,priority)
      VALUES ($1,$2,$3,'bound','workspace','Factory freeze prompt boundary',$4,'todo','normal')`, [issueId, userId, workspace.id, issueDocument(text)])
    const scope = { ownerId: userId, workspaceId: workspace.id }
    const { createWorkspaceWorker } = await import('../lib/factory/worker-service')
    const profile = await createWorkspaceWorker(new AgentProfileStore(pool), scope, {
      name: 'Frozen sentinel role', description: 'fixture', instructions: sentinel,
      routing: { place: 'device', deviceId, agentId, harness: 'codex', model: 'gpt-5',
        source: { kind: 'subscription', connectionId: connection }, provider: null, effort: null },
    })
    const { recordPersonalSubmission } = await import('../lib/coordinator-submission')
    const { eventId: sourceEventId } = await recordPersonalSubmission(db, userId, 'Implement the long factory task.', {
      botId, submissionId: randomUUID(), profileId: profile.id,
    })
    return { userId, workspaceId: workspace.id, botId, deviceRepoId, issueId, sourceEventId, profileId: profile.id }
  }

  async function dispatch(text: string) {
    const f = await fixture(text)
    const runtime = factoryRuntimeForBot(f.botId)
    const routed = await runtime.store.route(f.userId, {
      issueId: f.issueId, eventId: randomUUID(), sourceEventId: f.sourceEventId,
      rationale: 'Exercise the production runtime dispatch freeze.', needsSpec: false,
    })
    const result = await runtime.dispatch(f.userId, {
      binding: factoryBinding(routed.task), deviceRepoId: f.deviceRepoId,
      note: 'Implement it now.',
    })
    const { rows: [run] } = await pool.query('SELECT id,prompt,"agentDefinition" FROM agent_runs WHERE id=$1', [result.runId])
    return { ...f, result, run }
  }

  const boundary = await fixture('x'.repeat(runInputTextLimit + 1))
  const boundaryRuntime = factoryRuntimeForBot(boundary.botId)
  const boundaryRouted = await boundaryRuntime.store.route(boundary.userId, {
    issueId: boundary.issueId, eventId: randomUUID(), sourceEventId: boundary.sourceEventId,
    rationale: 'Exercise the production refusal boundary.', needsSpec: false,
  })
  await assert.rejects(boundaryRuntime.dispatch(boundary.userId, {
    binding: factoryBinding(boundaryRouted.task), deviceRepoId: boundary.deviceRepoId,
    note: 'Implement it now.',
  }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'factoryCheckBindingMismatch')
    return true
  })
  const { rows: [rollback] } = await pool.query<{ runs: number; status: string; bound: number }>(
    `SELECT (SELECT count(*)::int FROM agent_runs WHERE "userId"=$1) AS runs,
       (SELECT status FROM factory_tasks WHERE id=$2) AS status,
       (SELECT count(*)::int FROM factory_attempts WHERE id=$3 AND "runId" IS NOT NULL) AS bound`,
    [boundary.userId, boundaryRouted.task.id, boundaryRouted.task.attemptId])
  assert.equal(rollback.runs, 0, 'a refused dispatch rolls back its queued run instead of freezing a silently truncated role')
  assert.equal(rollback.status, 'pending', 'a refused dispatch rolls back the attempt binding')
  assert.equal(rollback.bound, 0)

  await t.test('a legacy Bot without an Environment cannot admit a new Work Thread', async () => {
    const f = await fixture('A short implementation brief.', seedBot)
    const runtime = factoryRuntimeForBot(f.botId)
    const routed = await runtime.store.route(f.userId, {
      issueId: f.issueId, eventId: randomUUID(), sourceEventId: f.sourceEventId,
      rationale: 'An unbound Bot must not write a partial Thread.', needsSpec: false,
    })
    await assert.rejects(runtime.dispatch(f.userId, {
      binding: factoryBinding(routed.task), deviceRepoId: f.deviceRepoId,
    }), { code: 'standard_bot_requires_environment' })
    assert.equal((await pool.query('SELECT id FROM threads WHERE issue_id=$1', [f.issueId])).rowCount, 0)
    assert.equal((await pool.query('SELECT id FROM agent_runs WHERE "issueId"=$1', [f.issueId])).rowCount, 0)
  })

  const issueText = '🙂'.repeat(12_000) + 'A'.repeat(90_000) + '末尾🧪'
  const { run, result, profileId } = await dispatch(issueText)
  assert.ok(run, 'the real runtime dispatch queued a run')
  assert.equal(run.agentDefinition.agentProfile.profileId, profileId)
  assert.equal(run.agentDefinition.agentProfile.instructions, sentinel)
  assert.equal(run.prompt, 'Implement it now.')
  const { readFactoryInput } = await import('../lib/factory/worker-input')
  const turn = await readFactoryInput(pool, result.task.id, run.agentDefinition.inputDigest)
  assert.ok(turn)
  assert.equal(turn.prompt, 'Implement the long factory task.')
  assert.ok(turn.inputContext.some(block => block.kind === 'task' && block.text === issueText))
  assert.deepEqual(turn.inputContext.filter(block => block.text.includes(sentinel)), [{ kind: 'instructions', text: sentinel }])
  assert.deepEqual(turn.inputContext.filter(block => block.kind === 'brief'), [{ kind: 'brief', text: run.prompt }])
  assert.equal(run.agentDefinition.promptDigest, createHash('sha256').update(JSON.stringify(run.prompt)).digest('hex'))
})
