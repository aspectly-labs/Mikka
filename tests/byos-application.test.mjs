// Linux acceptance: actual HTTP handlers -> owner binding -> private Go worker
// -> actual CPA Store -> real isolated Postgres. Chat-only mode uses the
// production read-only access projection. The wider custody suite uses TLS Infisical fixtures.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer as httpsServer } from 'node:https'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { Pool } from 'pg'
import { streamText, isStepCount, tool, toUIMessageStream } from 'ai'
import { z } from 'zod'
import { SubscriptionRepository } from '../lib/subscription-repository.ts'
import { SubscriptionService } from '../lib/subscription-service.ts'
import { subscriptionHTTP, subscriptionCallback, subscriptionList, subscriptionUsage } from '../lib/subscription-http.ts'
import { subscriptionNativeHTTP } from '../lib/subscription-native-http.ts'
import { SubscriptionWorkerClient } from '../packages/daemon/src/subscription-worker-client.ts'
import { resolveAgentSubscription } from '../lib/agent-subscription.ts'
import { resolveAgentModel } from '../lib/agent-model.ts'
import { startSubscriptionChatProcess } from './support/subscription-chat-process.mjs'
import { authorizeSubscriptionUse } from '../lib/subscription-runtime.ts'
import { authorizedAccessName } from '../lib/subscription-access-snapshot.ts'
import { readSubscriptionQuota } from '../packages/daemon/src/subscription-quota.ts'
import { signSubscriptionChat, verifySubscriptionChat } from '../lib/subscription-chat-ticket.ts'
import { runNativeCliThroughGateway } from './support/native-cli-cpa.mjs'
import { seedFixtureWorkspace } from './helpers/task-workspace.ts'

const workspaceId = '20000000-0000-4000-8000-000000000001'
const root = resolve(import.meta.dirname, '..')
const chatOnly = process.env.MIKKA_BYOS_CHAT_ONLY === '1'
const scenario = chatOnly
  ? 'scripted subscription chat crosses LiteLLM and private CPA with unique usage and owner isolation'
  : 'new OAuth consent, owner-bound streaming/tool use and native launches reuse one durable connection'
test(scenario, { timeout: 90_000 }, async t => {
  assert.equal(process.platform, 'linux')
  const databaseUrl = process.env.MIKKA_BYOS_TEST_DATABASE_URL
  assert.ok(databaseUrl && new URL(databaseUrl).hostname === '127.0.0.1' && new URL(databaseUrl).pathname.endsWith('_e2e'))
  if (chatOnly) assert.ok(process.env.MIKKA_BYOS_LITELLM_BINARY, 'Chat-only process acceptance requires MIKKA_BYOS_LITELLM_BINARY')
  const binary = process.env.MIKKA_BYOS_FIXTURE_BINARY
  assert.ok(binary, 'build acceptance-only worker first; no production fallback')
  const directory = await mkdtemp(join(tmpdir(), 'mikka-byos-app-'))
  const pool = new Pool({ connectionString: databaseUrl, max: 4 })
  const secrets = new Map()
  const secretMethods = []
  const blockedDeletes = new Set()
  let providerCalls = 0
  let officialNativeCli = false
  let unexpectedExternalRequests = 0
  const devices = new Map()
  const deviceVerifier = 'v'.repeat(43)
  const deviceChallenge = (await import('node:crypto')).createHash('sha256').update(deviceVerifier).digest('base64url')
  async function oauthProvider(request, response) {
    assert.equal(request.headers['user-agent'], 'Mikka/1.0')
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    if (request.url.endsWith('/deviceauth/usercode')) {
      assert.equal(JSON.parse(raw).client_id, 'app_EMoamEEZ73f0CkXaXp7hrann')
      const id = randomUUID(); devices.set(id, 0)
      response.end(JSON.stringify({ device_auth_id: id, user_code: 'ABCD-EFGH', interval: '5' })); return
    }
    if (request.url.endsWith('/deviceauth/token')) {
      const body = JSON.parse(raw); assert.equal(body.user_code, 'ABCD-EFGH'); assert.ok(devices.has(body.device_auth_id))
      const count = devices.get(body.device_auth_id); devices.set(body.device_auth_id, count + 1)
      if (!count) { response.writeHead(403).end(); return }
      response.end(JSON.stringify({ authorization_code: 'fixture-grant', code_verifier: deviceVerifier, code_challenge: deviceChallenge })); return
    }
    const codex = request.url.includes('/codex/')
    const body = codex ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw)
    assert.equal(body.code, 'fixture-grant'); assert.equal(body.grant_type, 'authorization_code')
    const validRedirect = codex ? ['https://auth.openai.com/deviceauth/callback'] : ['http://localhost:54545/callback', 'https://platform.claude.com/oauth/code/callback']
    assert.ok(validRedirect.includes(body.redirect_uri))
    assert.equal(body.code_verifier.length, 43)
    if (!codex) assert.equal(body.state.length, 43)
    const claims = Buffer.from(JSON.stringify({ email: 'fixture@example.invalid', 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account', chatgpt_plan_type: 'plus' } })).toString('base64url')
    response.end(JSON.stringify({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', id_token: `e30.${claims}.fixture`, expires_in: 7200, account: { uuid: 'fixture-account', email_address: 'fixture@example.invalid' }, organization: { uuid: 'fixture-org', name: 'Fixture' } }))
  }
  async function nativeProvider(request, response) {
    providerCalls++
    assert.equal(request.headers['user-agent'], 'Mikka/1.0')
    assert.ok(!request.headers['x-litellm-api-key'])
    assert.ok(request.headers.authorization.startsWith('Bearer fixture-'))
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (request.url.endsWith('/count')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":13}')
      return
    }
    assert.equal(body.stream, true)
    if (!officialNativeCli) assert.ok(!Object.hasOwn(body, 'metadata'), 'no synthetic native identity metadata')
    const provider = request.url.endsWith('/codex') ? 'codex' : 'claude'
    if (provider === 'codex') { assert.equal(body.store, false); assert.equal(request.headers.originator, 'Mikka'); assert.equal(request.headers['chatgpt-account-id'], 'fixture-account') }
    const raw = JSON.stringify(body)
    const toolResult = provider === 'codex' ? body.input.some(item => item.type === 'function_call_output') : body.messages.some(message => Array.isArray(message.content) && message.content.some(item => item.type === 'tool_result'))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = event => response.write(`${provider === 'claude' ? 'event: ' + event.type + '\n' : ''}data: ${JSON.stringify(event)}\n\n`)
    if (raw.includes('ERROR')) { emit({ type: 'error', error: { message: 'fixture-access private diagnostic' } }); response.end(); return }
    const text = raw.includes('HANG') ? 'partial' : toolResult ? 'tool result accepted' : 'subscription fixture'
    const asksTool = raw.includes('TOOL') && !toolResult
    if (provider === 'claude') {
      emit({ type: 'message_start', message: { id: 'fixture-message', type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } })
      emit({ type: 'content_block_start', index: 0, content_block: asksTool ? { type: 'tool_use', id: 'fixture-call', name: 'weather', input: {} } : { type: 'text', text: '' } })
      emit({ type: 'content_block_delta', index: 0, delta: asksTool ? { type: 'input_json_delta', partial_json: '{"city":"Oslo"}' } : { type: 'text_delta', text } })
      if (raw.includes('HANG')) return
      emit({ type: 'content_block_stop', index: 0 })
      emit({ type: 'message_delta', delta: { stop_reason: asksTool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } })
      emit({ type: 'message_stop' })
    } else {
      const base = { id: 'fixture-response', model: body.model, created_at: 1 }
      emit({ type: 'response.created', response: { ...base, status: 'in_progress', output: [] } })
      const item = { type: 'function_call', id: 'fixture-item', call_id: 'fixture-call', name: 'weather', arguments: '{"city":"Oslo"}' }
      if (asksTool) {
        emit({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } })
        emit({ type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: item.arguments })
        emit({ type: 'response.function_call_arguments.done', item_id: item.id, output_index: 0, arguments: item.arguments })
        emit({ type: 'response.output_item.done', output_index: 0, item })
      } else {
        emit({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'fixture-text', role: 'assistant', status: 'in_progress', content: [] } })
        emit({ type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'fixture-text', delta: text })
        if (!raw.includes('HANG')) emit({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'fixture-text', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } })
      }
      if (raw.includes('HANG')) return
      emit({ type: 'response.completed', response: { ...base, status: 'completed', output: asksTool ? [item] : [],
        ...(raw.includes('NO_USAGE') ? {} : { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }) } })
    }
    response.end()
  }
  const certificate = join(directory, 'fixture-ca.crt')
  const privateKey = join(directory, 'fixture-ca.key')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', privateKey, '-out', certificate, '-days', '1', '-subj', '/CN=BYOS synthetic fixture', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:TRUE'], { stdio: 'ignore' })
  const infisical = httpsServer({ key: await readFile(privateKey), cert: await readFile(certificate) }, async (request, response) => {
    try {
      if (chatOnly && !request.url.startsWith('/provider/')) {
        unexpectedExternalRequests++
        response.writeHead(404).end()
        return
      }
      if (request.url.startsWith('/quota/')) { assert.ok(request.headers.authorization.startsWith('Bearer fixture-'));response.end(JSON.stringify(request.url.endsWith('/codex') ? {credits:{has_credits:false,unlimited:false},rate_limit:{primary_window:{used_percent:20,limit_window_seconds:18000}}} : {extra_usage:{is_enabled:false},five_hour:{utilization:20}}));return }
      if (request.url.startsWith('/oauth/')) { await oauthProvider(request, response); return }
      if (request.url.startsWith('/provider/')) { await nativeProvider(request, response); return }
      assert.equal(request.headers.authorization, 'Bearer fixture-workload-token')
      const url = new URL(request.url, 'https://fixture.invalid')
      const name = decodeURIComponent(url.pathname.slice('/api/v4/secrets/'.length))
      assert.match(name, /^mikka-byos-[a-f0-9-]{36}$/)
      secretMethods.push(request.method)
      if (request.method === 'POST') {
        const chunks = []; for await (const chunk of request) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString())
        assert.equal(body.projectId, 'fixture-project'); assert.equal(body.secretPath, '/byos-cpa')
        if (secrets.has(name)) { response.writeHead(409).end(); return }
        secrets.set(name, body.secretValue)
      } else if(request.method==='DELETE') {
        const chunks=[];for await(const chunk of request)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());assert.equal(body.secretPath,'/byos-cpa');assert.equal(body.projectId,'fixture-project');if(blockedDeletes.has(name)){response.writeHead(503).end();return};secrets.delete(name);response.writeHead(204).end();return
      } else {
        assert.equal(request.method, 'GET'); assert.equal(url.searchParams.get('version'), '1')
        assert.equal(url.searchParams.get('includeImports'), 'false'); assert.equal(url.searchParams.get('expandSecretReferences'), 'false')
      }
      if (!secrets.has(name)) { response.writeHead(404).end(); return }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ secret: { secretKey: name, secretValue: secrets.get(name), secretValueHidden: false, version: 1 } }))
    } catch { response.writeHead(400).end() }
  })
  await new Promise(resolve => infisical.listen(0, '127.0.0.1', resolve))
  const origin = `https://127.0.0.1:${infisical.address().port}`
  const repository = new SubscriptionRepository(pool)
  let workerStarts = 0
  let service
  const chat = await startSubscriptionChatProcess(t, () => service).catch(async error => {
    await new Promise(resolve => infisical.close(resolve))
    await pool.end()
    await rm(directory, { recursive: true, force: true })
    throw error
  })
  const projections = new Map()
  service = new SubscriptionService(repository, scope => {
    workerStarts++
    if (chatOnly) {
      const snapshot = async (_signal, use, revision) => {
        const name = await authorizedAccessName(pool, scope, use, revision)
        const value = projections.get(name)
        assert.ok(value)
        return { accessSnapshot: { name, value } }
      }
      return new SubscriptionWorkerClient({ binary, env: { SSL_CERT_FILE: certificate, MIKKA_BYOS_FIXTURE_UPSTREAM_ORIGIN: origin } },
        { scope, databaseUrl, accessPath: '/scripted-access' }, (executionOnly, ...args) => {
          assert.equal(executionOnly, true, 'scripted chat uses the real read-only access projection, not the vault')
          return snapshot(...args)
        }, snapshot)
    }
    return new SubscriptionWorkerClient({ binary, env: { SSL_CERT_FILE: certificate, MIKKA_BYOS_FIXTURE_UPSTREAM_ORIGIN: origin } }, { scope, databaseUrl, infisicalOrigin: origin, project: 'fixture-project', environment: 'test', path: '/byos-cpa', workloadToken: 'fixture-workload-token',accessPath:'/byos-cpa',accessToken:'fixture-workload-token' })
  }, { ready: () => true, nativeIsolation: 'verified_runtime', oauth: { codex: true, claude: true } }, undefined, chatOnly ? authorizeSubscriptionUse : async (_owner, workspace) => assert.equal(workspace, workspaceId), undefined, undefined, undefined, chat.fixtureTransport)
  const directService = new SubscriptionService(repository, service.worker, service.capabilities,
    service.quota, service.workspace, service.admitModel, service.member)
  const dependencies = {
    session: async request => {
      const value = request.headers.get('cookie')?.match(/fixture=([a-z-]+)/)?.[1]
      if (!value) return null
      return { userId: value === 'alice-new-session' ? 'alice' : value, sessionId: `session-${value}` }
    },
    workspace: async (_owner, workspace) => assert.equal(workspace, workspaceId),
    service: () => service
  }
  const http = subscriptionHTTP(dependencies)
  const request = (body, user = 'alice') => new Request('http://localhost/api/subscriptions', { method: 'POST', headers: { 'content-type': 'application/json', cookie: `fixture=${user}` }, body: JSON.stringify(body) })
  const post = async (body, user) => { const response = await http(request(body, user)); return { status: response.status, body: await response.json() } }
  const readyPoll = async connectionId => { await pool.query('update byos_oauth_attempts set "nextPollAt"=now()-interval \'1 second\' where "connectionId"=$1', [connectionId]) }
  const finishAttempt = async (connectionId, attempt) => {
    if (attempt.flow === 'device') {
      await readyPoll(connectionId); assert.equal((await post({ action: 'poll', connectionId, state: attempt.state })).body.pending, true)
      await readyPoll(connectionId); return post({ action: 'poll', connectionId, state: attempt.state })
    }
    return post({ action: 'callback', connectionId, state: attempt.state, callbackUrl: `http://localhost:54545/callback?code=fixture-grant&state=${attempt.state}` })
  }
  const assertChat = async (model, use) => {
    const before = chat.captured.length
    const traced = await chat.traceModel(() => streamText({ model, prompt: 'HELLO', maxRetries: 0 }).text)
    assert.equal(traced.result, 'subscription fixture')
    assert.equal(chat.captured.length, before + 1)
    const request = chat.captured.at(-1)
    const callId = verifySubscriptionChat(request)?.callId
    assert.equal(typeof callId, 'string')
    const parent = traced.spans.find(span => span.name === 'scripted.subscription.chat')
    const worker = traced.spans.find(span => span.name === 'model.subscription.cpa' && span.attributes['mikka.model.call_id'] === callId)
    assert.ok(parent && worker)
    assert.equal(worker.spanContext().traceId, parent.spanContext().traceId)
    assert.ok(!/fixture-access|fixture-refresh|fixture-workload-token/.test(JSON.stringify(worker.attributes)), 'provider credentials reached the trace')
    const gatewayCall = await pool.query('SELECT "generationId" FROM hosted_usage WHERE id=$1', [callId])
    if (chat.realLiteLLM) {
      assert.match(gatewayCall.rows[0].generationId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
      assert.notEqual(gatewayCall.rows[0].generationId, callId)
      assert.ok(traced.spans.some(span => span.spanContext().traceId === parent.spanContext().traceId
        && span.attributes['mikka.litellm.call_id'] === gatewayCall.rows[0].generationId), 'LiteLLM receipt is linked to the trace')
    }
    const usage = await pool.query(`SELECT "executionOwnerId","usageWorkspaceId","billingSource",state,
      "costMicroUsd","inputTokens","outputTokens" FROM hosted_usage WHERE id=$1`, [callId])
    assert.deepEqual(usage.rows, [{ executionOwnerId: 'alice', usageWorkspaceId: workspaceId, billingSource: 'subscription',
      state: 'settled', costMicroUsd: null, inputTokens: '1', outputTokens: '1' }])
    const providerBeforeReplay = providerCalls
    const replay = await chat.send(JSON.stringify(request))
    assert.equal(replay.status, 409)
    await replay.body?.cancel()
    const wrongUser = await signSubscriptionChat({ ...use, ownerId: 'bob' }, 'fixture-model', request.payload)
    const denied = await chat.send(wrongUser.body)
    const deniedBody = await denied.text()
    assert.match(deniedBody, /binding_required|binding_mismatch/)
    assert.ok(!/fixture-access|fixture-refresh|fixture-workload-token/.test(deniedBody), 'provider credentials reached the denied response')
    assert.equal(providerCalls, providerBeforeReplay)
    assert.equal((await pool.query('SELECT id FROM hosted_usage WHERE id=$1', [wrongUser.callId])).rowCount, 0)
    assert.equal((await pool.query('SELECT id FROM hosted_usage WHERE id=$1', [callId])).rowCount, 1)
  }
  let browserServer
  let browser
  try {
    // Task-free native admission uses the persisted tenant and its active
    // member, while readCliRunPolicy initializes the real Coordinator policy.
    await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('alice','BYOS fixture','alice@byos-fixture.invalid',true,now(),now()) ON CONFLICT (id) DO NOTHING`)
    await seedFixtureWorkspace(pool, 'alice', 'team', workspaceId)
    if (chatOnly) {
      for (const provider of ['codex', 'claude']) {
        const ownerId = 'alice'
        const consumerId = randomUUID(), connectionId = await repository.create(ownerId, workspaceId, provider)
        const name = 'mikka-byos-' + randomUUID()
        const value = JSON.stringify({ schema: 1, ownerId, workspaceId, connectionId, provider, payload: {
          type: provider, access_token: 'fixture-access', expired: new Date(Date.now() + 7_200_000).toISOString(),
          ...(provider === 'codex' ? { account_id: 'fixture-account' } : { account_uuid: 'fixture-account', organization_uuid: 'fixture-org' }),
        } })
        projections.set(name, value)
        const quota = readSubscriptionQuota(provider, { status: 200, body: provider === 'codex'
          ? { credits: { has_credits: false, unlimited: false }, rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000 } } }
          : { extra_usage: { is_enabled: false }, five_hour: { utilization: 20 } },
        })
        await pool.query(`UPDATE byos_connections SET state='connected',"credentialVersion"=1,"secretName"=$2,"secretDigest"=$3,
            "accessSecretName"=$4,"accessDigest"=$5,"providerSubject"='fixture-account',quota=$6 WHERE id=$1`,
        [connectionId, 'mikka-byos-' + randomUUID(), '0'.repeat(64), name, createHash('sha256').update(value).digest('hex'), quota])
        const bindingId = await repository.bind(ownerId, workspaceId, consumerId, connectionId, 1, provider + '_cpa', 'fixture-model')
        const use = { ownerId, workspaceId, consumerId, bindingId, execution: 'model' }
        const model = await resolveAgentModel({ type: 'subscription', bindingId }, {
          defaultModel: () => { throw new Error('paid fallback invoked') },
          subscriptionModel: id => resolveAgentSubscription(ownerId, consumerId, id, service, authorizeSubscriptionUse),
        })
        await assertChat(model, use)
        if (provider === 'codex') {
          assert.equal(await streamText({ model, prompt: 'HELLO_NO_USAGE', maxRetries: 0 }).text, 'subscription fixture')
          const noUsageCall = verifySubscriptionChat(chat.captured.at(-1))?.callId
          assert.ok(noUsageCall)
          assert.deepEqual((await pool.query('SELECT state,"costMicroUsd" FROM hosted_usage WHERE id=$1', [noUsageCall])).rows,
            [{ state: 'unknown', costMicroUsd: null }])
        }
        t.diagnostic(`${provider}: real LiteLLM and Go CPA preserved trace, unique usage, and tenant isolation`)
      }
      assert.equal(providerCalls, 3)
      assert.equal(unexpectedExternalRequests, 0, 'scripted chat uses only the synthetic read-only access projection')
      return
    }
    assert.equal((await http(new Request('http://localhost/api/subscriptions', { method: 'POST' }))).status, 401)
    assert.equal((await http(new Request('http://localhost/api/subscriptions', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } }))).status, 403)
    assert.equal((await post({ action: 'connect', workspaceId, provider: 'codex', accessToken: 'never-import' })).status, 409)
    for (const provider of ['codex', 'claude']) {
      const connected = await post({ action: 'connect', workspaceId, provider })
      assert.equal(connected.status, 200)
      const { connectionId, revision, authorizationUrl } = connected.body
      const state = connected.body.state
      const completion = provider === 'codex' ? { action: 'poll', connectionId, state } : { action: 'callback', connectionId, state, callbackUrl: `http://localhost:54545/callback?code=fixture-grant&state=${state}` }
      if (provider === 'codex') {
        assert.equal(connected.body.flow, 'device'); assert.equal(authorizationUrl, 'https://auth.openai.com/codex/device'); assert.equal(connected.body.userCode, 'ABCD-EFGH')
        assert.ok(!JSON.stringify(connected.body).includes('device_auth_id'))
      } else {
        assert.equal(new URL(authorizationUrl).searchParams.get('redirect_uri'), 'http://localhost:54545/callback')
        assert.equal(new URL(authorizationUrl).searchParams.get('code_challenge_method'), 'S256')
        assert.equal((await post({ ...completion, callbackUrl: `${completion.callbackUrl}&state=${state}` })).status, 409)
        assert.equal((await post({ action: 'callback', connectionId, state, code: 'fixture-grant' })).status, 409, 'raw code acquisition not exposed')
      }
      assert.equal((await post(completion, 'bob')).status, 409)
      assert.equal((await post(completion, 'alice-new-session')).status, 409)
      if (provider === 'codex') {
        const early = await post(completion)
        assert.equal(early.status, 200)
        assert.equal(early.body.pending, true, 'early polling preserves the active attempt without requesting another grant')
        await readyPoll(connectionId)
        assert.equal((await post(completion)).body.pending, true)
        await readyPoll(connectionId)
      }
      assert.equal((await post(completion)).status, 200)
      assert.equal((await post(completion)).status, 409)
      const persisted = await pool.query('select "secretName",epoch,state from byos_connections where id=$1', [connectionId])
      assert.equal(persisted.rows[0].state, 'connected')
      const usage = async user => { const response = await subscriptionUsage(new Request(`http://localhost/api/subscriptions/usage?workspace=${workspaceId}`, { headers: { cookie: `fixture=${user}` } }), dependencies); return { status: response.status, text: await response.text() } }
      const read = await usage('alice')
      assert.equal(read.status, 200)
      assert.ok(!/fixture-|Bearer|access_token/.test(read.text), 'usage exported a credential')
      const row = JSON.parse(read.text).connections.find(item => item.id === connectionId)
      assert.deepEqual({ status: row.status, windows: row.windows }, { status: 'ok', windows: [{ kind: 'five_hour', remaining: 80, resetsAt: null }] })
      assert.deepEqual(JSON.parse((await usage('bob')).text).connections, [], 'usage is owner-scoped')
      const listed = await (await subscriptionList(new Request(`http://localhost/api/subscriptions?workspace=${workspaceId}`, { headers: { cookie: 'fixture=alice' } }), dependencies)).json()
      const entry = listed.connections.find(item => item.id === connectionId)
      assert.equal(entry.account, row.account, 'list keeps the email a usage read stored')
      assert.deepEqual(entry.bots, [])
      const stored = JSON.parse(secrets.get(persisted.rows[0].secretName))
      assert.equal(stored.ownerId, 'alice'); assert.equal(stored.payload.refresh_token, 'fixture-refresh')
      const consumerId = randomUUID()
      const route = provider === 'codex' ? 'codex_cpa' : 'claude_cpa'
      const bound = await post({ action: 'bind', connectionId, revision, consumerId, route, modelId: 'fixture-model' })
      assert.equal(bound.status, 200)
      const use = { ownerId: 'alice', workspaceId, consumerId, bindingId: bound.body.bindingId, execution: 'model' }
      const initialSecretCreates = secretMethods.filter(method => method === 'POST').length
      for (let task = 0; task < 2; task++) {
        const remembered = await repository.defaultModelBinding('alice', consumerId)
        assert.equal(remembered, bound.body.bindingId)
        const model = await resolveAgentModel({ type: 'subscription', bindingId: remembered }, { defaultModel: () => { throw new Error('paid fallback invoked') }, subscriptionModel: bindingId => resolveAgentSubscription('alice', consumerId, bindingId, service, dependencies.workspace) })
        await assertChat(model, use)
      }
      const beforeDirect = { callbacks: chat.captured.length, providerCalls }
      const direct = await chat.traceModel(async () => streamText({
        model: await directService.model(use), prompt: 'HELLO', maxRetries: 0,
      }).text)
      assert.equal(direct.result, 'subscription fixture')
      assert.equal(chat.captured.length, beforeDirect.callbacks)
      assert.equal(providerCalls, beforeDirect.providerCalls + 1)
      const directCallId = direct.spans.find(span => span.name === 'model.subscription.cpa')?.attributes['mikka.model.call_id']
      assert.equal(typeof directCallId, 'string')
      const directUsage = await pool.query('SELECT state, "billingSource", "generationId", "inputTokens", "outputTokens" FROM hosted_usage WHERE id=$1', [directCallId])
      assert.deepEqual(directUsage.rows, [{
        state: 'settled', billingSource: 'subscription', generationId: null, inputTokens: '1', outputTokens: '1',
      }])
      assert.equal(secretMethods.filter(method => method === 'POST').length, initialSecretCreates, 'task reuse must not log in or store credentials again')
      if (chat.realLiteLLM) t.diagnostic(`${provider}: pinned LiteLLM preserved CPA trace, unique usage, and owner isolation`)
      let toolCalls = 0
      const model = await service.model(use)
      const result = streamText({ model, prompt: 'TOOL', maxRetries: 0, stopWhen: isStepCount(3), tools: { weather: tool({ description: 'fixture weather', inputSchema: z.object({ city: z.string() }), execute: async ({ city }) => { toolCalls++; return { city, weather: 'snow' } } }) } })
      assert.equal(await result.text, 'tool result accepted'); assert.equal(toolCalls, 1)
      const errorModel = await service.model(use)
      const beforeFailure = providerCalls
      const failure = streamText({ model: errorModel, prompt: 'ERROR', maxRetries: 0, onError: () => {} })
      let ui = ''; for await (const part of toUIMessageStream({ stream: failure.stream, onError: () => 'subscription_generation_failed' })) ui += JSON.stringify(part)
      assert.ok(!ui.includes('fixture-access')); assert.ok(ui.includes('subscription_generation_failed'))
      assert.equal(providerCalls, beforeFailure + 1, 'no model retry or alternative paid account')
      const abort = new AbortController()
      const cancelled = streamText({ model: await service.model(use, abort.signal), prompt: 'HANG', maxRetries: 0, abortSignal: abort.signal, onError: () => {} })
      for await (const text of cancelled.textStream) { assert.equal(text, 'partial'); abort.abort(); break }
      await assert.rejects(service.model({ ...use, ownerId: 'bob' }), { code: 'binding_required' })

      const nativeRoute = provider === 'codex' ? 'codex_cli' : 'claude_code_cli'
      // The actual hosted-device HTTP boundary uses the immutable run ledger,
      // actual service/private worker and real Postgres, not nativeAuth export.
      const deviceId=randomUUID(),agentId=randomUUID()
      const nativeHarnesses = JSON.stringify([{ harness: provider === 'codex' ? 'codex' : 'claude_code', installed: true, subscriptionBroker: true }])
      await pool.query('insert into devices(id,"ownerId",name,harnesses) values($1,\'alice\',\'native fixture\',$2::jsonb)',[deviceId,nativeHarnesses])
      await pool.query('insert into agents(id,"userId",harness,name,"deviceId") values($1,\'alice\',$2,$3,$4)',[agentId,provider==='codex'?'codex':'claude_code',`native-${agentId}`,deviceId])
      const agentBinding=await post({action:'bind',connectionId,revision,consumerId:agentId,route:nativeRoute,modelId:'fixture-model'})
      assert.equal(agentBinding.status,200)
      assert.equal((await repository.nativeBinding('alice',agentId,provider==='codex'?'codex':'claude_code')).id,agentBinding.body.bindingId)
      const nativeHTTP=subscriptionNativeHTTP({authorize:async request=>request.headers.get('authorization')==='Bearer fixture-device'?'alice':request.headers.get('authorization')==='Bearer fixture-other'?'bob':null,service:()=>service})
      const nativePost=(runId,body,token='fixture-device',targetDevice=deviceId)=>nativeHTTP(new Request('http://localhost/v1/native',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:JSON.stringify(body)}),{params:Promise.resolve({deviceId:targetDevice,runId})})
      const noLoginCreates=secretMethods.filter(method=>method==='POST').length
      for(let task=0;task<2;task++){
        const runId=randomUUID()
        await pool.query('insert into agent_runs(id,"userId","agentId","deviceId","workspaceId",status,"leaseExpiresAt") values($1,\'alice\',$2,$3,$4,\'running\',now()+interval \'1 minute\')',[runId,agentId,deviceId,workspaceId])
        await pool.query('insert into byos_native_runs("runId","bindingId") values($1,$2)',[runId,agentBinding.body.bindingId])
        const contextResponse=await nativePost(runId,{action:'context'})
        assert.equal(contextResponse.status,200)
        const metadata=await contextResponse.json();assert.equal(metadata.route,nativeRoute);assert.equal(metadata.revision,revision);assert.ok(!JSON.stringify(metadata).includes('accessToken'));assert.ok(!JSON.stringify(metadata).includes('fixture-access'))
        const payload={path:provider==='codex'?'/responses':'/v1/messages',headers:{'user-agent':'Mikka/1.0',originator:'Mikka',authorization:'Bearer caller-placeholder'},body:provider==='codex'?{model:'fixture-model',stream:true,store:false,input:[{role:'user',content:'HELLO'}]}:{model:'fixture-model',stream:true,max_tokens:16,messages:[{role:'user',content:'HELLO'}]}}
        if (task === 0) {
          const { handleModelGateway, modelGatewayDependencies, forwardNativeSubscription } = await import('../lib/model-gateway/handler.ts')
          const { mintGatewayToken } = await import('../lib/model-gateway/token.ts')
          const { token } = await mintGatewayToken(pool, { runId, ownerId: 'alice', workspaceId, harness: provider === 'claude' ? 'claude_code' : 'codex',
            model: 'fixture-model', source: { kind: 'subscription', deviceId } })
          const deps = modelGatewayDependencies()
          deps.subscription = (...args) => forwardNativeSubscription(...args, service)
          const request = new Request('http://localhost/api/model-gateway', { method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(payload.body) })
          const response = await handleModelGateway(request, provider === 'claude' ? 'anthropic' : 'openai', provider === 'claude' ? 'messages' : 'responses', deps)
          assert.equal(response.status, 200)
          assert.match(await response.text(), /subscription fixture/)
          const { rows } = await pool.query('SELECT state, "billingSource", "generationId", "inputTokens", "outputTokens" FROM hosted_usage WHERE "usageRunId"=$1', [runId])
          assert.deepEqual(rows, [{ state: 'settled', billingSource: 'subscription', generationId: null, inputTokens: '1', outputTokens: '1' }])
        }
        if (task === 0 && (provider === 'claude' ? process.env.MIKKA_NATIVE_CLAUDE_BIN : process.env.MIKKA_NATIVE_CODEX_BIN)) {
          officialNativeCli = true
          try {
            await runNativeCliThroughGateway({ provider, directory, service, pool, runId, deviceId, workspaceId, model: 'fixture-model', metadata, bindingId: agentBinding.body.bindingId, consumerId: agentId })
          } finally {
            officialNativeCli = false
          }
        }
        const callsBeforeRetiredRoute = providerCalls
        const retired = await nativePost(runId, { action: 'request', payload })
        assert.equal(retired.status, 410)
        assert.deepEqual(await retired.json(), { error: 'subscription_gateway_required' })
        assert.equal(providerCalls, callsBeforeRetiredRoute)
        const before=providerCalls
        await pool.query('update devices set enabled=false where id=$1',[deviceId])
        assert.equal((await nativePost(runId,{action:'context'})).status,409)
        await pool.query("update devices set enabled=true,harnesses='[]'::jsonb where id=$1",[deviceId])
        assert.equal((await nativePost(runId,{action:'context'})).status,409)
        await pool.query('update devices set harnesses=$2::jsonb where id=$1',[deviceId,nativeHarnesses])
        assert.equal((await nativePost(runId,{action:'context'},'fixture-other')).status,409)
        assert.equal((await nativePost(runId,{action:'context'},'fixture-device',randomUUID())).status,409)
        await pool.query('update agent_runs set "stopRequestedAt"=now() where id=$1',[runId])
        assert.equal((await nativePost(runId,{action:'context'})).status,409)
        assert.equal(providerCalls,before)
        await pool.query('delete from agent_runs where id=$1',[runId])
      }
      assert.equal(secretMethods.filter(method=>method==='POST').length,noLoginCreates,'hosted tasks must reuse the original OAuth connection')
      await pool.query('delete from agents where id=$1',[agentId]);await pool.query('delete from devices where id=$1',[deviceId])
      assert.equal((await post({ action: 'disconnect', connectionId, revision })).status, 200)
      await assert.rejects(service.model(use), { code: 'disconnected' })
      const stateAfter = await repository.connection('alice', connectionId)
      assert.equal(stateAfter.accountLabel, 'fixture@example.invalid', 'a disconnected row keeps its email')
      const reconnect = await post({ action: 'reconnect', connectionId, revision: Number(stateAfter.epoch) })
      assert.equal(reconnect.status, 200)
      assert.equal((await repository.connection('alice', connectionId)).accountLabel, null, 'a new sign-in must not show the old email')
      assert.equal((await finishAttempt(connectionId, reconnect.body)).status, 200)
      await assert.rejects(service.model(use), { code: 'stale_binding' })
      assert.ok(!(await repository.connection('alice', connectionId)).quota, 'reconnect must clear old account quota')
      if (provider === 'codex') {
        const rebound = await post({ action: 'bind', connectionId, revision: reconnect.body.revision, consumerId, route, modelId: 'fixture-model' })
        const live = streamText({ model: await service.model({ ...use, bindingId: rebound.body.bindingId }), prompt: 'HANG', maxRetries: 0, onError: () => {} })
        const uiStream = toUIMessageStream({ stream: live.stream, onError: () => 'subscription_generation_failed' })
        let revoked = false; let captured = ''
        for await (const part of uiStream) {
          captured += JSON.stringify(part)
          if (!revoked && part.type === 'text-delta') {
            revoked = true
            assert.equal((await post({ action: 'disconnect', connectionId, revision: reconnect.body.revision })).status, 200)
          }
        }
        assert.ok(revoked); assert.ok(captured.includes('subscription_generation_failed'))
        assert.ok(!captured.includes('fixture-access'))
      }
    }
    assert.ok(workerStarts > 10)
    assert.ok(secretMethods.every(method => method === 'GET' || method === 'POST' || method === 'DELETE'))

    // Cron fairness: two persistently failing connections must not starve a third.
    const fairness = []
    for (let i = 0; i < 3; i++) {
      const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`
      const name = `mikka-byos-${randomUUID()}`
      await pool.query(`insert into byos_connections(id,"ownerId","workspaceId",provider,state) values($1,'fairness-owner',$2,'codex','disconnected')`, [id, workspaceId])
      await pool.query(`insert into byos_secret_artifacts(name,"connectionId","ownerId","workspaceId",provider,kind,"notBefore","publishedAt","createStarted","createSettled") values($1,$2,'fairness-owner',$3,'codex','grant',now(),now(),true,true)`, [name,id,workspaceId])
      secrets.set(name, 'synthetic-fairness-value'); if(i<2) blockedDeletes.add(name); fairness.push(name)
    }
    for(let pass=0;pass<4;pass++) await service.cleanupBatch()
    assert.ok(!secrets.has(fairness[2]), 'two failed connections starved later cleanup')
    for(const name of fairness) blockedDeletes.delete(name)
    for(let pass=0;pass<4;pass++) await service.cleanupBatch()
    // A pending sign-in is recoverable for its owning session (#1315); 移除
    // still fences it and keeps it out of future lists.
    const abandoned = await post({ action: 'connect', workspaceId, provider: 'claude' })
    assert.equal(abandoned.status, 200)
    const listedIds = async () => (await (await subscriptionList(new Request(`http://localhost/api/subscriptions?workspace=${workspaceId}`, { headers: { cookie: 'fixture=alice' } }), dependencies)).json()).connections.map(item => item.id)
    assert.ok((await listedIds()).includes(abandoned.body.connectionId), 'unfinished sign-in disappeared from its owner list')
    const pendingList = await (await subscriptionList(new Request(`http://localhost/api/subscriptions?workspace=${workspaceId}`, { headers: { cookie: 'fixture=alice' } }), dependencies)).json()
    const pendingEntry = pendingList.connections.find(item => item.id === abandoned.body.connectionId)
    assert.equal(pendingEntry.state, 'pending')
    assert.deepEqual(pendingEntry.activeAttempt, abandoned.body, 'same-session list changed the authorization attempt')
    assert.ok(!/device_auth_id|code_verifier|refresh_token|access_token|secretName|session-alice/.test(JSON.stringify(pendingEntry.activeAttempt)), 'recovery projection exported server-only authorization data')
    assert.equal((await post({ action: 'remove', connectionId: abandoned.body.connectionId, revision: abandoned.body.revision }, 'bob')).status, 409, 'another owner cannot remove it')
    const removed = await post({ action: 'remove', connectionId: abandoned.body.connectionId, revision: abandoned.body.revision })
    assert.equal(removed.status, 200)
    assert.ok(!(await listedIds()).includes(abandoned.body.connectionId), '移除 left the row listed')
    const gone = await pool.query('select state,"removedAt" from byos_connections where id=$1', [abandoned.body.connectionId])
    assert.equal(gone.rows[0].state, 'disconnected'); assert.ok(gone.rows[0].removedAt)
    if (chat.realLiteLLM) t.diagnostic('Scripted chat crossed pinned LiteLLM, the signed CPA callback and real PostgreSQL')
    if (process.env.MIKKA_BYOS_BACKEND_ONLY === '1') { console.log('Backend-only acceptance complete; browser acceptance intentionally not run'); return }
    await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('browser-owner','Browser fixture','browser-owner@byos-fixture.invalid',true,now(),now())`)
    await pool.query(`INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,'browser-owner','Browser fixture','browser-owner@byos-fixture.invalid','admin','active')`, [workspaceId])
    const hostedUiDir = resolve(root, process.env.MIKKA_UI_OVERLAY_DIR?.trim() || '.hosted-ui')
    const hostedUiConfig = resolve(hostedUiDir, 'tsconfig.json')
    const subscriptionSettingsImport = [
      ['shared/subscription-settings.tsx', '@hosted/shared/subscription-settings'],
      ['features/settings/subscription-settings.tsx', '@hosted/features/settings/subscription-settings'],
      ['web/components/settings/subscription-settings.tsx', '@hosted/web/components/settings/subscription-settings'],
    ].find(([rel]) => existsSync(resolve(hostedUiDir, rel)))?.[1] ?? '@hosted/web/components/settings/subscription-settings'
    // Actual Settings component in Chromium, synthetic session/provider only.
    const require = createRequire(import.meta.url)
    const esbuild = require(require.resolve('esbuild', { paths: [require.resolve('tsx')] }))
    const bundle = join(directory, 'browser.js')
    await esbuild.build({ stdin: { contents: `import React from 'react';import{createRoot}from'react-dom/client';import{NextIntlClientProvider}from'@/lib/intl/i18n-client';import{SubscriptionSettings}from'${subscriptionSettingsImport}';import messages from '@/messages/en.json';createRoot(document.getElementById('root')).render(<NextIntlClientProvider locale="en" messages={messages}><SubscriptionSettings workspaceId="${workspaceId}"/></NextIntlClientProvider>);`, resolveDir: root, loader: 'tsx' }, outfile: bundle, bundle: true, platform: 'browser', format: 'iife', tsconfig: hostedUiConfig, define: { 'process.env.NODE_ENV': '"production"', 'process.env.MIKKA_BASE_PATH': '""' }, plugins: [{
      name: 'settings-browser-fixture',
      setup(build) {
        // The public root and the separately installed hosted overlay must
        // share the React runtime, as in the official renderer build.
        build.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, args => ({ path: require.resolve(args.path) }))
        build.onResolve({ filter: /^@\/app\/actions\/model-order$/ }, () => ({ path: 'model-order-action', namespace: 'fixture' }))
        build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export async function refreshSubscriptionModels() { return { error: "fixture-only" } }', loader: 'js' }))
      }
    }], logLevel: 'silent' })
    browserServer = createServer(async (incoming, outgoing) => {
      try {
        const url = `http://127.0.0.1:${browserServer.address().port}${incoming.url}`
        let response
        if (incoming.url === '/browser.js') response = new Response(await readFile(bundle), { headers: { 'content-type': 'text/javascript' } })
        else if (incoming.url.startsWith('/api/workspace')) response = Response.json({ workspace: { id: workspaceId, name: 'Fixture workspace' } })
        else if (incoming.url.startsWith('/api/subscriptions')) {
          const chunks = []; for await (const chunk of incoming) chunks.push(chunk)
          const req = new Request(url, { method: incoming.method, headers: incoming.headers, ...(incoming.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) })
          response = incoming.url.startsWith('/api/subscriptions/callback') ? await subscriptionCallback(req, dependencies) : incoming.method === 'POST' ? await http(req) : incoming.url.startsWith('/api/subscriptions/usage') ? await subscriptionUsage(req, dependencies) : await subscriptionList(req, dependencies)
        } else response = new Response('<!doctype html><html><body><main id="root"></main><script src="/browser.js"></script></body></html>', { headers: { 'content-type': 'text/html' } })
        outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(Buffer.from(await response.arrayBuffer()))
      } catch { outgoing.writeHead(500).end() }
    })
    await new Promise(resolve => browserServer.listen(0, '127.0.0.1', resolve))
    const browserOrigin = `http://127.0.0.1:${browserServer.address().port}`
    const { chromium } = await import('@playwright/test')
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] })
    const context = await browser.newContext()
    await context.addCookies([{ name: 'fixture', value: 'browser-owner', url: browserOrigin }])
    let authorizations = 0
    let claudeCode
    await context.route('https://auth.openai.com/**', async route => {
      authorizations++; assert.equal(route.request().url(), 'https://auth.openai.com/codex/device')
      await route.fulfill({ body: '<html><body>Official device page fixture: enter ABCD-EFGH</body></html>' })
    })
    await context.route('https://claude.ai/**', async route => {
      authorizations++
      const query = new URL(route.request().url()).searchParams
      assert.equal(query.get('redirect_uri'), 'https://platform.claude.com/oauth/code/callback')
      claudeCode = `fixture-grant#${query.get('state')}`
      await route.fulfill({ body: '<html><body>Official authorization fixture; registered loopback callback would appear in address bar.</body></html>' })
    })
    const page = await context.newPage()
    const errors = []; page.on('pageerror', error => errors.push(error.message))
    await page.goto(browserOrigin)
    assert.equal((await subscriptionCallback(new Request(`${browserOrigin}/api/subscriptions/callback?code=fixture-grant&state=${'x'.repeat(43)}`), dependencies)).status, 410)
    async function openProvider(provider, address) {
      try {
        const button = page.getByRole('button', { name: 'Connect', exact: true })
        const row = page.locator('div').filter({ has: page.getByText(provider, { exact: true }) }).filter({ has: button }).last()
        const connect = row.getByRole('button', { name: 'Connect', exact: true })
        await connect.waitFor({ timeout: 5000 })
        const [popup] = await Promise.all([context.waitForEvent('page'), connect.click({ timeout: 5000 })])
        await popup.waitForURL(address)
        await popup.close()
      } catch (error) {
        t.diagnostic(JSON.stringify({ errors, settings: (await page.locator('main').innerText()).slice(0, 1500) }))
        throw error
      }
    }
    const connected = page.getByRole('switch', { name: /^Use /, checked: true })
    async function disconnectProvider() {
      await connected.waitFor({ state: 'attached' })
      const row = page.locator('[id^="subscription-"]').filter({ has: connected })
      await row.getByRole('button', { name: /^More for / }).click()
      await page.getByRole('menuitem', { name: 'Disconnect', exact: true }).click()
      await page.getByRole('alertdialog').getByRole('button', { name: 'Disconnect', exact: true }).press('Enter')
      await connected.waitFor({ state: 'detached' })
    }
    await openProvider('ChatGPT / Codex', 'https://auth.openai.com/codex/device')
    await page.getByText('ABCD-EFGH', { exact: true }).waitFor()
    await disconnectProvider()
    await openProvider('Claude', 'https://claude.ai/**')
    assert.ok(claudeCode)
    await page.getByLabel('Authorization code', { exact: true }).fill(claudeCode)
    await page.getByRole('button', { name: 'Complete connection' }).click()
    await connected.waitFor({ state: 'attached' })
    const browserRows = await pool.query(`SELECT provider,state FROM byos_connections WHERE "ownerId"='browser-owner' ORDER BY provider`)
    assert.deepEqual(browserRows.rows, [{ provider: 'claude', state: 'connected' }, { provider: 'codex', state: 'disconnected' }])
    assert.equal(authorizations, 2); assert.deepEqual(errors, [])
    await page.screenshot({ path: '/tmp/mikka-byos-oauth-review-browser.png', fullPage: true })
    await disconnectProvider()
    console.log('BYOS browser acceptance: Settings -> Codex device polling and Claude web code handoff -> owner-bound persistence -> disconnect; synthetic providers only')

  } finally {
    if (browser) await browser.close()
    if (browserServer) await new Promise(resolve => browserServer.close(resolve))
    await new Promise(resolve => infisical.close(resolve))
    await Promise.all([pool.end(), (await import('../lib/db/index.ts')).pool.end(), (await import('../lib/workspace-db.ts')).workspacePool.end()])
    await rm(directory, { recursive: true, force: true })
  }
})
