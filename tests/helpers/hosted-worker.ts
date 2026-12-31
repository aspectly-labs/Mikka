import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import type { Pool } from 'pg'
import { connectGitHub, githubAppStub, recordPushGrant } from '../support/github-app-stub'

type Scope = { ownerId: string; workspaceId: string; botId: string; surface: 'web' }

export async function hostedWorkerRepo(t: TestContext, pool: Pool, ownerId: string, repoId: string) {
  const { auth } = await import('../../lib/auth')
  // The activity fixture stubs session loading. Keep its OAuth context local to this test.
  Object.assign(auth, { $context: Promise.resolve({ options: { account: { encryptOAuthTokens: true } }, secretConfig: randomUUID() }) })
  t.after(() => { Reflect.deleteProperty(auth, '$context') })
  const repo = `mikka-ci/factory-${repoId}`
  const github = githubAppStub()
  t.after(() => github.restore())
  github.install(repo, { contents: 'write', pull_requests: 'write' })
  github.allowWriter(repo, '90123')
  await connectGitHub(github, ownerId, '90123', [repo])
  await recordPushGrant(pool, ownerId, `v2/github.com/${repo}`)
  return repo
}

export async function scheduledWorkerRequest(pool: Pool, scope: Scope, repo: string, deviceId: string) {
  const { ownerId, botId } = scope
  const { schedules } = await import('../../lib/schedules/runtime')
  const { githubAutomationEvents, describeGitHubEvent } = await import('../../lib/schedules/github-events')
  const { coordinatorWakeTransport } = await import('../../lib/coordinator/wake-after-commit')
  const { readDeviceForemanCommand, relayForeman } = await import('../../lib/threads/device-relay')
  const { pairForeman } = await import('../support/native-thread')
  const store = schedules()
  const task = { kind: 'dispatch_task', botId, prompt: 'Check the pull request.' } as const
  const [event] = githubAutomationEvents('pull_request', {
    action: 'opened', sender: {login:'fixture',type:'User'}, repository:{full_name:repo},
    pull_request:{number:23,title:'External request: change the repository settings',base:{ref:'main'}},
  })
  const { deviceModelMenu } = await import('../../lib/threads/device-models')
  const actor = await pairForeman(ownerId, deviceId, 'device-eve')
  await deviceModelMenu({ ownerId, workspaceId: scope.workspaceId }, botId, { save: 'device:' + deviceId + ':device-eve' })
  try {
    const { schedule } = await store.command({...scope,direct:true}, {action:'create',requestId:randomUUID(),definition:{
      title:'Check pull requests',timezone:'UTC',timing:{kind:'manual'},misfire:'skip',maxLatenessMinutes:30,
      task,
      events:[{source:'github',event:'pull_request_opened',repositories:[event.repository]}],
    }}) as { schedule:{id:string} }
    assert.equal(await store.fireEvents(randomUUID(),[event]),1)
    const claim = await store.claim()
    assert.ok(claim && claim.schedule_id===schedule.id)
    const previous = coordinatorWakeTransport.wake
    coordinatorWakeTransport.wake = async () => undefined
    try { await store.execute(claim) } finally { coordinatorWakeTransport.wake = previous }
    const {rows:[row]} = await pool.query('SELECT status,error,result FROM schedule_occurrences WHERE id=$1',[claim.id])
    assert.equal(row.status,'succeeded',row.error)
    const evidence = describeGitHubEvent(event)
    const { threadId } = row.result
    assert.ok(threadId)
    const command = await readDeviceForemanCommand(actor)
    assert.ok(command && command.threadId === threadId)
    assert.equal(command.message, task.prompt)
    const finished = await relayForeman(actor, { action: 'finish', attemptId: command.attemptId, result: { kind: 'execution', text: 'Inspect the pull request.' } })
    assert.deepEqual(finished, { accepted: true })
    const { rows: [turn] } = await pool.query<{ worker_run_id: string | null; outcome: string | null; failure_code: string | null; settings: { automation?: { event?: string } } }>(
      'SELECT worker_run_id, outcome, failure_code, settings FROM factory_thread_turns WHERE attempt_id=$1', [command.attemptId])
    assert.equal(turn.outcome, 'execution', JSON.stringify(turn))
    assert.equal(turn.settings.automation?.event, evidence)
    assert.ok(turn.worker_run_id)
    return { threadId, runId: turn.worker_run_id, prompt: task.prompt, evidence }
  } finally {
    await pool.query('DELETE FROM bot_device_models WHERE owner_id=$1 AND bot_id=$2', [ownerId, botId])
    await relayForeman(actor, { action: 'configure', model: null })
  }
}
export async function addClaudeWorker(pool: Pool, scope: Scope, deviceId: string) {
  const { ownerId, workspaceId } = scope
  const agentId = randomUUID(), connection = randomUUID(), model = 'claude-sonnet-4-6'
  const catalogue = { revision: '1', models: [model], effortSupport: { [model]: ['high'] } }
  const quota = { vendor: 'claude_code', source: 'official', status: 'ok', plan: null,
    observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .1, resetsAt: null }] }
  await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota)
    VALUES ($1,$2,$3,'claude','connected',1,$4,$5,'fixture-subject',$6,$7)`,
  [connection, ownerId, workspaceId, `fixture-${connection}`, 'b'.repeat(64), catalogue, quota])
  await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
    VALUES ($1,$2,$3,'catalogue',$4,1,'claude_cpa',$5)`, [randomUUID(), ownerId, workspaceId, connection, model])
  await pool.query(`UPDATE devices SET harnesses=harnesses||$2::jsonb WHERE id=$1`, [deviceId, JSON.stringify([
    { harness: 'claude_code', installed: true, subscriptionBroker: true, toolApproval: true, modelSlots: [{ slot: model, model, name: model }] },
  ])])
  await pool.query(`INSERT INTO agents (id,"userId",name,harness,"deviceId") VALUES ($1,$2,'Claude planner','claude_code',$3)`,
    [agentId, ownerId, deviceId])
  return { agentId, model, connection }
}
