import { resourceBoundDispatchConstructor, resourceBoundReconcilerConstructor } from './helpers/factory-resource-boundary'
// Real PostgreSQL, model preference admission, completion and claim. Only the
// provider catalogue and Next's request-scoped `after` are replaced; Coordinator
// wakes are observed without running a separate inbox consumer. Provider
// signals stand for terminal adapter events after their native short retries;
// this suite never sends a paid model request or fabricates a worker snapshot.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { runAssignmentSchema, STANDALONE_THREAD_HEADER, RUN_CREDENTIALS_HEADER, MODEL_CREDENTIAL_HEADER, PROJECT_ENVIRONMENT_HEADER, RECOVERY_WORKTREE_HEADER, REPO_ORIGIN_HEADER, MIN_DAEMON_VERSION } from '@mikka/protocol/device'
import { POLICY_SNAPSHOT_HEADER, POLICY_SNAPSHOT_VERSION } from '@mikka/protocol/policy-snapshot'
import type { ProviderFailure } from '@mikka/protocol/provider-failure'
import { normalizeRepository } from '@mikka/protocol/repository'
import { emptyRunReport, threadPullIdentity } from '@mikka/protocol/run'
import { dbUrl, seedBoundBot, seedIssue, seedPersonalWorkspace, seedProjectTasks, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { recordPushGrant } from './support/github-app-stub'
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
  let unexpectedFetches = 0
  let catalogueReads = 0
  const catalogueUnavailable = () => new Response(null,{status:503})
  let catalogueReply: () => Response | Promise<Response> = catalogueUnavailable
  const fixtureCatalogue = new URL('/v1/mikka/catalog',process.env.MIKKA_LITELLM_URL).href
  t.mock.method(globalThis,'fetch',async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input,init)
    if (request.method==='GET' && request.url===fixtureCatalogue) {
      catalogueReads++
      return catalogueReply()
    }
    unexpectedFetches++
    throw new Error('Provider fallback fixtures do not allow network requests')
  })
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
  const afterByoRead = new Map<string,{model:string;keyId:string;withdraw():Promise<unknown>}>()
  mock.module(new URL('../lib/model-order.ts',import.meta.url).href,{ namedExports:{
    ...order, orderCandidates: async (...args: Parameters<typeof order.orderCandidates>) => {
      const candidates = await order.orderCandidates(...args)
      const [,selection] = args
      const fixture = afterByoRead.get(selection.ownerId)
      if (fixture && candidates.some(candidate=>candidate.model===fixture.model &&
        candidate.source.kind==='api_key' && candidate.source.keyId===fixture.keyId)) {
        afterByoRead.delete(selection.ownerId)
        await fixture.withdraw()
      }
      return candidates
    },
  } })
  const reviewers = await import('../lib/tenant-data/factory-thread-runs')
  const afterCreditsStaged = new Map<string, { model: string; change(): Promise<void> }>()
  mock.module(new URL('../lib/tenant-data/factory-thread-runs.ts',import.meta.url).href,{ namedExports:{
    ...reviewers, readThreadReviewer: async (...args: Parameters<typeof reviewers.readThreadReviewer>) => {
      const result = await reviewers.readThreadReviewer(...args)
      const fixture = afterCreditsStaged.get(args[2])
      if (fixture && result.rows[0]?.creditsModel === fixture.model) {
        afterCreditsStaged.delete(args[2])
        await fixture.change()
      }
      return result
    },
  } })
  const { resolveModelDispatch } = await import('../lib/model-dispatch')
  const { chooseLocalRunModel } = await import('../lib/computer/run-model')
  const { queueRun } = await import('../lib/agent-runs')
  const { persistRunCompletion } = await import('../lib/run-publications')
  const { recoverProviderFailure, providerContinuationMatches } = await import('../lib/run-provider-fallback')
  const { providerContinuationNote } = await import('../lib/run-retry')
  const { hashDeviceToken } = await import('../lib/device-link')
  const githubCredentials = await import('../lib/github/machine-credential')
  const syntheticGitHub = new Map<string,'checkout'|'unavailable'>()
  mock.module(new URL('../lib/github/machine-credential.ts',import.meta.url).href,{ namedExports:{
    githubMachineConfigured: (userId: string) => syntheticGitHub.has(userId) || githubCredentials.githubMachineConfigured(userId),
    githubMachineCredential: async (...args: Parameters<typeof githubCredentials.githubMachineCredential>) => {
      const [userId,options] = args
      const mode = syntheticGitHub.get(userId)
      if (!mode) return githubCredentials.githubMachineCredential(...args)
      if (options?.readOnly && mode==='unavailable') {
        const { GitHubAccessError } = await import('../lib/github/user-access-error')
        throw new GitHubAccessError('githubNotConfigured',503)
      }
      return { token:options?.readOnly ? 'fixture-scoped-checkout' : 'fixture-ordinary',expiresAt:null }
    },
  } })
  const claimRoute = await import('../app/v1/devices/[deviceId]/runs/[runId]/claim/route')
  const users: string[] = []
  t.after(async () => {
    await coordinator.flush()
    for (const name of names) {
      const value = saved.get(name)
      if (value === undefined) delete process.env[name]; else process.env[name] = value
    }
    try {
      await pool.query('DELETE FROM factory_tasks WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM coordinator_events WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM model_api_key_runs m USING agent_runs r WHERE r.id=m."runId" AND r."userId" = ANY($1)', [users])
      await pool.query('DELETE FROM byos_native_runs n USING agent_runs r WHERE r.id=n."runId" AND r."userId" = ANY($1)', [users])
      await pool.query('DELETE FROM run_publications WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM run_tokens t USING agent_runs r WHERE r.id=t."runId" AND r."userId" = ANY($1)', [users])
      await pool.query('DELETE FROM run_messages WHERE "userId" = ANY($1)', [users])
      await pool.query('UPDATE agent_runs SET "retryOf"=NULL,"continuesRunId"=NULL WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM agent_runs WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM model_order_entries WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM model_order_settings WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM factory_agent_profile_versions WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM factory_agent_profiles WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM bot_model_choices WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM model_api_keys WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM byos_bindings WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM byos_connections WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM device_tokens WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM agents WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM device_repos WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM devices WHERE "ownerId" = ANY($1)', [users])
      await pool.query('DELETE FROM repository_settings WHERE "userId" = ANY($1)', [users])
    } finally {
      await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
    }
    assert.equal(unexpectedFetches,0,'only the synthetic paid-model catalogue stub is reachable')
  })

  type Harness = 'claude_code' | 'codex'
  type Entry = { harness: Harness; model: string; source: { kind: 'api_key'; keyId: string } }
  const harnesses = (items: Harness[]) => JSON.stringify(items.map(harness => ({ harness, installed: true, toolApproval: true })))
  const models = (ids: string[]) => (async () => Response.json({ data: ids.map(id => ({ id })) })) as typeof fetch
  const addKey = (ownerId: string, provider: 'anthropic' | 'openai' | 'deepseek', listed: string[]) =>
    keys.addApiKey(pool, ownerId, { provider, apiKey: `sk-${randomBytes(16).toString('hex')}` }, { env: process.env, fetch: models(listed) })
  const entry = (harness: Harness, model: string, keyId: string): Entry => ({ harness, model, source: { kind: 'api_key', keyId } })
  const person = async (label: string) => {
    const id = await seedUser(pool, label)
    users.push(id)
    const ws = await seedWorkspace(pool, id, [{ userId: id, role: 'admin' }])
    const botId = await seedBoundBot(pool, ws.id, id)
    const remote = `https://github.com/mikka-ci/provider-fallback-${randomUUID()}.git`
    await recordPushGrant(pool, id, normalizeRepository(remote).key)
    const deviceId = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"protocolVersion","lastSeenAt",harnesses,"sessionOpenedAt")
      VALUES ($1,$2,'Laptop','local',true,$3,now(),$4,now())`, [deviceId, id, DAEMON_PROTOCOL_VERSION, harnesses(['claude_code', 'codex'])])
    const agents: Record<Harness, string> = { claude_code: randomUUID(), codex: randomUUID() }
    for (const [harness, agentId] of Object.entries(agents))
      await pool.query('INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,$4,$5)', [agentId, id, deviceId, harness, `${harness}-${agentId.slice(0, 8)}`])
    const token = `synthetic-${randomUUID()}`
    await pool.query('INSERT INTO device_tokens (id,"userId","tokenHash") VALUES ($1,$2,$3)', [randomUUID(), id, hashDeviceToken(token)])
    return { id, workspaceId: ws.id, botId, remote, deviceId, agents, token }
  }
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
  const task = async (person: Person) => {
    const issueId = await seedIssue(pool, person.id, person.workspaceId)
    await pool.query('UPDATE issues SET content=$2 WHERE id=$1', [issueId, JSON.stringify({ type: 'doc', attrs: { mikka: { number: Math.floor(Math.random() * 1e6) + 1 } } })])
    return issueId
  }
  const running = async (p: Person, harness: Harness = 'claude_code', options: { asked?: string; pinned?: boolean } = {}) => {
    // Omitting `asked` is what makes a normal chooser preference-driven. The
    // required model argument to queueRun alone would mean an explicit pick.
    const selected = await chooseLocalRunModel(pool, scope(p), { id: p.agents[harness], deviceId: p.deviceId, harness }, options.asked)
    assert.ok(!('error' in selected), JSON.stringify(selected))
    const { runId } = await queueRun(p.id, {
      issueId: await task(p), agentId: p.agents[harness], repo: p.remote, ...selected,
      ...(options.pinned ? { pinnedDeviceId: p.deviceId } : {}),
    }, p.botId)
    // Device lifecycle fields are the only run fields seeded after admission.
    await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"worktreePath"=$3,
      "startedAt"=now(),"leaseExpiresAt"=now()+interval '5 minutes' WHERE id=$1`, [runId, `session-${runId}`, `/tmp/provider-${runId}`])
    return runId
  }
  const routedSelection = async (p: Person, model: string, issueId: string, profileId?: string, harness: Harness = 'claude_code') => {
    const { resolveAgentProfileDispatch } = await import('../lib/factory/agent-profile')
    const picked = await resolveAgentProfileDispatch(pool, scope(p), { issueId, stage: 'execute', location: 'local',
      deviceId: p.deviceId, defaultHarness: harness, ...(profileId ? { profileId } : { defaultOnly: true }) })
    const target = picked.target
    assert.equal(target.kind, 'device')
    if (target.kind !== 'device') assert.fail('The fixture must select its real local executor')
    assert.equal(target.model, model)
    assert.equal(target.entry.source.kind, 'api_key')
    if (target.entry.source.kind !== 'api_key') assert.fail('The fixture must select its admitted key')
    return { model: target.model,
      apiKeyId: target.entry.source.keyId, agentProfile: picked.agentProfile,
      modelDispatch: { mode: 'preference' as const, location: 'local' as const, entry: target.entry } }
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
        ...(syntheticGitHub.has(p.id) ? { [RUN_CREDENTIALS_HEADER]:'1' } : {}),
        ...(options.standalone ? { [STANDALONE_THREAD_HEADER]: '1' } : {}),
        ...(options.snapshot ? { [POLICY_SNAPSHOT_HEADER]: POLICY_SNAPSHOT_VERSION } : {}) },
    }), { params: Promise.resolve({ deviceId: p.deviceId, runId }) })
    const body = await response.text()
    assert.equal(response.status, 200, `Claim HTTP ${response.status}: ${response.ok ? "" : body}`)
    return options.standalone ? runAssignmentSchema.parse(JSON.parse(body)) : JSON.parse(body)
  }
  const balance: ProviderFailure = { kind: 'balance', retryable: false, status: 402, code: 'payment_required' }
  const twoModels = async (label: string, sameHarness = false) => {
    const p = await person(label)
    const first = await addKey(p.id, 'anthropic', ['fixture-claude-a'])
    // A preset allows one key per owner; a second Anthropic key would replace
    // A. DeepSeek is a distinct credential that also serves Claude Code.
    const second = await addKey(p.id, sameHarness ? 'deepseek' : 'openai', ['fixture-model-b'])
    const entries = [entry('claude_code', 'fixture-claude-a', first.id), entry(sameHarness ? 'claude_code' : 'codex', 'fixture-model-b', second.id)]
    await preferences(p, entries)
    return { p, first, second, entries }
  }

  await t.test('authenticated Desktop owner can read admitted Factory Work Thread detail', async () => {
    const { p, entries } = await twoModels('factory-desktop-detail')
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const { auth } = await import('../lib/auth')
    const { POST } = await import('../app/api/desktop/rpc/route')
    const adapter = (await auth.$context).internalAdapter
    const session = await adapter.createSession(p.id)
    assert.ok(session?.token)
    async function rpc(action: string, args: unknown[], token = session!.token, workspaceId = p.workspaceId) {
      const request = new Request('https://mikka.test/api/desktop/rpc', {
        method: 'POST', headers: {
          authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-mikka-workspace-id': workspaceId,
        }, body: JSON.stringify({ version: 1, action, args }),
      })
      const scope = createRequestScope(request)
      try { return await runRequestScope(scope, () => POST(request)) } finally { await scope.after.finish() }
    }
    const started = await rpc('agents.startThread', [{
      expectedOwnerId: p.id, expectedWorkspaceId: p.workspaceId, requestId: randomUUID(),
      message: 'Explain this repository.', outcome: 'answer', repositoryKey: normalizeRepository(p.remote).key,
      machine: { kind: 'device', deviceId: p.deviceId, agentId: p.agents.codex },
      model: { id: entries.find(entry => entry.harness === 'codex')!.model },
    }])
    assert.equal(started.status, 200, await started.clone().text())
    const { result: { threadId } } = await started.json() as { result: { threadId: string } }
    const { rows: [work] } = await pool.query(`SELECT stage,status,reason,"issueId" FROM factory_tasks WHERE thread_id=$1`, [threadId])
    assert.ok(work && work.issueId === null && work.stage === 'execute' && work.status === 'running')
    const detail = await rpc('agents.getIssueThread', [null, threadId])
    assert.equal(detail.status, 200, 'admitted Work Thread detail via ordinary owner RPC: ' + await detail.clone().text())
    assert.deepEqual((await detail.json()).result.factoryWork, {
      stage: 'execute', status: 'running', reason: work.reason, pullRequestUrl: null,
    })
    const other = await person('factory-desktop-detail-other')
    const otherSession = await adapter.createSession(other.id)
    assert.ok(otherSession?.token)
    for (const [token, workspaceId] of [[otherSession.token, other.workspaceId], [session.token, other.workspaceId]]) {
      const denied = await rpc('agents.getIssueThread', [null, threadId], token, workspaceId)
      assert.ok([400, 403, 404].includes(denied.status))
      const body = await denied.json()
      assert.ok(['runNotFound', 'workspaceAccessDenied'].includes(body.error?.code))
      assert.equal(Object.hasOwn(body, 'result'), false)
    }
  })

  await t.test('a requested PR from a repo-backed standalone Thread is read back once; chat is never a publication', async scenario => {
    const { p, entries } = await twoModels('thread-pull')
    const { startStandaloneThread } = await import('../lib/threads/standalone')
    const { sendThreadMessage } = await import('../lib/thread-continue')
    const { publishRunResult } = await import('../lib/run-publications')
    const key = normalizeRepository(p.remote).key
    const { readThreadFactoryWork } = await import('../lib/factory/thread-work')
    const admission = {
      expectedOwnerId:p.id, expectedWorkspaceId:p.workspaceId, requestId:randomUUID(), message:'Explain this codebase.',
      machine:{ kind:'device' as const, deviceId:p.deviceId, agentId:p.agents.codex }, model:{id:entries.find(e => e.harness === 'codex')!.model},
      repositoryKey:key, outcome:'answer' as const,
    }
    const { createPersonalAccessToken } = await import('../lib/tokens/store')
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const { auth } = await import('../lib/auth')
    const api = (await import('../app/api/v1/threads/route')).POST
    const rpc = (await import('../app/api/desktop/rpc/route')).POST
    const [{ token: readOnly }, { token: writable }, session] = await Promise.all([
      createPersonalAccessToken(p.id, p.workspaceId, { name:'Read fixture', scopes:['threads:read'] }),
      createPersonalAccessToken(p.id, p.workspaceId, { name:'Write fixture', scopes:['threads:write'] }),
      (await auth.$context).internalAdapter.createSession(p.id),
    ])
    assert.ok(session?.token)
    const { expectedOwnerId:_owner, expectedWorkspaceId:_workspace, ...apiInput } = admission
    async function call(path: string, handle: (request: Request) => Promise<Response>, token: string, input: unknown, method: 'POST' | 'PATCH' = 'POST') {
      const url = 'https://mikka.test'+path
      const headers = { authorization:'Bearer '+token, 'content-type':'application/json', 'x-mikka-workspace-id':p.workspaceId }
      const body = JSON.stringify(input)
      const request = method==='PATCH'
        ? new Request(url, { method:'PATCH',headers:{ ...headers,origin:'https://mikka.test' },body })
        : new Request(url, { method:'POST',headers,body })
      const scope = createRequestScope(request)
      try { return await runRequestScope(scope, () => handle(request)) } finally { await scope.after.finish() }
    }
    const startApi = (token: string, message = apiInput.message) =>
      call('/api/v1/threads',api,token,{ ...apiInput, botId:null, message })
    const action = (name: string, input: unknown) =>
      call('/api/desktop/rpc',rpc,session.token,{ version:1, action:name, args:[input] })
    assert.equal((await startApi(readOnly)).status,403)
    const [viaApi, viaRpc] = await Promise.all([startApi(writable),action('agents.startThread',admission)])
    assert.equal(viaApi.status,202,await viaApi.clone().text())
    assert.equal(viaRpc.status,200,await viaRpc.clone().text())
    const left = await viaApi.json()
    const right = (await viaRpc.json()).result
    const { threadId: answerThreadId } = left
    assert.equal(right.threadId, answerThreadId)
    assert.deepEqual([left.duplicate,right.duplicate].sort(),[false,true])
    assert.equal((await startApi(writable,'A different request')).status,400)
    const {rows:[factoryAdmission]}=await pool.query(`SELECT t.id,t.stage,t.status,t."issueId",a.position
      FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE t.thread_id=$1`,[answerThreadId])
    assert.equal(factoryAdmission.issueId,null)
    assert.equal(factoryAdmission.stage,'execute')
    assert.equal(factoryAdmission.status,'running')
    assert.equal(factoryAdmission.position,1)
    const { rows: [root] } = await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1 AND "userId"=$2', [answerThreadId, p.id])
    async function start(id: string, expectedThread: string) {
      const a = await claim(p, id, { standalone:true }); assert.equal(a.issueId, null); assert.equal(a.threadId, expectedThread)
      assert.ok(a.remoteUrl); assert.equal(normalizeRepository(a.remoteUrl!).key, key)
      const started = await (await import('../app/v1/runs/[runId]/route')).PATCH(new Request('https://mikka.test/v1/runs/'+id, {
        method:'PATCH', headers:{ 'x-mikka-device-session':'1', 'x-mikka-client-version':MIN_DAEMON_VERSION, authorization:'Bearer '+p.token, 'content-type':'application/json' },
        body:JSON.stringify({state:'running', sessionId:randomUUID()}) }), {params:Promise.resolve({runId:id})})
      assert.equal(started.ok,true)
      return a
    }
    const report = { ...emptyRunReport('Done'), safePoint:{session:'exited' as const,checkpoint:'unavailable' as const,observedAt:new Date().toISOString()} }
    syntheticGitHub.set(p.id,'checkout')
    const answer = await start(root.id, answerThreadId)
    assert.equal(answer.github?.token,'fixture-scoped-checkout')
    assert.equal(answer.policy?.readOnly,true)
    assert.equal(answer.policy?.permissions.git_push,'deny')
    assert.equal(answer.pushBranch,undefined)
    // A real visible answer remains a deliverable without a redundant model summary.
    await pool.query('INSERT INTO run_chunks(id,"runId",seq,chunk) VALUES($1,$2,0,$3)', [randomUUID(),root.id,JSON.stringify({type:'text-delta',delta:'The repository uses a native factory pipeline.'})])
    assert.equal((await persistRunCompletion(p.id,root.id,{stopReason:'turn_ended',report:{...report,summary:''}},p.deviceId))?.publicationPending,false)
    assert.equal((await pool.query('SELECT 1 FROM run_publications WHERE "runId"=$1',[root.id])).rowCount,0)
    const outcome = (id:string, workspaceId = p.workspaceId) => readThreadFactoryWork(pool,{userId:p.id,workspaceId,runId:id})
    assert.equal((await outcome(root.id))?.status,'passed')
    assert.equal(await outcome(root.id,randomUUID()),null)
    const follow = await action('agents.replyToThread',{
      threadId:answerThreadId, expectedOwnerId:p.id, expectedWorkspaceId:p.workspaceId,
      requestId:randomUUID(), text:'Explain the related test coverage.',
    })
    assert.equal(follow.status,200,await follow.clone().text())
    const reply = (await follow.json()).result
    assert.equal(reply.continued,true)
    const { rows: admittedTurns } = await pool.query(`SELECT r.id,r."issueId" FROM factory_tasks t JOIN factory_attempts a
      ON a.id=t."attemptId" JOIN agent_runs r ON r.id=a."runId" WHERE t.thread_id=$1 AND t."userId"=$2 ORDER BY r."createdAt",r.id`,[answerThreadId,p.id])
    assert.equal(admittedTurns.length,2)
    assert.deepEqual(new Set(admittedTurns.map(turn=>turn.id)),new Set([root.id,reply.runId]))
    assert.ok(admittedTurns.every(turn=>turn.issueId===null))
    syntheticGitHub.set(p.id,'unavailable')
    const followUp = await start(reply.runId, answerThreadId)
    assert.equal(followUp.github,undefined,'no ordinary credential replaces an unavailable restricted checkout')
    assert.equal(followUp.policy?.readOnly, true)
    syntheticGitHub.set(p.id,'checkout')
    await pool.query('INSERT INTO run_chunks(id,"runId",seq,chunk) VALUES($1,$2,0,$3)', [randomUUID(), reply.runId,
      JSON.stringify({ type:'text-delta', delta:'The integration tests cover Working Thread admission and PR delivery.' })])
    assert.equal((await persistRunCompletion(p.id,reply.runId,{stopReason:'turn_ended',report:{...report,summary:''}},p.deviceId))?.publicationPending,false)
    assert.deepEqual(await outcome(reply.runId), { stage:'execute',status:'passed',
      reason:'The requested answer is available in the Thread.',pullRequestUrl:null })
    // A different accepted objective selects the existing typed code route; an
    // untyped follow-up cannot silently upgrade the answer's frozen policy.
    const {threadId}=await startStandaloneThread({id:p.id},p.workspaceId,{...admission,requestId:randomUUID(),
      message:'Implement the change and open a pull request.',outcome:'pull_request'})
    const {rows:[{id:runId}]}=await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1 AND "userId"=$2',[threadId,p.id])
    const producer = await start(runId,threadId)
    assert.notEqual(producer.policy?.readOnly,true)
    assert.equal(producer.github?.token,'fixture-ordinary')
    const head='a'.repeat(40), url='https://github.com/'+key.slice('v2/github.com/'.length)+'/pull/77', branch=threadPullIdentity(threadId).branch
    const submitted = {stopReason:'submitted' as const,report:{...report, existingThreadPull:{number:77,head}}}
    assert.equal((await persistRunCompletion(p.id,runId,submitted,p.deviceId))?.publicationPending,true)
    await persistRunCompletion(p.id,runId,{...submitted,report:{...report,existingThreadPull:{number:99,head}}},p.deviceId)
    let calls=0
    const open: Parameters<typeof publishRunResult>[1] = async input => {
      calls++
      assert.deepEqual(input.threadPull,{threadId,number:77}); assert.equal(input.issueId,null)
      assert.equal(input.userId,p.id); assert.equal(input.commit,head); assert.equal(input.remoteKey,key); assert.equal(input.branch,branch)
      assert.equal(input.existingOnly,true); assert.equal(input.allowCreate,false); assert.ok(!input.autoMerge)
      if (calls===1) throw new (await import('../lib/github/run-pull-request')).PublicationError('github_unavailable',true)
      if (calls===2) await pool.query('UPDATE run_publications SET "leaseExpiresAt"=now() WHERE "runId"=$1',[runId])
      return {url,state:'open',branch,headSha:head}
    }
    assert.deepEqual(await publishRunResult(runId,open),{done:false})
    // A read arriving after a worker loses its lease cannot block the next worker.
    assert.deepEqual(await publishRunResult(runId,open),{done:false})
    assert.equal((await pool.query('SELECT status FROM run_publications WHERE "runId"=$1',[runId])).rows[0].status,'processing')
    assert.deepEqual(await publishRunResult(runId,open),{done:true})
    assert.deepEqual(await publishRunResult(runId,open),{done:true}); assert.equal(calls,3)
    const { rows: [pub] } = await pool.query('SELECT * FROM run_publications WHERE "runId"=$1',[runId])
    assert.equal(pub.issueId,null); assert.equal(pub.thread_id,threadId); assert.equal(pub.pullRequest.url,url); assert.equal(pub.status,'published')
    assert.deepEqual(await outcome(runId), { stage:'review',status:'pending',
      reason:'Verified the existing pull request. Independent review is still required.',pullRequestUrl:url })
    const { rows: reviewAttempts } = await pool.query(`SELECT a.stage,a.status FROM factory_attempts a
      JOIN factory_tasks t ON t.id=a."taskId" JOIN factory_candidates c ON c.id=t."candidateId"
      WHERE c."runId"=$1 ORDER BY a.position`, [runId])
    assert.deepEqual(reviewAttempts,[{stage:'execute',status:'passed'},{stage:'review',status:'pending'}])
    await addFactoryVisualEvidence(pool,runId)
    const { sweepFactoryWatchdog } = await import('../lib/factory/watchdog')
    async function anotherCandidate(number: number) {
      const { threadId } = await startStandaloneThread({ id:p.id },p.workspaceId,{ ...admission,
        requestId:randomUUID(),message:'Open a separate follow-up pull request.',outcome:'pull_request' })
      const { rows:[producer] } = await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1',[threadId])
      await start(producer.id,threadId)
      assert.equal((await persistRunCompletion(p.id,producer.id,{ ...submitted,
        report:{ ...report,existingThreadPull:{ number,head } } },p.deviceId))?.publicationPending,true)
      assert.deepEqual(await publishRunResult(producer.id,async input => {
        assert.deepEqual(input.threadPull,{ threadId,number })
        return { url:url.replace(/77$/,String(number)),state:'open',branch:threadPullIdentity(threadId).branch,headSha:head }
      }),{ done:true })
      await addFactoryVisualEvidence(pool,producer.id)
      return threadId
    }
    const laterThread = await anotherCandidate(78)

    // The recovery worker scans a shared, bounded batch. Give our rows an
    // isolated synthetic clock so earlier tests' real-time rows cannot compete.
    const now = Date.UTC(2001,0,1)
    await pool.query('UPDATE factory_tasks SET "updatedAt"=$2 WHERE thread_id=$1',[threadId,new Date(now-120_000)])
    await pool.query('UPDATE factory_tasks SET "updatedAt"=$2 WHERE thread_id=$1',[laterThread,new Date(now-59_500)])
    const reviewState = async (id: string) => (await pool.query(`SELECT t.status,t.reason,t.revision,a.id AS "attemptId",a.status AS "attemptStatus",a."runId",
      a.output->'threadReviewRoute' AS "reviewRoute",
      (SELECT count(*)::int FROM factory_events e WHERE e."taskId"=t.id AND e.request->>'stage'='review'
        AND e.result->>'status'='blocked') AS "blockedCount",
      (SELECT e.result FROM factory_events e WHERE e."taskId"=t.id AND e.request->>'kind'='task_watchdog'
        AND e.request->>'attemptId'=t."attemptId"::text) AS watchdog
      FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId"
      WHERE t.thread_id=$1 AND t.stage='review'`,[id])).rows[0]
    let failures = 0
    const unavailable = new Proxy(appPool,{ get(target,key) {
      if (key==='query') return (...args: unknown[]) => {
        if (typeof args[0]==='string' && args[0].startsWith('SELECT t."workspaceId"') &&
          args[0].includes('JOIN factory_candidates c') && Array.isArray(args[1]) && args[1].includes(runId)) {
          failures++
          return Promise.reject(new Error('temporary review workspace lookup failure'))
        }
        return Reflect.apply(target.query,target,args)
      }
      const value=Reflect.get(target,key,target)
      return typeof value==='function' ? value.bind(target) : value
    } })
    assert.equal((await sweepFactoryWatchdog(unavailable,undefined,new Date(now))).failed,1)
    const deferred = await reviewState(threadId)
    assert.equal(deferred.status,'pending')
    assert.equal(deferred.runId,null)
    assert.equal((await reviewState(laterThread)).status,'pending')
    await sweepFactoryWatchdog(unavailable,undefined,new Date(now+1000))
    assert.equal(failures,1,'a failed earliest review stays out of the next scan during backoff')
    assert.equal((await reviewState(laterThread)).status,'running','a later due review still dispatches')
    assert.equal(deferred.watchdog?.tries,1)
    assert.equal(deferred.watchdog?.nextAt,new Date(now+120_000).toISOString())
    // The same attempt, not a replacement review, becomes eligible when the
    // short retry delay expires and the dependency is restored.
    const retryAt = new Date(Date.parse(deferred.watchdog.nextAt)+1)
    await sweepFactoryWatchdog(appPool,undefined,retryAt)
    const resumed = await reviewState(threadId)
    assert.equal(resumed.status,'running')
    assert.ok(resumed.runId)
    await sweepFactoryWatchdog(appPool,undefined,retryAt)
    assert.equal((await reviewState(threadId)).runId,resumed.runId)
    const {rows:[review]}=await pool.query(`SELECT a."runId" FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id
      JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id WHERE c."runId"=$1 AND t.stage='review' AND t.status='running'`, [runId])
    assert.ok(review?.runId && review.runId !== runId,'The existing Factory watchdog dispatches a separate reviewer')
    assert.equal((await outcome(review.runId))?.pullRequestUrl,url)
    const check = await start(review.runId,threadId)
    assert.equal(check.github?.token,'fixture-scoped-checkout')
    assert.equal(check.kind,'acceptance')
    assert.equal(check.baseBranch,head)
    assert.equal(check.factoryCheck?.stage,'review')
    assert.equal(check.policy?.readOnly,true)
    assert.equal(check.pushBranch,undefined)
    assert.equal(runAssignmentSchema.safeParse({...check,pushBranch:branch}).success,false)
    assert.equal(runAssignmentSchema.safeParse({...check,policy:{...check.policy,readOnly:false}}).success,false)
    await persistRunCompletion(p.id,review.runId,{stopReason:'submitted',report:{ ...report,
      check:{sha:head,readOnly:true}, reviewVerdict:'passed',criteria:[{text:'The fixed candidate matches the change',passed:true,evidence:'Reviewed the fixture at its admitted head.'}],
    }},p.deviceId)
    const handoff=await outcome(runId)
    assert.equal(handoff?.stage,'approval')
    assert.equal(handoff?.status,'pending')
    assert.equal(handoff?.pullRequestUrl,url)

    for (const [number,missing,prerequisite] of [
      [79,'harness','agentHarnessMissing'],[80,'device','factoryCheckBindingMismatch'],[81,'producer','factoryCheckBindingMismatch'],
    ] as const) {
      const unavailable = await anotherCandidate(number)
      if (missing==='harness') await pool.query("UPDATE devices SET harnesses='[]'::jsonb WHERE id=$1",[p.deviceId])
      else if (missing==='device') await pool.query('UPDATE devices SET enabled=false WHERE id=$1',[p.deviceId])
      else await pool.query('DELETE FROM agent_runs WHERE thread_id=$1 AND "userId"=$2',[unavailable,p.id])
      try {
        await pool.query('UPDATE factory_tasks SET "updatedAt"=$2 WHERE thread_id=$1',[unavailable,retryAt])
        await sweepFactoryWatchdog(appPool,undefined,new Date(retryAt.getTime()+61_000))
        const blocked = (await pool.query('SELECT status,reason FROM factory_tasks WHERE thread_id=$1',[unavailable])).rows[0]
        assert.deepEqual(blocked,{ status:'blocked',reason:`Independent check prerequisite unavailable: ${prerequisite}` })
        assert.equal((await reviewState(unavailable)).runId,null,'no independent run is admitted without its prerequisite')
      } finally {
        await pool.query('UPDATE devices SET enabled=true,harnesses=$2 WHERE id=$1',[p.deviceId,harnesses(['claude_code','codex'])])
      }
    }

    const { PATCH: patchReviewSettings } = await import('../app/api/settings/workspace/[workspaceId]/route')
    const offeredModel = admission.model.id
    const offeredKey = entries.find(item => item.model===offeredModel)!.source.keyId
    const completeModels = (ids: string[]): typeof fetch => async () => Response.json({data:ids.map(id=>({id})),has_more:false})
    const chooseModelAvailability = async (modelId: string, enabled: boolean) => (await import('../lib/enabled-models')).changeEnabledModels(
      pool,scope(p),offeredKey,{ kind:'model',modelId,enabled })
    const enableModel = (modelId: string) => chooseModelAvailability(modelId,true)
    const selectReviewModel = async (model: string) => {
      const response = await call('/api/settings/workspace/'+p.workspaceId, request =>
        patchReviewSettings(request,{params:Promise.resolve({workspaceId:p.workspaceId})}),session.token,
      { values:{ codeReviewModel:model } },'PATCH')
      assert.equal(response.status,200,await response.clone().text())
    }
    const makeReviewDue = (id: string, sweepAt: Date) => pool.query('UPDATE factory_tasks SET "updatedAt"=$2 WHERE thread_id=$1',
      [id,new Date(sweepAt.getTime()-61_000)])
    const resolveReviewModel = (model: string) => resolveModelDispatch(pool,{ ownerId:p.id,workspaceId:p.workspaceId,botId:null },
      { harness:'codex',model },'local',p.deviceId,{ harness:'codex',agentId:p.agents.codex,
        skipCatalogueRefresh:true,probeQuota:false,bindSubscription:false,confirmExplicitCatalogueRefusal:true })

    const assertCataloguePending = async (threadId: string) => {
      const pending = await reviewState(threadId)
      assert.equal(pending.status,'pending')
      assert.equal(pending.blockedCount,0)
      assert.equal(pending.runId,null)
      const {rows:[candidate]} = await pool.query(`SELECT c."runId" FROM factory_candidates c
        JOIN factory_tasks t ON t."candidateId"=c.id AND t.id=c."taskId" WHERE t.thread_id=$1`,[threadId])
      assert.match((await outcome(candidate.runId))?.reason ?? '',/Refresh Models & Subscriptions or choose an available model/i)
      return pending
    }

    await scenario.test('an unoffered workspace review model blocks once, while a transient outage retries', async () => {
      const missingModelThread = await anotherCandidate(82)
      const temporaryModelThread = await anotherCandidate(83)
      const modelSweep = new Date(retryAt.getTime()+240_000)
      try {
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel]) })
        await selectReviewModel('fixture-review-model-no-longer-offered')
        await makeReviewDue(missingModelThread,modelSweep)
        assert.equal((await sweepFactoryWatchdog(appPool,undefined,modelSweep)).blocked,1)
        const blocked = await reviewState(missingModelThread)
        assert.equal(blocked.status,'blocked')
        assert.equal(blocked.attemptStatus,'blocked')
        assert.equal(blocked.runId,null,'never substitute an available model for the explicit review selection')
        assert.match(blocked.reason,/Code review model.*choose an available model/i)
        assert.equal(blocked.blockedCount,1)
        assert.equal(blocked.watchdog,null,'a definitive configuration failure does not enter the retry loop')

        // An authorized provider can still offer its model while a recent
        // native run reports an outage. Exercise that report and the real
        // resolver before restarting the same review attempt.
        await selectReviewModel(offeredModel)
        const { threadId: transientProbeThread } = await startStandaloneThread({id:p.id},p.workspaceId,
          { ...admission,requestId:randomUUID(),message:'Read the fixture repository.',outcome:'answer' })
        const { rows:[transientProbe] } = await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1',[transientProbeThread])
        const probeAssignment = await start(transientProbe.id,transientProbeThread)
        assert.equal(probeAssignment.model,offeredModel)
        await end(p,transientProbe.id,{ kind:'unavailable',retryable:true,status:503,code:'server_error' })
        const target = await resolveModelDispatch(pool,{ ownerId:p.id,workspaceId:p.workspaceId,botId:null },
          { harness:'codex',model:offeredModel },'local',p.deviceId,{ harness:'codex',agentId:p.agents.codex,skipCatalogueRefresh:true })
        assert.equal(target.kind==='none' && target.reason,'pickedUnavailable','the admitted catalogue still lists the model')

        await makeReviewDue(temporaryModelThread,modelSweep)
        assert.equal((await sweepFactoryWatchdog(appPool,undefined,modelSweep)).failed,1)
        const temporary = await reviewState(temporaryModelThread)
        assert.equal(temporary.status,'pending')
        assert.equal(temporary.attemptStatus,'pending')
        assert.equal(temporary.runId,null)
        assert.equal(temporary.blockedCount,0)
        assert.equal(temporary.watchdog?.tries,1)
        assert.equal(temporary.watchdog?.nextAt,new Date(modelSweep.getTime()+120_000).toISOString())
        await sweepFactoryWatchdog(appPool,undefined,new Date(modelSweep.getTime()+1_000))
        assert.deepEqual(await reviewState(temporaryModelThread),temporary,'no retry before the existing backoff')

        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:models([offeredModel]) })
        const modelRetryAt = new Date(Date.parse(temporary.watchdog.nextAt)+1)
        assert.equal((await sweepFactoryWatchdog(appPool,undefined,modelRetryAt)).recovered,1)
        const recovered = await reviewState(temporaryModelThread)
        assert.equal(recovered.status,'running')
        assert.equal(recovered.attemptId,temporary.attemptId)
        assert.ok(recovered.runId)
        assert.equal((await start(recovered.runId,temporaryModelThread)).model,offeredModel)
        await sweepFactoryWatchdog(appPool,undefined,modelRetryAt)
        assert.equal((await reviewState(temporaryModelThread)).runId,recovered.runId)
        assert.deepEqual(await reviewState(missingModelThread),blocked,'a permanent refusal produces one stable receipt')
      } finally {
        await selectReviewModel('')
      }
    })

    await scenario.test('a formerly offered reviewer model blocks only after a verified complete catalogue removes it', async () => {
      const goneThread = await anotherCandidate(84)
      const sweepAt = new Date(retryAt.getTime()+480_000)
      const kept = 'fixture-catalogue-model-still-offered'
      try {
        await selectReviewModel(offeredModel)
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([kept]) })
        // A failed later read is not a current affirmative catalogue.
        const unavailable: typeof fetch = async () => new Response(null,{status:503})
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:unavailable })
        await makeReviewDue(goneThread,sweepAt)
        await sweepFactoryWatchdog(appPool,undefined,sweepAt)
        const noResponse = await assertCataloguePending(goneThread)

        // This otherwise healthy response explicitly says later models exist.
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:async () =>
          Response.json({data:[{id:kept}],has_more:true,last_id:'opaque-next-page'}) })
        const afterFailure = new Date(Date.parse(noResponse.watchdog.nextAt)+1)
        await sweepFactoryWatchdog(appPool,undefined,afterFailure)
        const partial = await assertCataloguePending(goneThread)
        assert.equal(partial.attemptId,noResponse.attemptId)
        assert.equal(partial.watchdog.tries,2)

        const healthy = await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([kept]) })
        assert.deepEqual([healthy.modelsError,healthy.models],[null,[kept]])
        const selected = { harness:'codex' as const,model:offeredModel }
        const source = { kind:'api_key' as const,keyId:offeredKey }
        assert.equal(await order.providerModelCatalogue(pool,scope(p),selected,source),'absent')
        const target = await resolveReviewModel(offeredModel)
        assert.deepEqual(target.kind==='none' && [target.reason,target.catalogueRefusal],['pickedUnavailable','modelGone'])
        const due = new Date(Date.parse(partial.watchdog.nextAt)+1)
        assert.equal((await sweepFactoryWatchdog(appPool,undefined,due)).blocked,1)
        const blocked = await reviewState(goneThread)
        assert.equal(blocked.attemptId,partial.attemptId)
        assert.equal(blocked.attemptStatus,'blocked')
        assert.equal(blocked.status,'blocked')
        assert.equal(blocked.runId,null,'a verified removal is not a different model')
        assert.match(blocked.reason,/Code review model.*choose an available model/i)
        assert.equal(blocked.blockedCount,1)
        await sweepFactoryWatchdog(appPool,undefined,new Date(due.getTime()+300_000))
        assert.deepEqual(await reviewState(goneThread),blocked)
      } finally {
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel]) })
        await selectReviewModel('')
      }
    })

    await scenario.test('stale or failed same-epoch subscription discovery keeps a review eligible to recover', async () => {
      const unknownThread = await anotherCandidate(85)
      const model = 'fixture-review-before-current-catalogue'
      const connection = randomUUID()
      const { ExecutionSettings } = await import('../lib/execution-settings')
      const settings = new ExecutionSettings(appPool)
      const selection = {ownerId:p.id,workspaceId:p.workspaceId}
      const sweepAt = new Date(retryAt.getTime()+960_000)
      await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog")
        VALUES ($1,$2,$3,'codex','connected',2,$4,$5,$4,$6)`,
      [connection,p.id,p.workspaceId,`fixture-${connection}`,'a'.repeat(64),JSON.stringify({revision:'1',models:[model]})])
      try {
        await selectReviewModel(model)
        await makeReviewDue(unknownThread,sweepAt)
        await sweepFactoryWatchdog(appPool,undefined,sweepAt)
        const pending = await assertCataloguePending(unknownThread)

        // Subscription reports have no complete-page proof. An earlier
        // apparent omission remains cached after a same-revision failure.
        await settings.refreshBotModels(selection,connection,async () => [])
        await assert.rejects(settings.refreshBotModels(selection,connection,async () => { throw new Error('fixture request unavailable') }))
        const due = new Date(Date.parse(pending.watchdog.nextAt)+1)
        await sweepFactoryWatchdog(appPool,undefined,due)
        const stillPending = await assertCataloguePending(unknownThread)
        assert.equal(stillPending.attemptId,pending.attemptId)
        assert.equal(stillPending.watchdog.tries,2)

        // A positive authorized offer restores the same still-pending work.
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel,model]) })
        await enableModel(model)
        await sweepFactoryWatchdog(appPool,undefined,new Date(Date.parse(stillPending.watchdog.nextAt)+1))
        const recovered = await reviewState(unknownThread)
        assert.equal(recovered.attemptId,pending.attemptId)
        assert.equal(recovered.status,'running')
        assert.equal(recovered.reason,'Independent review is running.')
        assert.ok(recovered.runId)
        assert.equal((await start(recovered.runId,unknownThread)).model,model)
      } finally {
        await pool.query('DELETE FROM byos_bindings WHERE "connectionId"=$1',[connection])
        await pool.query('DELETE FROM byos_connections WHERE id=$1',[connection])
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel]) })
        await selectReviewModel('')
      }
    })

    await scenario.test('an uncertain Gateway model resumes via its authorized vendor-native key rather than credits', async () => {
      const gatewayThread = await anotherCandidate(86)
      const native = 'gpt-fixture-retired-review-model'
      const model = 'openai/'+native
      const { modelCatalog, resetModelCatalogForTests } = await import('../lib/model-catalog-server')
      const sweepAt = new Date(retryAt.getTime()+1_440_000)
      resetModelCatalogForTests()
      try {
        await modelCatalog(async () => new Response(null,{status:503}))
        const unknown = await resolveReviewModel(model)
        assert.deepEqual(unknown.kind==='none' && [unknown.reason,unknown.catalogueRefusal],['notOffered','unconfirmed'])
        resetModelCatalogForTests()
        const hostedOnly = 'openai/gpt-fixture-hosted-only'
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel]) })
        await modelCatalog(async () => Response.json({data:[
          {id:'fixture/eligible-model',type:'language',tags:['tool-use'],pricing:{input:'0.000001',output:'0.000002'}},
          {id:hostedOnly,type:'language',tags:['tool-use'],pricing:{input:'0.000001',output:'0.000002'}},
        ]}))
        const { changeEnabledModels } = await import('../lib/enabled-models')
        const hosted = await resolveReviewModel(hostedOnly)
        assert.equal(hosted.kind==='device' && hosted.entry.source.kind,'credits')
        await changeEnabledModels(pool,scope(p),'hosted',{kind:'all',enabled:false})
        try {
          const off = await resolveReviewModel(hostedOnly)
          assert.equal(off.kind==='none' && off.catalogueRefusal,'unconfirmed','pricing alone cannot authorize credits')
        } finally { await changeEnabledModels(pool,scope(p),'hosted',{kind:'all',enabled:true}) }
        await selectReviewModel(model)
        await makeReviewDue(gatewayThread,sweepAt)
        await sweepFactoryWatchdog(appPool,undefined,sweepAt)
        const pending = await assertCataloguePending(gatewayThread)

        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel,native]) })
        await enableModel(native)
        const candidates = await order.orderCandidates(pool,scope(p))
        assert.ok(candidates.some(entry=>entry.harness==='codex' && entry.model===native))
        assert.ok(candidates.every(entry=>entry.model!==model),'the BYO catalogue only reports the vendor-native name')
        const cloud = await resolveModelDispatch(pool,{ ...scope(p),botId:null },{ harness:'codex',model },'cloud',undefined,
          { skipCatalogueRefresh:true,probeQuota:false,bindSubscription:false,confirmExplicitCatalogueRefusal:true })
        assert.equal(cloud.kind==='none' && cloud.catalogueRefusal,'unconfirmed','no implicit paid cloud fallback')

        // Even if credits are independently offered, the intended native
        // key must not change underneath this review admission. The test
        // only exercises a synthetic ledger and never sends a model call.
        resetModelCatalogForTests()
        await modelCatalog(async () => Response.json({data:[
          {id:model,type:'language',tags:['tool-use'],pricing:{input:'0.000001',output:'0.000002'}},
        ]}))
        let withdrawn = 0
        const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
        afterByoRead.set(p.id,{model:native,keyId:offeredKey,withdraw:async () => {
          withdrawn++
          await chooseModelAvailability(native,false)
          reached.resolve()
          await release.promise
        }})
        const keyReceipt = {requested:model,harness:'codex',model:native,source:{kind:'api_key',keyId:offeredKey}}
        const assertNoReviewer = async () => assert.equal((await pool.query(
          "SELECT 1 FROM agent_runs WHERE thread_id=$1 AND kind='acceptance'",[gatewayThread])).rowCount,0,
          'a withdrawn BYO selection cannot admit a credits or alternate-key run')
        const due = new Date(Date.parse(pending.watchdog.nextAt)+1)
        const leader = sweepFactoryWatchdog(appPool,undefined,due)
        let follower: typeof leader | undefined, alternateId: string | undefined
        try {
          await Promise.race([reached.promise,leader.then(()=>assert.fail('the first admission did not observe the native route'))])
          follower = sweepFactoryWatchdog(appPool,undefined,due)
          const deadline = Date.now()+5000
          let waiting = false
          while (!waiting && Date.now()<deadline) {
            waiting = Boolean((await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
              AND wait_event_type='Lock' AND query LIKE '%JOIN factory_attempts a ON a.id=t."attemptId"%FOR UPDATE OF t%'
              AND pid<>pg_backend_pid()`)).rowCount)
            if (!waiting) await new Promise(resolve=>setTimeout(resolve,10))
          }
          assert.equal(waiting,true,'the second admission has taken its statement snapshot before the first commits')
          alternateId = (await addKey(p.id,'openai',[native])).id
          release.resolve()
          await Promise.all([leader,follower])
          assert.equal(withdrawn,1,'the original native snapshot was withdrawn before credential freeze')
          let deferred = await assertCataloguePending(gatewayThread)
          assert.equal(deferred.attemptId,pending.attemptId)
          assert.deepEqual(deferred.reviewRoute,keyReceipt,'the waiting admission cannot replace the first committed payer')
          await assertNoReviewer()
          // Separate later sweeps must keep the same payer as well.
          for (let repeat=0;repeat<2;repeat++) {
            await sweepFactoryWatchdog(appPool,undefined,new Date(Date.parse(deferred.watchdog.nextAt)+1))
            deferred = await assertCataloguePending(gatewayThread)
            assert.equal(deferred.attemptId,pending.attemptId)
            assert.deepEqual(deferred.reviewRoute,keyReceipt)
            await assertNoReviewer()
          }
          await enableModel(native)
          await sweepFactoryWatchdog(appPool,undefined,new Date(Date.parse(deferred.watchdog.nextAt)+1))
          const recovered = await reviewState(gatewayThread)
          assert.equal(recovered.status,'running')
          assert.equal(recovered.attemptId,pending.attemptId)
          assert.equal(recovered.reason,'Independent review is running.')
          assert.equal(recovered.reviewRoute,null,'the frozen worker owns the route once admitted')
          const definition = (await row(recovered.runId)).agentDefinition
          assert.equal(definition.model,native)
          assert.deepEqual(definition.apiKey,{keyId:offeredKey,model:native})
          assert.equal(definition.credits,undefined)
        } finally {
          release.resolve()
          await Promise.allSettled([leader,...(follower ? [follower] : [])])
          if (alternateId) await keys.removeApiKey(pool,p.id,alternateId)
        }
      } finally {
        afterByoRead.delete(p.id)
        resetModelCatalogForTests()
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel]) })
        await selectReviewModel('')
      }
    })

    await scenario.test('successive cloud review sweeps cannot replace an unsupported native offer with credits', async () => {
      const thread = await anotherCandidate(90)
      const native = 'gpt-fixture-cloud-review-key', qualified = 'openai/'+native
      const sweepAt = new Date(retryAt.getTime()+2_400_000)
      const { modelCatalog, resetModelCatalogForTests } = await import('../lib/model-catalog-server')
      resetModelCatalogForTests()
      try {
        await modelCatalog(async () => Response.json({data:[
          {id:qualified,type:'language',tags:['tool-use'],pricing:{input:'0.000001',output:'0.000002'}},
        ]}))
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel,native]) })
        await enableModel(native)
        await selectReviewModel(qualified)
        // The producer and PR are accepted through the normal local fixture.
        // Present its owned runtime as cloud only for this recovery boundary:
        // every review must refuse before any machine allocation or model use.
        await pool.query("UPDATE devices SET kind='cloud' WHERE id=$1",[p.deviceId])
        let withdrawn = 0
        afterByoRead.set(p.id,{model:native,keyId:offeredKey,withdraw:async () => {
          withdrawn++
          await chooseModelAvailability(native,false)
        }})
        await makeReviewDue(thread,sweepAt)
        await sweepFactoryWatchdog(appPool,undefined,sweepAt)
        assert.equal(withdrawn,1,'the key disappears after the first authorized cloud harness snapshot')
        const pending = await assertCataloguePending(thread)
        const expected = {requested:qualified,harness:'codex',model:native,source:{kind:'api_key',keyId:offeredKey}}
        assert.deepEqual(pending.reviewRoute,expected,'a known but unsupported cloud route retains native custody')
        await sweepFactoryWatchdog(appPool,undefined,new Date(Date.parse(pending.watchdog.nextAt)+1))
        const retried = await assertCataloguePending(thread)
        assert.equal(retried.attemptId,pending.attemptId)
        assert.deepEqual(retried.reviewRoute,expected)
        assert.equal(retried.watchdog.tries,2)
        assert.equal((await pool.query("SELECT 1 FROM agent_runs WHERE thread_id=$1 AND kind='acceptance'",[thread])).rowCount,0)
        await pool.query('UPDATE factory_tasks SET "updatedAt"=now() WHERE thread_id=$1',[thread])
      } finally {
        afterByoRead.delete(p.id)
        await pool.query("UPDATE devices SET kind='local' WHERE id=$1",[p.deviceId])
        resetModelCatalogForTests()
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel]) })
        await selectReviewModel('')
      }
    })

    await scenario.test('explicit credits review uses the bounded catalogue on cold start and refuses stale prices', async () => {
      const cold = await anotherCandidate(91), stale = await anotherCandidate(92)
      const priceRace = await anotherCandidate(93), stagedRace = await anotherCandidate(94)
      const coldAt = new Date(retryAt.getTime()+2_808_000), staleAt = new Date(retryAt.getTime()+3_000_000)
      const model = 'openai/gpt-fixture-credits-only-review'
      const offer = () => Response.json({data:[{id:model,type:'language',tags:['tool-use'],pricing:{input:'0.000001',output:'0.000002'}}]})
      const { modelCatalog, resetModelCatalogForTests } = await import('../lib/model-catalog-server')
      const { changeEnabledModels } = await import('../lib/enabled-models')
      const available = await keys.usableApiKeys(pool,p.id,p.workspaceId)
      const edition = process.env.MIKKA_EDITION
      process.env.MIKKA_EDITION = 'cloud'
      try {
        for (const key of available) {
          await keys.refreshApiKeyModels(pool,p.id,key.id,{ env:process.env,fetch:completeModels(key.models) })
          for (const modelId of key.models) await changeEnabledModels(pool,scope(p),key.id,{kind:'model',modelId,enabled:false})
        }
        assert.deepEqual(await order.orderCandidates(pool,scope(p)),[],'no key or subscription can incidentally warm this catalogue')
        await selectReviewModel(model)
        await changeEnabledModels(pool,scope(p),'hosted',{kind:'all',enabled:false})
        resetModelCatalogForTests()
        catalogueReply = offer
        const baseline = catalogueReads
        await makeReviewDue(cold,coldAt)
        await sweepFactoryWatchdog(appPool,undefined,coldAt)
        const gated = await assertCataloguePending(cold)
        assert.equal(catalogueReads,baseline,'a disabled hosted route cannot trigger catalogue discovery')

        await changeEnabledModels(pool,scope(p),'hosted',{kind:'all',enabled:true})
        // The interactive Settings mutation can refresh its own model list.
        // The background retry must not depend on that process's warm cache.
        resetModelCatalogForTests()
        const beforeColdRetry = catalogueReads
        await sweepFactoryWatchdog(appPool,undefined,new Date(Date.parse(gated.watchdog.nextAt)+1))
        assert.equal(catalogueReads,beforeColdRetry+1,'an authorized explicit credits route can discover pricing on a cold process')
        const resumed = await reviewState(cold)
        assert.equal(resumed.attemptId,gated.attemptId)
        assert.equal(resumed.status,'running')
        const definition = (await row(resumed.runId)).agentDefinition
        assert.deepEqual(definition.credits,{model})
        assert.equal(definition.apiKey,undefined)

        resetModelCatalogForTests()
        await modelCatalog(async () => offer(),Date.now()-25*60*60*1000)
        catalogueReply = catalogueUnavailable
        const beforeFailure = catalogueReads
        await makeReviewDue(stale,staleAt)
        await sweepFactoryWatchdog(appPool,undefined,staleAt)
        const failed = await assertCataloguePending(stale)
        assert.equal(catalogueReads,beforeFailure+1,'one read attempts to replace the expired observation')
        await sweepFactoryWatchdog(appPool,undefined,new Date(Date.parse(failed.watchdog.nextAt)+1))
        const backedOff = await assertCataloguePending(stale)
        assert.equal(backedOff.attemptId,failed.attemptId)
        assert.equal(backedOff.watchdog.tries,2)
        assert.equal(catalogueReads,beforeFailure+1,'the shared failure cache limits retries without granting spend')
        await pool.query('UPDATE factory_tasks SET "updatedAt"=now() WHERE thread_id=$1',[stale])

        for (const [thread, when, offset] of [[priceRace,'price',3_480_000],[stagedRace,'staged',3_840_000]] as const) {
          const due = new Date(retryAt.getTime()+offset)
          resetModelCatalogForTests()
          let connected: string | undefined
          const change = async () => {
            assert.equal(Boolean(connected),false)
            connected = (await addKey(p.id,'openai',[model.slice('openai/'.length)])).id
          }
          if (when === 'staged') afterCreditsStaged.set(p.id,{model,change})
          catalogueReply = async () => {
            if (when === 'price') await change()
            return offer()
          }
          try {
            const before = catalogueReads
            await makeReviewDue(thread,due)
            await sweepFactoryWatchdog(appPool,undefined,due)
            assert.ok(connected)
            const waiting = await assertCataloguePending(thread)
            assert.equal(waiting.reviewRoute,null,'the provisional credits choice cannot survive either timing window')
            assert.equal((await pool.query("SELECT 1 FROM agent_runs WHERE thread_id=$1 AND kind='acceptance'",[thread])).rowCount,0)
            assert.equal(catalogueReads,before+1,'admission did not refresh the catalogue again at commit')
            catalogueReply = offer
            await sweepFactoryWatchdog(appPool,undefined,new Date(Date.parse(waiting.watchdog.nextAt)+1))
            const recovered = await reviewState(thread)
            assert.equal(recovered.attemptId,waiting.attemptId)
            assert.equal(recovered.status,'running')
            assert.deepEqual((await row(recovered.runId)).agentDefinition.apiKey,{keyId:connected,model:model.slice('openai/'.length)})
          } finally {
            afterCreditsStaged.delete(p.id)
            if (connected) await keys.removeApiKey(pool,p.id,connected)
          }
        }
      } finally {
        if (edition === undefined) delete process.env.MIKKA_EDITION
        else process.env.MIKKA_EDITION = edition
        catalogueReply = catalogueUnavailable
        resetModelCatalogForTests()
        for (const key of available) for (const modelId of key.models) {
          await changeEnabledModels(pool,scope(p),key.id,{kind:'model',modelId,enabled:true})
        }
        await changeEnabledModels(pool,scope(p),'hosted',{kind:'all',enabled:true})
        await preferences(p,entries)
        await selectReviewModel('')
      }
    })

    await scenario.test('qualified and bare review models honor the same native provider backoff', async () => {
      const thread = await anotherCandidate(88)
      const native = 'gpt-fixture-temporary-review-model', qualified = 'openai/'+native
      const sweepAt = new Date(retryAt.getTime()+2_100_000)
      const { modelCatalog, resetModelCatalogForTests } = await import('../lib/model-catalog-server')
      resetModelCatalogForTests()
      try {
        await modelCatalog(async () => Response.json({data:[
          {id:qualified,type:'language',tags:['tool-use'],pricing:{input:'0.000001',output:'0.000002'}},
        ]}))
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel,native]) })
        await enableModel(native)
        for (const name of [native,qualified]) {
          const target = await resolveReviewModel(name)
          assert.ok(target.kind==='device')
          assert.deepEqual([target.model,target.entry.source],[native,{kind:'api_key',keyId:offeredKey}])
        }
        const {threadId} = await startStandaloneThread({id:p.id},p.workspaceId,{
          ...admission,model:{id:native},requestId:randomUUID(),message:'Read the fixture repository.',outcome:'answer',
        })
        const {rows:[probe]} = await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1',[threadId])
        assert.equal((await start(probe.id,threadId)).model,native)
        await end(p,probe.id,{ kind:'unavailable',retryable:true,status:503,code:'server_error' })
        for (const name of [native,qualified]) {
          const target = await resolveReviewModel(name)
          assert.equal(target.kind==='none' && target.reason,'pickedUnavailable')
        }
        await selectReviewModel(qualified)
        await makeReviewDue(thread,sweepAt)
        await sweepFactoryWatchdog(appPool,undefined,sweepAt)
        const pending = await assertCataloguePending(thread)
        assert.equal(pending.watchdog.tries,1,'an already-known provider failure still backs off')
        await selectReviewModel(offeredModel)
        await sweepFactoryWatchdog(appPool,undefined,new Date(Date.parse(pending.watchdog.nextAt)+1))
        const recovered = await reviewState(thread)
        assert.equal(recovered.attemptId,pending.attemptId)
        assert.equal(recovered.status,'running','an explicit workspace review model change can reselect')
        const definition = (await row(recovered.runId)).agentDefinition
        assert.deepEqual(definition.apiKey,{keyId:offeredKey,model:offeredModel})
        assert.equal(definition.credits,undefined)
      } finally {
        resetModelCatalogForTests()
        await keys.refreshApiKeyModels(pool,p.id,offeredKey,{ env:process.env,fetch:completeModels([offeredModel]) })
        await selectReviewModel('')
      }
    })

    await scenario.test('an offered subscription review model with exhausted quota still backs off', async () => {
      const quotaThread = await anotherCandidate(87)
      const model = 'fixture-quota-limited-review-model'
      const connection = randomUUID()
      const quota = { vendor:'codex',source:'official',status:'ok',plan:null,observedAt:new Date().toISOString(),
        windows:[{kind:'five_hour',used:1,resetsAt:new Date(Date.now()+3_600_000).toISOString()}] }
      await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota)
        VALUES ($1,$2,$3,'codex','connected',1,$4,$5,$4,$6,$7)`,
      [connection,p.id,p.workspaceId,`fixture-${connection}`,'a'.repeat(64),JSON.stringify({revision:'1',models:[model]}),JSON.stringify(quota)])
      await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
        VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa',$5)`,[randomUUID(),p.id,p.workspaceId,connection,model])
      try {
        await selectReviewModel(model)
        const target = await resolveReviewModel(model)
        assert.equal(target.kind==='none' && target.reason,'pickedUnavailable')
        assert.equal(target.kind==='none' && target.catalogueRefusal,undefined)
        const sweepAt = new Date(retryAt.getTime()+1_800_000)
        await makeReviewDue(quotaThread,sweepAt)
        await sweepFactoryWatchdog(appPool,undefined,sweepAt)
        const pending = await reviewState(quotaThread)
        assert.equal(pending.status,'pending')
        assert.equal(pending.runId,null)
        assert.equal(pending.blockedCount,0)
        assert.equal(pending.watchdog.tries,1)
      } finally {
        await pool.query('UPDATE factory_tasks SET "updatedAt"=now() WHERE thread_id=$1',[quotaThread])
        await pool.query('DELETE FROM byos_bindings WHERE "connectionId"=$1',[connection])
        await pool.query('DELETE FROM byos_connections WHERE id=$1',[connection])
        await selectReviewModel('')
      }
    })

    await scenario.test('a replaced key and an empty retained custom list cannot gain terminal evidence', async () => {
      const stale = await addKey(p.id,'openai',['fixture-original-key-model'])
      const began = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
      const inFlight = keys.refreshApiKeyModels(pool,p.id,stale.id,{ env:process.env,fetch:async () => {
        began.resolve()
        await release.promise
        return Response.json({data:[{id:'fixture-old-catalogue-omitted-model'}],has_more:false})
      } })
      const completed = inFlight.then(value=>({value}),error=>({error}))
      try {
        await Promise.race([began.promise,completed.then(()=>assert.fail('the fixture refresh did not start'))])
        const current = await keys.addApiKey(pool,p.id,{provider:'openai',replaceId:stale.id,apiKey:`sk-${randomBytes(16).toString('hex')}`},
          {env:process.env,fetch:completeModels(['fixture-replacement-key-model'])})
        release.resolve()
        const late = await completed
        assert.ok('error' in late)
        assert.equal(late.error.code,'apiKeyUnverifiable','a discarded observation is not a successful refresh')
        assert.deepEqual((await keys.listApiKeys(pool,p.id,{ id:p.workspaceId,kind:'team' })).keys.find(key=>key.id===stale.id)?.models,current.models,
          'late observations cannot overwrite the replacement row')
        const replacement = {kind:'api_key' as const,keyId:stale.id}
        const wanted = {harness:'codex' as const,model:'fixture-original-key-model'}
        assert.equal(await order.providerModelCatalogue(pool,scope(p),wanted,replacement),'unconfirmed')
        await keys.refreshApiKeyModels(pool,p.id,stale.id,{env:process.env,fetch:completeModels(current.models)})
        assert.equal(await order.providerModelCatalogue(pool,scope(p),wanted,replacement),'absent','the new key can publish its own confirmed observation')

        const observed = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
        const interrupted = keys.refreshApiKeyModels(pool,p.id,stale.id,{env:process.env,fetch:async () => {
          observed.resolve()
          await resume.promise
          return new Response(null,{status:503})
        }}).then(value=>({value}),error=>({error}))
        try {
          await Promise.race([observed.promise,interrupted.then(()=>assert.fail('the fixture refresh did not start'))])
          await keys.setApiKeyFeatures(pool,p.id,stale.id,{})
          assert.equal(await order.providerModelCatalogue(pool,scope(p),wanted,replacement),'unconfirmed',
            'an older complete observation stops proving absence as soon as another refresh starts')
          resume.resolve()
          const missed = await interrupted
          assert.ok('error' in missed)
          assert.equal(missed.error.code,'apiKeyUnverifiable')
          assert.equal(await order.providerModelCatalogue(pool,scope(p),wanted,replacement),'unconfirmed',
            'losing the row CAS after metadata changed cannot resurrect obsolete negative evidence')
        } finally { resume.resolve(); await interrupted }
      } finally {
        release.resolve()
        await completed
        await keys.removeApiKey(pool,p.id,stale.id)
      }

      const resolve = async () => ['93.184.216.34'] // DNS is a fixture; every model-list HTTP call below is injected.
      const custom = await keys.addApiKey(pool,p.id,{provider:'custom',name:'Fixture catalogue',protocol:'openai_responses',
        baseUrl:'https://catalogue.example.test/v1',apiKey:`sk-${randomBytes(16).toString('hex')}`,models:['fixture-custom-model']},
      {env:process.env,resolve,fetch:completeModels(['fixture-custom-model'])})
      try {
        const retained = await keys.refreshApiKeyModels(pool,p.id,custom.id,{env:process.env,resolve,fetch:completeModels([])})
        assert.deepEqual(retained.models,['fixture-custom-model'])
        assert.equal(await order.providerModelCatalogue(pool,scope(p),
          {harness:'codex',model:'fixture-unobserved-model'},{kind:'api_key',keyId:custom.id}),'unconfirmed')
      } finally {
        await keys.removeApiKey(pool,p.id,custom.id)
      }
    })

    assert.equal((await pool.query('SELECT 1 FROM issues WHERE "workspaceId"=$1',[p.workspaceId])).rowCount,0)
    assert.equal((await (await import('../lib/thread-pulls')).listThreadPulls(pool,p.id,{threadId, workspaceId:p.workspaceId}))[0]?.url,url)
    // Follow-ups reuse the durable Thread. A missing PR or lost checkout is never a delivery.
    let previous=runId
    for (const missing of ['pull','access'] as const) {
      const next=await sendThreadMessage(p.id,previous,'Follow up the pull request.','user',randomUUID())
      previous=next.runId
      await start(previous,threadId)
      assert.equal((await persistRunCompletion(p.id,previous,submitted,p.deviceId))?.publicationPending,true)
      if (missing==='access') await pool.query('UPDATE devices SET enabled=false WHERE id=$1',[p.deviceId])
      let reads=0
      assert.deepEqual(await publishRunResult(previous,async () => {
        reads++
        throw new (await import('../lib/github/run-pull-request')).PublicationError('pull_request_missing')
      }),{done:true})
      assert.equal(reads,missing==='access'?0:1)
      const {rows:[failed]}=await pool.query('SELECT status,"pullRequest" FROM run_publications WHERE "runId"=$1',[previous])
      assert.equal(failed.status,'blocked'); assert.equal(failed.pullRequest,null)
      assert.equal((await outcome(previous))?.status,'blocked')
    }
    syntheticGitHub.delete(p.id)
  })

  await t.test('an explicit PR objective cannot finish as an answer; Factory off cannot dispatch a second path', async () => {
    const { p, entries } = await twoModels('thread-delivery-missing')
    const { startStandaloneThread } = await import('../lib/threads/standalone')
    const { readThreadFactoryWork } = await import('../lib/factory/thread-work')
    const { overrideDeploymentSwitch } = await import('../lib/deployment-switches')
    const input = { expectedOwnerId:p.id,expectedWorkspaceId:p.workspaceId,requestId:randomUUID(),
      message:'Deliver the change as a pull request.',outcome:'pull_request' as const,repositoryKey:normalizeRepository(p.remote).key,
      machine:{kind:'device' as const,deviceId:p.deviceId,agentId:p.agents.codex},model:{id:entries.find(e => e.harness === 'codex')!.model} }
    overrideDeploymentSwitch('factoryLifecycle',false)
    try { await assert.rejects(startStandaloneThread({id:p.id},p.workspaceId,input),/factoryLifecycleUnavailable/) }
    finally { overrideDeploymentSwitch('factoryLifecycle',undefined) }
    assert.equal((await pool.query('SELECT 1 FROM threads WHERE owner_id=$1 AND workspace_id=$2',[p.id,p.workspaceId])).rowCount,0)
    const {threadId}=await startStandaloneThread({id:p.id},p.workspaceId,input)
    const {rows:[run]}=await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1',[threadId])
    await claim(p,run.id,{standalone:true})
    const started=await (await import('../app/v1/runs/[runId]/route')).PATCH(new Request('https://mikka.test/v1/runs/'+run.id,{
      method:'PATCH',headers:{'x-mikka-device-session':'1','x-mikka-client-version':MIN_DAEMON_VERSION,authorization:'Bearer '+p.token,'content-type':'application/json'},
      body:JSON.stringify({state:'running',sessionId:randomUUID()})}),{params:Promise.resolve({runId:run.id})})
    assert.equal(started.ok,true)
    await persistRunCompletion(p.id,run.id,{stopReason:'turn_ended',report:emptyRunReport('The work is done.')},p.deviceId)
    const work=await readThreadFactoryWork(pool,{userId:p.id,workspaceId:p.workspaceId,runId:run.id})
    assert.equal(work?.status,'blocked')
    assert.equal(work?.pullRequestUrl,null)
    assert.equal((await pool.query('SELECT 1 FROM run_publications WHERE "runId"=$1',[run.id])).rowCount,0)
  })

  for (const harness of ['codex', 'claude_code'] as const) {
    await t.test(`standalone ${harness} claims, submits and resumes an isolated workspace without a publication`, async () => {
      const { p, entries } = await twoModels('standalone-device')
      const { startStandaloneThread } = await import('../lib/threads/standalone')
      const { sendThreadMessage } = await import('../lib/thread-continue')
      const { requestRunStop } = await import('../lib/agent-runs')
      const { threadId } = await startStandaloneThread({ id: p.id }, p.workspaceId, {
        expectedOwnerId: p.id, expectedWorkspaceId: p.workspaceId, requestId: randomUUID(),
        message: 'Inspect this workspace', machine: { kind: 'device', deviceId: p.deviceId, agentId: p.agents[harness] },
        model: { id: entries.find(item => item.harness === harness)!.model },
      })
      const { rows: [root] } = await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1 AND "userId"=$2', [threadId, p.id])
      const first = await claim(p, root.id, { standalone: true })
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
      assert.equal((await pool.query('SELECT id FROM run_messages WHERE "runId"=$1 AND text=$2',
        [root.id, 'Also check the output'])).rowCount, 1)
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
      const second = await sendThreadMessage(p.id, root.id, message, 'user', randomUUID())
      const resumed = await claim(p, second.runId, { standalone: true })
      assert.equal(resumed.threadId, threadId)
      assert.equal(resumed.repoId, first.repoId)
      assert.equal(resumed.harness, harness)
      assert.equal(resumed.continuesRunId, root.id)
      assert.equal(resumed.resumeSessionId, sessionId)
      assert.equal(resumed.followUp, message)
      const { reclaimLostRuns } = await import('../lib/run-leases')
      const {rows:[attemptBeforeRecovery]}=await pool.query('SELECT id,"taskId" FROM factory_attempts WHERE "runId"=$1',[second.runId])
      await pool.query(`UPDATE agent_runs SET "leaseExpiresAt"=now()-interval '1 minute' WHERE id=$1`, [second.runId])
      await Promise.all([reclaimLostRuns(p.id), reclaimLostRuns(p.id)])
      const retries = await children(second.runId)
      assert.equal(retries.length, 1)
      const retry = retries[0]
      assert.equal(retry.thread_id, threadId)
      assert.equal(retry.deviceId, p.deviceId)
      assert.equal(retry.issueId, null)
      assert.equal(retry.botId, null)
      const recovered = await claim(p, retry.id, { standalone: true })
      assert.equal(recovered.continuesRunId, second.runId)
      assert.equal(recovered.repoId, first.repoId)
      assert.equal(recovered.requireWorktreeContinuation, true)
      const {rows:[attemptAfterRecovery]}=await pool.query('SELECT id,"taskId" FROM factory_attempts WHERE "runId"=$1',[retry.id])
      assert.deepEqual(attemptAfterRecovery,attemptBeforeRecovery)
      const [{rows:[state]}, {rows:[adoption]}]=await Promise.all([
        pool.query('SELECT status FROM factory_tasks WHERE id=$1',[attemptAfterRecovery.taskId]),
        pool.query(`SELECT count(*)::int AS count FROM factory_events WHERE "taskId"=$1 AND request->>'kind'='adopt_retry'`,[attemptAfterRecovery.taskId]),
      ])
      assert.equal(state.status,'running')
      assert.equal(adoption.count,1)
      assert.deepEqual((await requestRunStop(p.id, root.id)).stoppedRunIds, [retry.id])
      await persistRunCompletion(p.id, retry.id, { stopReason: 'cancelled' }, p.deviceId)
      assert.equal((await row(retry.id)).status, 'cancelled')
      assert.equal((await pool.query('SELECT 1 FROM run_publications WHERE "userId"=$1', [p.id])).rowCount, 0)
      assert.equal((await pool.query('SELECT 1 FROM issues WHERE "workspaceId"=$1', [p.workspaceId])).rowCount, 0)
    })
  }

  await t.test('a real Factory review keeps its candidate checkout SHA and frozen Project Environment across provider fallback', async () => {
    const { p, second } = await twoModels('provider-candidate-checkout', true)
    const [{ createFactoryStore }, { createFactoryDispatch: rawDispatch, factoryBinding }, { queueFactoryRun },
      { factoryCheckGates }, { factoryCheckIndependent }, { ensureDeviceRepository }, resources,
      { providerContinuationLaunchMatches }] = await Promise.all([
      import('../lib/factory/store'), import('../lib/factory/dispatch'), import('../lib/agent-runs'),
      import('../lib/factory/checks'), import('../lib/factory/check-independence'), import('../lib/device-repositories'),
      import('../lib/project-resources/store'), import('../lib/run-provider-fallback'),
    ])
    const issueId = await task(p), projectId = randomUUID(), epoch = randomUUID(), sha = 'c'.repeat(40)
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
      await end(p, check.runId, balance)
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

  const automaticFailure = async (label: string, options: { subscription?: boolean; onlyLight?: boolean } = {}) => {
    const [{ AgentProfileStore }, { createFactoryStore }, { createFactoryDispatch: rawDispatch, factoryBinding }, { queueFactoryRun },
      { automaticFactoryDispatch }, { createFactoryReconciler: rawReconciler }, { factoryCheckGates }, { factoryCheckIndependent },
      { ensureDeviceRepository }] = await Promise.all([
      import('../lib/factory/agent-profile'), import('../lib/factory/store'), import('../lib/factory/dispatch'), import('../lib/agent-runs'),
      import('../lib/factory/automatic-dispatch'), import('../lib/factory/reconcile'), import('../lib/factory/checks'),
      import('../lib/factory/check-independence'), import('../lib/device-repositories'),
    ])
    const createFactoryDispatch = resourceBoundDispatchConstructor(rawDispatch)
    const createFactoryReconciler = resourceBoundReconcilerConstructor(rawReconciler)
    const p = await person(label), issueId = await task(p), epoch = randomUUID()
    const harness = options.subscription ? 'codex' : 'claude_code'
    const light = options.subscription ? 'gpt-6-luna' : 'claude-haiku-5-5'
    const standard = options.subscription ? 'gpt-6-sol' : 'claude-sonnet-5-5'
    const credential = await addKey(p.id, options.subscription ? 'openai' : 'anthropic',
      options.subscription || options.onlyLight ? [light] : [standard, light])
    if (options.subscription) {
      const { connectionId } = await seedAllowedModel(pool, p.id, { workspaceId: p.workspaceId })
      await pool.query('UPDATE byos_connections SET "modelCatalog"=$2 WHERE id=$1',
        [connectionId, JSON.stringify({ revision: '1', models: [standard] })])
      await pool.query('UPDATE byos_bindings SET "modelId"=$2 WHERE "connectionId"=$1', [connectionId, standard])
      await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [p.deviceId, JSON.stringify([
        { harness: 'codex', installed: true, subscriptionBroker: true, toolApproval: true,
          modelSlots: [{ slot: standard, model: standard, name: standard }] },
      ])])
      await preferences(p, [{ harness, model: standard, source: { kind: 'subscription', connectionId } }, entry(harness, light, credential.id)])
    } else await preferences(p, (options.onlyLight ? [light] : [standard, light]).map(model => entry(harness, model, credential.id)))
    const profiles = new AgentProfileStore(pool)
    const profile = await profiles.create(scope(p), { name: `Frozen ${label} role`, roles: ['implementation'],
      harness, model: { mode: 'inherit' }, effort: 'low', instructions: 'Keep this frozen responsibility through the existing repair path.' })
    const selected = await routedSelection(p, light, issueId, profile.id, harness)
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
    const bindings = async () => (await pool.query(`SELECT id,"consumerId","connectionId","connectionRevision","modelId","createdAt"
      FROM byos_bindings WHERE "ownerId"=$1 ORDER BY id`, [p.id])).rows
    const currentRun = async (query: Pick<import('pg').PoolClient, 'query'> = pool) => {
      const { rows: [run] } = await query.query(`SELECT r.* FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId"
        JOIN agent_runs r ON r.id=a."runId" WHERE t.id=$1`, [routed.task.id])
      return run
    }
    return { p, profile, profiles, factory, first, original, automatic, createFactoryReconciler, bindings, currentRun, light, standard }
  }

  await t.test('same-target automatic repair preserves a started native session after its Profile is archived', async () => {
    const setup = await automaticFailure('automatic-native-frozen-role', { onlyLight: true })
    await setup.profiles.archive(scope(setup.p), setup.profile.id, setup.profile.version)
    const reconciler = setup.createFactoryReconciler(pool, setup.factory, undefined, {}, setup.p.botId, setup.automatic)
    await reconciler.run(setup.p.id, setup.first.runId)
    const repaired = await setup.currentRun()
    assert.notEqual(repaired.id, setup.first.runId)
    assert.equal(repaired.agentDefinition.model, setup.light)
    assert.deepEqual(repaired.agentDefinition.agentProfile, setup.original.agentDefinition.agentProfile)
    assert.equal(repaired.agentDefinition.profileOriginRunId, setup.first.runId, 'only the DB-validated exact native origin exempts the old role')
    assert.equal(repaired.continuesRunId, setup.first.runId)
    const { profileNativeSessionMatches } = await import('../lib/factory/profile-native-session')
    assert.equal(profileNativeSessionMatches(setup.original.agentDefinition, repaired.agentDefinition), true)
    const assignment = await claim(setup.p, repaired.id)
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

  await t.test('402 switches A to B on the same Agent, keeps the worktree and session, and replay creates exactly one child', async () => {
    const { p, first, second } = await twoModels('provider-balance', true)
    const runId = await running(p)
    const admitted = await row(runId)
    assert.equal(admitted.agentDefinition.modelDispatch.mode, 'preference')
    assert.equal(admitted.agentDefinition.modelDispatch.entry.source.keyId, first.id)
    await end(p, runId, balance)
    const original = await row(runId)
    const [continuation, ...extra] = await children(runId)
    assert.ok(continuation, 'the ordinary preference admission must produce a continuation')
    assert.equal(extra.length, 0)
    assert.equal(original.status, 'failed')
    assert.equal(original.stopReason, 'provider_failure')
    assert.deepEqual(original.report.providerFailure, balance)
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

    await Promise.all([end(p, runId, balance), end(p, runId, balance), recoverProviderFailure(pool, p.id, runId)])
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

  await t.test('an explicit model pick never switches automatically', async () => {
    const { p, first } = await twoModels('provider-picked')
    const runId = await running(p, 'claude_code', { asked: 'fixture-claude-a' })
    assert.equal((await row(runId)).agentDefinition.modelDispatch.mode, 'picked')
    await end(p, runId, balance)
    const original = await row(runId)
    assert.equal(original.report.modelFallback.state, 'picked')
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
    await end(p, runId, balance)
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
      ['fixture-claude-a', 'balance'], ['fixture-model-c', 'providerUnavailable'],
    ])
    for (const model of ['fixture-claude-a', 'fixture-model-c']) assert.ok(receipt.card.description.includes(model))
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
    await end(p, runId, balance)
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
      ...emptyRunReport(), providerFailure: balance, providerCheckpoint: 'unavailable',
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
        [runId, JSON.stringify({ ...emptyRunReport(), providerFailure: balance, modelFallback: pendingProviderFallback(source, balance) })])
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
      assert.ok(delivered.every(value => value.path === path && value.events.every(event => event.kind === 'run')), 'only the task workspace receives run keys')
      assert.ok(delivered.some(value => value.events.some(event => event.id === runId)), 'the existing thread is woken')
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
