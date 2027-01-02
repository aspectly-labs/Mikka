import { seedWorkerAssignments } from './support/worker-routing'
import { gatewayCatalog } from './support/gateway-catalog'
// A person with only their own API key runs threads on Claude Code or Codex,
// on their own device and on a cloud computer: the run is frozen on the key
// by id at dispatch, and the claim returns only its Mikka gateway token.
// Real PostgreSQL, the real dispatch and claim route; only Next's `after`
// (no request scope in node:test) and the provider's model list are replaced.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { mock, test } from 'node:test'
import { defaultRunPolicy, readOnlyRunPolicy } from '@mikka/protocol/agent-policy'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { MODEL_CREDENTIAL_HEADER, MODEL_GATEWAY_LOOPBACK_HEADER, PROJECT_ENVIRONMENT_HEADER, RECOVERY_WORKTREE_HEADER, REPO_ORIGIN_HEADER, RUN_INPUT_CONTEXT_HEADER, SESSION_LEASE_MS, STANDALONE_PRELAUNCH_HEADER, THREAD_WORKTREES_HEADER, STANDALONE_THREAD_HEADER, runAssignmentSchema, type RunAssignment } from '@mikka/protocol/device'
import { emptyRunReport } from '@mikka/protocol/run'
import { normalizeRepository } from '@mikka/protocol/repository'
import { liteLlmByokRoute } from '../lib/model-api-key-providers'
import { dbUrl, seedBoundBot, seedPersonalWorkspace, seedProjectTasks, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { cleanLocalRunFixture, localRunFixture } from './support/local-run-fixture'
import { assignTaskEnvironment } from './helpers/run-project-resources'
import { sealSecret, userE2bKeyAad } from '../lib/secrets/crypto'
import { fakeThreadMachines } from './support/thread-machine-fake'
import { connectGitHub, githubAppStub } from './support/github-app-stub'
import { templateModelsFixture } from './support/template-models'
import { verifyGatewayToken } from '../lib/model-gateway/token'
import { withBasePath } from '../lib/base-path'
import { nativeBatchFixture } from './support/native-review-batch'
import { nativeFeedbackGitHub } from './support/native-feedback-github'
import type { NativeReviewBatch } from '../lib/coding-workspace/diff/batch-store'

test('API-key runs: frozen by id at dispatch, scoped gateway token at claim, subscription first, withdrawn key refused', { skip: !dbUrl }, async t => {
  gatewayCatalog(t)
  const saved = { key: process.env.WORKSPACE_SECRETS_KEY, byos: process.env.MIKKA_BYOS_ENABLED, e2b: process.env.E2B_API_KEY }
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  process.env.MIKKA_BYOS_ENABLED = '1'
  process.env.E2B_API_KEY = 'synthetic-api-key-runs-e2b-key'
  delete process.env.MIKKA_CLOUD_COMPUTER_TASKS
  delete process.env.MIKKA_FACTORY_ROUTING_ENABLED
  const next = await import('@/lib/server-runtime/server')
  mock.module('@/lib/server-runtime/server', { namedExports: { RouteRequest: next.RouteRequest, RouteResponse: next.RouteResponse, after: () => {} } })
  const { Pool } = await import('pg')
  await (await import('./support/coordinator-wake')).isolateCoordinatorWakes(t)
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { pool: appPool, db } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const keys = await import('../lib/model-api-keys')
  const { queueRun } = await import('../lib/agent-runs')
  const { queueFactoryCloudRun } = await import('../lib/factory/queue-cloud')
  const queueCloudRun: typeof queueFactoryCloudRun = async (...args) => {
    const templates = templateModelsFixture(['key-model-a', 'subscription-model'], { hostedSizes: true })
    try { return await queueFactoryCloudRun(...args) } finally { templates.restore() }
  }
  const claimRoute = await import('../app/v1/devices/[deviceId]/runs/[runId]/claim/route')
  const users: string[] = []
  const workspaces: string[] = []
  t.after(async () => {
    for (const [name, value] of [['WORKSPACE_SECRETS_KEY', saved.key], ['MIKKA_BYOS_ENABLED', saved.byos], ['E2B_API_KEY', saved.e2b]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value
    await pool.query('DELETE FROM mikka_workspace_entitlements WHERE "workspaceId" = ANY($1::uuid[])', [workspaces])
    await pool.query('DELETE FROM coding_workspace_review_boards WHERE "workspaceId" = ANY($1::uuid[])', [workspaces])
    await pool.query('DELETE FROM user_e2b_keys WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM cloud_machines WHERE "ownerId" = ANY($1)', [users])
    await cleanLocalRunFixture(pool, users)
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })

  const { person: localPerson, task, subscribe, models } = await localRunFixture(pool, users, 'api-key-runs')
  const addKey = (ownerId: string, provider: 'anthropic' | 'openai' | 'deepseek', apiKey: string, listed: string[]) =>
    keys.addApiKey(pool, ownerId, { provider, apiKey }, { env: process.env, fetch: models(listed) })
  const person = async (label: string) => {
    const p = await localPerson(label)
    workspaces.push(p.workspaceId)
    await pool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud')`, [p.workspaceId])
    return { ...p, issueId: await task(p.id, p.workspaceId) }
  }
  const definition = async (runId: string) => (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0].agentDefinition
  const claim = (deviceId: string, runId: string, token: string, credentialHeader = true, environmentHeader = true, origin = 'https://mikka.test', loopbackCapability = true, extraHeaders: Record<string, string> = {}) => claimRoute.POST(new Request(`${origin}/v1/devices/${deviceId}/runs/${runId}/claim`, {
    method: 'POST', headers: { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456', authorization: `Bearer ${token}`, [REPO_ORIGIN_HEADER]: '1', [RUN_INPUT_CONTEXT_HEADER]: '1', ...(credentialHeader ? { [MODEL_CREDENTIAL_HEADER]: '1' } : {}), ...(loopbackCapability ? { [MODEL_GATEWAY_LOOPBACK_HEADER]: '1' } : {}), ...(environmentHeader ? { [PROJECT_ENVIRONMENT_HEADER]: '1' } : {}), ...extraHeaders },
  }), { params: Promise.resolve({ deviceId, runId }) })
  const assertGatewayCredential = async (assignment: Pick<RunAssignment, 'runId' | 'model' | 'modelCredential'>, protocol: 'anthropic' | 'openai', secret: string, origin = 'https://mikka.test') => {
    const credential = assignment.modelCredential
    assert.ok(credential?.kind === 'provider')
    assert.equal(credential.protocol, protocol)
    assert.equal(credential.baseUrl, origin + withBasePath(protocol === 'anthropic' ? '/api/model-gateway/anthropic' : '/api/model-gateway/openai/v1'))
    assert.match(credential.key, /^mkg_[A-Za-z0-9_-]{43}$/)
    assert.ok(!JSON.stringify(assignment).includes(secret), 'the provider key never reaches the daemon')
    const grant = await verifyGatewayToken(pool, credential.key)
    assert.equal(grant?.runId, assignment.runId)
    assert.equal(grant?.model, assignment.model)
    assert.equal(grant?.source.kind, 'api_key')
    return grant
  }
  const recorded = async (runId: string) => (await pool.query('SELECT "keyId" FROM model_api_key_runs WHERE "runId"=$1', [runId])).rows[0]?.keyId ?? null

  const exhaust = async (connection: string, observedAt = new Date().toISOString()) => {
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString()
    await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1', [connection, JSON.stringify({ vendor: 'claude_code', source: 'official', status: 'ok', plan: null, windows: [{ kind: 'five_hour', used: 1, resetsAt }], observedAt })])
  }

  /** A worker on E2B's claude or codex template (no desktop), and one with the desktop's computer broker. */
  const taskMachine = [{ harness: 'claude_code', installed: true, toolApproval: true, subscriptionBroker: true }]
  const desktopMachine = [{ ...taskMachine[0], computerBroker: true }]
  /** The Bot's own computer, which dispatch queues against; each cloud thread then runs on its own thread machine. */
  const botComputer = async (p: Awaited<ReturnType<typeof person>>) => {
    const cloudDevice = randomUUID(), agentId = randomUUID(), repoId = randomUUID()
    const sealed = sealSecret('synthetic-e2b-fixture', userE2bKeyAad(p.id))
    await pool.query('INSERT INTO user_e2b_keys("userId",ciphertext,iv,"keyVersion",last4) VALUES($1,$2,$3,$4,\'test\') ON CONFLICT DO NOTHING', [p.id, sealed.ciphertext, sealed.iv, sealed.keyVersion])
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,harnesses) VALUES ($1,$2,'Cloud computer','cloud',true,$3)`, [cloudDevice, p.id, JSON.stringify(desktopMachine)])
    await pool.query(`INSERT INTO cloud_machines ("workspaceId","ownerId","operationId","sandboxId","deviceId",state,"runtimeReady") VALUES ($1,$2,$3,$4,$5,'running',true)`, [p.workspaceId, p.id, randomUUID(), `sbx-${randomUUID()}`, cloudDevice])
    await pool.query(`INSERT INTO bot_desktops ("botId","workspaceId","ownerId",display) VALUES ($1,$2,$3,1)`, [p.botId, p.workspaceId, p.id])
    await pool.query('INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,\'claude_code\',$4)', [agentId, p.id, cloudDevice, `cloud-${agentId.slice(0, 8)}`])
    await pool.query('INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,$4,$5)', [repoId, cloudDevice, p.id, normalizeRepository(p.remote).key, p.remote])
    await pool.query('INSERT INTO bot_cloud_runtimes ("botId","ownerId","workspaceId",harness,"agentId","repoId") VALUES ($1,$2,$3,\'claude_code\',$4,$5)', [p.botId,p.id,p.workspaceId,agentId,repoId])
    return { cloudDevice, agentId, repoId }
  }

  for (const harness of ['codex', 'claude_code'] as const) await t.test(`native SDK ${harness} replies return to the live callback on the original claim`, async () => {
    const { PATCH } = await import('../app/v1/runs/[runId]/route')
    const { GET } = await import('../app/v1/devices/[deviceId]/commands/route')
    const { threadActionSession } = await import('./support/thread-action-request')
    const { getIssueThread, replyToThread } = await import('../app/actions/agents')
    const p = await person('live-' + harness)
    const codex = harness === 'codex'
    const model = codex ? 'key-model-c' : 'key-model-a'
    const key = await addKey(p.id, codex ? 'openai' : 'anthropic', (codex ? 'sk-' : 'sk-ant-') + randomBytes(16).toString('hex'), [model])
    const { runId } = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents[harness], repo: p.remote, model, apiKeyId: key.id }, p.botId)
    const response = await claim(p.deviceId, runId, p.token)
    assert.equal(response.status, 200, await response.clone().text())
    const { thread_id: threadId } = (await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [runId])).rows[0]
    const session = await threadActionSession(p.id, p.workspaceId)
    const sessionId = randomUUID(), turnId = randomUUID()
    const headers = { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456', authorization: 'Bearer ' + p.token }
    const patch = async (state: 'running' | 'waiting_input', input: Partial<import('@mikka/protocol/device').RunPatch> = {}) => {
      const result = await PATCH(new Request('https://mikka.test/v1/runs/' + runId, {
        method: 'PATCH', headers, body: JSON.stringify({ sessionId, state, ...input }),
      }), { params: Promise.resolve({ runId }) })
      assert.equal(result.status, 204, await result.clone().text())
    }
    const commands = async () => {
      const result = await GET(new Request('https://mikka.test/v1/devices/' + p.deviceId + '/commands', { headers }),
        { params: Promise.resolve({ deviceId: p.deviceId }) })
      assert.equal(result.status, 200, await result.clone().text())
      return (await result.json()).commands.filter((c: {kind: string}) => c.kind === 'answer')
    }
    const open = async (status: string) => {
      const { thread } = await session.run(() => getIssueThread(null, threadId, { kind: 'history' }))
      assert.equal(thread.latestRunId, runId)
      assert.equal(thread.status, status)
      return 'inputRequests' in thread ? thread.inputRequests ?? [] : []
    }
    const send = (nativeAnswer: import('@mikka/protocol/device').NativeAnswer) => session.run(() => replyToThread({
      threadId, expectedOwnerId: p.id, expectedWorkspaceId: p.workspaceId, expectedLatestRunId: runId, nativeAnswer,
    }))
    const options = [{ label: 'Mac', description: 'Desktop' }, { label: 'iOS', description: 'Mobile' }]
    const question = 'Which platforms?'
    const ask = (itemId: string) => ({
      method: 'item/tool/requestUserInput' as const, requestId: itemId,
      params: { threadId: sessionId, turnId, itemId, isBlocking: false, questions: [{ id: 'platform', header: 'Target', question, isOther: true, isSecret: false as const, options }] },
    })
    const requestId = randomUUID()
    const single = ask(requestId)
    const request = codex ? single : {
      method: 'AskUserQuestion' as const, requestId, params: { questions: [
        { header: 'Target', question, multiSelect: true, options: options.map(o => ({ ...o, preview: o.label + ' preview' })) },
      ] },
    }
    const answer: import('@mikka/protocol/device').NativeAnswer = codex
      ? { method: single.method, requestId, answers: { platform: { answers: ['Mac'] } } }
      : { method: 'AskUserQuestion', requestId, answers: { [question]: 'Mac, iOS' } }
    const state = codex ? 'running' : 'waiting_input'
    const earlier = ask(randomUUID())
    await patch('running')
    if (codex) await patch('running', { inputRequest: earlier })
    await patch(state, { inputRequest: request })
    const seen = await open(state)
    assert.equal(seen.length, codex ? 2 : 1)
    assert.deepEqual(seen.find(q => q.requestId === requestId), request)
    assert.deepEqual(await commands(), [])
    assert.deepEqual(await send(answer), { sent: true, continued: false, runId })
    await patch(state, { inputRequest: request })
    assert.deepEqual(await open(state), codex ? [earlier] : [])
    assert.deepEqual(await commands(), [{ kind: 'answer', runId, answer }])
    await patch('running', { inputResolved: requestId })
    assert.deepEqual(await commands(), [])
    assert.equal((await send(answer) as {error?: string}).error, 'threadReplaced')
    if (codex) {
      assert.deepEqual(await open('running'), [earlier])
      await patch('running', { inputResolved: earlier.requestId })
    }
    assert.deepEqual(await open('running'), [])
    assert.equal((await pool.query('SELECT 1 FROM factory_questions WHERE "originRunId"=$1', [runId])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE thread_id=$1', [threadId])).rowCount, 1)
  })

  await t.test('a retry-only claim preserves the original Plan intent and task', async () => {
    const p = await person('plan-retry')
    const key = await addKey(p.id, 'openai', 'sk-plan-retry-' + randomBytes(16).toString('hex'), ['key-model-a'])
    const params = { issueId: p.issueId, agentId: p.agents.codex, repo: p.remote, model: 'key-model-a', apiKeyId: key.id }
    const first = await queueRun(p.id, params, p.botId)
    const control = { kind: 'plan', task: 'Sketch the check' }
    await pool.query(`UPDATE agent_runs SET status='failed',"stopReason"='device_lost',"finishedAt"=now(),
      "agentDefinition"=jsonb_set("agentDefinition",'{followUpControl}',$2::jsonb) WHERE id=$1`, [first.runId, JSON.stringify(control)])
    const retry = await queueRun(p.id, { ...params, threadRunId: first.runId }, p.botId)
    await pool.query(`UPDATE agent_runs SET "retryOf"=$2,"continuesRunId"=NULL WHERE id=$1`, [retry.runId, first.runId])
    const response = await claim(p.deviceId, retry.runId, p.token, true, true, undefined, true, { [RECOVERY_WORKTREE_HEADER]: '1' })
    assert.equal(response.status, 200, await response.clone().text())
    const assignment = runAssignmentSchema.parse(await response.json())
    assert.deepEqual(assignment.followUpControl, control)
    assert.equal(assignment.followUp, control.task)
    assert.equal(assignment.continuesRunId, first.runId)
  })

  await t.test('native-v2 accepted feedback reaches the real device claim as a complete native-session follow-up', async () => {
    const p = await person('native-feedback-reader'), secret = 'sk-ant-native-reader-' + randomBytes(16).toString('hex')
    const key = await addKey(p.id, 'anthropic', secret, ['key-model-a'])
    const { builtinAgentProfileSelection } = await import('../lib/factory/agent-profile-definition')
    const agentProfile = builtinAgentProfileSelection({ ownerId: p.id, workspaceId: p.workspaceId }, {
      id: key.id, harness: 'claude_code', model: 'key-model-a', source: { kind: 'api_key', keyId: key.id },
    })
    const first = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'key-model-a', apiKeyId: key.id, agentProfile }, p.botId)
    const firstClaim = await claim(p.deviceId, first.runId, p.token)
    assert.equal(firstClaim.status, 200, await firstClaim.clone().text())
    const firstGrant = (await firstClaim.json()).blueprint
    assert.equal(firstGrant.stage, 'execute')
    await pool.query(`UPDATE agent_runs SET status='succeeded',"startedAt"=coalesce("startedAt",now()),"finishedAt"=now(),
      "leaseExpiresAt"=NULL,"sessionId"=$2,"worktreePath"='/synthetic/native-reader-worktree' WHERE id=$1`, [first.runId, 'native-reader-session-' + first.runId])
    const sessionId = randomUUID()
    await pool.query(`INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt")
      VALUES($1,$2,$3,now()+interval '1 hour',now(),now())`, [sessionId, randomUUID(), p.id])
    const who = { userId: p.id, workspaceId: p.workspaceId, credential: { kind: 'session' as const, id: sessionId } }
    const sourceRun = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [first.runId])).rows[0]
    const { ensureReviewScope } = await import('../lib/coding-workspace/diff/service')
    const scope = await ensureReviewScope({ database: pool, membership: workspacePool }, who, first.runId, sourceRun.deviceRepoId)
    const digest = (value: string) => createHash('sha256').update(value).digest('hex')
    const sourceVersion = digest('native-reader-accepted-source'), fullBody = 'Complete accepted body\n## More work in this thread\n---\n原始正文 🚀 END'
    const nativeRef = { runId: first.runId, repoId: sourceRun.deviceRepoId as string, repositoryId: '61393725', number: 927,
      baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) }
    const comments = [{ id: randomUUID(), anchor: { version: 2 as const, sourceVersion, fileVersion: digest('actual-frozen-file'),
      path: 'alpha.txt', side: 'RIGHT' as const, lineStart: 7, lineEnd: 9, hunkFingerprint: digest('actual-frozen-hunk') }, body: fullBody }]
    const input: NativeReviewBatch = { version: 2, sourceVersion, runId: first.runId, repoId: sourceRun.deviceRepoId,
      source: { kind: 'github_pull_request', reference: nativeRef, diffBaseSha: nativeRef.baseSha, manifestComplete: true },
      commentIds: comments.map(comment => comment.id), agent: { comments, note: '', failedCheckRefs: [] } }
    const { dispatchToTask } = await import('../lib/thread-dispatch')
    const child = await dispatchToTask(p.id, p.issueId, { note: 'Review the findings.', expectedRunId: first.runId,
      start: async (previous, note) => {
        assert.equal(previous?.id, first.runId)
        const queued = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'key-model-a',
          apiKeyId: key.id, agentProfile, threadRunId: previous!.id, note }, p.botId)
        const { rows: [linked] } = await pool.query('SELECT thread_id,"continuesRunId" FROM agent_runs WHERE id=$1', [queued.runId])
        assert.deepEqual(linked, { thread_id: sourceRun.thread_id, continuesRunId: first.runId }, 'admission commits the link before dispatch returns')
        return queued
      } })
    assert.ok('runId' in child, JSON.stringify(child))
    assert.equal(child.thread, 'continued')
    const { rows: [attempt] } = await pool.query('SELECT id FROM factory_attempts WHERE "runId"=$1 AND stage=\'execute\'', [child.runId])
    assert.ok(attempt, 'the feedback has a real execution attempt')
    const row = nativeBatchFixture(who, scope, input, { state: 'accepted', delivery: {
      kind: 'factory_repair', id: attempt.id, runId: child.runId, messageId: randomUUID(), headSha: nativeRef.headSha } })
    await pool.query(`INSERT INTO coding_workspace_review_batches(id,"boardId","snapshotId","userId",fingerprint,destination,state,input,receipt,"sourceEvidence")
      VALUES($1,$2,NULL,$3,$4,'agent','accepted',$5,$6,$7)`, [row.id, row.boardId, row.userId, row.fingerprint, row.input, row.receipt, row.sourceEvidence])
    const { workerDefinitionDigest } = await import('../lib/agent-kit/worker-digest')
    const frozen = { ...await definition(child.runId), workspaceReview: { batchId: row.id, fingerprint: row.fingerprint, sourceRunId: first.runId } }
    frozen.definitionDigest = workerDefinitionDigest(frozen)
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [child.runId, frozen])
    assert.equal((await pool.query('SELECT "continuesRunId" FROM agent_runs WHERE id=$1', [child.runId])).rows[0].continuesRunId, first.runId)
    const before = (await pool.query('SELECT * FROM coding_workspace_review_batches WHERE id=$1', [row.id])).rows[0]
    const response = await claim(p.deviceId, child.runId, p.token)
    assert.equal(response.status, 200, await response.clone().text())
    const assignment = runAssignmentSchema.parse(await response.json())
    assert.equal(assignment.runId, child.runId); assert.equal(assignment.continuesRunId, first.runId)
    assert.equal(assignment.resumeSessionId, 'native-reader-session-' + first.runId)
    assert.match(assignment.followUp!, /^Apply this workspace review/)
    assert.deepEqual(assignment.followUpContext!.map(block => block.kind), ['instructions', 'evidence', 'evidence'])
    assert.deepEqual(JSON.parse(assignment.followUpContext![2]!.text), comments[0])
    await assertGatewayCredential(assignment, 'anthropic', secret)
    assert.deepEqual((await pool.query('SELECT * FROM coding_workspace_review_batches WHERE id=$1', [row.id])).rows[0], before)
    assert.equal((await pool.query('SELECT 1 FROM coding_workspace_review_comments WHERE "boardId"=$1', [scope.boardId])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM coding_workspace_snapshots WHERE "boardId"=$1', [scope.boardId])).rowCount, 0)
    const replay = await claim(p.deviceId, child.runId, p.token)
    assert.equal(replay.status, 409, 'a consumed claim cannot deliver the accepted follow-up a second time')
  })

  await t.test('native writer reopens the admitted Factory attempt and the real claim consumes complete feedback', async t => {
    const p = await person('native-feedback-writer'), secret = 'sk-ant-native-writer-' + randomBytes(16).toString('hex')
    const key = await addKey(p.id, 'anthropic', secret, ['key-model-a'])
    const { builtinAgentProfileSelection } = await import('../lib/factory/agent-profile-definition')
    const agentProfile = builtinAgentProfileSelection({ ownerId: p.id, workspaceId: p.workspaceId }, {
      id: key.id, harness: 'claude_code', model: 'key-model-a', source: { kind: 'api_key', keyId: key.id },
    })
    const first = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'key-model-a', apiKeyId: key.id, agentProfile }, p.botId)
    const firstClaim = await claim(p.deviceId, first.runId, p.token)
    assert.equal(firstClaim.status, 200, await firstClaim.clone().text())
    const firstGrant = (await firstClaim.json()).blueprint
    assert.equal(firstGrant.stage, 'execute')
    await pool.query(`UPDATE agent_runs SET status='succeeded',"startedAt"=coalesce("startedAt",now()),"finishedAt"=now(),
      "leaseExpiresAt"=NULL,"sessionId"=$2,"worktreePath"='/synthetic/native-writer-worktree' WHERE id=$1`, [first.runId, 'native-writer-session-' + first.runId])
    const source = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [first.runId])).rows[0]
    const sessionId = randomUUID(), sessionToken = randomUUID()
    await pool.query(`INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt")
      VALUES($1,$2,$3,now()+interval '1 hour',now(),now())`, [sessionId, sessionToken, p.id])
    const directory = mkdtempSync(join(tmpdir(), 'native-writer-claim-git-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Native Writer Fixture', '-c', 'user.email=native@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: directory, encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' } }).trim()
    git('init', '--initial-branch=main'); git('config', 'core.autocrlf', 'false')
    const before = Buffer.from('before alpha.txt\nstable\n'), after = Buffer.from('after alpha.txt\nstable\n')
    writeFileSync(join(directory, 'alpha.txt'), before); git('add', '--all'); git('commit', '-qm', 'Native feedback base')
    const baseSha = git('rev-parse', 'HEAD'), baseTree = git('rev-parse', 'HEAD^{tree}')
    writeFileSync(join(directory, 'alpha.txt'), after); git('add', '--all'); git('commit', '-qm', 'Native feedback head')
    const headSha = git('rev-parse', 'HEAD'), headTree = git('rev-parse', 'HEAD^{tree}')
    const provider = await nativeFeedbackGitHub(t, { userId: p.id, runId: first.runId, repoId: source.deviceRepoId,
      fullName: new URL(p.remote).pathname.slice(1).replace(/\.git$/, ''), number: 927, baseSha, headSha, baseTree, headTree,
      files: [{ path: 'alpha.txt', before, after, patch: '@@ -1,2 +1,2 @@\n-before alpha.txt\n+after alpha.txt\n stable\n' }] })
    const { addFactoryPublicationEvidence, addFactoryVisualEvidence } = await import('./helpers/factory-visual-evidence')
    const { factoryResourceWorkspace } = await import('./helpers/factory-resource-boundary')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { createFactoryReconciler } = await import('../lib/factory/reconcile')
    await pool.query(`UPDATE agent_runs SET "stopReason"='submitted',report=$2 WHERE id=$1`, [first.runId, {
      sourceCommit: baseSha, publish: { commit: headSha, pushed: true }, verify: { status: 'passed' },
      summary: 'Review the change.', runtime: { observedModel: 'key-model-a' },
    }])
    await addFactoryVisualEvidence(pool, first.runId)
    const { store } = factoryRuntimeForBot(p.botId)
    await createFactoryReconciler(pool,store,undefined,{},p.botId,undefined,factoryResourceWorkspace(pool)).run(p.id,first.runId)
    const { task } = await store.read(p.id, firstGrant.taskId)
    assert.equal(task.stage, 'review', task.reason)
    await addFactoryPublicationEvidence(pool, firstGrant.taskId)
    assert.equal((await pool.query('UPDATE run_publications SET status=\'published\',"pullRequest"=$2 WHERE "runId"=$1',
      [first.runId, { url: provider.pullUrl }])).rowCount, 1, 'the original real queue retained this Run publication')
    const body = 'Complete writer feedback\n## More work in this thread\n---\n原始正文 🚀 END'
    const input = { githubEvent: 'REQUEST_CHANGES', nativeRef: provider.nativeRef, sourceVersion: provider.sourceVersion, idempotencyKey: randomUUID(),
      comments: [{ path: 'alpha.txt', line: 1, side: 'new', body }], note: 'Continue the original native session.', attachedChecks: [] }
    const { POST } = await import('../app/api/tasks/[taskId]/review/send/route')
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const send = async () => {
      const request = new Request(`http://127.0.0.1:3199/api/tasks/${p.issueId}/review/send`, { method: 'POST',
        headers: { authorization: 'Bearer ' + sessionToken, 'x-mikka-workspace-id': p.workspaceId, 'content-type': 'application/json' }, body: JSON.stringify(input) })
      const response = await runRequestScope(createRequestScope(request), () => POST(request, { params: Promise.resolve({ taskId: p.issueId }) }))
      assert.equal(response.status, 200, await response.clone().text())
      return await response.json() as { state: string; agent: { batchId: string; delivery?: { kind: string; runId?: string } | null }; github: { state: string } }
    }
    const sent = await send()
    assert.equal(sent.state, 'sent'); assert.equal(sent.agent.delivery?.kind, 'factory_repair'); assert.equal(sent.github.state, 'accepted')
    const childId = sent.agent.delivery!.runId!, child = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [childId])).rows[0]
    const batch = (await pool.query('SELECT * FROM coding_workspace_review_batches WHERE id=$1', [sent.agent.batchId])).rows[0]
    assert.equal(batch.input.version, 2); assert.equal(batch.snapshotId, null); assert.ok(batch.sourceEvidence)
    assert.equal(child.continuesRunId, first.runId); assert.equal(child.status, 'queued')
    assert.deepEqual(child.agentDefinition.workspaceReview, { batchId: batch.id, fingerprint: batch.fingerprint, sourceRunId: first.runId })
    const { workerDefinitionDigest } = await import('../lib/agent-kit/worker-digest')
    assert.equal(child.agentDefinition.definitionDigest, workerDefinitionDigest(child.agentDefinition))
    assert.equal(child.agentDefinition.promptDigest, createHash('sha256').update(JSON.stringify(child.prompt)).digest('hex'))
    assert.ok(!child.prompt.includes(body)); assert.ok(!('text' in batch.input.agent))
    assert.equal(batch.input.agent.comments[0].body, body)
    assert.equal((await pool.query('SELECT 1 FROM factory_attempts WHERE "runId"=$1 AND "taskId"=$2', [childId,firstGrant.taskId])).rowCount, 1,
      'the reviewed attempt stays on its original Factory task')
    const response = await claim(p.deviceId, childId, p.token)
    assert.equal(response.status, 200, await response.clone().text())
    const assignment = runAssignmentSchema.parse(await response.json())
    assert.equal(assignment.runId, childId); assert.equal(assignment.continuesRunId, first.runId)
    assert.equal(assignment.resumeSessionId, 'native-writer-session-' + first.runId)
    assert.equal(assignment.followUp, input.note)
    assert.equal(assignment.prompt, input.note)
    assert.deepEqual(assignment.followUpContext!.map(block => block.kind), ['instructions', 'evidence', 'evidence'])
    assert.deepEqual(assignment.inputContext!.slice(-3), assignment.followUpContext)
    assert.deepEqual(JSON.parse(assignment.followUpContext![2]!.text), batch.input.agent.comments[0])
    await assertGatewayCredential(assignment, 'anthropic', secret)
    assert.deepEqual((await pool.query('SELECT * FROM coding_workspace_review_batches WHERE id=$1', [batch.id])).rows[0], batch)
    assert.equal((await pool.query('SELECT 1 FROM coding_workspace_review_comments WHERE "boardId"=$1', [batch.boardId])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM coding_workspace_snapshots WHERE "boardId"=$1', [batch.boardId])).rowCount, 0)
    assert.equal((await claim(p.deviceId, childId, p.token)).status, 409)
    assert.deepEqual(await send(), sent); assert.equal(provider.posts().length, 1)
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [p.issueId])).rowCount, 2)
    assert.equal((await pool.query('SELECT 1 FROM run_messages WHERE "runId"=$1', [childId])).rowCount, 1)
  })

  await t.test('Project Environment crosses real queue, claim and daemon bootstrap; stale selections never claim or execute', async () => {
    const p = await person('project-environment-execution')
    const key = await addKey(p.id, 'anthropic', randomUUID(), ['fixture-model'])
    const resources = await import('../lib/project-resources/store')
    const { createWorkspaceSecret } = await import('../lib/secrets/store')
    // The same execution helper exercised by packages/daemon/test/project-environment.test.ts.
    // Here its only inputs are the assignment returned by the actual claim handler.
    const { WorktreeManager, runBranch } = await import('@mikka/daemon/worktrees')
    const projectId = randomUUID(), repositoryKey = normalizeRepository(p.remote).key
    const changedIssue = await task(p.id, p.workspaceId), revokedIssue = await task(p.id, p.workspaceId)
    const selectedValue = `environment-selected-${randomBytes(24).toString('hex')}`
    const unselectedValue = `environment-unselected-${randomBytes(24).toString('hex')}`
    const root = mkdtempSync(join(tmpdir(), 'mikka-project-environment-'))
    const checkout = join(root, 'checkout')
    mkdirSync(checkout)
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env,
      GIT_AUTHOR_NAME: 'Environment Fixture', GIT_AUTHOR_EMAIL: 'environment@example.invalid',
      GIT_COMMITTER_NAME: 'Environment Fixture', GIT_COMMITTER_EMAIL: 'environment@example.invalid' } }).trim()
    const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    const bootstrapScript = 'const fs=require("node:fs");fs.appendFileSync("bootstrap-count","run\\n");fs.writeFileSync(".env.local","FEATURE_MODE="+process.env.FEATURE_MODE+"\\nPROJECT_PASSWORD="+process.env.PROJECT_PASSWORD+"\\n")'
    const configuration = { runtime: 'local' as const, harness: 'claude_code' as const, variables: { FEATURE_MODE: 'accepted-environment' },
      repositoryKeys: [repositoryKey], setup: { copyFiles: ['.env.local'], command: `${shellQuote(process.execPath)} -e ${shellQuote(bootstrapScript)}`, approved: true }, secretIds: [] as string[] }
    try {
      git(checkout, 'init', '-q', '-b', 'main')
      git(checkout, 'remote', 'add', 'origin', p.remote)
      writeFileSync(join(checkout, 'README.md'), 'Existing checkout history\n')
      writeFileSync(join(checkout, '.gitignore'), '.env.local\nbootstrap-count\n')
      git(checkout, 'add', '.'); git(checkout, 'commit', '-q', '-m', 'existing main history')
      const originalHead = git(checkout, 'rev-parse', 'HEAD')
      git(checkout, 'checkout', '-q', '-b', 'environment-base')
      writeFileSync(join(checkout, 'environment-base.txt'), 'Selected Project base\n')
      git(checkout, 'add', '.'); git(checkout, 'commit', '-q', '-m', 'environment base history')
      const environmentHead = git(checkout, 'rev-parse', 'HEAD')
      git(checkout, 'checkout', '-q', 'main')
      writeFileSync(join(checkout, '.env.local'), 'LOCAL_ONLY=untouched\n')
      const manager = new WorktreeManager(join(root, 'worktrees'))
      const existingId = randomUUID(), existingWorktree = await manager.create(existingId, checkout, 'main')
      writeFileSync(join(existingWorktree, 'existing-note.txt'), 'Keep unrelated worktree edits\n')
      const existingStatus = git(existingWorktree, 'status', '--porcelain')

      const selected = await createWorkspaceSecret(p.id, p.workspaceId, { name: 'PROJECT_PASSWORD', kind: 'secret', value: selectedValue, scope: { type: 'repository', repository: repositoryKey.slice('v2/github.com/'.length) }, delivery: { mode: 'direct', exposeToAgent: true } })
      await createWorkspaceSecret(p.id, p.workspaceId, { name: 'UNSELECTED_PASSWORD', kind: 'secret', value: unselectedValue })
      configuration.secretIds = [selected.id]
      const environment = await resources.saveEnvironment(p.id, { workspaceId: p.workspaceId, name: 'Actual claim environment', configuration,
        repositories: [{ key: repositoryKey, clone: 'start', baseBranch: 'environment-base', primary: true }] })
      await pool.query(`INSERT INTO workspace_projects(id,"userId","workspaceId",name,summary,description,status,priority,lead,team,"startDate","targetDate","issueIds",revision)
        VALUES($1,$2,$3,'Environment execution','','','planned','none','','','','','[]',1)`, [projectId, p.id, p.workspaceId])
      await (await import('../lib/resource-access/projects')).registerProjectAccess(p.id, projectId, p.workspaceId)
      await seedProjectTasks(pool, projectId, [p.issueId, changedIssue, revokedIssue])
      await assignTaskEnvironment(pool, p.id, p.workspaceId, [p.issueId, changedIssue, revokedIssue], environment.id)
      const environmentBot = await seedBoundBot(pool, p.workspaceId, p.id, { environmentId: environment.id })
      const queue = (issueId: string) => queueRun(p.id, { issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'fixture-model', apiKeyId: key.id }, environmentBot)
      const persisted = async (runId: string) => ({
        run: (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [runId])).rows[0],
        tokens: (await pool.query('SELECT * FROM run_tokens WHERE "runId"=$1 ORDER BY id', [runId])).rows,
        publication: (await pool.query('SELECT * FROM run_publications WHERE "runId"=$1', [runId])).rows,
      })
      const noPlaintext = async () => {
        const durable = JSON.stringify({
          runs: (await pool.query('SELECT * FROM agent_runs WHERE "userId"=$1', [p.id])).rows,
          publications: (await pool.query('SELECT * FROM run_publications WHERE "userId"=$1', [p.id])).rows,
          events: (await pool.query('SELECT * FROM coordinator_events WHERE "userId"=$1', [p.id])).rows,
          resourceEvents: (await workspacePool.query('SELECT * FROM workspace_resource_events WHERE "workspaceId"=$1', [p.workspaceId])).rows,
          configuration: (await workspacePool.query('SELECT * FROM workspace_environments WHERE "workspaceId"=$1', [p.workspaceId])).rows,
        })
        assert.ok(!durable.includes(selectedValue) && !durable.includes(unselectedValue), 'Run snapshots, publication receipts and events never persist an opened Environment secret')
      }
      const { runId } = await queue(p.issueId)
      const queued = await persisted(runId)
      const frozen = queued.run.agentDefinition.projectExecution
      assert.equal(frozen.workspaceId, p.workspaceId); assert.equal(frozen.projectId, projectId)
      assert.equal(frozen.repositoryKey, repositoryKey); assert.equal(frozen.baseBranch, 'environment-base')
      assert.deepEqual(frozen.environment.secretIds, [selected.id])
      assert.deepEqual(frozen.environment.variables, configuration.variables)
      assert.equal(frozen.environment.revision, environment.revision)
      assert.equal(queued.run.status, 'queued'); assert.equal(queued.run.startedAt, null)
      assert.equal(queued.tokens.length, 0)
      await noPlaintext()

      const refuse = async (id: string, code: string, header = true) => {
        const before = await persisted(id)
        const response = await claim(p.deviceId, id, p.token, true, header)
        assert.equal(response.status, 409)
        const body = await response.json()
        assert.equal(body.code, code)
        for (const field of ['runId', 'taskEnv', 'taskSecretNames', 'projectEnvironment', 'modelCredential', 'mcp']) assert.equal(body[field], undefined)
        assert.deepEqual(await persisted(id), before, 'rejection leaves the queued Run, token set and publication history untouched')
        assert.equal(await recorded(id), null)
        assert.equal(existsSync(manager.pathFor(id)), false, 'a rejected claim gives the daemon no assignment or worktree to execute')
      }
      await refuse(runId, 'projectEnvironmentUnavailable', false)
      const response = await claim(p.deviceId, runId, p.token, true, true)
      assert.equal(response.status, 200, 'the environment-capable daemon claims the exact frozen selection')
      const assignment = runAssignmentSchema.parse(await response.json())
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
      assert.equal(assignment.baseBranch, 'environment-base')
      assert.deepEqual(assignment.projectEnvironment, { ...environment, setup: configuration.setup })
      assert.deepEqual(Object.keys(assignment.taskEnv ?? {}).sort(), ['FEATURE_MODE', 'PROJECT_PASSWORD'])
      assert.equal(assignment.taskEnv?.FEATURE_MODE, configuration.variables.FEATURE_MODE)
      assert.ok(assignment.taskEnv?.PROJECT_PASSWORD === selectedValue, 'claim opens the exact selected encrypted Workspace secret')
      assert.deepEqual(assignment.taskSecretNames, ['PROJECT_PASSWORD'])
      const worktree = await manager.create(assignment.runId, checkout, assignment.baseBranch!)
      assert.equal(git(worktree, 'rev-parse', 'HEAD'), environmentHead)
      assert.equal(git(worktree, 'symbolic-ref', '--short', 'HEAD'), runBranch(assignment.runId))
      assert.equal(await manager.bootstrap(worktree, checkout, assignment.projectEnvironment!.setup, assignment.taskEnv), 'done')
      assert.ok(readFileSync(join(worktree, '.env.local'), 'utf8') === `FEATURE_MODE=${configuration.variables.FEATURE_MODE}\nPROJECT_PASSWORD=${selectedValue}\n`, 'the real bootstrap child receives the claim variables without printing secrets')
      assert.equal(readFileSync(join(worktree, 'bootstrap-count'), 'utf8'), 'run\n')
      assert.equal(git(checkout, 'symbolic-ref', '--short', 'HEAD'), 'main')
      assert.equal(git(checkout, 'rev-parse', 'HEAD'), originalHead)
      assert.equal(git(checkout, 'rev-parse', 'environment-base'), environmentHead)
      assert.equal(readFileSync(join(checkout, '.env.local'), 'utf8'), 'LOCAL_ONLY=untouched\n')
      assert.equal(git(existingWorktree, 'rev-parse', 'HEAD'), originalHead)
      assert.equal(git(existingWorktree, 'symbolic-ref', '--short', 'HEAD'), runBranch(existingId))
      assert.equal(git(existingWorktree, 'status', '--porcelain'), existingStatus)
      assert.equal(readFileSync(join(existingWorktree, 'existing-note.txt'), 'utf8'), 'Keep unrelated worktree edits\n')
      const accepted = await persisted(runId)
      assert.equal(accepted.run.status, 'preparing')
      assert.deepEqual(accepted.run.agentDefinition, queued.run.agentDefinition)
      await noPlaintext()

      const changedRun = await queue(changedIssue)
      await resources.saveEnvironment(p.id, { workspaceId: p.workspaceId, ...environment, name: 'Changed after admission', configuration: { ...configuration, variables: { FEATURE_MODE: 'later-environment' } } })
      await refuse(changedRun.runId, 'projectEnvironmentUnavailable')
      const revokedRun = await queue(revokedIssue)
      await resources.saveWorkspaceRepositoryPolicy(p.id, { workspaceId: p.workspaceId, revision: 0, mode: 'restricted', repositoryKeys: [] })
      await refuse(revokedRun.runId, 'projectRepositoryDenied')
      assert.deepEqual(await persisted(runId), accepted, 'later Environment edits and repository withdrawal never rewrite an admitted historical Run')
      assert.equal(readFileSync(join(worktree, 'bootstrap-count'), 'utf8'), 'run\n', 'neither refused claim starts another bootstrap child')
      await noPlaintext()
    } finally {
      rmSync(root, { recursive: true, force: true })
      await workspacePool.query('DELETE FROM workspace_task_environments WHERE "workspaceId"=$1', [p.workspaceId])
      await workspacePool.query('DELETE FROM workspace_projects WHERE id=$1', [projectId])
      await workspacePool.query('DELETE FROM workspace_environments WHERE "workspaceId"=$1', [p.workspaceId])
      await workspacePool.query('DELETE FROM workspace_repository_policies WHERE "workspaceId"=$1', [p.workspaceId])
      await workspacePool.query('DELETE FROM workspace_resource_events WHERE "workspaceId"=$1', [p.workspaceId])
      await pool.query('DELETE FROM workspace_secrets WHERE "workspaceId"=$1', [p.workspaceId])
    }
  })

  await t.test('bot-less shared tasks freeze their own tenant and survive personal Coordinator backfill', async () => {
    const p = await person('task-tenant')
    const key = await addKey(p.id, 'anthropic', randomUUID(), ['fixture-model'])
    const personal = await seedPersonalWorkspace(pool, p.id)
    await pool.query('update mikka_workspaces set "createdAt"=\'2000-01-01\' where id=$1', [personal])
    const { runId } = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote,
      model: 'fixture-model', apiKeyId: key.id, modelDispatch: { mode: 'preference', location: 'local' } })
    const frozen = await definition(runId)
    assert.equal(frozen.executionIdentity.workspaceId, p.workspaceId)
    assert.equal(frozen.executionIdentity.botId, null)
    assert.equal((await pool.query('select "workspaceId" from agent_runs where id=$1', [runId])).rows[0].workspaceId, p.workspaceId)
    const { runId: personalRun } = await queueRun(p.id, { issueId: await task(p.id, personal), agentId: p.agents.claude_code, repo: p.remote,
      model: 'fixture-model', apiKeyId: key.id, modelDispatch: { mode: 'picked', location: 'local' } })
    const personalFrozen = await definition(personalRun)
    const coordinator = await import('../lib/coordinator/coordinator-bot')
    const personalBot = await coordinator.coordinatorBot(p.id, personal, { backfill: false })
    await coordinator.backfillCoordinatorChat(pool, p.id, personalBot)
    assert.deepEqual(await definition(runId), frozen)
    assert.deepEqual(await definition(personalRun), personalFrozen)
    const rows = (await pool.query('select "botId","workspaceId" from agent_runs where id=any($1::uuid[])', [[runId, personalRun]])).rows
    assert.ok(rows.every(row => row.botId === null), 'backfill never rewrites a frozen execution identity, even in its own tenant')
    assert.deepEqual(new Set(rows.map(row => row.workspaceId)), new Set([p.workspaceId, personal]))
    await assert.rejects(pool.query(`update agent_runs set "agentDefinition"=jsonb_set("agentDefinition",'{executionIdentity,workspaceId}',to_jsonb($2::text)) where id=$1`, [runId, personal]), /taskWorkspaceMismatch/)
    const foreignBot = await seedBoundBot(pool, personal, p.id)
    await assert.rejects(queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'fixture-model' }, foreignBot), { code: 'runInvalid' })
    assert.equal((await pool.query('select count(*)::int as n from agent_runs where "userId"=$1', [p.id])).rows[0].n, 2)
    const accepted = await claim(p.deviceId, runId, p.token)
    assert.equal(accepted.status, 200, await accepted.text())
  })

  await t.test('own device: a bot saved on a key model receives a token pinned to that run, model and key', async t => {
    const p = await person('key-device')
    const { ModelAdmissionStore } = await import('../lib/model-admission/store')
    const { modelAdmissionRevision } = await import('../lib/model-admission/contract')
    await new ModelAdmissionStore(pool).set({ workspaceId: p.workspaceId, ownerId: p.id }, modelAdmissionRevision(null), {
      schemaVersion: 1, routes: [{ provider: 'litellm', endpoint: process.env.MIKKA_LITELLM_URL, model: 'key-model-a',
        servingProviders: ['litellm'], principalIds: [p.id], dataRegions: ['unknown'] }],
    })
    const secret = `sk-ant-${randomBytes(16).toString('hex')}`
    const key = await addKey(p.id, 'anthropic', secret, ['key-model-a', 'key-model-b'])
    await keys.setBotApiKeyChoice(pool, { ownerId: p.id, workspaceId: p.workspaceId }, p.botId, key.id, 'key-model-a')
    const { runId } = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'key-model-a' }, p.botId)
    const frozen = await definition(runId)
    assert.deepEqual(frozen.apiKey, { keyId: key.id, model: 'key-model-a' }, 'the bot\'s saved key model')
    assert.equal(frozen.subscription, undefined)
    assert.equal(frozen.modelSource, 'api_key')
    assert.equal(frozen.model, 'key-model-a')
    assert.ok(!JSON.stringify((await pool.query('SELECT * FROM agent_runs WHERE id=$1', [runId])).rows[0]).includes(secret), 'the run row holds the key id only')
    assert.equal(await recorded(runId), null, 'nothing is opened at dispatch')

    const old = await claim(p.deviceId, runId, p.token, false)
    assert.equal(old.status, 409)
    assert.equal((await old.json()).code, 'daemonUpgradeRequired', 'a daemon that cannot inject the key never gets the run')
    assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1', [runId])).rows[0].status, 'queued')
    assert.equal(await recorded(runId), null)

    await t.test('a tombstoned queued Run never opens preparation credentials or reserves publication', async () => {
      // Exercise a queued row whose publication has not been prepared yet.
      await pool.query('DELETE FROM run_publications WHERE "runId"=$1', [runId])
      await pool.query('UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1', [runId])
      try {
        const response = await claim(p.deviceId, runId, p.token)
        await response.arrayBuffer()
        const { rows: [effects] } = await pool.query(`SELECT status,
          EXISTS (SELECT 1 FROM run_publications WHERE "runId"=$1) AS publication,
          EXISTS (SELECT 1 FROM model_gateway_tokens WHERE "runId"=$1) AS gateway
          FROM agent_runs WHERE id=$1`, [runId])
        assert.deepEqual({ http: response.status, ...effects }, { http: 409, status: 'queued', publication: false, gateway: false })
      } finally { await pool.query('UPDATE agent_runs SET "deletedAt"=NULL WHERE id=$1', [runId]) }
    })
    const response = await claim(p.deviceId, runId, p.token)
    const text = await response.text()
    assert.equal(response.status, 200, text)
    const assignment = JSON.parse(text)
    const grant = await assertGatewayCredential(assignment, 'anthropic', secret)
    assert.deepEqual(grant?.source, { kind: 'api_key', keyId: key.id })
    assert.equal(grant?.ownerId, p.id)
    assert.equal(grant?.workspaceId, p.workspaceId)
    assert.equal(assignment.model, 'key-model-a')
    const audits = await pool.query(`SELECT metadata FROM workspace_audit_events WHERE "workspaceId"=$1 AND action='model.admitted'`, [p.workspaceId])
    assert.ok(audits.rows.some(row => row.metadata.provider === 'litellm' && row.metadata.model === 'key-model-a' && row.metadata.endpoint === process.env.MIKKA_LITELLM_URL))
    assert.equal(assignment.subscriptionBinding, undefined)
    assert.equal(await recorded(runId), key.id, 'recorded so withdrawing the key stops the run')
    await keys.removeApiKey(pool, p.id, key.id)
    assert.ok((await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1', [runId])).rows[0].stopRequestedAt, 'the claimed run is stopped')
  })

  await t.test('own device on Codex: an OpenAI key runs through the scoped Mikka gateway', async () => {
    const p = await person('key-codex')
    const secret = `sk-${randomBytes(16).toString('hex')}`
    const key = await addKey(p.id, 'openai', secret, ['key-model-c'])
    await keys.setBotApiKeyChoice(pool, { ownerId: p.id, workspaceId: p.workspaceId }, p.botId, key.id, 'key-model-c')
    const { runId } = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.codex, repo: p.remote, model: 'key-model-c' }, p.botId)
    assert.deepEqual((await definition(runId)).apiKey, { keyId: key.id, model: 'key-model-c' })
    const response = await claim(p.deviceId, runId, p.token)
    assert.equal(response.status, 200, await response.clone().text())
    await assertGatewayCredential(await response.json(), 'openai', secret)
    // LiteLLM converts the selected OpenAI key's protocol for Claude Code too.
    const other = await queueRun(p.id, { issueId: await task(p.id, p.workspaceId), agentId: p.agents.claude_code, repo: p.remote, model: 'key-model-c' }, p.botId)
    assert.deepEqual((await definition(other.runId)).apiKey, { keyId: key.id, model: 'key-model-c' })
  })

  for (const repository of [false, true]) await t.test(`local CLI Worker dispatch from device Foreman through ${repository ? 'repository' : 'standalone'} claim`, async t => {
    const { updateWorkspaceWorker } = await import('../lib/factory/worker-service')
    const { AgentProfileStore } = await import('../lib/factory/agent-profile-store')
    const { startFactoryThread } = await import('../lib/threads/foreman-intake')
    const { pairForeman, finishNativeDelegation } = await import('./support/native-thread')
    const { deviceClaimSchema } = await import('@mikka/protocol/device')
    const p = await person('local-cli-' + repository)
    const scope = { ownerId: p.id, workspaceId: p.workspaceId }
    const harness = repository ? 'codex' : 'claude_code', model = 'device-worker-model'
    const agentId = p.agents[harness]
    const store = new AgentProfileStore(pool)
    const routing = { place: 'device', deviceId: p.deviceId, agentId, harness, model, effort: 'high', source: { kind: 'local_cli' } }
    const save = () => updateWorkspaceWorker(store, scope, 'implementer', { version: 1, routing })
    await assert.rejects(save(), { code: 'agentHarnessMissing' }, 'an installed binary alone does not offer local login')
    const harnesses = [{ harness, installed: true, localCli: true, toolApproval: true,
      modelSlots: [{ slot: 'first', name: 'Device model', model, efforts: ['high'] }] }]
    await pool.query('UPDATE devices SET harnesses=$1 WHERE id=$2 AND "ownerId"=$3', [JSON.stringify(harnesses), p.deviceId, p.id])
    const saved = await save()
    assert.equal(saved.routing.source?.kind, 'local_cli')
    const { rows: [{ environmentId }] } = await pool.query('SELECT "environmentId" FROM bots WHERE id=$1', [p.botId])
    const repositoryKey = normalizeRepository(p.remote).key
    if (repository) {
      const github = githubAppStub()
      t.after(() => github.restore())
      const { rows: [account] } = await pool.query(`SELECT "accountId" FROM account WHERE "userId"=$1 AND "providerId"='github'`, [p.id])
      await connectGitHub(github, p.id, account.accountId, [repositoryKey.slice('v2/github.com/'.length)])
      await pool.query('UPDATE workspace_environments SET configuration=$2 WHERE id=$1', [environmentId, { repositoryKeys: [repositoryKey] }])
    }
    await pairForeman(p.id, p.deviceId)
    const message = 'Apply the requested change on this computer.'
    const { threadId } = await startFactoryThread(scope, { expectedOwnerId: p.id, expectedWorkspaceId: p.workspaceId,
      requestId: randomUUID(), botId: p.botId, environmentId, message, foremanModel: { id: 'device:' + p.deviceId + ':test-foreman' },
      ...(repository ? { repositoryKey, delivery: 'pull_request' } : {}) })
    const { runId } = await finishNativeDelegation(p.id, threadId, p.deviceId, message)
    const frozen = await definition(runId)
    assert.partialDeepStrictEqual(frozen, { harness, model, modelSource: 'local_cli', pinnedDeviceId: p.deviceId,
      modelDispatch: { mode: 'picked', location: 'local', effort: 'high', entry: { id: agentId, source: routing.source } },
      executionIdentity: { billingAccount: { model: { kind: 'native_login', ownerId: p.id, resourceId: p.deviceId } } } })
    for (const field of ['apiKey', 'subscription', 'credits']) assert.equal(field in frozen, false)
    const old = await claim(p.deviceId, runId, p.token, false, true, undefined, false, { [STANDALONE_THREAD_HEADER]: '1' })
    assert.equal(old.status, 409)
    assert.equal((await old.json()).code, 'projectEnvironmentUnavailable')
    const response = await claim(p.deviceId, runId, p.token, false, true, undefined, false,
      { [STANDALONE_THREAD_HEADER]: '1', [THREAD_WORKTREES_HEADER]: '1' })
    assert.equal(response.status, 200)
    const assignment = deviceClaimSchema.parse(await response.json())
    assert.partialDeepStrictEqual(assignment, { localCli: true, harness, model, effort: 'high', deviceId: p.deviceId,
      threadId, blueprint: { stage: 'execute', workerId: 'implementer' } })
    assert.equal(Boolean(assignment.issueId), repository)
    assert.equal(assignment.projectEnvironment?.threadScoped, true)
    for (const field of ['modelCredential', 'subscriptionBinding', 'subscriptionContext', 'subscriptionLease'])
      assert.equal(field in assignment, false)
    assert.equal(await recorded(runId), null)
    assert.equal((await pool.query(`SELECT 1 FROM model_gateway_tokens WHERE "runId"=$1
      UNION ALL SELECT 1 FROM byos_native_runs WHERE "runId"=$1`, [runId])).rowCount, 0)
  })

  await t.test('local native execution needs an account and freezes the selected source at first admission', async t => {
    const p = await person('key-local-login')
    const github = githubAppStub()
    t.after(() => github.restore())
    const account = (await pool.query(`SELECT "accountId" FROM account WHERE "userId"=$1 AND "providerId"='github'`, [p.id])).rows[0].accountId
    await connectGitHub(github, p.id, account, [normalizeRepository(p.remote).key.slice('v2/github.com/'.length)])
    const request = { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'login-model' }
    await addKey(p.id, 'anthropic', randomUUID(), ['unrelated-model'])
    await assert.rejects(queueRun(p.id, request, p.botId), { code: 'executionAccountUnavailable' })
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [p.issueId])).rowCount, 0)
    const secret = randomUUID()
    const key = await addKey(p.id, 'anthropic', secret, [request.model])
    const { builtinAgentProfileSelection } = await import('../lib/factory/agent-profile-definition')
    const agentProfile = builtinAgentProfileSelection({ ownerId: p.id, workspaceId: p.workspaceId }, {
      id: key.id, harness: 'claude_code', model: request.model, source: { kind: 'api_key', keyId: key.id },
    })
    const { runId } = await queueRun(p.id, { ...request, agentProfile }, p.botId)
    const frozen = await definition(runId)
    assert.deepEqual(frozen.agentProfile, agentProfile)
    assert.equal(frozen.modelSource, 'api_key')
    assert.equal(frozen.apiKey.keyId, key.id)
    const { binding } = await subscribe(p)
    await pool.query('UPDATE byos_bindings SET "modelId"=$2 WHERE id=$1', [binding, request.model])
    const response = await claim(p.deviceId, runId, p.token)
    assert.equal(response.status, 200, await response.clone().text())
    const assignment = await response.json()
    await assertGatewayCredential(assignment, 'anthropic', secret)
    assert.equal(assignment.subscriptionBinding, undefined)
    assert.equal(assignment.subscriptionContext, undefined)
    assert.equal(await recorded(runId), key.id)

    // A later Foreman turn keeps both the original key and its native session.
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { resumeNativeWorker } = await import('./support/native-thread')
    const sid = randomUUID()
    await pool.query('UPDATE agent_runs SET "sessionId"=$2 WHERE id=$1', [runId, sid])
    await persistRunCompletion(p.id, runId, {
      stopReason: 'submitted', report: { ...emptyRunReport('Implemented.'), verify: { status: 'passed' } },
    }, p.deviceId)
    await factoryRuntimeForBot(p.botId).reconcile.run(p.id, runId)
    const next = await resumeNativeWorker(p.id, runId, 'Next request', randomUUID())
    assert.notEqual(next.runId, runId)
    assert.equal((await definition(next.runId)).apiKey.keyId, key.id)
    const again = await claim(p.deviceId, next.runId, p.token)
    assert.equal(again.status, 200, await again.clone().text())
    const resumed = await again.json()
    assert.equal(resumed.resumeSessionId, sid)
    assert.equal(resumed.subscriptionBinding, undefined)
    assert.equal(await recorded(next.runId), key.id)
  })

  await t.test('a default subscription is bound to this local Agent before its first run and never replaced at claim', async () => {
    const p = await person('unbound-subscription')
    const { seedAllowedModel, ALLOWED_MODEL: model } = await import('./support/allowed-model')
    const { connectionId } = await seedAllowedModel(pool, p.id, { workspaceId: p.workspaceId, deviceIds: [p.deviceId] })
    const { runId } = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.codex, repo: p.remote, model }, p.botId)
    const first = await definition(runId)
    assert.equal(first.modelSource, 'subscription')
    assert.deepEqual(first.modelDispatch.entry.source, { kind: 'subscription', connectionId })
    const { nativeRunBinding } = await import('../lib/computer/native-run-binding')
    const binding = await nativeRunBinding(pool, p.id, p.agents.codex, 'codex', p.workspaceId, first.subscription.bindingId)
    assert.equal(binding?.connectionId, connectionId)
    await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1 AND "ownerId"=$2', [connectionId, p.id])
    await addKey(p.id, 'openai', randomUUID(), [model])
    const refused = await claim(p.deviceId, runId, p.token)
    assert.equal(refused.status, 409)
    assert.equal((await refused.json()).modelCredential, undefined)
    assert.equal(await recorded(runId), null)
  })

  await t.test('a withdrawn key: the claim is refused, the run ends and nothing is handed out', async () => {
    const p = await person('key-withdrawn')
    const key = await addKey(p.id, 'anthropic', `sk-ant-${randomBytes(16).toString('hex')}`, ['key-model-a'])
    await keys.setBotApiKeyChoice(pool, { ownerId: p.id, workspaceId: p.workspaceId }, p.botId, key.id, 'key-model-a')
    const { runId } = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'key-model-a' }, p.botId)
    assert.equal((await definition(runId)).apiKey.keyId, key.id)
    await keys.removeApiKey(pool, p.id, key.id)
    const response = await claim(p.deviceId, runId, p.token)
    assert.equal(response.status, 409)
    const body = await response.json()
    assert.equal(body.code, 'apiKeyUnavailable')
    assert.equal(body.modelCredential, undefined)
    const run = (await pool.query('SELECT status,"stopReason" FROM agent_runs WHERE id=$1', [runId])).rows[0]
    assert.notEqual(run.status, 'queued', 'the run does not wait for a key that is gone')
    assert.notEqual(run.status, 'preparing')
    assert.equal(await recorded(runId), null)
  })

  await t.test('a key newly known rejected refuses the frozen run at claim with credential health', async () => {
    const p = await person('key-rejected-before-claim')
    const key = await addKey(p.id, 'anthropic', `sk-ant-${randomBytes(16).toString('hex')}`, ['key-model-a'])
    const { runId } = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'key-model-a' }, p.botId)
    assert.equal((await definition(runId)).apiKey.keyId, key.id)
    await pool.query('UPDATE model_api_keys SET "modelsError"=$2 WHERE id=$1', [key.id, 'invalid'])
    const response = await claim(p.deviceId, runId, p.token)
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { error: 'API key unavailable.', code: 'apiKeyUnavailable',
      health: { reason: 'key_rejected', action: 'replace_key' } })
    assert.equal((await pool.query('SELECT "stopReason" FROM agent_runs WHERE id=$1', [runId])).rows[0]?.stopReason, 'blocked')
    assert.equal(await recorded(runId), null)
  })

  await t.test('HTTP local claims use only the configured loopback gateway and require a compatible daemon', async () => {
    const savedOrigin = process.env.BETTER_AUTH_URL
    try {
      process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3000'
      for (const origin of ['http://127.0.0.1:3000', 'http://localhost:3000', 'http://127.0.0.1:3001', 'http://remote.example:3000']) {
        const allowed = origin === 'http://127.0.0.1:3000'
        if (origin === 'http://remote.example:3000') process.env.BETTER_AUTH_URL = origin
        const p = await person('key-loopback-claim'), secret = `sk-ant-${randomBytes(16).toString('hex')}`
        const key = await addKey(p.id, 'anthropic', secret, ['key-model-a'])
        const { runId } = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'key-model-a', apiKeyId: key.id }, p.botId)
        if (allowed) {
          const old = await claim(p.deviceId, runId, p.token, true, true, origin, false)
          assert.equal(old.status, 409)
          assert.equal((await old.json()).code, 'daemonUpgradeRequired')
          assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1', [runId])).rows[0].status, 'queued')
        }
        const response = await claim(p.deviceId, runId, p.token, true, true, origin), body = await response.text()
        assert.ok(!body.includes(secret))
        if (allowed) {
          assert.equal(response.status, 200, body)
          const assignment = runAssignmentSchema.parse(JSON.parse(body))
          const grant = await assertGatewayCredential(assignment, 'anthropic', secret, origin)
          assert.deepEqual(grant?.source, { kind: 'api_key', keyId: key.id })
        } else {
          assert.equal(response.status, 409, body)
          assert.equal(JSON.parse(body).code, 'apiKeyUnavailable')
          assert.equal(await recorded(runId), null)
          assert.equal((await pool.query('SELECT count(*)::int AS n FROM model_gateway_tokens WHERE "runId"=$1', [runId])).rows[0].n, 0)
        }
      }
    } finally { if (savedOrigin === undefined) delete process.env.BETTER_AUTH_URL; else process.env.BETTER_AUTH_URL = savedOrigin }
  })

  await t.test('a cloud runner cannot receive an HTTP loopback gateway token even when the server origin matches', async () => {
    const p = await person('key-cloud-loopback'), secret = `sk-ant-${randomBytes(16).toString('hex')}`
    await addKey(p.id, 'anthropic', secret, ['key-model-a'])
    const { agentId, repoId } = await botComputer(p)
    const { runId } = await queueCloudRun(pool, { userId: p.id, workspaceId: p.workspaceId }, { botId: p.botId, issueId: p.issueId, agentId, deviceRepoId: repoId, title: 'Task', body: '', model: 'key-model-a' })
    const machines = await fakeThreadMachines(pool, taskMachine)
    const thread = await machines.start({ userId: p.id, workspaceId: p.workspaceId }, runId).finally(() => machines.restore())
    const savedOrigin = process.env.BETTER_AUTH_URL
    try {
      process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3000'
      const response = await claim(thread.deviceId, runId, thread.token, true, true, process.env.BETTER_AUTH_URL)
      assert.equal(response.status, 409)
      const body = await response.text()
      assert.equal(JSON.parse(body).code, 'apiKeyUnavailable')
      assert.ok(!body.includes(secret))
      assert.equal(await recorded(runId), null)
    } finally { if (savedOrigin === undefined) delete process.env.BETTER_AUTH_URL; else process.env.BETTER_AUTH_URL = savedOrigin }
  })

  await t.test('subscription and key on a device: the subscription goes first, also when used up; the bot\'s saved key model picks the key', async () => {
    const p = await person('key-and-subscription')
    const key = await addKey(p.id, 'anthropic', `sk-ant-${randomBytes(16).toString('hex')}`, ['key-model-a', 'subscription-model'])
    const { connection, binding } = await subscribe(p)
    // The run names its model; the subscription lists it, as a connected account does.
    await pool.query('UPDATE byos_connections SET "modelCatalog"=$2 WHERE id=$1', [connection, JSON.stringify({ revision: '1', models: ['subscription-model'] })])
    const queue = async () => definition((await queueRun(p.id, { issueId: await task(p.id, p.workspaceId), agentId: p.agents.claude_code, repo: p.remote, model: 'subscription-model' }, p.botId)).runId)
    const first = await queue()
    assert.equal(first.subscription?.bindingId, binding)
    assert.equal(first.apiKey, undefined)

    await exhaust(connection)
    const exhausted = await queue()
    assert.equal(exhausted.subscription?.bindingId, binding, 'on a device the CLI login stays: a stored key is not turned into per-token billing')
    assert.equal(exhausted.apiKey, undefined)
    await pool.query('UPDATE byos_connections SET quota=NULL WHERE id=$1', [connection])

    await keys.setBotApiKeyChoice(pool, { ownerId: p.id, workspaceId: p.workspaceId }, p.botId, key.id, 'subscription-model')
    // The dispatcher names the saved key with the model, as dispatch_run does from 优先使用的模型.
    const chosen = definition((await queueRun(p.id, { issueId: await task(p.id, p.workspaceId), agentId: p.agents.claude_code, repo: p.remote, model: 'subscription-model', apiKeyId: key.id }, p.botId)).runId)
    assert.deepEqual((await chosen).apiKey, { keyId: key.id, model: 'subscription-model' }, 'the bot\'s saved choice wins (§ 2)')
    assert.equal((await chosen).subscription, undefined)
  })

  await t.test('a rule\'s model only an API key lists runs on that key, beside a usable subscription; one the subscription lists stays on it', async () => {
    const p = await person('key-rule-model')
    const key = await addKey(p.id, 'anthropic', `sk-ant-${randomBytes(16).toString('hex')}`, ['key-only-model', 'shared-model'])
    const { connection } = await subscribe(p)
    await pool.query('UPDATE byos_connections SET "modelCatalog"=$2 WHERE id=$1', [connection, JSON.stringify({ revision: '1', models: ['subscription-model', 'shared-model'] })])
    const queue = async (model: string) => {
      if (model !== 'key-only-model') await (await import('../lib/model-dispatch')).bindAgentToConnection(pool, { ownerId: p.id, workspaceId: p.workspaceId }, p.agents.claude_code, 'claude_code', connection, model)
      return definition((await queueRun(p.id, { issueId: await task(p.id, p.workspaceId), agentId: p.agents.claude_code, repo: p.remote, model }, p.botId)).runId)
    }
    const keyed = await queue('key-only-model')
    assert.deepEqual(keyed.apiKey, { keyId: key.id, model: 'key-only-model' }, 'a model the subscription does not offer is never asked of it')
    assert.equal(keyed.subscription, undefined)
    for (const model of ['shared-model', 'subscription-model']) {
      const kept = await queue(model)
      assert.equal(kept.subscription?.modelId, model, `${model}: the selected subscription model stays frozen`)
      assert.equal(kept.apiKey, undefined)
    }
  })

  await t.test('explicit thread model and key remain independent of the Bot chat preference on device and cloud', async () => {
    const p = await person('chat-thread-choice')
    const { connection, binding } = await subscribe(p)
    await pool.query('UPDATE byos_connections SET "modelCatalog"=$2 WHERE id=$1', [connection, JSON.stringify({ revision: '1', models: ['subscription-model'] })])
    const chatKey = await keys.addApiKey(pool, p.id, { provider: 'deepseek', apiKey: `fixture-chat-${randomUUID()}` }, { fetch: models(['deepseek-chat']) })
    const sonnet = 'claude-sonnet-fixture'
    const threadKey = await addKey(p.id, 'anthropic', `fixture-thread-${randomUUID()}`, ['subscription-model', sonnet])
    await keys.setBotApiKeyChoice(pool, { ownerId: p.id, workspaceId: p.workspaceId }, p.botId, chatKey.id, 'deepseek-chat')
    const { agentId, repoId } = await botComputer(p)
    const { cloudRunCredentials } = await import('../lib/computer/dispatch-runtime')
    const preflight = (model: string) => cloudRunCredentials(pool, { userId: p.id, workspaceId: p.workspaceId }, { agentId }, 'claude_code', model)
    assert.equal((await preflight('subscription-model')).apiKey?.keyId, threadKey.id, 'an unbound cloud Agent cannot use the local subscription')
    const cloudBinding = randomUUID()
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
      VALUES ($1,$2,$3,$4,$5,1,'claude_code_cli','subscription-model')`, [cloudBinding, p.id, p.workspaceId, agentId, connection])
    for (const cloud of [false, true]) for (const useKey of [false, true]) {
      const issueId = await task(p.id, p.workspaceId)
      const run = cloud
        ? await queueCloudRun(pool, { userId: p.id, workspaceId: p.workspaceId }, { botId: p.botId, issueId, agentId, deviceRepoId: repoId, title: 'Explicit source', body: '', model: 'subscription-model', ...(useKey ? { apiKeyId: threadKey.id } : {}) })
        : await queueRun(p.id, { issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'subscription-model', ...(useKey ? { apiKeyId: threadKey.id } : {}) }, p.botId)
      const frozen = await definition(run.runId)
      assert.equal(frozen.model, 'subscription-model', `${cloud ? 'cloud' : 'device'} keeps the explicit thread model`)
      if (useKey) {
        assert.deepEqual(frozen.apiKey, { keyId: threadKey.id, model: 'subscription-model' })
        assert.equal(frozen.subscription, undefined)
      } else {
        assert.equal(frozen.subscription?.bindingId, cloud ? cloudBinding : binding)
        assert.equal(frozen.apiKey, undefined)
      }
      assert.notEqual(frozen.apiKey?.keyId, chatKey.id)
    }
    const bound = async () => definition((await queueCloudRun(pool, { userId: p.id, workspaceId: p.workspaceId }, {
      botId: p.botId, issueId: await task(p.id, p.workspaceId), agentId, deviceRepoId: repoId,
      title: 'Exhausted subscription', body: '', model: 'subscription-model', subscriptionBindingId: cloudBinding,
    })).runId)
    await exhaust(connection, new Date(Date.now() - 120_000).toISOString())
    assert.equal((await preflight('subscription-model')).subscription?.id, cloudBinding, 'stale exhaustion cannot authorize a paid fallback')
    await exhaust(connection)
    const frozen = await bound()
    assert.equal(frozen.subscription?.bindingId, cloudBinding, 'exhaustion does not authorize the matching paid key')
    assert.equal(frozen.apiKey, undefined)
    assert.equal(frozen.executionIdentity.billingAccount.model.resourceId, cloudBinding)
    const catalog = { revision: '1', models: [sonnet] }
    const sonnetBinding = await (await import('../lib/model-dispatch')).bindAgentToConnection(pool,
      { ownerId: p.id, workspaceId: p.workspaceId }, agentId, 'claude_code', connection, sonnet)
    const quota = { vendor: 'claude_code', source: 'official', status: 'ok', plan: null, observedAt: new Date().toISOString(),
      windows: [{ kind: 'weekly', model: 'opus', used: 1, resetsAt: null }, { kind: 'five_hour', used: .2, resetsAt: null }] }
    await pool.query('UPDATE byos_connections SET "modelCatalog"=$2,quota=$3 WHERE id=$1', [connection, catalog, quota])
    assert.equal((await preflight(sonnet)).subscription?.id, sonnetBinding, 'an exhausted Opus meter cannot switch Sonnet')
    await pool.query('UPDATE byos_connections SET "modelCatalog"=$2 WHERE id=$1', [connection, { ...catalog, revision: '0' }])
    assert.equal((await preflight(sonnet)).subscription?.id, sonnetBinding, 'a stale catalogue cannot replace the selected account')
  })

  await t.test('credits respect the selected model and harness over an ambient subscription and preset', async () => {
    const p = await person('selected-credits'), model = 'deepseek/deepseek-chat'
    const { binding } = await subscribe(p)
    await pool.query('UPDATE byos_bindings SET "modelId"=$2 WHERE id=$1', [binding, model])
    const key = await addKey(p.id, 'deepseek', randomUUID(), ['deepseek-chat'])
    const { nativeRunBinding } = await import('../lib/computer/native-run-binding')
    const { runCredentialSource } = await import('../lib/run-credential-source')
    const subscription = await nativeRunBinding(pool, p.id, p.agents.claude_code, 'claude_code', p.workspaceId, binding)
    assert.ok(subscription)
    assert.deepEqual(await runCredentialSource(pool, { ownerId: p.id, workspaceId: p.workspaceId, harness: 'claude_code',
      model, subscription, selection: { subscriptionBindingId: binding } }), { subscription }, 'a catalogue-shaped binding cannot switch to credits or a preset')
    const entry = { id: randomUUID(), harness: 'claude_code', model, source: { kind: 'credits' } } as const
    const input = { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model, modelDispatch: { mode: 'picked', entry } } as const
    for (const conflict of [{ model: 'other/model' }, { agentId: p.agents.codex }, { apiKeyId: key.id }, { subscriptionBindingId: binding }]) {
      await assert.rejects(queueRun(p.id, { ...input, ...conflict }, p.botId), { code: 'executionAccountUnavailable' })
    }
    const frozen = await definition((await queueRun(p.id, input, p.botId)).runId)
    assert.deepEqual([frozen.credits, frozen.apiKey, frozen.subscription], [{ model }, undefined, undefined])
  })

  await t.test('only an unnamed key may qualify a native preset model after compatible literal offers', async () => {
    const p = await person('qualified-preset'), model = 'deepseek/deepseek-chat'
    const queue = async (model: string, agentId = p.agents.codex, apiKeyId?: string) =>
      definition((await queueRun(p.id, { issueId: await task(p.id, p.workspaceId), agentId, repo: p.remote, model, apiKeyId }, p.botId)).runId)
    assert.deepEqual((await queue(model)).credits, { model })
    const preset = await addKey(p.id, 'deepseek', randomUUID(), ['deepseek-chat'])
    await addKey(p.id, 'anthropic', randomUUID(), [model])
    for (const name of ['openai/deepseek-chat', 'openai/gpt-5.5']) assert.deepEqual((await queue(name)).credits, { model: name })
    assert.deepEqual((await queue('anthropic/claude-opus-5.5', p.agents.claude_code)).credits, { model: 'anthropic/claude-opus-5.5' })
    assert.deepEqual((await queue(model)).apiKey, { keyId: preset.id, model: 'deepseek-chat' })
    const exact = await addKey(p.id, 'openai', randomUUID(), [model])
    assert.deepEqual((await queue(model)).apiKey, { keyId: exact.id, model })
    await assert.rejects(queue(model, p.agents.codex, preset.id), { code: 'executionAccountUnavailable' })
    await pool.query('UPDATE model_api_keys SET "modelsError"=$2 WHERE id=$1', [exact.id, 'invalid'])
    await assert.rejects(queue(model, p.agents.codex, exact.id), { code: 'executionAccountUnavailable' })
    const kimi = await keys.addApiKey(pool, p.id, { provider: 'kimi', apiKey: randomUUID() }, { fetch: models(['future']) })
    assert.deepEqual((await queue('moonshotai/future')).apiKey, { keyId: kimi.id, model: 'future' })
  })

  await t.test('quota retries require the literal frozen model on an accepted Responses-capable key', async () => {
    const p = await person('quota-keys')
    const { seedAllowedModel, ALLOWED_MODEL: model } = await import('./support/allowed-model')
    const { connectionId } = await seedAllowedModel(pool, p.id, { workspaceId: p.workspaceId, deviceIds: [p.deviceId] })
    const subscriptionBindingId = await (await import('../lib/model-dispatch')).bindAgentToConnection(pool,
      { ownerId: p.id, workspaceId: p.workspaceId }, p.agents.codex, 'codex', connectionId, model)
    const { quotaRunKeys } = await import('../lib/run-quota')
    const { runId } = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.codex, repo: p.remote, model, subscriptionBindingId }, p.botId)
    const run = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [runId])).rows[0]
    const offers = () => quotaRunKeys(pool, run)
    const first = await keys.addApiKey(pool, p.id, { provider: 'custom', name: 'Gateway', protocol: 'openai',
      baseUrl: 'https://gateway.example.com/v1', apiKey: randomUUID() }, { fetch: models([model]), resolve: async () => ['93.184.216.34'] })
    const second = await addKey(p.id, 'openai', randomUUID(), [model])
    await pool.query('UPDATE model_api_keys SET "responsesApi"=false WHERE id=$1', [first.id])
    const expected = { keyId: second.id, provider: 'openai', name: null, last4: second.last4, model }
    assert.deepEqual(await offers(), [expected])
    await pool.query('UPDATE model_api_keys SET "modelsError"=$2 WHERE id=$1', [second.id, 'invalid'])
    assert.deepEqual(await offers(), [])
    await pool.query('UPDATE model_api_keys SET "responsesApi"=true,"modelsError"=$2 WHERE id=$1', [first.id, 'invalid'])
    assert.deepEqual(await offers(), [])
    await pool.query('UPDATE model_api_keys SET "modelsError"=NULL WHERE id=$1', [second.id])
    assert.deepEqual(await offers(), [expected])
    const { quotaKeyOffers } = await import('../lib/run-credential-source')
    const scope = { ownerId: p.id, workspaceId: p.workspaceId, harness: 'codex' }
    for (const other of [undefined, 'other', 'openai/' + model]) assert.deepEqual(await quotaKeyOffers(pool, { ...scope, model: other }), [])
  })

  await t.test('a reported CLI slot cannot replace the provider model from resolver through queue and native launch', { timeout: 20_000 }, async () => {
    const p = await person('canonical-native-model')
    const providerModel = 'claude-opus-fixture'
    const { connection, binding } = await subscribe(p)
    process.env.MIKKA_BYOS_VALIDATED_MODEL_ROUTES = 'claude_cpa,codex_cpa'
    const quota = { vendor: 'claude_code', source: 'official', status: 'ok', plan: 'Max', observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .2, resetsAt: null }] }
    await pool.query('UPDATE byos_connections SET "modelCatalog"=$2,quota=$3 WHERE id=$1', [connection, JSON.stringify({ revision: '1', models: [providerModel] }), JSON.stringify(quota)])
    await pool.query('UPDATE byos_bindings SET "modelId"=$2 WHERE id=$1', [binding, providerModel])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,$6,$4,1,'claude_cpa',$5)`, [randomUUID(), p.id, p.workspaceId, connection, providerModel, randomUUID()])
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [p.deviceId, JSON.stringify([{ harness: 'claude_code', installed: true, toolApproval: true, subscriptionBroker: true, modelSlots: [{ slot: 'opus', model: providerModel, name: 'Opus' }] }])])
    const { resolveModelDispatch } = await import('../lib/model-dispatch')
    const target = await resolveModelDispatch(pool, { ownerId: p.id, workspaceId: p.workspaceId, botId: p.botId }, { harness: 'claude_code', model: providerModel })
    assert.equal(target.kind, 'device')
    if (target.kind !== 'device') throw Error('fixture dispatch failed')
    assert.equal(target.model, providerModel)
    const queued = await queueRun(p.id, { issueId: p.issueId, agentId: target.agentId, repo: p.remote, model: target.model, subscriptionBindingId: target.subscriptionBindingId, readOnly: true }, p.botId)
    const frozen = await definition(queued.runId)
    assert.equal(frozen.model, providerModel)
    assert.equal(frozen.model, frozen.subscription.modelId)
    const { authorizeBlueprintWorker } = await import('../lib/factory/blueprint-authority')
    const blueprint = await authorizeBlueprintWorker(pool, { userId: p.id, workspaceId: p.workspaceId, runId: queued.runId, deviceId: target.deviceId })
    assert.ok(blueprint)
    const root = mkdtempSync(join(tmpdir(), 'mikka-native-model-'))
    try {
      execFileSync('git', ['init', '-q', root])
      const output = execFileSync(process.execPath, ['--import', 'tsx', resolve('tests/support/subscription-native-model.mjs'), root, JSON.stringify({
        runId: queued.runId, deviceId: target.deviceId, model: frozen.model, subscription: frozen.subscription, blueprint,
        binding: { bindingId: frozen.subscription.bindingId, ownerId: p.id, workspaceId: p.workspaceId, consumerId: target.agentId, route: 'claude_code_cli' },
      })], { encoding: 'utf8', timeout: 15_000 })
      assert.deepEqual(JSON.parse(output), { model: providerModel, baseUrl: 'https://mikka.test/api/model-gateway/anthropic', outcome: 'succeeded' }, 'the native CLI uses the frozen provider model through the run gateway')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  for (const cloud of [false, true]) await t.test(`${cloud ? 'cloud' : 'local'} freezes the selected binding despite another task rebinding the same Agent`, async () => {
    const p = await person('exact-subscription')
    const first = await subscribe(p)
    await pool.query('UPDATE byos_connections SET "providerSubject"=$2 WHERE id=$1', [first.connection, `synthetic-${first.connection}`])
    const second = await subscribe(p)
    const runtime = cloud ? await botComputer(p) : { agentId: p.agents.claude_code, repoId: '' }
    const { bindAgentToConnection } = await import('../lib/model-dispatch')
    const scope = { ownerId: p.id, workspaceId: p.workspaceId }
    const readLatest = async () => (await pool.query('SELECT id FROM byos_bindings WHERE "consumerId"=$1 ORDER BY "createdAt" DESC,id DESC LIMIT 1', [runtime.agentId])).rows[0].id as string
    // Deterministic interleaving: task A chooses account 1, task B chooses account 2, then A queues.
    const selectedA = await bindAgentToConnection(pool, scope, runtime.agentId, 'claude_code', first.connection, 'subscription-model')
    const bindingA = await readLatest()
    await bindAgentToConnection(pool, scope, runtime.agentId, 'claude_code', second.connection, 'subscription-model')
    const bindingB = await readLatest()
    assert.notEqual(bindingA, bindingB)
    const issueId = await task(p.id, p.workspaceId), requestKey = `binding-race:${randomUUID()}`
    const queue = (subscriptionBindingId: string, key = requestKey, issue = issueId) => cloud
      ? queueCloudRun(pool, { userId: p.id, workspaceId: p.workspaceId }, { botId: p.botId, issueId: issue, agentId: runtime.agentId, deviceRepoId: runtime.repoId, title: 'Read', body: '', model: 'subscription-model', subscriptionBindingId, readOnly: true, idempotencyKey: key })
      : queueRun(p.id, { issueId: issue, agentId: runtime.agentId, repo: p.remote, model: 'subscription-model', subscriptionBindingId, readOnly: true, requestKey: key }, p.botId)
    const queued = await queue(bindingA)
    assert.equal((await definition(queued.runId)).subscription?.bindingId, bindingA, 'task A must freeze the account it selected, not task B’s latest binding')
    assert.equal(selectedA, bindingA, 'the binding returned to the dispatcher is the exact frozen identity')
    assert.equal((await queue(bindingA)).runId, queued.runId)
    await assert.rejects(queue(bindingB), { code: cloud ? 'factoryReplayMismatch' : 'runDispatchKeyConflict' }, 'the same request key cannot acquire a different subscription')
    assert.equal((await definition(queued.runId)).subscription?.bindingId, bindingA)
    await addKey(p.id, 'anthropic', randomUUID(), ['subscription-model'])
    await pool.query('UPDATE byos_connections SET "modelCatalog"=$2 WHERE id=$1', [second.connection, { revision: '1', models: ['subscription-model'] }])
    const missing = await queue(bindingA, randomUUID(), await task(p.id, p.workspaceId))
    const frozen = await definition(missing.runId)
    assert.equal(frozen.subscription?.bindingId, bindingA)
    assert.equal(frozen.apiKey, undefined, 'a Key offering the same model cannot take over the subscription')
    const stranger = await person('foreign-binding')
    const foreign = await subscribe(stranger)
    await assert.rejects(queue(foreign.binding, `foreign:${randomUUID()}`, await task(p.id, p.workspaceId)), cloud ? { status: 409 } : { code: 'executionAccountUnavailable' }, 'an id never grants access to another Agent or owner’s subscription')
  })

  await t.test('device and cloud queues refuse a key withdrawn after preflight even when another key serves the same model', async () => {
    const p = await person('key-withdrawn-before-cloud-queue')
    const selected = await addKey(p.id, 'anthropic', `sk-ant-${randomBytes(16).toString('hex')}`, ['key-model-a'])
    // Both presets can serve the selected model through the real gateway route.
    const other = await addKey(p.id, 'deepseek', `sk-${randomBytes(16).toString('hex')}`, ['key-model-a'])
    assert.notEqual(selected.id, other.id)
    for (const key of [selected, other]) {
      assert.ok(liteLlmByokRoute(key, 'claude_code'))
      assert.ok(key.models.includes('key-model-a'))
    }
    const { agentId, repoId } = await botComputer(p)
    const { runCredentialSource } = await import('../lib/run-credential-source')
    const selection = { ownerId: p.id, workspaceId: p.workspaceId, harness: 'claude_code', model: 'key-model-a', keyId: selected.id, subscription: null }
    assert.deepEqual((await runCredentialSource(pool, selection)).apiKey, { keyId: selected.id, model: 'key-model-a' })
    const chosen = await queueCloudRun(pool, { userId: p.id, workspaceId: p.workspaceId }, {
      botId: p.botId, issueId: await task(p.id, p.workspaceId), agentId, deviceRepoId: repoId,
      title: 'Choose second key', body: '', model: 'key-model-a', apiKeyId: other.id, readOnly: true,
    })
    const frozen = await definition(chosen.runId)
    assert.deepEqual(frozen.apiKey, { keyId: other.id, model: 'key-model-a' })
    assert.equal(frozen.subscription, undefined)
    assert.equal(frozen.executionIdentity.billingAccount.model.resourceId, other.id)
    assert.partialDeepStrictEqual(frozen.projectExecution, { workspaceId: p.workspaceId, repositoryKey: normalizeRepository(p.remote).key })
    // Deterministic interleaving: preflight chooses A, the owner withdraws A
    // during wake, then the real queue reauthorizes with usable key B present.
    await keys.removeApiKey(pool, p.id, selected.id)
    assert.deepEqual(await runCredentialSource(pool, selection), { subscription: null })
    assert.deepEqual((await runCredentialSource(pool, { ...selection, keyId: undefined })).apiKey, { keyId: other.id, model: 'key-model-a' })
    const snapshot = async () => (await pool.query(`SELECT
      (SELECT count(*) FROM agent_runs WHERE "userId"=$1) AS runs,
      (SELECT count(*) FROM computer_run_bindings WHERE "ownerId"=$1) AS bindings,
      (SELECT count(*) FROM thread_machines WHERE "ownerId"=$1) AS machines,
      (SELECT count(*) FROM run_publications WHERE "userId"=$1) AS publications`, [p.id])).rows[0]
    const before = await snapshot()
    await assert.rejects(queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote,
      model: 'key-model-a', apiKeyId: selected.id, readOnly: true }, p.botId), { code: 'executionAccountUnavailable' })
    await assert.rejects(queueCloudRun(pool, { userId: p.id, workspaceId: p.workspaceId }, {
      botId: p.botId, issueId: p.issueId, agentId, deviceRepoId: repoId, title: 'Keep selected key', body: '', model: 'key-model-a', apiKeyId: selected.id, readOnly: true,
    }), { status: 409 })
    assert.deepEqual(await snapshot(), before, 'a refused credential creates no run, binding, task machine or publication')
  })

  for (const cloud of [false, true]) await t.test(`${cloud ? 'cloud' : 'device'} rejects a withdrawn literal model even when the chosen key still offers its native alias`, async () => {
    const p = await person('withdrawn-literal')
    const { presetCatalogId } = await import('../lib/model-catalog')
    const { chooseCloudRunModel, chooseLocalRunModel, threadRunModel } = await import('../lib/computer/run-model')
    const native = randomUUID(), literal = presetCatalogId('anthropic', native)!
    const key = await addKey(p.id, 'anthropic', randomUUID(), [native, literal])
    const scope = { ownerId: p.id, workspaceId: p.workspaceId, botId: p.botId }
    const actor = { userId: p.id, workspaceId: p.workspaceId }
    const { agentId, repoId } = cloud ? await botComputer(p) : { agentId: p.agents.claude_code, repoId: '' }
    const picked = cloud
      ? await chooseCloudRunModel(pool, scope, agentId, 'claude_code', literal, 'repository_admission')
      : await chooseLocalRunModel(pool, scope, { id: agentId, deviceId: p.deviceId, harness: 'claude_code' }, literal)
    assert.ok(!('error' in picked), JSON.stringify(picked))
    const queue = (choice: import('../lib/computer/run-model').RunModel, threadRunId?: string) => cloud
      ? queueCloudRun(pool, actor, { ...choice, botId: p.botId, issueId: p.issueId, agentId, deviceRepoId: repoId, title: 'Read', body: '', readOnly: true, threadRunId })
      : queueRun(p.id, { ...choice, issueId: p.issueId, agentId, repo: p.remote, readOnly: true, threadRunId }, p.botId)
    const { runId } = await queue(picked)
    const kept = threadRunModel(await definition(runId))!
    assert.deepEqual([kept.model, kept.apiKeyId], [literal, key.id])
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [runId])
    if (cloud) assert.ok(await (await import('../lib/computer/dispatch-runtime')).prepareBotCloudTaskRuntime(pool, actor,
      { ...kept, botId: p.botId, harness: 'claude_code', agentId, repo: p.remote }))
    const refreshed = await keys.refreshApiKeyModels(pool, p.id, key.id, { fetch: models([native]) })
    assert.deepEqual(refreshed.models, [native])
    await assert.rejects(queue(kept, runId), cloud ? { status: 409, message: 'Bot subscription unavailable' } : { code: 'executionAccountUnavailable' })
    assert.equal((await pool.query('SELECT id FROM agent_runs WHERE "issueId"=$1', [p.issueId])).rowCount, 1)
  })

  for (const switchKey of [false, true]) await t.test('explicit repository threads use the selected Factory and '+
    (switchKey ? 'start fresh on an owner-selected repair account' : 'retain the producer across independent review'), async t => {
    const { startFactoryThread } = await import('../lib/threads/foreman-intake')
    const { readForemanTurn, bindForemanSession, finishForemanTurn } = await import('../lib/threads/foreman-runtime')
    const { apiKeyOptionId } = await import('../lib/bot-model-menu-view')
    const driver = mock.module('../lib/eve/foreman/driver', { namedExports: { driveThreadForeman: async () => {} } })
    t.after(() => driver.restore())
    const { readOwnedThread } = await import('../lib/thread-lifecycle-owner')
    const p = await person('repository-thread-' + switchKey)
    const key = await keys.addApiKey(pool, p.id, { provider: 'anthropic', apiKey: `sk-ant-${randomBytes(16).toString('hex')}` }, {
      env: process.env, fetch: models(['key-model-a', { id: 'key-model-b', capabilities: { effort: { supported: true, high: { supported: true } } } }]),
    })
    const github = githubAppStub()
    t.after(() => github.restore())
    const repositoryKey = normalizeRepository(p.remote).key
    const repository = repositoryKey.slice('v2/github.com/'.length)
    const account = (await pool.query(`SELECT "accountId" FROM account WHERE "userId"=$1 AND "providerId"='github'`, [p.id])).rows[0].accountId
    await connectGitHub(github, p.id, account, [repository])
    const { rows: [{ environmentId }] } = await pool.query('SELECT "environmentId" FROM bots WHERE id=$1', [p.botId])
    await pool.query(`UPDATE workspace_environments SET scope='personal',"ownerId"=$2 WHERE id=$1`, [environmentId, p.id])
    const input = {
      expectedOwnerId: p.id, expectedWorkspaceId: p.workspaceId, requestId: randomUUID(),
      botId: p.botId, environmentId, message: 'Fix private checkout rounding 🧾', repositoryKey,
      delivery: 'pull_request' as const,
      foremanModel: { id: apiKeyOptionId(key.id, 'key-model-a') },
    }
    const owner = { ownerId: p.id, workspaceId: p.workspaceId }
    const execution = { harness: 'claude_code' as const, model: 'key-model-a', source: { kind: 'api_key' as const, keyId: key.id } }
    const local = { ...execution, place: 'device' as const, deviceId: p.deviceId, agentId: p.agents.claude_code }
    await seedWorkerAssignments(pool, owner, local)
    const submit = (overrides: Record<string, unknown> = {}) =>
      startFactoryThread(owner, { ...input, ...overrides })
    const dispatch = async (threadId: string) => {
      const target = { ...owner, botId: p.botId, threadId, attemptId: (await pool.query(
        'SELECT attempt_id FROM factory_thread_turns WHERE thread_id=$1 AND owner_id=$2', [threadId, p.id])).rows[0].attempt_id }
      const before = await readForemanTurn(target)
      assert.equal(before.runtime.harness, 'ai_sdk')
      assert.equal(before.message, input.message)
      assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE thread_id=$1', [threadId])).rowCount, 0)
      const session = randomUUID()
      await bindForemanSession(target, session)
      await finishForemanTurn(target, session, { kind: 'execution', text: input.message })
      return (await pool.query('SELECT outcome, failure_code FROM factory_thread_turns WHERE attempt_id=$1', [target.attemptId])).rows[0]
    }
    const refusedDispatch = async (overrides: Record<string,unknown>, code: string) => {
      const receipt = await submit({ ...overrides, requestId: randomUUID() })
      assert.deepEqual(await dispatch(receipt.threadId), { outcome: 'failed', failure_code: code })
    }
    const rows = async () => (await pool.query(`SELECT r.id,r.thread_id,r."issueId",r."botId",r."deviceId",r."agentId",r."agentDefinition" AS worker,r."continuesRunId",
      r.kind,substr(r.prompt,r."promptTaskStart"+1,r."promptTaskLength") AS opening,
      r.origin,t.route,t.stage,t.status,e.payload,e.tier,e."deliveredAt",i.title,i.content,p."remoteKey",m.state AS machine
      FROM agent_runs r JOIN issues i ON i.id=r."issueId"
      JOIN factory_attempts a ON a."runId"=r.id JOIN factory_tasks t ON t.id=a."taskId" AND t."issueId"=i.id
      JOIN coordinator_events e ON t."sourceEventId"=e.id AND e."issueId"=i.id AND e."botId"=r."botId"
      LEFT JOIN run_publications p ON p."runId"=r.id LEFT JOIN thread_machines m ON m."runId"=r.id
      WHERE r."userId"=$1 ORDER BY r."createdAt"`, [p.id])).rows
    for (const missing of [{ botId: null }, { environmentId: null }, { repositoryKey: undefined }])
      await assert.rejects(submit(missing), { code: 'validationGeneric' })
    await assert.rejects(submit({ foremanModel: { id: 'unavailable' } }), { code: 'threadModelUnavailable' })
    // A message can neither override the configured Worker nor use plan as the delivery type.
    await assert.rejects(submit({ machine: { kind: 'device', deviceId: p.deviceId } }), { code: 'validationGeneric' })
    await assert.rejects(submit({ delivery: 'plan' }), { code: 'validationGeneric' })
    await refusedDispatch({ repositoryKey: 'v2/github.com/other/forbidden' }, 'projectRepositoryDenied')
    // This was a valid assignment. The owner disabled the paired device
    // after setup. A cloud-capable account does not authorize changing device.
    const { setOwnedDeviceEnabled } = await import('../lib/device-removal')
    await setOwnedDeviceEnabled(p.id, p.deviceId, false)
    try {
      await refusedDispatch({}, 'executionPlaceInvalid')
    } finally {
      await setOwnedDeviceEnabled(p.id, p.deviceId, true)
    }
    const { saveWorkspaceRepositoryPolicy } = await import('../lib/project-resources/store')
    t.after(async () => {
      await workspacePool.query('DELETE FROM workspace_repository_policies WHERE "workspaceId"=$1', [p.workspaceId])
      await workspacePool.query('DELETE FROM workspace_resource_events WHERE "workspaceId"=$1', [p.workspaceId])
    })
    const policy = await saveWorkspaceRepositoryPolicy(p.id, { workspaceId: p.workspaceId, revision: 0, mode: 'restricted', repositoryKeys: [] })
    await refusedDispatch({}, 'projectRepositoryDenied')
    await saveWorkspaceRepositoryPolicy(p.id, { workspaceId: p.workspaceId, revision: policy.revision, mode: 'inherit', repositoryKeys: [] })
    assert.deepEqual((await pool.query('SELECT id FROM issues WHERE "userId"=$1', [p.id])).rows, [{ id: p.issueId }])
    assert.equal((await pool.query(`SELECT id FROM agent_runs WHERE "userId"=$1
      UNION ALL SELECT id FROM factory_tasks WHERE "userId"=$1 AND "issueId" IS NOT NULL
      UNION ALL SELECT id FROM coordinator_events WHERE "userId"=$1`, [p.id])).rowCount, 0)

    const receipts = await Promise.all([submit(), submit()])
    assert.deepEqual(receipts.map(item => item.duplicate).sort(), [false, true])
    const { threadId } = receipts[0]
    assert.equal(receipts[1].threadId, threadId)
    await assert.rejects(submit({ needsSpec: true }), { code: 'submissionConflict' })
    await assert.rejects(submit({ delivery: undefined }), { code: 'submissionConflict' })
    assert.deepEqual(await dispatch(threadId), { outcome: 'execution', failure_code: null })
    const [run] = await rows()
    assert.equal(run.thread_id, threadId)
    assert.equal((await readOwnedThread(appPool, { ownerId: p.id, workspaceId: p.workspaceId, threadId }))?.rootRunId, run.id)
    assert.equal(new Set([run.id, run.thread_id, run.issueId]).size, 3)
    assert.deepEqual([run.botId, run.deviceId, run.agentId, run.origin], [p.botId, p.deviceId, p.agents.claude_code, 'web'])
    assert.deepEqual([run.kind, run.stage, run.status, run.route.outcome], ['implement', 'execute', 'running', 'pull_request'])
    assert.equal(run.worker.factoryExecution.entrypoint, 'thread')
    assert.equal(run.worker.factoryExecution.nextStageAfterExecute, 'review')
    assert.equal(run.worker.apiKey.keyId, key.id)
    assert.equal(run.worker.projectExecution.environment.id, environmentId)
    assert.equal(run.worker.projectExecution.repositoryKey, repositoryKey)
    assert.equal(run.remoteKey, repositoryKey)
    assert.equal(run.payload.text, input.message)
    assert.equal(run.tier, 'background')
    assert.ok(run.deliveredAt)
    assert.equal(run.opening, input.message)
    assert.ok(!JSON.stringify([run.title, run.content]).includes(input.message))
    assert.equal((await pool.query('SELECT id FROM coordinator_messages WHERE "userId"=$1', [p.id])).rowCount, 0)

    const workflow = await import('workflow/api')
    const scheduler = mock.module('workflow/api', { namedExports: { ...workflow, start: async () => ({ runId: 'synthetic-thread-lifecycle' }) } })
    const machines = await fakeThreadMachines(pool, taskMachine)
    const catalogue = templateModelsFixture(['key-model-a', 'key-model-b'], { hostedSizes: true })
    t.after(() => { catalogue.restore(); machines.restore(); scheduler.restore() })
    await seedWorkerAssignments(pool, owner, { ...execution, place: 'cloud' })
    assert.deepEqual(await submit(), { threadId, duplicate: true }, 'changing Worker defaults must not reassign the original submission')
    const plan = { needsSpec: true, requestId: randomUUID() }
    const first = await submit(plan)
    assert.deepEqual(await submit(plan), { threadId: first.threadId, duplicate: true })
    assert.deepEqual(await dispatch(first.threadId), { outcome: 'execution', failure_code: null })
    const saved = await rows()
    assert.equal(saved.length, 2)
    const planner = saved[1]
    assert.equal(planner.thread_id, first.threadId)
    assert.deepEqual([planner.kind, planner.stage, planner.route.outcome, planner.machine], ['plan', 'spec', 'pull_request', 'running'])
    assert.equal(planner.worker.factoryExecution.initialStage, 'spec')
    assert.equal(planner.worker.readOnly, true)
    assert.equal(planner.worker.repositoryAdmission, undefined)
    assert.equal(planner.remoteKey, null)
    assert.equal(planner.worker.apiKey.keyId, key.id)
    assert.equal(planner.worker.projectExecution.environment.id, environmentId)
    assert.equal(planner.worker.projectExecution.repositoryKey, repositoryKey)
    assert.equal(planner.opening, input.message)
    assert.equal(machines.publications, 1)

    const hosted = await submit({ requestId: randomUUID() })
    assert.deepEqual(await dispatch(hosted.threadId), { outcome: 'execution', failure_code: null })
    const cloud = (await rows()).find(row => row.thread_id === hosted.threadId)
    assert.deepEqual([cloud.kind, cloud.stage, cloud.route.outcome, cloud.machine], ['implement', 'execute', 'pull_request', 'running'])
    assert.equal(cloud.remoteKey, repositoryKey)
    assert.equal(cloud.worker.factoryExecution.nextStageAfterExecute, 'review')
    assert.equal(cloud.worker.apiKey.keyId, key.id)
    assert.equal(cloud.opening, input.message)
    assert.equal(machines.publications, 2)

    const { threadModelMenu } = await import('../lib/thread-model-menu')
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=ANY($1::uuid[])`, [[cloud.id, planner.id]])
    await pool.query(`UPDATE thread_machines SET state='ended',"runningSince"=NULL,"endedAt"=now(),"sandboxId"=NULL,
      lifecycle='{"phase":"retired"}' WHERE "runId"=$1`, [cloud.id])
    assert.equal(await threadModelMenu(p.id, p.workspaceId, planner.issueId, planner.id), null)
    const offer = (await threadModelMenu(p.id, p.workspaceId, cloud.issueId, cloud.id))?.options.find(item => item.model === 'key-model-b')
    assert.deepEqual(offer?.efforts, ['high'])
    assert.deepEqual(offer?.source, { kind: 'api_key', keyId: key.id })
    const selection = { model: offer!.model, source: offer!.source, effort: 'high' as const }
    const { replyFactoryThread } = await import('../lib/threads/foreman-intake')
    const followRepo = async (source: typeof cloud, text: string, kind: 'answer' | 'execution', workerModel?: import('../lib/thread-model-choice').ThreadModelChoice) => {
      const threadId = source.thread_id
      const active = async () => (await pool.query(`SELECT attempt_id,outcome,failure_code,worker_run_id FROM factory_thread_turns
        WHERE thread_id=$1 AND owner_id=$2 ORDER BY created_at DESC,attempt_id DESC LIMIT 1`,[threadId,p.id])).rows[0]
      const expectedTurnId = (await active()).attempt_id
      const next = { expectedOwnerId: p.id, expectedWorkspaceId:p.workspaceId, threadId, text, expectedLatestRunId:source.id,
        expectedTurnId, requestId:randomUUID(), workerModel, foremanModel:workerModel ? input.foremanModel : undefined }
      assert.deepEqual(await replyFactoryThread(owner,next), {threadId,duplicate:false})
      assert.deepEqual(await replyFactoryThread(owner,next), {threadId,duplicate:true})
      const target = { ...owner, botId:p.botId,threadId,attemptId:(await active()).attempt_id }
      const session = randomUUID()
      await bindForemanSession(target,session)
      await finishForemanTurn(target,session,{kind,text})
      const state = await active()
      assert.deepEqual([state.outcome,state.failure_code],[kind,null])
      return state.worker_run_id
    }
    // New chats use the newly enrolled Foreman even when Workers are
    // configured for cloud execution. Existing hosted turns stay hosted.
    const { threadActionSession } = await import('./support/thread-action-request')
    const { getBotModelMenu } = await import('../app/actions/execution-settings')
    const { relayForeman } = await import('../lib/threads/device-relay')
    const { applyDeviceSessionReport } = await import('../lib/device-session')
    const session = await threadActionSession(p.id,p.workspaceId)
    const device = { ownerId: p.id, deviceId: p.deviceId, tokenId: randomUUID() }
    const report = async (state: 'connected' | 'disconnected', socketId: string) => {
      assert.deepEqual(await applyDeviceSessionReport(p.deviceId, { state, socketId, at: new Date().toISOString() }), { applied: true })
    }
    const socket = randomUUID()
    await report('connected', socket)
    await relayForeman(device, { action: 'configure', model: 'device-eve' })
    const bot = await session.run(() => getBotModelMenu(p.botId,p.workspaceId))
    assert.equal(bot.current.kind,'device')
    await assert.rejects(submit({ requestId: randomUUID() }), { code:'threadModelUnavailable' })
    const cloudMenu = await session.run(() => getBotModelMenu(p.botId,p.workspaceId,cloud.thread_id))
    assert.ok(cloudMenu.groups.flatMap(group => group.options).some(option => option.id === input.foremanModel.id))
    assert.ok(!cloudMenu.groups.some(group => group.kind === 'device'))
    const { rows:[prior] } = await pool.query('SELECT attempt_id FROM factory_thread_turns WHERE worker_run_id=$1',[cloud.id])
    const reply = { expectedOwnerId:p.id, expectedWorkspaceId:p.workspaceId, threadId:cloud.thread_id, text:'Follow up',
      expectedTurnId:prior.attempt_id, expectedLatestRunId:cloud.id, requestId:randomUUID() }
    for (const id of [bot.current.id,apiKeyOptionId(randomUUID(),'key-model-a')])
      await assert.rejects(replyFactoryThread(owner,{...reply, foremanModel:{id}}),{code:'threadModelUnavailable'})
    await report('disconnected', socket)
    assert.equal((await session.run(() => getBotModelMenu(p.botId,p.workspaceId))).current.available, false)
    const nextId = await followRepo(cloud,'Check the calculations again.', 'execution', selection)
    const { rows:[admitted] } = await pool.query(`SELECT execution_device_id,settings,runtime FROM factory_thread_turns
      WHERE thread_id=$1 AND worker_run_id=$2`,[cloud.thread_id,nextId])
    assert.equal(admitted.execution_device_id,null)
    assert.equal(admitted.settings.machine, undefined)
    assert.deepEqual(admitted.settings.foremanModel,input.foremanModel)
    assert.equal(admitted.runtime.modelSelection.keyId,key.id)
    await report('connected', randomUUID())
    await relayForeman(device, { action: 'configure', model: null })
    const followup = (await rows()).find(row => row.id === nextId)
    assert.deepEqual([followup.thread_id, followup.issueId, followup.stage], [cloud.thread_id, cloud.issueId, 'execute'])
    assert.equal(followup.machine, 'running')
    assert.equal(followup.worker.model, selection.model)
    assert.equal(followup.worker.modelDispatch.effort, selection.effort)
    assert.equal(followup.worker.apiKey.keyId, key.id)
    assert.equal(followup.worker.projectExecution.environment.id, environmentId)

    const localClaim = await claim(p.deviceId, run.id, p.token)
    assert.equal(localClaim.status, 200)
    const assignment = runAssignmentSchema.parse(await localClaim.json())
    assert.equal(assignment.pushBranch, run.worker.repositoryAdmission.targetBranch)
    assert.equal(await recorded(run.id), key.id)
    await seedWorkerAssignments(pool, owner, local)
    const localPlan = await submit({ needsSpec: true, requestId: randomUUID() })
    assert.deepEqual(await dispatch(localPlan.threadId), { outcome: 'execution', failure_code: null })
    const specification = (await rows()).find(row => row.thread_id === localPlan.threadId)
    assert.deepEqual([specification.kind, specification.worker.readOnly, specification.remoteKey], ['plan', true, null])

    // A question on the just-finished repository run belongs to the conversation.
    // Writing again must continue the exact same issue after a fresh Eve decision.
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [run.id])
    const beforeAnswer = (await rows()).filter(item => item.thread_id===threadId)
    assert.equal(await followRepo(run,'Explain the change without editing it.', 'answer'),null)
    assert.deepEqual((await rows()).filter(item=>item.thread_id===threadId),beforeAnswer)
    const resumed = await followRepo(run,'Add a regression test.', 'execution')
    assert.ok(resumed)
    const resumedRun = (await rows()).find(item=>item.id===resumed)
    assert.deepEqual([resumedRun.thread_id, resumedRun.issueId, resumedRun.deviceId, resumedRun.agentId],
      [threadId, run.issueId, p.deviceId, p.agents.claude_code])
    assert.equal(resumedRun.payload.previousRunId,run.id)
    assert.equal(resumedRun.payload.text,'Add a regression test.')

    // Model choices for a repair belong to the producer. The reviewer has
    // its own account and its report stays read-only, even if it spoke last.
    const { addFactoryVisualEvidence, addFactoryPublicationEvidence } = await import('./helpers/factory-visual-evidence')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { DEFAULT_WORKER_ROUTING } = await import('../lib/factory/worker-contract')
    const { saveWorkerRoute, stageWorkerId } = await import('../lib/factory/worker-route')
    const { writeTransaction } = await import('../lib/operations/write-transaction')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const model = resumedRun.worker.model
    const alternate = await addKey(p.id,'anthropic','sk-ant-'+randomBytes(16).toString('hex'),[model])
    const source = { kind:'api_key' as const, keyId:alternate.id }
    await writeTransaction(pool, tx => saveWorkerRoute(tx, owner, stageWorkerId('review')!, {
      ...DEFAULT_WORKER_ROUTING, ...local, model, source,
    }))
    const { store, reconcile } = factoryRuntimeForBot(p.botId)
    const { getThreadModelMenu } = await import('../app/actions/agents')
    const menuFor = (expectedLatestRunId:string) => session.run(() => getThreadModelMenu({threadId,expectedLatestRunId}))
    const resumedClaim = await claim(p.deviceId, resumed, p.token)
    assert.equal(resumedClaim.status, 200)
    const grant = (await resumedClaim.json()).blueprint
    const sessionId = randomUUID()
    await pool.query(`UPDATE agent_runs SET status='succeeded',"startedAt"=coalesce("startedAt",now()),"finishedAt"=now(),
      "leaseExpiresAt"=NULL,"sessionId"=$2,"worktreePath"='/synthetic/repair',"stopReason"='submitted',report=$3 WHERE id=$1`,
      [resumed, sessionId, { sourceCommit:'1'.repeat(40),publish:{commit:'2'.repeat(40),pushed:true},
        verify:{status:'passed'},summary:'Check these changes.',runtime:{observedModel:model} }])
    await addFactoryVisualEvidence(pool, resumed)
    await reconcile.run(p.id, resumed)
    const { task: reviewing, attempts } = await store.read(p.id, grant.taskId)
    assert.deepEqual([reviewing.stage, reviewing.status], ['review', 'running'], reviewing.reason)
    const checker = attempts.find(attempt => attempt.id === reviewing.attemptId)!
    assert.equal(checker.candidateId, reviewing.candidateId)
    const review = (await rows()).find(item => item.id === checker.runId)
    assert.deepEqual([review.thread_id, review.kind, review.worker.apiKey.keyId], [threadId, 'acceptance', alternate.id])
    const reviewClaim = await claim(p.deviceId, review.id, p.token)
    assert.equal(reviewClaim.status, 200)
    const reviewAssignment = await reviewClaim.json()
    assert.equal(await recorded(review.id), alternate.id)
    assert.equal(reviewAssignment.factoryCheck.stage, 'review')
    assert.equal(reviewAssignment.resumeSessionId, undefined)
    await pool.query('UPDATE agent_runs SET "sessionId"=$2 WHERE id=$1', [review.id, randomUUID()])
    const publication = await addFactoryPublicationEvidence(pool, grant.taskId)
    assert.ok(publication)
    await persistRunCompletion(p.id, review.id, {
      stopReason:'submitted', report:{...emptyRunReport('Reviewed candidate.'),
        check:{sha:reviewAssignment.baseBranch,readOnly:true},reviewVerdict:'passed',
        criteria:[{text:'Rounding',passed:true,evidence:'Inspected the candidate.'}]},
    }, p.deviceId)
    await reconcile.run(p.id, review.id)
    const { task: pending } = await store.read(p.id, grant.taskId)
    assert.deepEqual([pending.stage,pending.status,pending.candidateId], ['approval','pending',reviewing.candidateId],pending.reason)
    assert.equal(await menuFor(resumed), null)
    const menu = await menuFor(review.id)
    assert.deepEqual(menu?.current.source,{kind:'api_key',keyId:key.id})
    assert.ok(menu?.options.some(option=>option.source.kind==='api_key' && option.source.keyId===alternate.id))
    const { changeOrder } = await import('../lib/model-order')
    await changeOrder(pool,owner,{kind:'add',at:0,entries:[{harness:'claude_code',model,source}]})
    const repairId = await followRepo(review,'Address the rounding edge case.', 'execution',
      switchKey ? {model,source} : undefined)
    const repair = (await rows()).find(item => item.id === repairId)
    const expected = switchKey ? alternate.id : key.id
    assert.deepEqual([repair.thread_id,repair.stage,repair.worker.apiKey.keyId],[threadId,'execute',expected])
    assert.equal(repair.worker.model,model)
    assert.equal(repair.payload.previousRunId,resumed)
    assert.equal(repair.continuesRunId,resumed)
    if (switchKey) assert.equal(repair.worker.profileOriginRunId,undefined)
    const repairClaim = await claim(p.deviceId,repair.id,p.token)
    assert.equal(repairClaim.status,200)
    const repairAssignment = await repairClaim.json()
    assert.equal(repairAssignment.resumeSessionId,switchKey ? undefined : sessionId)
    assert.equal(await recorded(repair.id),expected)
    assert.equal((await store.read(p.id,grant.taskId)).task.stage,'execute')

    // A legacy external PR target does not grant a standalone checkout.
    const requestId = randomUUID()
    await assert.rejects(submit({ delivery: undefined, requestId }), { code: 'projectRepositoryDenied' })
    await pool.query('UPDATE workspace_environments SET configuration=$2, revision=revision+1 WHERE id=$1',
      [environmentId, { repositoryKeys: [repositoryKey] }])
    // Merely selecting a repository never authorizes a publication.
    const direct = await submit({ delivery: undefined, requestId })
    await assert.rejects(submit({ requestId }), { code: 'submissionConflict' })
    assert.deepEqual(await dispatch(direct.threadId), { outcome: 'execution', failure_code: null })
    const { rows: [answer] } = await pool.query(`SELECT "issueId","agentDefinition" AS worker FROM agent_runs
      WHERE "userId"=$1 AND thread_id=$2`, [p.id, direct.threadId])
    assert.equal(answer.issueId, null)
    assert.equal(answer.worker.repositoryAdmission, undefined)
    assert.equal(answer.worker.factoryExecution.githubWriteAllowed, false)
  })

  await t.test('standalone cloud claim keeps the thread, gateway identity and private machine across turns', async t => {
    const workflow = await import('workflow/api')
    const scheduler = mock.module('workflow/api', { namedExports: {
      ...workflow, start: async () => ({ runId: 'synthetic-thread-lifecycle' }),
    } })
    t.after(() => scheduler.restore())
    const { canReuseStandaloneMachine, acknowledgeQueuedThreadStop, recordCancelledSandbox } = await import('../lib/cloud-computer/thread-machines')
    const { stopOwnedRun } = await import('../lib/run-control')
    const { failUnclaimedCloudStart, reclaimLostRuns } = await import('../lib/run-leases')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { PATCH } = await import('../app/v1/runs/[runId]/route')
    const { drizzle } = await import('drizzle-orm/node-postgres')
    const { eq } = await import('drizzle-orm')
    const { agentRuns } = await import('../lib/db/schema')
    const { withFactoryTransaction } = await import('../lib/factory/transaction')
    const { selectThreadWorker } = await import('../lib/threads/worker-selection')
    const { withProjectResourceLease, saveEnvironment } = await import('../lib/project-resources/store')
    const { createThread } = await import('../lib/threads/store')
    const { queueStandaloneCloud } = await import('../lib/threads/queue-cloud')
    const { admitForemanTurn, authorizeForemanDelegation, settleForemanTurn } = await import('../lib/factory/foreman')
    const { admitDirectTurn } = await import('../lib/factory/direct-turn-store')
    const { readOwnedBotEnvironment } = await import('../lib/tenant-data/bot-ownership')
    const { claimCloudRun } = await import('../lib/computer/claim')
    const userId = await seedUser(pool, 'standalone-cloud')
    users.push(userId)
    const { id: workspaceId } = await seedWorkspace(pool, userId, [{ userId, role: 'admin' }])
    workspaces.push(workspaceId)
    const actor = { userId, workspaceId }
    const { ensureCoordinatorBot } = await import('../lib/computer/auto-runtime')
    const botId = await ensureCoordinatorBot(pool, actor)
    const bot = await readOwnedBotEnvironment(pool, { ownerId: userId, workspaceId }, botId)
    assert.ok(bot?.environmentId)
    const defaultBinding = { botId, environmentId: bot.environmentId }
    await pool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud')`, [workspaceId])
    const secret = `sk-ant-${randomBytes(16).toString('hex')}`
    const key = await addKey(userId, 'anthropic', secret, ['key-model-a'])
    const machines = await fakeThreadMachines(pool, desktopMachine)
    const catalogue = templateModelsFixture(['key-model-a'], { hostedSizes: true })
    t.after(() => {
      catalogue.restore()
      machines.restore()
    })

    // Supply the caller's existing thread and receipt in one transaction. Start
    // through the real machine boundary without scheduling a lifecycle workflow.
    type Run = typeof agentRuns.$inferSelect
    const enqueue = (options: { sourceRun?: Run; binding?: typeof defaultBinding; threadId?: string; interactive?: boolean } = {}) =>
      withProjectResourceLease(userId, workspaceId, () => withFactoryTransaction(pool, async client => {
        const tx = drizzle(client)
        const binding = options.binding ?? defaultBinding
        const threadId = options.threadId ?? options.sourceRun?.threadId ??
          (await createThread(tx, { workspaceId, ownerId: userId, ...binding })).id
        const scope = { threadId, ...binding, ownerId: userId, workspaceId }
        const { attemptId } = await admitForemanTurn(client, scope, randomUUID())
        await authorizeForemanDelegation(client, scope, attemptId, { needsSpec: false, outcome: 'deliverable' })
        await settleForemanTurn(client, scope, attemptId, 'execution')
        const input = { ...actor, threadId, ...binding, foremanAttemptId: attemptId,
          machine: { kind: 'cloud' as const }, message: options.sourceRun ? 'Continue' : 'Inspect' }
        const { runId } = await queueStandaloneCloud(client, options.sourceRun
          ? { ...input, sourceRun: options.sourceRun }
          : { ...input, selection: await selectThreadWorker(client, input, 'execute') })
        const [run] = await tx.update(agentRuns).set({
          dispatchKey: options.sourceRun ? `thread:${options.sourceRun.id}:${attemptId}` : `standalone:${randomUUID()}`,
          dispatchFingerprint: createHash('sha256').update(runId).digest('hex'), continuesRunId: options.sourceRun?.id ?? null,
        }).where(eq(agentRuns.id, runId)).returning()
        await admitDirectTurn(client, runId, userId, workspaceId, attemptId)
        if (options.interactive) {
          const { apiKeyOptionId } = await import('../lib/bot-model-menu-view')
          const modelId = 'key-model-a'
          const settings = { foremanModel: { id: apiKeyOptionId(key.id, modelId) } }
          const runtime = { harness: 'ai_sdk', model: modelId, modelSelection: {
            type: 'api_key', keyId: key.id, ownerId: userId, consumerId: botId, workspaceId, modelId,
          } }
          await client.query(`INSERT INTO factory_thread_turns (attempt_id,thread_id,owner_id,workspace_id,bot_id,environment_id,
            request_id,request_hash,message,settings,runtime,outcome,worker_run_id,created_at,finished_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Inspect',$9,$10,'execution',$11,clock_timestamp(),clock_timestamp())`,
          [attemptId, threadId, userId, workspaceId, botId, binding.environmentId, randomUUID(), run.dispatchFingerprint, settings, runtime, runId])
        }
        return run
      }))
    const read = async (id: string) => (await drizzle(pool).select().from(agentRuns).where(eq(agentRuns.id, id)))[0]
    const take = async (run: Run, worker: { deviceId: string; token: string }, resumeSessionId?: string,
      sourceId: string | null = run.retryOf ?? run.continuesRunId, prelaunch = false) => {
      const response = await claim(worker.deviceId, run.id, worker.token, true, true, 'https://mikka.test', true,
        { [STANDALONE_THREAD_HEADER]: '1', [RECOVERY_WORKTREE_HEADER]: '1',
          ...(prelaunch ? { [STANDALONE_PRELAUNCH_HEADER]: '1' } : {}) })
      assert.equal(response.status, 200)
      const assignment = runAssignmentSchema.parse(await response.json())
      assert.equal(assignment.acceptsPrelaunchCancellation, prelaunch || undefined)
      assert.equal(assignment.threadId, run.threadId)
      assert.equal(assignment.issueId, null)
      assert.equal(assignment.computer, undefined)
      assert.equal(assignment.localComputer, undefined)
      assert.equal(assignment.repo, undefined)
      assert.equal(assignment.github, undefined)
      assert.equal(assignment.expectedRepoRemote, undefined)
      assert.equal(assignment.baseBranch, undefined)
      assert.equal(assignment.remoteUrl, undefined)
      assert.equal(assignment.continuesRunId, sourceId ?? undefined)
      assert.equal(assignment.resumeSessionId, resumeSessionId)
      if (run.retryOf) assert.equal(assignment.requireWorktreeContinuation, true)
      assert.equal(assignment.model, 'key-model-a')
      const grant = await assertGatewayCredential(assignment, 'anthropic', secret)
      assert.equal(grant?.ownerId, userId)
      assert.equal(grant?.workspaceId, workspaceId)
      assert.deepEqual(grant?.source, { kind: 'api_key', keyId: key.id })
      const saved = await read(run.id)
      assert.equal(saved.status, 'preparing')
      assert.equal(saved.botId, botId)
      assert.equal(saved.agentDefinition?.executionIdentity?.botId, botId)
      assert.equal(saved.issueId, null)
      assert.equal(saved.threadId, run.threadId)
      assert.equal(saved.agentDefinition?.executionIdentity?.workspaceId, workspaceId)
      assert.ok(saved.agentDefinition?.executionIdentity?.resourceBindings.some(item => item.kind === 'device' && item.id === worker.deviceId))
      return saved
    }

    const scope = { ownerId: userId, workspaceId }
    const assignment = { place: 'cloud', harness: 'claude_code', model: 'key-model-a',
      source: { kind: 'api_key', keyId: key.id } } as const
    await assert.rejects(enqueue(), { code: 'workerSetupRequired' })
    await seedWorkerAssignments(pool, scope, { ...assignment, model: 'missing-model' })
    await assert.rejects(enqueue(), { code: 'agentProfileModelUnavailable' })
    await seedWorkerAssignments(pool, scope, assignment)
    assert.equal((await pool.query('SELECT id FROM threads WHERE owner_id=$1', [userId])).rowCount, 0)
    await pool.query(`INSERT INTO model_order_settings ("ownerId","workspaceId",customized,"preferredHarness")
      VALUES ($1,$2,true,'codex') ON CONFLICT ("ownerId","workspaceId") DO UPDATE SET customized=true,"preferredHarness"='codex'`,
      [userId, workspaceId])
    const first = await enqueue()
    assert.equal(first.agentDefinition?.harness, 'claude_code')
    await pool.query('DELETE FROM model_order_settings WHERE "ownerId"=$1 AND "workspaceId"=$2', [userId, workspaceId])
    assert.equal(first.origin, 'web')
    assert.equal(first.kind, 'implement')
    assert.equal(first.agentDefinition?.projectExecution?.repositoryKey, null)
    assert.partialDeepStrictEqual(first.agentDefinition?.factoryExecution, {
      entrypoint: 'thread', initialStage: 'execute', readOnly: false, githubWriteAllowed: false,
    })
    const worker = await machines.start(actor, first.id)
    assert.notEqual(first.deviceId, worker.deviceId)
    const repo = (await pool.query('SELECT "repoPath" FROM device_repos WHERE "deviceId"=$1', [worker.deviceId])).rows[0]
    assert.equal(repo.repoPath, `thread:${first.threadId}`)
    for (const foreign of [{ ...actor, workspaceId: randomUUID() }, { ...actor, userId: randomUUID() }]) {
      assert.equal(await claimCloudRun(pool, foreign, first.id, worker.deviceId, new Date(Date.now() + 60_000), null), null)
    }
    const beforeClaim = Date.now()
    const claimed = await take(first, worker)
    assert.ok(claimed.leaseExpiresAt && claimed.leaseExpiresAt.getTime() >= beforeClaim + SESSION_LEASE_MS)
    const sessionId = randomUUID()
    const running = await PATCH(new Request(`https://mikka.test/v1/runs/${first.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${worker.token}`, 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456' },
      body: JSON.stringify({ state: 'running', sessionId }),
    }), { params: Promise.resolve({ runId: first.id }) })
    assert.equal(running.status, 204)
    assert.ok(await persistRunCompletion(userId, first.id, {
      stopReason: 'turn_ended',
      report: { ...emptyRunReport('First turn complete'),
        safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() } },
    }, worker.deviceId))
    const sourceRun = await read(first.id)
    assert.equal(sourceRun.status, 'succeeded')
    assert.equal(sourceRun.stopReason, 'turn_ended')
    assert.equal(sourceRun.report?.factoryOutcome, 'answer')
    assert.equal(sourceRun.sessionId, sessionId)
    assert.equal(sourceRun.leaseExpiresAt, null)
    const stopBeforeClaim = async (run: Run, expectKill: boolean) => {
      assert.equal(await stopOwnedRun(db, userId, run.id, true), false)
      const killed: string[] = []
      const provider = { kill: async (id: string) => { killed.push(id) } }
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, run.id, provider), true)
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, run.id, provider), false)
      assert.equal(killed.length, expectKill ? 1 : 0)
      const stopped = await read(run.id)
      assert.equal(stopped.status, 'stopped')
      assert.equal(stopped.startedAt, null)
      assert.equal(stopped.sessionId, null)
      assert.equal(await canReuseStandaloneMachine(pool, actor, run.id, 'lease_lost'), false)
      return stopped
    }
    const cancelBeforeLaunch = async (run: Run, workspace: 'absent' | 'ready', sourceId: string | null, resumeId?: string) => {
      const { POST } = await import('../app/v1/runs/[runId]/complete/route')
      const device = await machines.start(actor, run.id)
      const preparing = await take(run, device, resumeId, sourceId, true)
      assert.ok(preparing.startedAt && preparing.deviceTokenId && preparing.leaseExpiresAt)
      const safePoint = { session: 'not_started', workspace, checkpoint: 'unavailable', observedAt: new Date().toISOString() } as const
      const completion = { stopReason: 'cancelled' as const, report: { ...emptyRunReport('Cancelled before launch'), safePoint } }
      const complete = () => POST(new Request(`https://mikka.test/v1/runs/${run.id}/complete`, {
        method: 'POST',
        headers: { authorization: `Bearer ${device.token}`, 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456' },
        body: JSON.stringify(completion),
      }), { params: Promise.resolve({ runId: run.id }) })
      assert.equal((await complete()).status, 404)
      assert.equal((await read(run.id)).leaseExpiresAt?.getTime(), preparing.leaseExpiresAt.getTime())
      assert.equal(await stopOwnedRun(db, userId, run.id, true), false)
      const caller = { tokenId: preparing.deviceTokenId, scopeDeviceId: device.deviceId, scopeWorkspaceId: workspaceId }
      for (const invalid of [undefined, { ...caller, tokenId: randomUUID() }, { ...caller, scopeDeviceId: randomUUID() },
        { ...caller, scopeWorkspaceId: randomUUID() }]) {
        assert.equal(await persistRunCompletion(userId, run.id, completion, device.deviceId, invalid), null)
      }
      assert.equal((await read(run.id)).leaseExpiresAt?.getTime(), preparing.leaseExpiresAt.getTime())
      assert.equal((await complete()).status, 204)
      assert.equal((await complete()).status, 204)
      const cancelled = await read(run.id)
      assert.equal(cancelled.status, 'cancelled')
      assert.equal(cancelled.sessionId, null)
      assert.equal(cancelled.leaseExpiresAt, null)
      assert.deepEqual(cancelled.report?.safePoint, safePoint)
      await machines.park(actor, run.id)
      assert.equal(await canReuseStandaloneMachine(pool, actor, run.id, 'quota'), false)
      assert.equal(await canReuseStandaloneMachine(pool, actor, run.id, 'lease_lost'), false)
      assert.equal(await canReuseStandaloneMachine(pool, actor, run.id, 'followup'), true)
      return cancelled
    }

    for (const workspace of ['absent', 'ready'] as const) {
      await t.test(`prelaunch cancellation with workspace ${workspace} retains only the original machine`, async () => {
        const initial = await enqueue()
        const cancelled = await cancelBeforeLaunch(initial, workspace, null)
        const skipped = await enqueue({ sourceRun: cancelled })
        const allocated = await machines.start(actor, skipped.id)
        assert.equal(allocated.deviceId, cancelled.deviceId)
        const followup = await enqueue({ sourceRun: await stopBeforeClaim(skipped, false) })
        const device = await machines.start(actor, followup.id)
        assert.equal(device.deviceId, cancelled.deviceId)
        await take(followup, device, undefined, workspace === 'ready' ? initial.id : null)
      })
    }

    // Cancelling while reopening an existing workspace must preserve the
    // original session and worktree together through successive skipped turns.
    const reopened = await cancelBeforeLaunch(await enqueue({ sourceRun }), 'ready', first.id, sessionId)
    const skipped = await cancelBeforeLaunch(await enqueue({ sourceRun: reopened }), 'absent', first.id, sessionId)
    const pending = await enqueue({ sourceRun: skipped })
    const transferred = await enqueue({ sourceRun: await stopBeforeClaim(pending, false) })
    const unclaimedWorker = await machines.start(actor, transferred.id)
    assert.equal(unclaimedWorker.deviceId, worker.deviceId)
    const { reconcileThreadMachine } = await import('../lib/cloud-computer/thread-lifecycle')
    assert.equal(await reconcileThreadMachine(pool, actor, pending.id), false)
    const previous = await pool.query(`SELECT lifecycle->>'phase' AS phase FROM thread_machines WHERE "runId"=$1`, [pending.id])
    assert.equal(previous.rows[0].phase, 'transferred')
    const stopped = await stopBeforeClaim(transferred, false)
    await machines.park(actor, stopped.id)
    const next = await enqueue({ sourceRun: stopped })
    assert.equal(next.deviceId, worker.deviceId)
    assert.equal(next.deviceRepoId, claimed.deviceRepoId)
    assert.equal(next.agentId, claimed.agentId)
    assert.deepEqual(next.agentDefinition?.modelDispatch, claimed.agentDefinition?.modelDispatch)
    assert.deepEqual(next.agentDefinition?.executionIdentity, claimed.agentDefinition?.executionIdentity)
    assert.deepEqual(next.agentDefinition?.projectExecution, claimed.agentDefinition?.projectExecution)
    assert.deepEqual(next.agentDefinition?.factoryExecution, first.agentDefinition?.factoryExecution)
    machines.beforeNextConnect(async () => { throw new Error('synthetic original machine connection failure') })
    await assert.rejects(machines.start(actor, next.id), /Retained task machine unavailable/)
    const backoff = await pool.query(`SELECT "lifecycleAt">now()+interval '3 seconds' AS deferred,lifecycle->>'startFailures' AS failures,
        lifecycle->>'observedStatus' AS observed,lifecycle->>'observedStop' AS stop,lifecycle->>'observedClosed' AS closed,
        jsonb_typeof(lifecycle->'observedStop') AS "stopType",jsonb_typeof(lifecycle->'observedClosed') AS "closedType"
      FROM thread_machines WHERE "runId"=$1`, [next.id])
    assert.deepEqual(backoff.rows, [{ deferred: true, failures: '1', observed: 'queued', stop: 'false', closed: 'false', stopType: 'boolean', closedType: 'boolean' }])
    const resumed = await machines.start(actor, next.id)
    assert.equal((await pool.query(`SELECT lifecycle->>'startFailures' AS failures FROM thread_machines WHERE "runId"=$1`, [next.id])).rows[0].failures, null)
    assert.equal(resumed.deviceId, worker.deviceId)
    assert.notEqual(resumed.token, worker.token)
    assert.notEqual(resumed.token, unclaimedWorker.token)
    const active = await take(next, resumed, sessionId, first.id)
    const machine = async (runId: string) => (await pool.query(
      'SELECT state,"sandboxId","deviceId","repoId","botId" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3',
      [runId, userId, workspaceId])).rows[0]

    await t.test('cloud recovery retries an unsent create with the original operation', async () => {
      const savedEdition = process.env.MIKKA_EDITION
      process.env.MIKKA_EDITION = 'cloud'
      try {
        const initial = await enqueue()
        const registrations: { deviceId: string; token: string }[] = []
        machines.beforeNextRegistrationAck(async worker => { registrations.push(worker) })
        machines.beforeNextCreate(async () => {
          const { rows: [starting] } = await pool.query('SELECT "operationId",state,"sandboxId" FROM thread_machines WHERE "runId"=$1', [initial.id])
          assert.ok(starting.operationId)
          assert.equal(starting.sandboxId, null)
          const account = await pool.query('SELECT scope FROM e2b_resource_accounts WHERE kind=$1 AND id=$2 AND "ownerId"=$3',
            ['operation', starting.operationId, userId])
          assert.equal(account.rowCount, 1)
          assert.notEqual(account.rows[0].scope, 'personal')
          await pool.query(`UPDATE thread_machines SET "workerLeaseUntil"=now()-interval '1 second',"lifecycleAt"=now() WHERE "runId"=$1`, [initial.id])
          const { reconcileThreadMachine } = await import('../lib/cloud-computer/thread-lifecycle')
          await reconcileThreadMachine(pool, actor, initial.id)
          assert.equal(registrations.length, 1)
          const { rows: [recovered] } = await pool.query('SELECT "operationId",state,"sandboxId","deviceId" FROM thread_machines WHERE "runId"=$1', [initial.id])
          assert.equal(recovered.operationId, starting.operationId)
          assert.equal(recovered.state, 'running')
          assert.ok(recovered.sandboxId)
          assert.ok(recovered.deviceId)
        })
        await assert.rejects(machines.start(actor, initial.id), /Thread provisioning cancelled/)
        assert.equal(registrations.length, 1)
        await take(await read(initial.id), registrations[0])
      } finally {
        if (savedEdition === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = savedEdition
      }
    })

    const createLease = (operationId: string, attempts: number) => pool.query(
      `INSERT INTO e2b_compute_leases ("operationId","workspaceId","ownerId","providerScope","templateId",size,"cpuCount","memoryMB","hourlyMicroUsd","pricingVersion","creationAttempts")
       VALUES ($1,$2,$3,'key:test','claude','medium',2,2048,100000,'test',$4)`, [operationId, workspaceId, userId, attempts])

    await t.test('cloud creation proof distinguishes unattempted and attempted leases', async () => {
      const savedEdition = process.env.MIKKA_EDITION
      process.env.MIKKA_EDITION = 'cloud'
      try {
        const initial = await enqueue()
        const operationId = (await pool.query('SELECT "operationId" FROM thread_machines WHERE "runId"=$1', [initial.id])).rows[0].operationId
        const { e2bCreateOperationUnstarted } = await import('../lib/cloud-computer/e2b-compute-billing')
        assert.equal(await e2bCreateOperationUnstarted(userId, workspaceId, operationId), false)
        await pool.query(`UPDATE thread_machines SET lifecycle=lifecycle||'{"creationProof":"lease_v1"}'::jsonb WHERE "runId"=$1`, [initial.id])
        assert.equal(await e2bCreateOperationUnstarted(userId, workspaceId, operationId), true)
        await createLease(operationId, 0)
        assert.equal(await e2bCreateOperationUnstarted(userId, workspaceId, operationId), true)
        await pool.query(`UPDATE thread_machines SET lifecycle=lifecycle-'creationProof' WHERE "runId"=$1`, [initial.id])
        assert.equal(await e2bCreateOperationUnstarted(userId, workspaceId, operationId), true)
        await pool.query('UPDATE e2b_compute_leases SET "creationAttempts"=1 WHERE "operationId"=$1', [operationId])
        assert.equal(await e2bCreateOperationUnstarted(userId, workspaceId, operationId), false)
      } finally {
        if (savedEdition === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = savedEdition
      }
    })

    await t.test('a late create cannot overwrite a rotated operation and is retired', async () => {
      const savedEdition = process.env.MIKKA_EDITION
      process.env.MIKKA_EDITION = 'cloud'
      try {
        const initial = await enqueue()
        const priorKills = machines.kills.length
        let originalOperationId = ''
        const replacementOperationId = randomUUID()
        machines.beforeNextCreate(async () => {
          const { rows: [current] } = await pool.query('SELECT "operationId" FROM thread_machines WHERE "runId"=$1', [initial.id])
          originalOperationId = current.operationId
          await pool.query('UPDATE thread_machines SET "operationId"=$2 WHERE "runId"=$1', [initial.id, replacementOperationId])
        })
        await assert.rejects(machines.start(actor, initial.id), /Thread provisioning cancelled/)
        assert.ok(originalOperationId)
        const { rows: [machineRow] } = await pool.query('SELECT "operationId","sandboxId" FROM thread_machines WHERE "runId"=$1', [initial.id])
        assert.deepEqual(machineRow, { operationId: replacementOperationId, sandboxId: null })
        assert.deepEqual(machines.kills.slice(priorKills), [`sandbox-${originalOperationId}`])
        assert.equal((await pool.query('SELECT 1 FROM sandbox_kill_retries WHERE "sandboxId"=$1', [`sandbox-${originalOperationId}`])).rowCount, 0)
      } finally {
        await pool.query('DELETE FROM sandbox_kill_retries WHERE "ownerId"=$1', [userId])
        if (savedEdition === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = savedEdition
      }
    })

    await t.test('reconciliation starts a committed standalone binding after a lost wake only once', async () => {
      const initial = await enqueue()
      const original = await machines.start(actor, initial.id)
      await take(initial, original)
      await persistRunCompletion(userId, initial.id, {
        stopReason: 'turn_ended',
        report: { ...emptyRunReport('Ready for a follow-up'),
          safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() } },
      }, original.deviceId)
      const source = await read(initial.id)
      assert.equal(source.status, 'succeeded')
      const next = await enqueue({ sourceRun: source })
      assert.equal((await machine(next.id)).state, 'starting')
      await reconcileThreadMachine(pool, actor, next.id)
      const recovered = await machine(next.id)
      assert.equal(recovered.state, 'running')
      assert.equal(recovered.deviceId, original.deviceId)
      // A delayed create response still carries the original operation ID.
      // It cannot acquire permission to kill the VM now running the successor.
      const { rows: [prior] } = await pool.query('SELECT "operationId" FROM thread_machines WHERE "runId"=$1', [initial.id])
      assert.ok(prior.operationId && recovered.sandboxId)
      assert.equal(await recordCancelledSandbox(pool, initial.id, recovered.sandboxId, prior.operationId), false)
      assert.equal((await machine(initial.id)).sandboxId, null)
      const { startThreadMachine } = await import('../lib/run-leases')
      const epoch = async () => (await pool.query('SELECT epoch FROM thread_machines WHERE "runId"=$1', [next.id])).rows[0].epoch
      const registered = await epoch()
      await startThreadMachine(actor, next.id, false, 'standalonePending')
      assert.equal(await epoch(), registered)
      assert.deepEqual(await machine(next.id), recovered)
    })

    await t.test('lease loss needs a native exit receipt and reclaims the original thread machine exactly once', async () => {
      const original = await machine(active.id)
      assert.ok(original.sandboxId)
      await pool.query(`UPDATE agent_runs SET "leaseExpiresAt"=now()-interval '1 minute' WHERE id=$1`, [active.id])
      assert.equal(await canReuseStandaloneMachine(pool, actor, active.id, 'lease_lost'), false)
      await pool.query(`UPDATE agent_runs SET report='{"safePoint":{"session":"exited"}}',
        "leaseExpiresAt"=now()+interval '1 minute' WHERE id=$1`, [active.id])
      assert.equal(await canReuseStandaloneMachine(pool, actor, active.id, 'lease_lost'), false)
      await pool.query(`UPDATE agent_runs SET "leaseExpiresAt"=now()-interval '1 minute' WHERE id=$1`, [active.id])
      await pool.query(`UPDATE thread_machines SET "workerLeaseUntil"=now()+interval '1 minute' WHERE "runId"=$1`, [active.id])
      assert.equal(await canReuseStandaloneMachine(pool, actor, active.id, 'lease_lost'), false)
      await pool.query('UPDATE thread_machines SET "workerLeaseUntil"=NULL WHERE "runId"=$1', [active.id])
      assert.equal(await canReuseStandaloneMachine(pool, actor, active.id, 'lease_lost'), true)
      for (const foreign of [{ ...actor, workspaceId: randomUUID() }, { ...actor, userId: randomUUID() }]) {
        assert.equal(await canReuseStandaloneMachine(pool, foreign, active.id, 'lease_lost'), false)
      }
      await reclaimLostRuns(userId)
      await reclaimLostRuns(userId)
      const lost = await read(active.id)
      assert.equal(lost.status, 'failed')
      assert.equal(lost.stopReason, 'device_lost')
      const retries = await drizzle(pool).select().from(agentRuns).where(eq(agentRuns.retryOf, active.id))
      assert.equal(retries.length, 1)
      const [retry] = retries
      assert.equal(retry.status, 'queued')
      assert.equal(retry.attempt, active.attempt + 1)
      assert.equal(retry.threadId, first.threadId)
      assert.equal(retry.continuesRunId, null)
      assert.equal(retry.deviceId, worker.deviceId)
      assert.equal(retry.deviceRepoId, active.deviceRepoId)
      assert.equal(retry.agentId, active.agentId)
      assert.deepEqual(retry.agentDefinition?.executionIdentity, active.agentDefinition?.executionIdentity)
      assert.deepEqual(retry.agentDefinition?.modelDispatch, active.agentDefinition?.modelDispatch)
      assert.deepEqual(retry.agentDefinition?.projectExecution, active.agentDefinition?.projectExecution)
      assert.equal((await machine(active.id)).sandboxId, null)
      assert.deepEqual(await machine(retry.id), original)
      assert.equal(await canReuseStandaloneMachine(pool, actor, active.id, 'lease_lost'), false)
      // Replay the wake to retrieve the fake daemon's latest registration token.
      const recovered = await machines.start(actor, retry.id)
      assert.notEqual(recovered.token, resumed.token)
      await take(retry, recovered)
    })

    await t.test('registration invalidates a provisioning observation before it can renew the worker', async () => {
      const initial = await enqueue()
      const observed = Promise.withResolvers<void>()
      const registered = Promise.withResolvers<void>()
      let observation: Promise<false | number> | undefined
      let renewals = 0
      machines.beforeNextRegistrationAck(async device => {
        await take(initial, device)
        await persistRunCompletion(userId, initial.id, {
          stopReason: 'turn_ended', report: { ...emptyRunReport('Short turn'),
            safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() } },
        }, device.deviceId)
        observation = reconcileThreadMachine(pool, actor, initial.id, {
          provider: {
            info: async () => {
              observed.resolve()
              await registered.promise
              return { state: 'running', endAt: null }
            },
            keepAlive: async () => { renewals++; return Date.now() + 60_000 },
          },
        })
        await Promise.race([observed.promise, observation.then(() => assert.fail('Provider not observed'))])
      })
      try { await machines.start(actor, initial.id) }
      finally { registered.resolve() }
      await observation
      assert.equal(renewals, 0)
      assert.equal(await canReuseStandaloneMachine(pool, actor, initial.id, 'followup'), true)
    })

    // Exercise delivery through the same Factory turn as an immediate reply.
    const { bindForemanSession, readForemanTurn, finishForemanTurn } = await import('../lib/threads/foreman-runtime')
    const driver = mock.module('../lib/eve/foreman/driver', { namedExports: {
      driveThreadForeman: async (input: Parameters<typeof readForemanTurn>[0]) => {
        const { message } = await readForemanTurn(input)
        const session = randomUUID()
        await bindForemanSession(input, session)
        await finishForemanTurn(input, session, { kind: 'execution', text: message })
      },
    } })
    t.after(() => driver.restore())
    await t.test('an explicit standalone account change keeps the private machine and starts a fresh CLI session', async t => {
      const { replyFactoryThread } = await import('../lib/threads/foreman-intake')
      const { apiKeyOptionId } = await import('../lib/bot-model-menu-view')
      const initial = await enqueue({ interactive: true })
      const device = await machines.start(actor, initial.id)
      await take(initial, device)
      const before = await machine(initial.id)
      const sessionId = randomUUID()
      const running = await PATCH(new Request(`https://mikka.test/v1/runs/${initial.id}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${device.token}`, 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456' },
        body: JSON.stringify({ state: 'running', sessionId }),
      }), { params: Promise.resolve({ runId: initial.id }) })
      assert.equal(running.status, 204)
      await stopOwnedRun(db, userId, initial.id, true)
      await persistRunCompletion(userId, initial.id, {
        stopReason: 'cancelled', report: { ...emptyRunReport('Stopped'),
          safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() } },
      }, device.deviceId)
      await machines.park(actor, initial.id)
      assert.equal((await read(initial.id)).sessionId, sessionId)
      const newSecret = `sk-ant-${randomBytes(16).toString('hex')}`
      const replacement = await addKey(userId, 'anthropic', newSecret, ['key-model-a'])
      t.after(async () => {
        await pool.query('UPDATE model_api_keys SET "modelsError"=NULL WHERE id=$1 AND "ownerId"=$2', [key.id, userId])
        await keys.removeApiKey(pool, userId, replacement.id)
      })
      await pool.query(`UPDATE model_api_keys SET "modelsError"='invalid' WHERE id=$1 AND "ownerId"=$2`, [key.id, userId])
      const owner = { ownerId: userId, workspaceId }
      const choice = { model: 'key-model-a', source: { kind: 'api_key' as const, keyId: replacement.id } }
      const reply = async (select: boolean) => {
        const requestId = randomUUID()
        const { rows: [previous] } = await pool.query(`SELECT attempt_id FROM factory_thread_turns
          WHERE thread_id=$1 AND owner_id=$2 ORDER BY created_at DESC LIMIT 1`, [initial.threadId, userId])
        await replyFactoryThread(owner, {
          expectedOwnerId: userId, expectedWorkspaceId: workspaceId, expectedTurnId: previous.attempt_id,
          expectedLatestRunId: initial.id, threadId: initial.threadId, requestId, text: 'Continue this draft.',
          foremanModel: { id: apiKeyOptionId(replacement.id, choice.model) }, workerModel: select ? choice : undefined,
        })
        return (await pool.query(`SELECT outcome, failure_code, worker_run_id FROM factory_thread_turns
          WHERE request_id=$1 AND owner_id=$2`, [requestId, userId])).rows[0]
      }
      assert.deepEqual(await reply(false), { outcome: 'failed', failure_code: 'executionAccountUnavailable', worker_run_id: null })
      const registrations: { deviceId: string; token: string }[] = []
      machines.beforeNextRegistrationAck(async worker => { registrations.push(worker) })
      const result = await reply(true)
      assert.equal(result.outcome, 'execution', JSON.stringify(result))
      const next = await read(result.worker_run_id)
      assert.equal(next.continuesRunId, initial.id)
      assert.equal((await machine(next.id)).sandboxId, before.sandboxId)
      assert.equal(registrations.length, 1)
      assert.equal(registrations[0].deviceId, device.deviceId)
      assert.notEqual(registrations[0].token, device.token)
      const response = await claim(device.deviceId, next.id, registrations[0].token, true, true, 'https://mikka.test', true,
        { [STANDALONE_THREAD_HEADER]: '1', [RECOVERY_WORKTREE_HEADER]: '1' })
      assert.equal(response.status, 200)
      const assignment = runAssignmentSchema.parse(await response.json())
      assert.equal(assignment.continuesRunId, initial.id)
      assert.equal(assignment.resumeSessionId, undefined)
      assert.equal(assignment.threadId, initial.threadId)
      assert.deepEqual((await assertGatewayCredential(assignment, 'anthropic', newSecret))?.source, choice.source)
    })
    const registrationCases = {
      registered: 'a fast turn finishing before worker registration returns keeps its original queued reply',
      expired: 'a park after worker registration expires wakes the queued reply',
      paused: 'an interrupted park retries cleanup after the provider was already observed paused',
      interrupted: 'recovery delivers the original reply after a committed park loses its wake',
    }
    for (const [scenario, name] of Object.entries(registrationCases)) await t.test(name, async t => {
      const { sendThreadMessage } = await import('../lib/thread-continue')
      const initial = await enqueue({ interactive: true })
      const requestId = randomUUID()
      const queued = async () => (await pool.query(`SELECT status,text,"requestId","requestedRunId","claimRunId","sentRunId"
        FROM thread_queued_messages WHERE "rootRunId"=$1`, [initial.id])).rows
      const reply = { text: 'Follow up after registration', requestId, requestedRunId: initial.id }
      const finish = () => persistRunCompletion(userId, initial.id, {
        stopReason: 'turn_ended',
        report: { ...emptyRunReport('Fast turn complete'),
          safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() } },
      })
      machines.beforeNextRegistrationAck(async device => {
        await take(initial, device)
        await sendThreadMessage(userId, initial.id, reply.text, 'user', requestId, 'queue')
        if (scenario === 'registered') {
          const { relayForeman } = await import('../lib/threads/device-relay')
          const local = { ownerId:userId, deviceId:randomUUID(), tokenId:randomUUID() }
          await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"sessionOpenedAt") VALUES ($1,$2,'Laptop','local',true,now())`,[local.deviceId,userId])
          await relayForeman(local,{ action:'configure',model:'device-eve' })
          t.after(() => relayForeman(local,{ action:'configure',model:null }))
        }
        await finish()
        assert.equal((await read(initial.id)).status, 'succeeded')
        assert.deepEqual(await queued(), [{ ...reply, status: 'queued', claimRunId: null, sentRunId: null }])
        if (scenario !== 'registered') throw new Error('Registration acknowledgement lost')
      })
      if (scenario === 'registered') await machines.start(actor, initial.id)
      else {
        await assert.rejects(machines.start(actor, initial.id), /Registration acknowledgement lost/)
        const expired = await pool.query(`UPDATE thread_machines SET "workerLeaseUntil"=now()-interval '1 second'
          WHERE "runId"=$1 AND "workerLeaseId" IS NOT NULL`, [initial.id])
        assert.equal(expired.rowCount, 1)
        if (scenario === 'paused') {
          const provider = { info: async () => ({ state: 'paused' as const, endAt: null }) }
          const retryAt = await reconcileThreadMachine(pool, actor, initial.id, {
            provider, park: async () => { throw new Error('Interrupted before park') },
          })
          assert.ok(retryAt)
          assert.equal((await machine(initial.id)).state, 'paused')
          assert.deepEqual(await queued(), [{ ...reply, status: 'queued', claimRunId: null, sentRunId: null }])
          await reconcileThreadMachine(pool, actor, initial.id, { provider, now: () => retryAt + 1 })
          const parked = await pool.query(`SELECT "workerLeaseId","workerLeaseUntil" FROM thread_machines WHERE "runId"=$1`, [initial.id])
          assert.deepEqual(parked.rows, [{ workerLeaseId: null, workerLeaseUntil: null }])
        } else if (scenario === 'expired') {
          await reconcileThreadMachine(pool, actor, initial.id, {
            provider: { info: async () => ({ state: 'running', endAt: null }) },
            park: async () => machines.park(actor, initial.id),
          })
        } else {
          await machines.park(actor, initial.id)
          const parked = await pool.query(`SELECT state,"workerLeaseId","workerLeaseUntil" FROM thread_machines WHERE "runId"=$1`, [initial.id])
          assert.deepEqual(parked.rows, [{ state: 'paused', workerLeaseId: null, workerLeaseUntil: null }])
          assert.deepEqual(await queued(), [{ ...reply, status: 'queued', claimRunId: null, sentRunId: null }])
          const { recoverStandaloneReplies } = await import('../lib/thread-delivery-queue')
          await recoverStandaloneReplies(pool)
          await recoverStandaloneReplies(pool)
        }
      }
      const [sent] = await queued()
      assert.ok(sent?.sentRunId)
      await finish()
      assert.deepEqual(await queued(), [{ ...reply, status: 'sent', claimRunId: initial.id, sentRunId: sent.sentRunId }])
      assert.equal((await read(sent.sentRunId)).continuesRunId, initial.id)
      assert.equal((await read(sent.sentRunId)).threadId, initial.threadId)
      assert.equal((await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1', [initial.threadId])).rowCount, 2)
    })

    await t.test('a queued reply takes custody exactly once while the previous lifecycle observes the provider', async () => {
      const { sendThreadMessage } = await import('../lib/thread-continue')
      const initial = await enqueue({ interactive: true })
      const device = await machines.start(actor, initial.id)
      await take(initial, device)
      const original = await machine(initial.id)
      await sendThreadMessage(userId, initial.id, 'Queued during provisioning', 'user', randomUUID(), 'queue')
      const finish = () => persistRunCompletion(userId, initial.id, {
        stopReason: 'turn_ended',
        report: { ...emptyRunReport('Finished'),
          safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() } },
      }, device.deviceId)
      await reconcileThreadMachine(pool, actor, initial.id, {
        provider: { info: async () => {
          await finish()
          return { state: 'running', endAt: null }
        } },
      })
      assert.equal((await read(initial.id)).status, 'succeeded')
      await finish()
      const { rows } = await pool.query('SELECT status,"claimRunId","sentRunId" FROM thread_queued_messages WHERE "rootRunId"=$1', [initial.id])
      assert.equal(rows.length, 1)
      assert.equal(rows[0].status, 'sent')
      assert.equal(rows[0].claimRunId, initial.id)
      assert.equal((await machine(initial.id)).sandboxId, null)
      assert.equal((await machine(rows[0].sentRunId)).sandboxId, original.sandboxId)
      assert.equal((await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1', [initial.threadId])).rowCount, 2)
    })

    await t.test('two empty allocation lookups fail the unclaimed run and fence a late create', async () => {
      const initial = await enqueue()
      machines.beforeNextCreate(async () => {
        await pool.query(`UPDATE thread_machines SET "workerLeaseUntil"=now()-interval '1 second',
          "lifecycleAt"=now() WHERE "runId"=$1`, [initial.id])
        const { rows: [creating] } = await pool.query('SELECT "operationId" FROM thread_machines WHERE "runId"=$1', [initial.id])
        await createLease(creating.operationId, 1)
        const provider = { info: async () => assert.fail('No sandbox recorded'), findCreated: async () => null }
        const next = await reconcileThreadMachine(pool, actor, initial.id, { provider })
        assert.ok(next)
        assert.equal((await read(initial.id)).status, 'queued')
        await reconcileThreadMachine(pool, actor, initial.id, { provider, now: () => next + 1 })
        assert.equal((await read(initial.id)).status, 'failed')
        assert.equal(await canReuseStandaloneMachine(pool, actor, initial.id, 'followup'), true)
      })
      await assert.rejects(machines.start(actor, initial.id), /Thread provisioning cancelled/)
      assert.equal((await machine(initial.id)).sandboxId, null)
      assert.equal((await read(initial.id)).stopReason, 'device_lost')
      const restarted = await enqueue({ sourceRun: await read(initial.id) })
      await take(restarted, await machines.start(actor, restarted.id), undefined, null)
    })

    await t.test('a lost first install reinstalls the worker on the recorded allocation before the old worker returns', async () => {
      machines.useOfficialTemplates()
      try {
        const initial = await enqueue()
        const bootstraps = machines.workerBootstraps
        const registrations: { deviceId: string; token: string }[] = []
        machines.beforeNextRegistrationAck(async worker => { registrations.push(worker) })
        machines.beforeNextWorkerRead(async () => {
          const allocation = await machine(initial.id)
          assert.ok(allocation.sandboxId)
          assert.equal(allocation.deviceId, null)
          machines.uninstallWorker(allocation.sandboxId)
          await pool.query(`UPDATE thread_machines SET "workerLeaseUntil"=now()-interval '1 second',
            "lifecycleAt"=now() WHERE "runId"=$1`, [initial.id])
          await reconcileThreadMachine(pool, actor, initial.id, {
            provider: { info: async () => ({ state: 'paused', endAt: null }) },
          })
          assert.equal((await machine(initial.id)).sandboxId, allocation.sandboxId)
          assert.equal(registrations.length, 1)
          assert.equal(machines.workerBootstraps, bootstraps + 1)
        })
        await assert.rejects(machines.start(actor, initial.id), /Thread provisioning cancelled/)
        await take(await read(initial.id), registrations[0])
      } finally {
        machines.useAdditiveTemplates()
      }
    })

    await t.test('a late upload cannot publish over the worker that claimed the run', async () => {
      const initial = await enqueue()
      const before = machines.publications
      machines.afterNextUpload(async () => {
        const workers: { deviceId: string; token: string }[] = []
        machines.beforeNextRegistrationAck(async worker => { workers.push(worker) })
        await pool.query(`UPDATE thread_machines SET "workerLeaseUntil"=now()-interval '1 second',
          "lifecycleAt"=now() WHERE "runId"=$1`, [initial.id])
        await reconcileThreadMachine(pool, actor, initial.id, {
          provider: { info: async () => ({ state: 'paused', endAt: null }) },
        })
        assert.equal(workers.length, 1)
        await take(await read(initial.id), workers[0])
      })
      await assert.rejects(machines.start(actor, initial.id), /Thread provisioning cancelled/)
      assert.equal(machines.publications, before + 1)
      assert.equal((await read(initial.id)).status, 'preparing')
    })

    for (const state of ['paused', 'running'] as const) await t.test(`reconnect a ${state} VM disconnected after registration before claim`, async () => {
      const initial = await enqueue()
      const worker = await machines.start(actor, initial.id)
      const allocation = await machine(initial.id)
      await pool.query('UPDATE devices SET "sessionClosedAt"=clock_timestamp() WHERE id=$1', [worker.deviceId])
      const workers: { deviceId: string; token: string }[] = []
      machines.beforeNextRegistrationAck(async next => { workers.push(next) })
      await reconcileThreadMachine(pool, actor, initial.id, { provider: { info: async () => ({ state, endAt: null }) } })
      assert.equal(workers.length, 1)
      assert.equal(workers[0].deviceId, worker.deviceId)
      assert.equal((await machine(initial.id)).sandboxId, allocation.sandboxId)
      await take(await read(initial.id), workers[0])
    })

    await t.test('a stop racing a failed worker read retires only the fresh, unbound sandbox', async () => {
      const initial = await enqueue()
      machines.beforeNextWorkerRead(async () => {
        const allocating = await machine(initial.id)
        assert.ok(allocating.sandboxId)
        assert.equal(allocating.deviceId, null)
        assert.equal(await stopOwnedRun(db, userId, initial.id, true), false)
        assert.equal(await acknowledgeQueuedThreadStop(pool, actor, initial.id), false)
        const { releaseStoppedRegistration } = await import('../lib/cloud-computer/thread-machines')
        assert.equal(await releaseStoppedRegistration(pool, actor, initial.id, randomUUID(), false), false)
        throw new Error('worker read interrupted')
      })
      await assert.rejects(machines.start(actor, initial.id), /worker read interrupted/)
      const stopped = await read(initial.id)
      assert.equal(stopped.status, 'stopped')
      assert.equal(stopped.deviceId, initial.deviceId)
      assert.equal((await machine(initial.id)).sandboxId, null)
      const restarted = await enqueue({ sourceRun: stopped })
      await take(restarted, await machines.start(actor, restarted.id), undefined, null)
    })

    await t.test('a stop during first worker registration releases the bootstrap and permits a fresh start', async () => {
      const initial = await enqueue()
      machines.beforeNextRegistration(async () => {
        assert.equal(await stopOwnedRun(db, userId, initial.id, true), false)
        assert.equal(await acknowledgeQueuedThreadStop(pool, actor, initial.id), false)
      })
      await assert.rejects(machines.start(actor, initial.id), /Thread provisioning cancelled/)
      const stopped = await read(initial.id)
      assert.equal(stopped.status, 'stopped')
      assert.equal(stopped.startedAt, null)
      const retired = await pool.query(`SELECT state,"sandboxId","workerLeaseId","workerLeaseUntil",lifecycle->>'phase' AS phase
        FROM thread_machines WHERE "runId"=$1`, [initial.id])
      assert.deepEqual(retired.rows, [{ state: 'ended', sandboxId: null, workerLeaseId: null, workerLeaseUntil: null, phase: 'retired' }])
      const restarted = await enqueue({ sourceRun: stopped })
      assert.equal(restarted.threadId, initial.threadId)
      await take(restarted, await machines.start(actor, restarted.id), undefined, null)
    })

    await t.test('explicit follow-up restarts a stopped first allocation only after retirement', async () => {
      const initial = await enqueue()
      const allocated = await machines.start(actor, initial.id)
      const stopped = await stopBeforeClaim(initial, true)
      assert.equal((await machine(initial.id)).sandboxId, null)
      const restarted = await enqueue({ sourceRun: stopped })
      assert.equal(restarted.threadId, initial.threadId)
      const replacement = await machines.start(actor, restarted.id)
      assert.notEqual(replacement.deviceId, allocated.deviceId)
      await take(restarted, replacement, undefined, null)
    })

    await t.test('retrying an unclaimed start after retirement keeps the assigned model’s native ID and key', async () => {
      const { sendThreadMessage } = await import('../lib/thread-continue')
      const model = 'anthropic/key-model-a'
      const failed = await enqueue()
      assert.equal(await failUnclaimedCloudStart(actor, failed.id, new Error('Synthetic startup refusal')), true)
      const sourceRun = await read(failed.id)
      assert.equal(sourceRun.status, 'failed')
      assert.equal(sourceRun.startedAt, null)
      assert.equal((await machine(failed.id)).state, 'ended')
      assert.equal(await canReuseStandaloneMachine(pool, actor, failed.id, 'lease_lost'), false)
      assert.equal(await canReuseStandaloneMachine(pool, actor, failed.id, 'followup'), true)
      await pool.query(`UPDATE thread_machines SET lifecycle=lifecycle || '{"phase":"retire_requested"}' WHERE "runId"=$1`, [failed.id])
      await assert.rejects(enqueue({ sourceRun }), { code: 'threadCannotContinue' })
      await pool.query(`UPDATE thread_machines SET lifecycle=lifecycle || '{"phase":"retired"}' WHERE "runId"=$1`, [failed.id])
      await assert.rejects(sendThreadMessage(userId, failed.id, 'Continue', 'user', undefined, undefined,
        { model, source: { kind: 'api_key', keyId: key.id } }), { code: 'threadCannotContinue' })
      const followup = await enqueue({ sourceRun })
      assert.equal(followup.threadId, failed.threadId)
      assert.equal(followup.deviceRepoId, failed.deviceRepoId)
      assert.deepEqual(followup.agentDefinition?.modelDispatch, failed.agentDefinition?.modelDispatch)
      assert.equal(followup.continuesRunId, failed.id)
      await take(followup, await machines.start(actor, followup.id), undefined, null)
      assert.equal(await canReuseStandaloneMachine(pool, actor, failed.id, 'followup'), false)
    })

    const repositoryKey = normalizeRepository(`https://github.com/mikka-ci/cloud-${randomUUID()}.git`).key
    const environment = await saveEnvironment(userId, { workspaceId, name: 'Cloud checkout',
      configuration: { runtime: 'cloud', harness: 'claude_code', repositoryKeys: [repositoryKey] },
      repositories: [{ key: repositoryKey, clone: 'start', primary: true, baseBranch: 'release' }] })
    const binding = { botId: await seedBoundBot(pool, workspaceId, userId, { environmentId: environment.id }), environmentId: environment.id }
    const checkout = await enqueue({ binding })
    assert.equal(checkout.agentDefinition?.projectExecution?.repositoryKey, repositoryKey)
    assert.equal(checkout.baseBranch, 'release')
    assert.equal(checkout.agentDefinition?.modelDispatch?.mode, 'picked')
    // A second request cannot enter triage while the target thread has an active worker.
    await assert.rejects(enqueue({ sourceRun, threadId: checkout.threadId!, binding }), { message: 'factoryStale' })

    await t.test('quota fallback protects the connecting worker on the same private machine', async t => {
      const { quotaRunKeys, resumeQuotaPausedRunOnApiKey } = await import('../lib/run-quota')
      const { connection, binding } = await subscribe({ id: userId, workspaceId, agents: { claude_code: first.agentId } })
      const quota = { vendor: 'claude_code', source: 'official', status: 'ok', plan: null,
        observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: 0.2, resetsAt: null }] }
      await pool.query('UPDATE byos_connections SET "modelCatalog"=$2,quota=$3 WHERE id=$1',
        [connection, JSON.stringify({ revision: '1', models: ['key-model-a'] }), JSON.stringify(quota)])
      await pool.query('UPDATE byos_bindings SET "modelId"=$2 WHERE id=$1', [binding, 'key-model-a'])
      await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
        VALUES ($1,$2,$3,$4,$5,1,'claude_cpa','key-model-a')`, [randomUUID(), userId, workspaceId, randomUUID(), connection])
      await seedWorkerAssignments(pool, scope, { ...assignment, source: { kind: 'subscription', connectionId: connection } })
      for (const outcome of ['stop', 'missing', 'resume']) await t.test(outcome, async () => {
        const subscribed = await enqueue()
        assert.equal(subscribed.agentDefinition?.subscription?.bindingId, binding)
        await machines.start(actor, subscribed.id)
        const original = await machine(subscribed.id)
        await pool.query(`UPDATE agent_runs SET status='paused',"pauseReason"='quota_exhausted',
          "stopReason"='quota_exhausted',"startedAt"=now(),"sessionId"=$2 WHERE id=$1`, [subscribed.id, randomUUID()])
        assert.equal(await canReuseStandaloneMachine(pool, actor, subscribed.id, 'quota'), false)
        await pool.query(`UPDATE agent_runs SET report='{"safePoint":{"session":"exited"}}' WHERE id=$1`, [subscribed.id])
        assert.equal(await canReuseStandaloneMachine(pool, actor, subscribed.id, 'quota'), true)
        const paused = await read(subscribed.id)
        assert.ok((await quotaRunKeys(pool, paused)).some(offer => offer.keyId === key.id))
        await machines.park(actor, paused.id)
        await pool.query('UPDATE devices SET "sessionClosedAt"=clock_timestamp() WHERE id=$1', [original.deviceId])
        const connecting = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        machines.beforeNextConnect(async () => {
          connecting.resolve()
          await release.promise
        })
        const registrations: { deviceId: string; token: string }[] = []
        if (outcome === 'resume') machines.beforeNextRegistrationAck(async worker => { registrations.push(worker) })
        const launching = resumeQuotaPausedRunOnApiKey(actor.userId, paused.id, key.id)
        try {
          await Promise.race([connecting.promise, launching.then(() => assert.fail('Expected original VM connection'))])
          const [child] = await drizzle(pool).select().from(agentRuns).where(eq(agentRuns.retryOf, paused.id))
          assert.equal((await machine(child.id)).state, 'paused')
          if (outcome === 'stop') await (await import('../lib/agent-runs')).requestRunStop(userId, child.id, 'exact')
          await reclaimLostRuns(userId)
          assert.equal((await read(child.id)).status, 'queued')
          assert.equal(registrations.length, 0)
          if (outcome === 'stop') {
            release.resolve()
            await launching
            await reconcileThreadMachine(pool, actor, child.id, { provider: { info: async () => ({ state: 'paused', endAt: null }) } })
            assert.equal((await read(child.id)).status, 'stopped')
            assert.equal(await canReuseStandaloneMachine(pool, actor, child.id, 'followup'), true)
            return
          }
          const expired = await pool.query(`UPDATE thread_machines SET "workerLeaseUntil"=now()-interval '1 second'
            WHERE "runId"=$1 AND "workerLeaseId" IS NOT NULL AND "workerLeaseUntil">now()`, [child.id])
          assert.equal(expired.rowCount, 1)
          if (outcome === 'missing') {
            const provider = { info: async () => ({ state: 'missing' as const, endAt: null }) }
            const next = await reconcileThreadMachine(pool, actor, child.id, { provider })
            assert.ok(next)
            assert.equal((await read(child.id)).status, 'queued')
            await reconcileThreadMachine(pool, actor, child.id, { provider, now: () => next + 1 })
            assert.equal((await read(child.id)).status, 'failed')
            assert.equal((await machine(child.id)).state, 'ended')
            return
          }
          await reconcileThreadMachine(pool, actor, child.id, {
            provider: { info: async () => ({ state: 'paused', endAt: null }) },
          })
          assert.equal(registrations.length, 1)
        } finally {
          release.resolve()
          await launching
        }
        const [retry] = await drizzle(pool).select().from(agentRuns).where(eq(agentRuns.retryOf, paused.id))
        assert.ok(retry)
        assert.equal(retry.threadId, paused.threadId)
        assert.equal(retry.attempt, paused.attempt)
        assert.equal(retry.agentDefinition?.subscription, undefined)
        assert.equal(retry.agentDefinition?.apiKey?.keyId, key.id)
        assert.deepEqual(await machine(retry.id), original)
        await take(retry, registrations[0])
      })
    })
    assert.equal((await pool.query('SELECT id FROM issues WHERE "userId"=$1', [userId])).rowCount, 0)
  })

  await t.test('cloud computer: queued with no subscription, the claim returns a gateway token', async t => {
    const p = await person('key-cloud')
    const secret = `sk-ant-${randomBytes(16).toString('hex')}`
    const key = await addKey(p.id, 'anthropic', secret, ['key-model-a'])
    const { cloudDevice, agentId, repoId } = await botComputer(p)

    const { runId } = await queueCloudRun(pool, { userId: p.id, workspaceId: p.workspaceId }, { botId: p.botId, issueId: p.issueId, agentId, deviceRepoId: repoId, title: 'Task', body: '', model: 'key-model-a' })
    const frozen = await definition(runId)
    assert.deepEqual(frozen.apiKey, { keyId: key.id, model: 'key-model-a' })
    assert.equal(frozen.subscription, undefined, 'no subscription is needed for a cloud run')
    assert.equal(await recorded(runId), null)

    // The run's own thread machine, with a desktop, takes it; the Bot's computer never does.
    const machines = await fakeThreadMachines(pool, desktopMachine)
    const thread = await machines.start({ userId: p.id, workspaceId: p.workspaceId }, runId).finally(() => machines.restore())
    assert.notEqual(thread.deviceId, cloudDevice)
    assert.equal((await claim(cloudDevice, runId, thread.token)).status, 401, 'the thread bearer cannot address the same owner’s other computer')
    const { saveWorkspaceRepositoryPolicy } = await import('../lib/project-resources/store')
    t.after(async () => {
      await workspacePool.query('DELETE FROM workspace_repository_policies WHERE "workspaceId"=$1', [p.workspaceId])
      await workspacePool.query('DELETE FROM workspace_resource_events WHERE "workspaceId"=$1', [p.workspaceId])
    })
    const restricted = await saveWorkspaceRepositoryPolicy(p.id, { workspaceId: p.workspaceId, revision: 0, mode: 'restricted', repositoryKeys: [] })
    const denied = await claim(thread.deviceId, runId, thread.token)
    assert.equal(denied.status, 409)
    assert.deepEqual(await denied.json(), { error: 'projectRepositoryDenied', code: 'projectRepositoryDenied' })
    const { rows: [queued] } = await pool.query(`SELECT status,"leaseExpiresAt",
      EXISTS (SELECT 1 FROM model_gateway_tokens WHERE "runId"=$1) AS gateway,
      EXISTS (SELECT 1 FROM run_tokens WHERE "runId"=$1) AS mcp FROM agent_runs WHERE id=$1`, [runId])
    assert.deepEqual(queued, { status: 'queued', leaseExpiresAt: null, gateway: false, mcp: false })
    assert.equal(await recorded(runId), null)
    await saveWorkspaceRepositoryPolicy(p.id, { workspaceId: p.workspaceId, revision: restricted.revision, mode: 'inherit', repositoryKeys: [] })
    const response = await claim(thread.deviceId, runId, thread.token)
    const text = await response.text()
    assert.equal(response.status, 200, text)
    const assignment = JSON.parse(text)
    const grant = await assertGatewayCredential(assignment, 'anthropic', secret)
    assert.deepEqual(grant?.source, { kind: 'api_key', keyId: key.id })
    assert.equal(grant?.ownerId, p.id)
    assert.equal(grant?.workspaceId, p.workspaceId)
    assert.equal(assignment.subscriptionBinding, undefined)
    assert.equal(assignment.computer.botId, p.botId)
    assert.ok(frozen.repositoryAdmission.targetBranch)
    assert.equal(assignment.pushBranch, frozen.repositoryAdmission.targetBranch)
    assert.equal(assignment.policy.permissions.git_push, 'allow')
    assert.deepEqual((await pool.query('SELECT branch,"userId","issueId","remoteUrl" FROM run_publications WHERE "runId"=$1', [runId])).rows,
      [{ branch: assignment.pushBranch, userId: p.id, issueId: p.issueId, remoteUrl: p.remote }])
    assert.equal(await recorded(runId), key.id)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM byos_native_runs WHERE "runId"=$1', [runId])).rows[0].n, 0)
  })

  for (const runtime of ['local', 'cloud']) await t.test(`${runtime} computer authority respects the frozen read-only ceiling`, async t => {
    const p = await person('computer-policy')
    const actor = { userId: p.id, workspaceId: p.workspaceId }
    const key = await addKey(p.id, 'anthropic', `sk-ant-${randomUUID()}`, ['key-model-a'])
    const { readCliRunPolicy } = await import('../lib/agent-tool-approval/policy-store')
    const cloud = runtime === 'cloud' ? await botComputer(p) : null
    if (!cloud) await pool.query(`UPDATE devices SET "computerUse"='{"installed":true,"version":null}' WHERE id=$1`, [p.deviceId])
    await pool.query(`INSERT INTO workspace_computer_policies ("workspaceId",permission,version) VALUES ($1,'allow',7)`, [p.workspaceId])
    t.after(async () => { await pool.query('DELETE FROM workspace_computer_policies WHERE "workspaceId"=$1', [p.workspaceId]) })
    for (const readOnly of [false, true]) {
      const input = { issueId: readOnly ? await task(p.id, p.workspaceId) : p.issueId, model: 'key-model-a', apiKeyId: key.id,
        policyCeiling: readOnly ? readOnlyRunPolicy(defaultRunPolicy()) : undefined }
      const { runId } = cloud
        ? await queueCloudRun(pool, actor, { ...input, botId: p.botId, agentId: cloud.agentId, deviceRepoId: cloud.repoId, title: 'Task', body: '', allowGitHubWrite: false })
        : await queueRun(p.id, { ...input, agentId: p.agents.claude_code, repo: p.remote }, p.botId)
      const machines = cloud && await fakeThreadMachines(pool, desktopMachine)
      const device = machines ? await machines.start(actor, runId).finally(() => machines.restore()) : p
      const response = await claim(device.deviceId, runId, device.token)
      assert.equal(response.status, 200, await response.clone().text())
      const body = await response.json()
      assert.equal(body.policyRevision, (await readCliRunPolicy(pool, runId, p.id)).revision)
      assert.equal(Boolean(body.policy.readOnly), readOnly)
      assert.equal(body.policy.permissions.computer_use, readOnly ? 'deny' : 'allow')
      assert.equal(body.policy.permissions.install_dependency, readOnly ? 'deny' : 'allow')
      assert.equal(body.policy.permissions.network, 'allow')
      assert.equal(body.policy.permissions.git_push, cloud || readOnly ? 'deny' : 'allow')
      const grant = { botId: p.botId, ownerId: p.id, policyVersion: 7 }
      assert.deepEqual(body.localComputer, cloud ? undefined : { ...grant, workspaceId: p.workspaceId, permission: 'allow' })
      assert.deepEqual(body.computer, cloud && !readOnly ? { ...grant, display: ':1' } : undefined)
      if (cloud) {
        assert.equal(body.pushBranch, undefined)
        assert.equal((await pool.query('SELECT 1 FROM run_publications WHERE "runId"=$1', [runId])).rowCount, 0)
      }
    }
  })

  await t.test('read-only cloud file checks get a credential without an unusable interactive desktop grant', async () => {
    for (const denyComputer of [false, true]) {
      const p = await person('readonly-cloud-files'), secret = `sk-ant-${randomBytes(16).toString('hex')}`
      await addKey(p.id, 'anthropic', secret, ['key-model-a'])
      const { cloudDevice, agentId } = await botComputer(p)
      const computerRepo = randomUUID(), actor = { userId:p.id, workspaceId:p.workspaceId }
      await pool.query('INSERT INTO device_repos (id,"deviceId","userId","repoPath") VALUES ($1,$2,$3,$4)', [computerRepo, cloudDevice, p.id, '/home/user/.mikka/bot-workspaces/fixture'])
      await pool.query('UPDATE bot_cloud_runtimes SET "repoId"=$2 WHERE "botId"=$1', [p.botId,computerRepo])
      const { runId } = await queueCloudRun(pool, actor, { botId:p.botId, issueId:p.issueId, agentId, deviceRepoId:computerRepo, title:'Inspect files', body:'Read the delivery only', model:'key-model-a', readOnly:true })
      const machines = await fakeThreadMachines(pool, desktopMachine)
      const thread = await machines.start(actor,runId).finally(() => machines.restore())
      if (denyComputer) await pool.query(`INSERT INTO workspace_computer_policies ("workspaceId",permission,version) VALUES ($1,'deny',3)`, [p.workspaceId])
      const response = await claim(thread.deviceId,runId,thread.token), text = await response.text()
      assert.equal(response.status,200,text)
      const assignment = JSON.parse(text)
      await assertGatewayCredential(assignment, 'anthropic', secret)
      assert.equal(assignment.policy.readOnly,true)
      assert.equal(assignment.policy.permissions.computer_use,'deny')
      assert.equal(assignment.computer,undefined,'the hosted runner rejects a computer envelope whose read-only policy cannot obtain a broker grant')
      assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1',[runId])).rows[0].status,'preparing')
    }
  })

  await t.test('task machine without a desktop: the claim succeeds and hands out no desktop', async () => {
    // A worker on E2B's claude or codex template reports its harness with no computer broker.
    const p = await person('key-task-machine')
    const secret = `sk-ant-${randomBytes(16).toString('hex')}`
    await addKey(p.id, 'anthropic', secret, ['key-model-a'])
    const { cloudDevice, agentId, repoId } = await botComputer(p)
    const actor = { userId: p.id, workspaceId: p.workspaceId }
    const queue = async (deviceRepoId: string) => queueCloudRun(pool, actor,
      { botId: p.botId, issueId: await task(p.id,p.workspaceId), agentId, deviceRepoId, title: 'Task', body: '', model: 'key-model-a' })
    const status = async (id: string) => (await pool.query('SELECT status FROM agent_runs WHERE id=$1', [id])).rows[0].status
    const machines = await fakeThreadMachines(pool, taskMachine)
    try {
      // A computer task (no remote) needs a desktop: refused at claim, the run stays queued.
      const computerRepo = randomUUID()
      await pool.query('INSERT INTO device_repos (id,"deviceId","userId","repoPath") VALUES ($1,$2,$3,$4)', [computerRepo, cloudDevice, p.id, '/home/user/.mikka/bot-workspaces/fixture'])
      await pool.query('UPDATE bot_cloud_runtimes SET "repoId"=$2 WHERE "botId"=$1', [p.botId,computerRepo])
      const computerRun = (await queue(computerRepo)).runId
      const computerThread = await machines.start(actor, computerRun)
      const refused = await claim(computerThread.deviceId, computerRun, computerThread.token)
      assert.equal(refused.status, 409, await refused.text())
      assert.equal(await status(computerRun), 'queued')
      await pool.query("UPDATE agent_runs SET status='cancelled' WHERE id=$1", [computerRun])
      await machines.park(actor, computerRun)

      // A person holding the Bot's desktop does not hold a run on a machine without one.
      await pool.query(`UPDATE bot_desktops SET control='user',"controlledBy"=$2,"controlUntil"=now()+interval '5 minutes' WHERE "botId"=$1`, [p.botId, p.id])
      const { runId } = await queue(repoId)
      const thread = await machines.start(actor, runId)
      const response = await claim(thread.deviceId, runId, thread.token)
      const text = await response.text()
      assert.equal(response.status, 200, text)
      const assignment = JSON.parse(text)
      await assertGatewayCredential(assignment, 'anthropic', secret)
      assert.equal(assignment.computer, undefined, 'a machine with no desktop gets no desktop')
      assert.equal(await status(runId), 'preparing')

      // Nor a computer task on its own thread machine's desktop: it is claimed with that desktop.
      const desktopRun = (await queueCloudRun(pool, actor, { botId: p.botId, issueId: await task(p.id, p.workspaceId), agentId, deviceRepoId: computerRepo, title: 'Task', body: '', model: 'key-model-a' })).runId
      const desktops = await fakeThreadMachines(pool, desktopMachine)
      const desktopThread = await desktops.start(actor, desktopRun).finally(() => desktops.restore())
      const desktopResponse = await claim(desktopThread.deviceId, desktopRun, desktopThread.token)
      const desktopText = await desktopResponse.text()
      assert.equal(desktopResponse.status, 200, desktopText)
      assert.equal(JSON.parse(desktopText).computer.botId, p.botId, 'the thread machine\'s own desktop')
      assert.equal(await status(desktopRun), 'preparing')
    } finally { machines.restore() }
  })

  await t.test('a workspace that denies computer use: a repository task on a task machine is claimed with no computer; a computer task is refused', async () => {
    const p = await person('key-deny')
    const secret = `sk-ant-${randomBytes(16).toString('hex')}`
    await addKey(p.id, 'anthropic', secret, ['key-model-a'])
    const { cloudDevice, agentId, repoId } = await botComputer(p)
    const actor = { userId: p.id, workspaceId: p.workspaceId }
    const queue = async (deviceRepoId: string, harnesses: Record<string, unknown>[]) => {
      const { runId } = await queueCloudRun(pool, actor, { botId: p.botId, issueId: await task(p.id, p.workspaceId), agentId, deviceRepoId, title: 'Task', body: '', model: 'key-model-a' })
      const machines = await fakeThreadMachines(pool, harnesses)
      try { return { runId, ...(await machines.start(actor, runId)) } } finally { machines.restore() }
    }
    const computerRepo = randomUUID()
    await pool.query('INSERT INTO device_repos (id,"deviceId","userId","repoPath") VALUES ($1,$2,$3,$4)', [computerRepo, cloudDevice, p.id, '/home/user/.mikka/bot-workspaces/fixture'])
      await pool.query('UPDATE bot_cloud_runtimes SET "repoId"=$2 WHERE "botId"=$1', [p.botId,computerRepo])
    const repository = await queue(repoId, taskMachine)
    const computerTask = await queue(computerRepo, desktopMachine)
    // An admin denies computer use once both threads are queued on their own machines.
    await pool.query(`INSERT INTO workspace_computer_policies ("workspaceId",permission,version) VALUES ($1,'deny',3)`, [p.workspaceId])
    try {
      const response = await claim(repository.deviceId, repository.runId, repository.token)
      const text = await response.text()
      assert.equal(response.status, 200, text)
      const assignment = JSON.parse(text)
      await assertGatewayCredential(assignment, 'anthropic', secret)
      assert.equal(assignment.computer, undefined, 'a repository task gets no computer')
      // Full access (ADR 2026-11-27-1615) leaves the policy's computer_use at its default; a computer is
      // usable only through a computer grant, and the workspace's Block setting withholds every grant.
      assert.equal(assignment.localComputer, undefined, 'a deny workspace grants no computer use')

      const refused = await claim(computerTask.deviceId, computerTask.runId, computerTask.token)
      assert.equal(refused.status, 409, await refused.text())
      assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1', [computerTask.runId])).rows[0].status, 'queued', 'a computer task stays queued under deny')
    } finally { await pool.query('DELETE FROM workspace_computer_policies WHERE "workspaceId"=$1', [p.workspaceId]) }
  })

  await t.test('a released daemon below the minimum: the claim is refused with daemonUpgradeRequired and the run ends, so the Bot says to update Mikka', async () => {
    const p = await person('old-daemon')
    const key = await addKey(p.id, 'anthropic', randomUUID(), ['fixture-model'])
    const { MIN_DAEMON_VERSION } = await import('@mikka/protocol/device')
    await pool.query('UPDATE devices SET "daemonVersion"=$2 WHERE id=$1', [p.deviceId, '0.0.298'])
    const { runId } = await queueRun(p.id, { issueId: p.issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'fixture-model', apiKeyId: key.id }, p.botId)
    const refused = await claim(p.deviceId, runId, p.token)
    assert.equal(refused.status, 409)
    const body = await refused.json()
    assert.equal(body.code, 'daemonUpgradeRequired')
    assert.equal(body.minVersion, MIN_DAEMON_VERSION)
    assert.equal(body.daemonVersions?.min, MIN_DAEMON_VERSION, 'names the releases so the refused daemon updates to the version this server names')
    const run = (await pool.query('SELECT status, "stopReason", error FROM agent_runs WHERE id=$1', [runId])).rows[0]
    assert.deepEqual(run, { status: 'failed', stopReason: 'error', error: 'Mikka on this device needs an update.' })
    const events = (await pool.query('SELECT kind, payload FROM coordinator_events WHERE "runId"=$1', [runId])).rows
    assert.equal(events.length, 1)
    assert.equal(events[0].kind, 'run_finished')
    assert.equal(events[0].payload.daemonUpgradeRequired, true)
    await pool.query('DELETE FROM coordinator_events WHERE "runId"=$1', [runId])

    await pool.query('UPDATE devices SET "daemonVersion"=$2,"protocolVersion"=$3 WHERE id=$1', [p.deviceId, MIN_DAEMON_VERSION, DAEMON_PROTOCOL_VERSION - 1])
    const outdated = await queueRun(p.id, { issueId: await task(p.id, p.workspaceId), agentId: p.agents.claude_code, repo: p.remote, model: 'fixture-model' }, p.botId)
    const upgrade = await claim(p.deviceId, outdated.runId, p.token)
    assert.equal(upgrade.status, 409)
    assert.partialDeepStrictEqual(await upgrade.json(), { code: 'daemonUpgradeRequired', protocolVersion: DAEMON_PROTOCOL_VERSION })
    assert.deepEqual((await pool.query('SELECT status,"stopReason","leaseExpiresAt" FROM agent_runs WHERE id=$1', [outdated.runId])).rows,
      [{ status: 'failed', stopReason: 'error', leaseExpiresAt: null }])
    await pool.query('UPDATE devices SET "protocolVersion"=$2 WHERE id=$1', [p.deviceId, DAEMON_PROTOCOL_VERSION])
    const { runId: next } = await queueRun(p.id, { issueId: await task(p.id, p.workspaceId), agentId: p.agents.claude_code, repo: p.remote, model: 'fixture-model' }, p.botId)
    const accepted = await claim(p.deviceId, next, p.token)
    assert.equal(accepted.status, 200, await accepted.text())

    // The report answer names the releases; a failed automatic update is kept until the daemon clears it.
    const reportRoute = await import('../app/v1/devices/[deviceId]/report/route')
    const beat = (body: Record<string, unknown>) => reportRoute.POST(new Request(`http://127.0.0.1/v1/devices/${p.deviceId}/report`, {
      method: 'POST', headers: { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456', authorization: `Bearer ${p.token}` }, body: JSON.stringify({ harnesses: [], ...body }),
    }), { params: Promise.resolve({ deviceId: p.deviceId }) })
    const stored = async () => (await pool.query('SELECT "updateFailure" FROM devices WHERE id=$1', [p.deviceId])).rows[0].updateFailure
    const failure = { version: '0.0.331', code: 'install_failed', at: '2026-11-02T21:00:00.000Z' }
    const answer = await beat({ updateFailure: failure })
    assert.equal(answer.status, 200)
    assert.equal((await answer.json()).daemonVersions.min, MIN_DAEMON_VERSION)
    assert.deepEqual(await stored(), failure)
    assert.equal((await beat({})).status, 200)
    assert.deepEqual(await stored(), failure, 'a daemon that reports nothing leaves it')
    assert.equal((await beat({ updateFailure: { ...failure, code: 'npm ERR! 404' } })).status, 400, 'codes only')
    assert.equal((await beat({ updateFailure: null })).status, 200)
    assert.equal(await stored(), null)
  })
})
