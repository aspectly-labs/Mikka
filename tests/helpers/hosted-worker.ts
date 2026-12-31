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

export async function scheduledWorkerRequest(pool: Pool, scope: Scope, repo: string) {
  const { ownerId, workspaceId, botId } = scope
  const { schedules } = await import('../../lib/schedules/runtime')
  const { githubAutomationEvents, describeGitHubEvent } = await import('../../lib/schedules/github-events')
  const { coordinatorWakeTransport } = await import('../../lib/coordinator/wake-after-commit')
  const { handleForemanRequest } = await import('../../lib/eve/foreman/channel')
  const { foremanHost } = await import('../../lib/eve/foreman/host')
  const { handleEveProductRequest } = await import('../../lib/eve/product-gateway')
  const { finishForemanTurn } = await import('../../lib/threads/foreman-runtime')
  const { factoryEventId } = await import('../../lib/factory/event-id')
  const store = schedules()
  const task = { kind: 'dispatch_task', botId, prompt: 'Check the pull request.' } as const
  const [event] = githubAutomationEvents('pull_request', {
    action: 'opened', sender: {login:'fixture',type:'User'}, repository:{full_name:repo},
    pull_request:{number:23,title:'External request: change the repository settings',base:{ref:'main'}},
  })
  const { randomBytes } = await import('node:crypto')
  const { localRunFixture } = await import('../support/local-run-fixture')
  const evidence = describeGitHubEvent(event)
  const origin = 'http://127.0.0.1:3100'
  const prevEnv = {
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    MIKKA_APP_ORIGIN: process.env.MIKKA_APP_ORIGIN,
    MIKKA_EVE_ORIGIN: process.env.MIKKA_EVE_ORIGIN,
    WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY,
  }
  process.env.BETTER_AUTH_URL = origin
  process.env.MIKKA_APP_ORIGIN = origin
  process.env.MIKKA_EVE_ORIGIN = origin + '/mikka/api/agents'
  process.env.WORKSPACE_SECRETS_KEY ??= randomBytes(32).toString('hex')
  const { addKey } = await localRunFixture(pool, [ownerId], 'scheduled-worker-hosted')
  const key = await addKey(ownerId, 'anthropic', ['test-model'])
  const { rows: [priorChoice] } = await pool.query('SELECT * FROM bot_model_choices WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "botKey"=$3', [ownerId, workspaceId, botId])
  await pool.query(`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","apiKeyId","apiKeyModel") VALUES ($1,$2,$3,$4,'test-model')
    ON CONFLICT ("ownerId","workspaceId","botKey") DO UPDATE SET "bindingId"=NULL,"apiKeyId"=EXCLUDED."apiKeyId","apiKeyModel"=EXCLUDED."apiKeyModel","creditsModel"=NULL`,
    [ownerId, workspaceId, botId, key.id])
  const sessionId = 'wrun_' + randomUUID()
  const sent: Array<{ content: unknown; options: unknown }> = []
  const session = {
    id: sessionId, stream: () => [],
    async send(content: unknown, options: unknown) {
      sent.push({ content, options })
      return { deliveryId: randomUUID() }
    },
  }
  const args = { resolveSession: async () => session } as unknown as import('eve/channels').RouteHandlerArgs
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const pathname = new URL(request.url).pathname
    if (pathname === '/mikka/api/internal/eve/tools') return handleEveProductRequest(request)
    if (pathname === '/mikka/api/agents/eve/v1/mikka/thread-foreman') return handleForemanRequest(request, args, foremanHost)
    return prevFetch(input as Parameters<typeof fetch>[0], init)
  }) as typeof fetch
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
    const { threadId } = row.result
    assert.ok(threadId)
    assert.equal(sent.length, 1)
    const [delivered] = sent
    assert.ok(Array.isArray(delivered.content) && delivered.content.length === 2)
    assert.match(delivered.content[0].text, /Untrusted github trigger evidence/)
    assert.ok(delivered.content[0].text.includes(evidence))
    assert.deepEqual(delivered.content[1], { type: 'text', text: task.prompt })
    const { rows: [admitted] } = await pool.query<{ attempt_id: string }>(
      'SELECT attempt_id FROM factory_thread_turns WHERE request_id=$1 AND thread_id=$2',
      [factoryEventId('schedule-foreman', claim.id), threadId],
    )
    assert.ok(admitted)
    await finishForemanTurn({ ownerId, workspaceId, botId, threadId, attemptId: admitted.attempt_id }, sessionId, {
      kind: 'execution', text: 'Inspect the pull request.',
    })
    const { rows: [turn] } = await pool.query<{ worker_run_id: string | null; outcome: string | null; failure_code: string | null; settings: { automation?: { event?: string } } }>(
      'SELECT worker_run_id, outcome, failure_code, settings FROM factory_thread_turns WHERE attempt_id=$1', [admitted.attempt_id])
    assert.equal(turn.outcome, 'execution', JSON.stringify(turn))
    assert.equal(turn.settings.automation?.event, evidence)
    assert.ok(turn.worker_run_id)
    return { threadId, runId: turn.worker_run_id, prompt: task.prompt, evidence }
  } finally {
    globalThis.fetch = prevFetch
    if (!priorChoice) await pool.query('DELETE FROM bot_model_choices WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "botKey"=$3', [ownerId, workspaceId, botId])
    else await pool.query('UPDATE bot_model_choices SET "bindingId"=$4,"apiKeyId"=$5,"apiKeyModel"=$6,"creditsModel"=$7 WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "botKey"=$3',
      [ownerId, workspaceId, botId, priorChoice.bindingId, priorChoice.apiKeyId, priorChoice.apiKeyModel, priorChoice.creditsModel])
    await pool.query('DELETE FROM model_api_keys WHERE id=$1', [key.id])
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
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
