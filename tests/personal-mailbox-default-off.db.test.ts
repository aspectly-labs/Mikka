import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { seedCoordinator } from './support/coordinator-bot'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { REPO_ORIGIN_HEADER, RUN_INPUT_CONTEXT_HEADER } from '@mikka/protocol/device'
import { normalizeRepository } from '@mikka/protocol/repository'
import { SKILL_ARTIFACT_HEADER } from '@mikka/protocol/skill'
import { revokeSyntheticMailboxCredentials } from '../scripts/personal-mailbox-ci-cleanup.mjs'
import { assertPersonalMailboxCITarget } from '../scripts/personal-mailbox-ci-target.mjs'
import { loadEnvironment, assertDatabaseIdentity } from '../scripts/test-accounts/environment.mjs'
import { overrideDeploymentSwitch } from '../lib/deployment-switches'
import { personalMailboxEnabled } from '../lib/personal-mailbox-config'

// Mandatory CI-only real PG/handler regression. No schema preparation, model,
// authentication mock, mailbox migration, retained resources or fixture delete.
assertPersonalMailboxCITarget()
// The mailbox kill switch is on for this whole file (PostHog's mikka-personal-mailbox-off in a deployment).
overrideDeploymentSwitch('personalMailbox', false)
test('default-off claim, MCP and Coordinator work on the tracked schema with the mailbox flag off', { timeout: 60_000 }, async t => {
  const environment = await loadEnvironment()
  const { seedWorkRun } = await import('./support/workspace-admin-db')
  const { pool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { POST: claim } = await import('../app/v1/devices/[deviceId]/runs/[runId]/claim/route')
  const { POST: mailbox } = await import('../app/v1/mailbox/route')
  const { POST: mcp } = await import('../app/api/mcp/route')
  const { coordinatorTools } = await import('../workflows/coordinator/tools')
  const { mailboxCatalogue, personalMailbox } = await import('../workflows/coordinator/steps')
  const { freezeWorkerDefinition } = await import('../lib/agent-kit/worker')
  const { freezeExecutionIdentity } = await import('../lib/execution-identity')
  const { builtinAgentProfileSelection } = await import('../lib/factory/agent-profile-definition')
  const { factoryBinding } = await import('../lib/factory/contract')
  const { persistFactoryHandoff } = await import('../lib/factory/handoff')
  const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
  const { freezeFactoryInput } = await import('../lib/factory/worker-input')
  const owner = `mailbox-off-ci-${process.env.GITHUB_RUN_ID}-${randomUUID()}`
  const deviceId = randomUUID(), agentId = randomUUID(), repoId = randomUUID(), issueId = randomUUID(), runId = randomUUID(), deviceTokenId = randomUUID()
  const repository = normalizeRepository(`https://github.com/mikka-fixtures/repo-${runId}.git`)
  const deviceToken = `mkd_${randomBytes(32).toString('base64url')}`
  const model = 'gpt-5.4'
  const localCliOffer = { localCli: true, modelSlots: [{ slot: 'default', model, name: model }] }
  let runToken: string | undefined
  let deviceTokenCreated = false
  const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex')
  const request = (path: string, token?: string, body: unknown = {}, capabilityHeaders: Record<string, string> = {}) => new Request(`http://127.0.0.1:3100/mikka${path}`, { method: 'POST', headers: { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456', 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}), ...capabilityHeaders }, body: JSON.stringify(body) })
  const claimRequest = () => request(`/v1/devices/${deviceId}/runs/${runId}/claim`, deviceToken, {}, { [REPO_ORIGIN_HEADER]: '1', [SKILL_ARTIFACT_HEADER]: '1', [RUN_INPUT_CONTEXT_HEADER]: '1' })
  try {
    await assertDatabaseIdentity(pool, environment)
    assert.equal((await pool.query('show server_version_num')).rows[0].server_version_num.slice(0, 2), '17')
    // The tracked schema has the mailbox tables (20261101020100); with the
    // flag off nothing below may write to them.
    await t.test('the tracked mailbox schema is present and the flag is off', async () => {
      assert.equal((await pool.query("select to_regclass('public.session_mailboxes') as mailbox")).rows[0].mailbox, 'session_mailboxes')
      const cols = await pool.query("select table_name,column_name from information_schema.columns where table_schema='public' and table_name in ('agent_runs','run_messages') and column_name in ('mailboxId','senderMailboxId','dedupeKey')")
      assert.equal(cols.rowCount, 4)
      assert.equal(personalMailboxEnabled(), false)
    })
    // Nonce-owned synthetic fixture rows. The only generated credential
    // is a CI-only device token hash; claim issues its normal short-lived run token.
    await pool.query('insert into "user" (id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,false,now(),now())', [owner, `${owner}@example.invalid`])
    await pool.query('insert into devices(id,"ownerId",name,kind,enabled,"protocolVersion",harnesses,"sessionOpenedAt") values($1,$2,$3,\'local\',true,$4,$5::jsonb,now())', [deviceId, owner, 'Mailbox default-off CI', DAEMON_PROTOCOL_VERSION, JSON.stringify([{ harness: 'codex', installed: true, ...localCliOffer }])])
    await pool.query('insert into agents(id,"userId",harness,name,"deviceId") values($1,$2,\'codex\',$3,$4)', [agentId, owner, 'Mailbox default-off CI', deviceId])
    await pool.query('insert into device_repos(id,"deviceId","userId","repoPath","remoteUrl") values($1,$2,$3,$4,$5)', [repoId, deviceId, owner, repository.key, repository.remoteUrl])
    const coordinatorFixture = await seedCoordinator(owner)
    const workspaceId = coordinatorFixture.workspaceId
    await pool.query('insert into issues(id,"userId",title,content,status,priority,scope,"workspaceId") values($1,$2,$3,\'{"type":"doc","content":[]}\',\'todo\',\'normal\',\'personal\',$4)', [issueId, owner, 'Mailbox default-off CI', workspaceId])
    const entry = { id: agentId, harness: 'codex' as const, model, source: { kind: 'local_cli' as const } }
    const definition = freezeWorkerDefinition({
      harness: 'codex', model, instructions: 'No model runs in this test', prompt: 'Fixture', parent: null, executionId: null,
      pinnedDeviceId: deviceId, modelDispatch: { mode: 'picked', location: 'local', entry },
      agentProfile: builtinAgentProfileSelection({ ownerId: owner, workspaceId }, entry),
    })
    definition.executionIdentity = await freezeExecutionIdentity(pool, { userId: owner, botId: null, deviceId, agentDefinition: definition }, pool, workspaceId)
    const sourceEventId = randomUUID()
    await pool.query(`insert into coordinator_events(id,"userId","issueId",kind,"dedupeKey",payload) values($1::uuid,$2,$3,'user_message',$1::text,'{"text":"Fixture"}')`, [sourceEventId, owner, issueId])
    const factoryStore = factoryRuntimeForBot(null).store
    const { task } = await factoryStore.route(owner, { issueId, sourceEventId, eventId: randomUUID(), needsSpec: false, rationale: 'Mailbox default-off CI fixture' })
    await seedWorkRun(pool, { id: runId, userId: owner, workspaceId, issueId, agentId, deviceId,
      deviceRepoId: repoId, status: 'queued', agentDefinition: definition })
    const bound = (await factoryStore.apply(owner, factoryBinding(task), randomUUID(), { action: 'bind_run', runId })).task
    const handoff = await persistFactoryHandoff(pool, bound)
    await freezeFactoryInput(pool, bound, { id: runId, workspaceId, agentDefinition: definition }, handoff)
    await pool.query('insert into device_tokens(id,"userId",name,"tokenHash","lastUsedAt","expiresAt") values($1,$2,$3,$4,now(),now()+interval \'5 minutes\')', [deviceTokenId, owner, 'Mailbox default-off CI', tokenHash(deviceToken)])
    deviceTokenCreated = true
    await t.test('a current daemon without repository-origin transport cannot claim or receive a run token', async () => {
      const response=await claim(request(`/v1/devices/${deviceId}/runs/${runId}/claim`,deviceToken),{params:Promise.resolve({deviceId,runId})})
      assert.equal(response.status,409)
      assert.deepEqual(await response.json(),{error:'Device update required for repository verification.'})
      assert.equal((await pool.query('select status from agent_runs where id=$1',[runId])).rows[0].status,'queued')
      assert.equal((await pool.query('select count(*)::int as count from run_tokens where "runId"=$1',[runId])).rows[0].count,0)
    })
    await t.test('a repository-capable legacy CLI without run approval transport cannot claim or receive a run token', async () => {
      const response=await claim(claimRequest(),{params:Promise.resolve({deviceId,runId})})
      assert.equal(response.status,409)
      assert.deepEqual(await response.json(),{error:'Run approval capability unavailable.'})
      assert.equal((await pool.query('select status from agent_runs where id=$1',[runId])).rows[0].status,'queued')
      assert.equal((await pool.query('select count(*)::int as count from run_tokens where "runId"=$1',[runId])).rows[0].count,0)
    })
    // This is a newly created synthetic current-protocol device fixture, not
    // evidence that the CI host has a usable sandbox. Runtime capability is
    // verified separately by the real launcher acceptance gate.
    await pool.query('update devices set harnesses=$2::jsonb where id=$1 and "ownerId"=$3',[deviceId,JSON.stringify([{harness:'codex',installed:true,version:'0.163.0',toolApproval:true,...localCliOffer}]),owner])
    await t.test('actual device-authenticated claim keeps ordinary MCP and omits mailbox capability', async () => {
      const response = await claim(claimRequest(), { params: Promise.resolve({ deviceId, runId }) })
      assert.equal(response.status, 200, response.status === 200 ? undefined : await response.text())
      const assignment = await response.json()
      assert.equal(assignment.runId, runId)
      assert.equal(assignment.remoteUrl, repository.remoteUrl)
      // Every task has its number from creation, so it delivers on its own branch; pushing never asks.
      assert.equal(assignment.policy.permissions.git_push, 'allow')
      assert.match(assignment.pushBranch, /^mikka\/[a-z0-9]+-[1-9][0-9]*$/)
      assert.ok(assignment.mcp && typeof assignment.mcp.token === 'string')
      assert.equal(Object.hasOwn(assignment.mcp, 'mailbox'), false)
      runToken = assignment.mcp.token
      assert.equal((await pool.query('select status from agent_runs where id=$1 and "userId"=$2', [runId, owner])).rows[0].status, 'preparing')
    })
    await t.test('actual run-authenticated MCP advertises legacy worker tools without new schema', async () => {
      assert.ok(runToken)
      const response = await mcp(request('/api/mcp', runToken, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))
      assert.equal(response.status, 200)
      const text = await response.text()
      const packet = response.headers.get('content-type')?.includes('text/event-stream') ? JSON.parse(text.split('\n').find(line => line.startsWith('data: '))!.slice(6)) : JSON.parse(text)
      const names = packet.result.tools.map((tool: { name: string }) => tool.name)
      assert.ok(names.includes('report') && names.includes('ask') && names.includes('blocked'))
      assert.equal(names.some((name: string) => name.startsWith('mailbox_')), false)
    })
    await t.test('default-off mailbox endpoint refuses before authentication/store SQL', async () => {
      assert.equal((await mailbox(request('/v1/mailbox', runToken, { action: 'inbox' }))).status, 503)
    })
    await t.test('real Coordinator catalogue and callback do not load mailbox schema when off', async () => {
      const coordinator = coordinatorFixture.botId
      const registry = coordinatorTools(owner, coordinator)
      assert.ok('dispatch_run' in registry && 'send_to_run' in registry)
      assert.equal(Object.keys(registry).some(name => name.startsWith('mailbox_')), false)
      assert.deepEqual(await mailboxCatalogue(owner, coordinator, randomUUID()), [])
      assert.deepEqual(await personalMailbox(owner, coordinator, { action: 'inbox' }), { error: 'personal_mailbox_unavailable' })
    })
    await t.test('actual revoked-run bearer fails authentication without querying new schema', async () => {
      assert.ok(runToken)
      const revoked = await pool.query('update run_tokens set "revokedAt"=now() where "runId"=$1 and "userId"=$2 and "tokenHash"=$3 and "revokedAt" is null', [runId, owner, tokenHash(runToken!)])
      assert.equal(revoked.rowCount, 1)
      assert.equal((await mcp(request('/api/mcp', runToken, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }))).status, 401)
    })
    await t.test('nothing wrote to the mailbox tables while the flag was off', async () => {
      assert.equal((await pool.query('select count(*)::int as count from session_mailboxes where "userId"=$1', [owner])).rows[0].count, 0)
      assert.equal((await pool.query('select "mailboxId" from agent_runs where id=$1', [runId])).rows[0].mailboxId, null)
    })
  } finally {
    // Retain all records; expire only this nonce's synthetic capabilities.
    try {
      const rows = await revokeSyntheticMailboxCredentials(pool, { runId, owner, deviceTokenId })
      if (runToken) assert.equal(rows[0], 1, 'the claimed run token is revoked')
      if (deviceTokenCreated) assert.equal(rows[1], 1, 'the inserted synthetic device token is revoked')
      t.diagnostic(`Synthetic credential cleanup affected run=${rows[0]} device=${rows[1]} rows`)
    } finally {
      await (await import('../lib/builtin-gateway/runtime')).builtinGateway()?.stop()
      await Promise.all([pool.end(), workspacePool.end()])
    }
  }
})
