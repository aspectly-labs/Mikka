import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'
import { streamText } from 'ai'
import { Pool } from 'pg'
import { observePoolCommits } from '../db/commit-effects'
import { ownLiveRuntime } from '../../tests/support/live-runtime'
import { dbUrl, seedBot, seedTeam, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'
import { SubscriptionRepository } from '../subscription-repository'
import { authorizeSubscriptionUse, authorizeSubscriptionWorkspace } from '../subscription-runtime'
import { SubscriptionService } from '../subscription-service'
import { freezeWorkerDefinition } from '../agent-kit/worker'
import { subscriptionNativeHTTP } from '../subscription-native-http'
import { freezeHostedModelSelection, resolveFrozenHostedModel } from '../subscription-model-snapshot'
import { modelAdmissionRevision, subscriptionModelRoute } from './contract'

// Real policy/membership/ledger PG, actual SDK parser and loopback HTTP. The
// private worker boundary is a fixture; this does not claim live SaaS or Go execution.
test('managed subscription routes authorize the existing service and native HTTP boundaries', { skip: !dbUrl }, async t => {
  await ownLiveRuntime(t)
  const pool = new Pool({ connectionString: dbUrl, max: 6 })
  observePoolCommits(pool)
  const { ModelAdmissionStore } = await import('./store')
  const store = new ModelAdmissionStore(pool)
  const ownerId = await seedUser(pool, 'subscription-admission')
  const owner = { ownerId }
  const one = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }])
  const two = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }])
  const revisions = new Map<string, string>()
  const rule = (route: string, model = 'fixture-model', dataRegions = ['unknown']) => ({
    ...subscriptionModelRoute(route), model, servingProviders: [route.startsWith('codex') ? 'openai' : 'anthropic'], principalIds: [ownerId], dataRegions,
  })
  const set = async (workspaceId: string, routes: unknown[], revoked = false) => {
    const result = await store.set({ ...owner, workspaceId }, revisions.get(workspaceId) ?? modelAdmissionRevision(null), { schemaVersion: 1, routes, revoked })
    revisions.set(workspaceId, result.revision)
  }
  await set(one.id, [rule('codex_cpa'), rule('claude_cpa')])
  await set(two.id, [])
  let repositoryReads = 0
  const query = ((text: string, values?: unknown[]) => { repositoryReads++; return pool.query(text, values) }) as Pool['query']
  const repository = new SubscriptionRepository({ query })
  const connections: string[] = []
  const bind = async (workspaceId: string, consumerId: string, route: 'codex_cpa' | 'claude_cpa' | 'codex_cli') => {
    const provider = route.startsWith('codex') ? 'codex' : 'claude'
    const connectionId = randomUUID()
    connections.push(connectionId)
    const quota = { vendor: provider === 'codex' ? 'codex' : 'claude_code', status: 'ok', source: 'official', plan: 'fixture', observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: 0.2, resetsAt: null }] }
    await pool.query(`INSERT INTO byos_connections(id,"ownerId","workspaceId",provider,state,"secretName","secretDigest","providerSubject",quota)
      VALUES($1,$2,$3,$4,'connected',$5,$6,'fixture-subject',$7)`, [connectionId, ownerId, workspaceId, provider, `fixture-never-read-${connectionId}`, 'f'.repeat(64), quota])
    return repository.bind(ownerId, workspaceId, consumerId, connectionId, 1, route, 'fixture-model')
  }
  let providerCalls = 0, workerCalls = 0
  let nativeHTTP: ReturnType<typeof subscriptionNativeHTTP>
  const server = createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks)
      if (incoming.url === '/provider') {
        providerCalls++
        const body = JSON.parse(raw.toString())
        assert.equal(body.model, 'fixture-model')
        assert.equal(body.stream, true)
        outgoing.writeHead(200, { 'content-type': 'text/event-stream' })
        outgoing.end(`data: ${JSON.stringify({ id: 'fixture-receipt', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { content: 'permitted' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: 'fixture-receipt', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      const [, , deviceId, runId] = incoming.url!.split('/')
      const request = new Request(`http://127.0.0.1${incoming.url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw })
      const response = await nativeHTTP(request, { params: Promise.resolve({ deviceId, runId }) })
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      if (response.body) Readable.fromWeb(response.body as never).pipe(outgoing)
      else outgoing.end()
    } catch { outgoing.writeHead(500).end('fixture_failed') }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const worker = {
    forUse() { return this },
    async call() { workerCalls++; return { accountId: 'fixture-account', expiresAt: new Date(Date.now() + 60_000).toISOString() } },
    stream(_revision: number, _model: string, payload: unknown, signal?: AbortSignal) {
      workerCalls++
      let reader: ReadableStreamDefaultReader<Uint8Array>
      return new ReadableStream<Uint8Array>({
        async start() { const response = await fetch(`${origin}/provider`, { method: 'POST', body: JSON.stringify(payload), signal }); reader = response.body!.getReader() },
        async pull(controller) { const part = await reader.read(); if (part.done) controller.close(); else controller.enqueue(part.value) },
        async cancel(reason) { await reader?.cancel(reason) },
      })
    },
    async nativeRequest(_revision: number, payload: { body: unknown }, signal?: AbortSignal) {
      workerCalls++
      const response = await fetch(`${origin}/provider`, { method: 'POST', body: JSON.stringify(payload.body), signal })
      return { contentType: 'text/event-stream', body: response.body! }
    },
  }
  const service: SubscriptionService = new SubscriptionService(
    repository, () => worker as never, { ready: () => true, nativeIsolation: 'verified_runtime' }, undefined,
    authorizeSubscriptionUse,
    undefined, undefined, async (use, model, payload, signal) => {
      const admitted = await service.openLiteLLMChat(use, model, JSON.parse(payload), signal)
      return new Response(admitted.start(), { headers: { 'content-type': 'text/event-stream' } })
    },
  )
  nativeHTTP = subscriptionNativeHTTP({ authorize: async () => ownerId, service: () => service })
  t.after(async () => {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
    await pool.query('DELETE FROM byos_native_runs WHERE "bindingId" IN (SELECT id FROM byos_bindings WHERE "connectionId"=ANY($1::uuid[]))', [connections])
    await pool.query('DELETE FROM byos_bindings WHERE "connectionId"=ANY($1::uuid[])', [connections])
    await pool.query('DELETE FROM byos_connections WHERE id=ANY($1::uuid[])', [connections])
    await pool.end(); await (await import('../db')).pool.end(); await (await import('../workspace-db')).workspacePool.end()
  })
  await t.test('same principal: allowed frozen BYOS models stream through the actual SDK; a second workspace refuses', async () => {
    for (const route of ['codex_cpa', 'claude_cpa'] as const) {
      const botId = await seedBot(pool, one.id, ownerId)
      const scope = { ownerId, botId, workspaceId: one.id }
      const bindingId = await bind(one.id, botId, route)
      const deps = { service: () => service, workspace: authorizeSubscriptionWorkspace }
      const frozen = await freezeHostedModelSelection(scope, { harness: 'ai_sdk', model: null }, { type: 'subscription', bindingId }, deps)
      repositoryReads = 0
      const model = await resolveFrozenHostedModel(scope, frozen, deps)
      const output = streamText({ model, prompt: 'isolated fixture', maxRetries: 0 })
      assert.equal(await output.text, 'permitted')
      assert.ok(repositoryReads <= 6, `fresh quota took ${repositoryReads} repository reads from resolution through worker start`)
      const deniedBinding = await bind(two.id, botId, route)
      const before = workerCalls
      await pool.query('INSERT INTO workspace_personal_policies ("workspaceId",subscriptions) VALUES ($1,false)', [one.id])
      repositoryReads = 0
      await assert.rejects(async () => model.doStream({ prompt: [] }), { code: 'binding_required' })
      assert.equal(repositoryReads, 1)
      await pool.query('DELETE FROM workspace_personal_policies WHERE "workspaceId"=$1', [one.id])
      await set(one.id, [rule('codex_cpa'), rule('claude_cpa')], true)
      await assert.rejects(async () => model.doGenerate({ prompt: [] }), { code: 'modelPolicyRevoked' })
      await set(one.id, [rule('codex_cpa'), rule('claude_cpa')])
      await pool.query('UPDATE bots SET "ownerId"=NULL WHERE id=$1', [botId])
      await assert.rejects(async () => model.doGenerate({ prompt: [] }), { code: 'account_unavailable' })
      await assert.rejects(service.model({ ownerId, workspaceId: two.id, consumerId: botId, bindingId: deniedBinding, execution: 'model' }), /modelRouteDenied/)
      assert.equal(workerCalls, before)
    }
    assert.equal(providerCalls, 2)
  })
  await t.test('cached SDK calls recheck policy and cancellation without constructing a default paid fallback', async () => {
    const consumerId = randomUUID(), bindingId = await bind(one.id, consumerId, 'codex_cpa')
    const use = { ownerId, workspaceId: one.id, consumerId, bindingId, execution: 'model' as const }
    const model = await service.model(use)
    const before = providerCalls
    await set(one.id, [rule('codex_cpa'), rule('claude_cpa')], true)
    const result = streamText({ model, prompt: 'revoked fixture', maxRetries: 0, onError: () => {} })
    await assert.rejects(Promise.resolve(result.text))
    assert.equal(providerCalls, before)
    await set(one.id, [rule('codex_cpa', 'fixture-model', ['eu'])])
    await assert.rejects(service.model(use), /modelRegionUnverified/)
    await set(one.id, [rule('codex_cpa'), rule('claude_cpa')])
    const controller = new AbortController(); controller.abort()
    await assert.rejects(service.model(use, controller.signal), { name: 'AbortError' })
    assert.equal(providerCalls, before)
  })
  await t.test('context probes enforce policy without admitted audits; requests and denials remain audited', async () => {
    const workspace = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }])
    await set(workspace.id, [rule('codex_cli')])
    const consumerId = randomUUID(), bindingId = await bind(workspace.id, consumerId, 'codex_cli')
    const use = { ownerId, workspaceId: workspace.id, consumerId, bindingId, execution: 'native' as const }
    const count = async (action: string) => Number((await pool.query(
      'SELECT count(*) AS count FROM workspace_audit_events WHERE "workspaceId"=$1 AND action=$2', [workspace.id, action])).rows[0].count)
    const before = await count('model.admitted')
    await service.nativeContext(use)
    await service.nativeContext(use)
    assert.equal(await count('model.admitted'), before, 'successful probes must not masquerade as model generations')
    const calls = providerCalls
    const response = await service.nativeRequest(use, { path: '/responses', headers: {}, body: { model: 'fixture-model', stream: true } })
    await new Response(response.body).text()
    assert.equal(providerCalls, calls + 1)
    assert.equal(await count('model.admitted'), before + 2, 'both actual-request admissions retain their audit semantics')
    await set(workspace.id, [rule('codex_cli')], true)
    const denied = await count('model.denied'), workerBefore = workerCalls
    await assert.rejects(service.nativeContext(use), /modelPolicyRevoked/)
    assert.equal(await count('model.denied'), denied + 1, 'suppressing allowed audits never suppresses a denial')
    assert.equal(workerCalls, workerBefore, 'revoked probes cannot reach the worker')
  })
  await t.test('the native gateway is scoped to the frozen task tenant and rejects foreign Bot attribution', async () => {
    const botId = await seedBot(pool, two.id, ownerId)
    const foreignBot = await seedBot(pool, one.id, ownerId)
    const team = await seedTeam(pool, two.id, ownerId)
    const issueId = randomUUID()
    await pool.query(`INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority,scope) VALUES($1,$2,$3,'Managed native fixture','{"type":"doc"}','doing','normal','workspace')`, [issueId, ownerId, two.id])
    await pool.query('INSERT INTO mikka_team_issues("issueId","teamId","workspaceId","userId") VALUES($1,$2,$3,$4)', [issueId, team.id, two.id, ownerId])
    const deviceId = randomUUID(), agentId = randomUUID(), runId = randomUUID()
    await pool.query(`INSERT INTO devices(id,"ownerId",name,harnesses) VALUES($1,$2,'managed native fixture',$3)`, [deviceId, ownerId, JSON.stringify([{ harness: 'codex', installed: true, subscriptionBroker: true }])])
    await pool.query(`INSERT INTO agents(id,"userId",harness,name,"deviceId") VALUES($1,$2,'codex',$3,$4)`, [agentId, ownerId, `managed-${agentId}`, deviceId])
    const bindingId = await bind(two.id, agentId, 'codex_cli')
    await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","botId","issueId","deviceId",status,"leaseExpiresAt") VALUES($1,$2,$3,$4,$5,$6,'running',now()+interval '2 minutes')`, [runId, ownerId, agentId, botId, issueId, deviceId])
    await assert.rejects(pool.query('UPDATE agent_runs SET "botId"=$2 WHERE id=$1', [runId, foreignBot]), /taskWorkspaceMismatch/)
    await pool.query('INSERT INTO byos_native_runs("runId","bindingId") VALUES($1,$2)', [runId, bindingId])
    const payload = { path: '/responses', headers: {}, body: { model: 'fixture-model', stream: true } }
    const post = (body: unknown) => fetch(`${origin}/native/${deviceId}/${runId}`, { method: 'POST', body: JSON.stringify(body) })
    const before = providerCalls
    assert.equal((await post({ action: 'context' })).status, 409, 'an old pin without a worker snapshot cannot launch')
    const definition = freezeWorkerDefinition({ harness: 'codex', instructions: '', prompt: 'task', model: 'fixture-model',
      parent: null, executionId: null, subscription: { id: bindingId, route: 'codex_cli', modelId: 'fixture-model' } })
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [runId, definition])
    // The metadata probe enforces policy before any provider call.
    assert.equal((await post({ action: 'context' })).status, 409)
    assert.equal(providerCalls, before)
    await set(two.id, [rule('codex_cli')])
    const context = await post({ action: 'context' })
    assert.equal(context.status, 200)
    const metadata = await context.json()
    assert.equal(metadata.route, 'codex_cli')
    assert.equal(Object.hasOwn(metadata, 'accessToken'), false)
    assert.equal((await post({ action: 'request', payload })).status, 410)
    assert.equal(providerCalls, before)
    const use = await service.nativeRun(ownerId, deviceId, runId)
    const allowed = await service.nativeRequest(use, payload)
    assert.match(await new Response(allowed.body).text(), /permitted/)
    assert.equal(providerCalls, before + 1)
    await set(two.id, [rule('codex_cli')], true)
    await assert.rejects(service.nativeRequest(use, payload), /modelPolicyRevoked/)
    assert.equal(providerCalls, before + 1)
    await set(two.id, [rule('codex_cli')])
    for (const changed of [{ ...payload, path: 'https://proxy.invalid/responses' }, { ...payload, body: { model: 'denied-model', stream: true } }])
      await assert.rejects(service.nativeRequest(use, changed))
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [two.id, ownerId])
    await assert.rejects(service.nativeRequest(use, payload))
    await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1 AND "userId"=$2`, [two.id, ownerId])
    await pool.query(`UPDATE agent_runs SET status='stopped',"stopRequestedAt"=now(),"finishedAt"=now() WHERE id=$1`, [runId])
    await assert.rejects(service.nativeRequest(use, payload))
    assert.equal(providerCalls, before + 1)
  })
  await t.test('audit names the actual fixed subscription transport without credentials, prompt text or invented geography', async () => {
    const { rows } = await pool.query(`SELECT action,metadata FROM workspace_audit_events WHERE "workspaceId"=ANY($1::uuid[]) AND action IN ('model.admitted','model.denied')`, [[one.id, two.id]])
    assert.ok(rows.some(row => row.action === 'model.admitted' && row.metadata.provider === 'openai-subscription'))
    assert.ok(rows.some(row => row.action === 'model.admitted' && row.metadata.provider === 'anthropic-subscription'))
    assert.ok(rows.some(row => row.action === 'model.denied' && row.metadata.reason === 'modelPolicyRevoked'))
    assert.ok(rows.every(row => !Object.hasOwn(row.metadata, 'prompt') && !Object.hasOwn(row.metadata, 'accessToken')))
    assert.ok(rows.filter(row => row.action === 'model.admitted').every(row => row.metadata.dataRegion === 'unknown'))
  })
})
