import test from 'node:test'
import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { freezeWorkerDefinition, retryWorkerDefinition } from './agent-kit/worker'
import { freezeExecutionIdentity, revalidateExecutionIdentity, rebindExecutionDevice, ExecutionIdentityError } from './execution-identity'
import { McpValidationError } from './plugins/contracts'

const resourcePolicySql = "select w.kind,l.\"organizationId\",p.\"mcpSharing\",p.\"allowedModelProviders\" from mikka_workspaces w left join mikka_organization_workspaces l on l.\"workspaceId\"=w.id left join mikka_organization_resource_policies p on p.\"organizationId\"=l.\"organizationId\" where w.id=$1"
const id = (last: number) => `10000000-0000-4000-8000-${String(last).padStart(12, '0')}`
function fixture() {
  const members = new Set(['requester', 'bot-owner', 'resource-owner'])
  const state = { botOwner: 'bot-owner', workspace: id(1), deviceOwner: 'requester', keyOwner: 'requester', keyWorkspace: null as string | null, memberKeys: true, share: false, enabled: true, kind: 'local', revision: '1', subscription: true, e2b: true }
  const mcp = { queryError: undefined as Error | undefined }
  const definition = freezeWorkerDefinition({ harness: 'codex', instructions: '', prompt: 'A task', parent: null, executionId: null, model: 'example-model', apiKey: { keyId: id(2), model: 'example-model' } })
  const run = { userId: 'requester', botId: id(3), deviceId: id(4), agentDefinition: definition }
  const query = { async query(sql: string, args: unknown[]) {
    let rows: unknown[] = []
    if (sql.includes('FROM mikka_workspace_members')) rows = [...members].map(userId => ({ userId }))
    else if (sql.includes('FROM bots')) rows = [{ ownerId: state.botOwner, workspaceId: state.workspace }]
    else if (sql.includes('FROM devices')) rows = [{ ownerId: state.deviceOwner, kind: state.kind, enabled: state.enabled }]
    else if (sql.includes('FROM mikka_workspaces w') && sql.includes('JOIN mikka_workspace_members')) rows = [{ id: state.workspace, kind: 'team', name: 'Requester' }]
    else if (sql.includes('FROM personal_mcp_servers') && mcp.queryError) throw mcp.queryError
    // A key is a person's or a workspace's (decision 2026-11-27-1740).
    else if (sql.includes('FROM model_api_keys')) rows = [{ ownerId: state.keyWorkspace ? null : state.keyOwner, workspaceId: state.keyWorkspace }]
    else if (sql.includes('FROM workspace_personal_policies')) rows = [{ subscriptions: state.memberKeys }]
    else if (sql.includes('FROM byos_bindings')) rows = state.subscription ? [{ ownerId: state.keyOwner, workspaceId: state.workspace, revision: state.revision, shared: state.share, modelId: 'example-model', route: 'codex_cli' }] : []
    else if (sql.includes('FROM user_e2b_keys')) rows = state.e2b ? [{ found: 1 }] : []
    else if (sql.replace(/\s+/g, ' ').trim() === resourcePolicySql) {
      assert.deepEqual(args, [state.workspace])
      // The fixture's real policy reader sees this exact non-Org Team row.
      rows = [{ kind: 'team', organizationId: null, mcpSharing: null, allowedModelProviders: null }]
    }
    else throw new Error(`Unexpected query: ${sql.slice(0, 80)} ${args}`)
    return { rows, rowCount: rows.length }
  } } as unknown as Pick<Pool, 'query'>
  const freeze = async () => definition.executionIdentity = await freezeExecutionIdentity(query, run, query)
  return { state, members, definition, run, query, freeze, mcp }
}

test('borrowing a Bot uses the requester, their own device/account, and their private output', async () => {
  const f = fixture(), identity = await f.freeze()
  assert.equal(identity.requester, 'requester')
  assert.equal(identity.botOwner, 'bot-owner')
  assert.equal(identity.executionPrincipal, 'requester')
  assert.equal(identity.outputOwner, 'requester')
  assert.equal(identity.personalResourcePolicy, 'requester_only')
  assert.equal(identity.billingAccount.model.ownerId, 'requester')
  assert.equal(identity.billingAccount.runtime.ownerId, 'requester')
  assert.equal(identity.billingAccount.model.amount, 'provider_unknown')
  assert.equal(JSON.stringify(identity).includes('ciphertext'), false)
})

test('a Bot owner cannot lend their personal device implicitly', async () => {
  const f = fixture(); f.state.deviceOwner = 'bot-owner'
  await assert.rejects(f.freeze, ExecutionIdentityError)
})

test('an MCP database failure is not converted into an identity denial', async () => {
  const f = fixture()
  f.definition.customMcp = { requester: f.run.userId, workspaceId: f.state.workspace, servers: [
    { id: id(6), name: 'Docs', ownerId: f.run.userId, revision: 1, grantId: null },
  ] }
  const failure = new Error('synthetic MCP database fault')
  f.mcp.queryError = failure
  await assert.rejects(f.freeze, error => error instanceof McpValidationError && error.stage === 'identity_validation' && error.cause === failure)
})

test('another member\'s personal key is never usable; the workspace\'s own key bills the workspace', async () => {
  const f = fixture(); f.state.keyOwner = 'resource-owner'
  await assert.rejects(f.freeze, ExecutionIdentityError)
  f.state.keyWorkspace = f.state.workspace
  const identity = await f.freeze()
  assert.equal(identity.billingAccount.model.ownerId, f.state.workspace)
  assert.deepEqual(identity.resourceBindings[1], { kind: 'api_key', id: id(2), ownerId: f.state.workspace, access: 'workspace', workspaceId: f.state.workspace })
  assert.equal(identity.billingAccount.runtime.ownerId, 'requester')
  f.state.keyWorkspace = id(9)
  await assert.rejects(() => revalidateExecutionIdentity(f.query, f.run, f.query), ExecutionIdentityError, 'a key no longer this workspace\'s')
})

for (const who of ['requester', 'bot-owner']) test(`revoking ${who}'s membership ends a previously valid workspace-key grant`, async () => {
  const f = fixture(); f.state.keyWorkspace = f.state.workspace
  await f.freeze(); f.members.delete(who)
  await assert.rejects(() => revalidateExecutionIdentity(f.query, f.run, f.query), ExecutionIdentityError)
})

test('the team admin switch decides whether the requester\'s own key serves runs in the workspace', async () => {
  const f = fixture(); f.state.memberKeys = false
  await assert.rejects(f.freeze, ExecutionIdentityError, 'off: the own key is refused')
  f.state.memberKeys = true
  await f.freeze()
  f.state.memberKeys = false
  await assert.rejects(() => revalidateExecutionIdentity(f.query, f.run, f.query), ExecutionIdentityError, 'turning it off ends a frozen own-key run')
  f.state.keyWorkspace = f.state.workspace
  assert.equal((await f.freeze()).billingAccount.model.ownerId, f.state.workspace, 'off: the workspace key still serves')
})

test('the member who added a workspace key leaving keeps it for everyone else', async () => {
  const f = fixture(); f.state.keyWorkspace = f.state.workspace
  await f.freeze(); f.members.delete('resource-owner')
  assert.ok(await revalidateExecutionIdentity(f.query, f.run, f.query))
})

test('Bot takeover and workspace migration cannot silently reassign an accepted run', async () => {
  const f = fixture(); await f.freeze(); f.state.botOwner = 'resource-owner'
  await assert.rejects(() => revalidateExecutionIdentity(f.query, f.run, f.query), ExecutionIdentityError)
  f.state.botOwner = 'bot-owner'; f.state.workspace = id(9)
  await assert.rejects(() => revalidateExecutionIdentity(f.query, f.run, f.query), ExecutionIdentityError)
})

test('subscription disconnect and revision changes revoke frozen subscription authority', async () => {
  const f = fixture(); delete f.definition.apiKey
  f.definition.subscription = { bindingId: id(8), modelId: 'example-model', route: 'codex_cli' }
  await f.freeze(); f.state.revision = '2'
  await assert.rejects(() => revalidateExecutionIdentity(f.query, f.run, f.query), ExecutionIdentityError)
  f.state.revision = '1'; f.state.subscription = false
  await assert.rejects(() => revalidateExecutionIdentity(f.query, f.run, f.query), ExecutionIdentityError)
})

test('the team switch off withholds the requester\'s own subscription in the workspace', async () => {
  const f = fixture(); delete f.definition.apiKey
  f.definition.subscription = { bindingId: id(8), modelId: 'example-model', route: 'codex_cli' }
  f.state.memberKeys = false
  await assert.rejects(f.freeze, ExecutionIdentityError)
  f.state.memberKeys = true
  await f.freeze()
  f.state.memberKeys = false
  await assert.rejects(() => revalidateExecutionIdentity(f.query, f.run, f.query), ExecutionIdentityError, 'turning it off ends a frozen subscription run')
})

test('retries retain immutable attribution and refuse an injected payment account', async () => {
  const f = fixture(); await f.freeze()
  const retry = retryWorkerDefinition(f.definition, 'Retry task')!
  retry.executionIdentity!.billingAccount.model.ownerId = 'bot-owner'
  assert.equal(f.definition.executionIdentity!.billingAccount.model.ownerId, 'requester')
  await assert.rejects(() => revalidateExecutionIdentity(f.query, { ...f.run, agentDefinition: retry }, f.query), ExecutionIdentityError)
})

test('a local execution stays on its admitted device', async () => {
  const f = fixture()
  await f.freeze()
  await assert.rejects(() => rebindExecutionDevice(f.query, f.run, id(5), f.query), ExecutionIdentityError)
  f.state.kind = 'cloud'
  await assert.rejects(() => rebindExecutionDevice(f.query, f.run, id(5), f.query), ExecutionIdentityError)
})

test('cloud registration can bind a dedicated sandbox only for the same runtime and owner', async t => {
  const saved = { edition: process.env.MIKKA_EDITION, key: process.env.E2B_API_KEY }
  process.env.MIKKA_EDITION = 'community'
  delete process.env.E2B_API_KEY
  t.after(() => {
    if (saved.edition === undefined) delete process.env.MIKKA_EDITION
    else process.env.MIKKA_EDITION = saved.edition
    if (saved.key === undefined) delete process.env.E2B_API_KEY
    else process.env.E2B_API_KEY = saved.key
  })
  const f = fixture()
  f.state.kind = 'cloud'
  await f.freeze()
  const handoff = await rebindExecutionDevice(f.query, f.run, id(5), f.query)
  assert.equal(handoff!.executionIdentity!.resourceBindings[0].id, id(5))
  assert.equal(handoff!.executionIdentity!.requester, f.definition.executionIdentity!.requester)
  assert.equal(f.definition.executionIdentity!.resourceBindings[0].id, id(4))
  f.state.kind = 'local'
  await assert.rejects(() => rebindExecutionDevice(f.query, f.run, id(5), f.query), ExecutionIdentityError)
  f.state.kind = 'cloud'
  f.state.deviceOwner = 'bot-owner'
  await assert.rejects(() => rebindExecutionDevice(f.query, f.run, id(5), f.query), ExecutionIdentityError)
})

test('a self-hosted E2B run keeps the requester\'s account and deletion denies execution', async t => {
  const saved = { edition: process.env.MIKKA_EDITION, key: process.env.E2B_API_KEY }
  process.env.MIKKA_EDITION = 'community'
  delete process.env.E2B_API_KEY
  t.after(() => {
    if (saved.edition === undefined) delete process.env.MIKKA_EDITION
    else process.env.MIKKA_EDITION = saved.edition
    if (saved.key === undefined) delete process.env.E2B_API_KEY
    else process.env.E2B_API_KEY = saved.key
  })
  const f = fixture(); f.state.kind = 'cloud'; const identity = await f.freeze()
  assert.deepEqual(identity.billingAccount.runtime, { kind: 'e2b', ownerId: 'requester', resourceId: 'requester', amount: 'provider_unknown' })
  f.state.e2b = false
  await assert.rejects(() => revalidateExecutionIdentity(f.query, f.run, f.query), ExecutionIdentityError)
  process.env.MIKKA_EDITION = 'cloud'
  f.state.e2b = true
  await assert.rejects(() => f.freeze(), ExecutionIdentityError, 'a personal key cannot authorize hosted E2B')
  f.state.e2b = false
  process.env.E2B_API_KEY = 'synthetic-managed-e2b-key'
  assert.equal((await f.freeze()).billingAccount.runtime.kind, 'e2b')
})

test('historical runs remain unattributed instead of fabricating current owners as past payers', async () => {
  const f = fixture()
  assert.equal(await revalidateExecutionIdentity(f.query, f.run, f.query), null)
  assert.equal(f.definition.executionIdentity, undefined)
})

test('the final provider boundary rejects stopped, completed and expired executions', async () => {
  const { activeExecutionIdentity } = await import('./execution-identity')
  const f = fixture(); await f.freeze()
  const current = { ...f.run, status: 'running', stopRequestedAt: null as Date | null, leaseExpiresAt: new Date(Date.now() + 60_000) }
  const query = { async query(sql: string, args: unknown[]) {
    if (sql.includes('FROM agent_runs')) return { rows: [current] }
    return f.query.query(sql, args)
  } } as unknown as Pick<Pool, 'query'>
  assert.ok(await activeExecutionIdentity(query, id(10), 'requester', f.query))
  current.stopRequestedAt = new Date()
  await assert.rejects(() => activeExecutionIdentity(query, id(10), 'requester', f.query), ExecutionIdentityError)
  current.stopRequestedAt = null; current.status = 'succeeded'
  await assert.rejects(() => activeExecutionIdentity(query, id(10), 'requester', f.query), ExecutionIdentityError)
  current.status = 'running'; current.leaseExpiresAt = new Date(0)
  await assert.rejects(() => activeExecutionIdentity(query, id(10), 'requester', f.query), ExecutionIdentityError)
})

test('usage attributes the frozen payer and leaves external amounts unknown', async () => {
  const { executionAccountUsage } = await import('./usage/execution-accounts')
  const f = fixture(); f.state.keyWorkspace = f.state.workspace
  const identity = await f.freeze()
  const rows = executionAccountUsage([{ identity, seconds: 42 }, { identity, seconds: 18 }, { identity: null, seconds: 300 }])
  assert.equal(rows.length, 2)
  assert.equal(rows.find(row => row.kind === 'api_key')?.ownerId, f.state.workspace)
  assert.equal(rows.find(row => row.kind === 'local_device')?.ownerId, 'requester')
  assert.equal(rows[0].runs, 2); assert.equal(rows[0].seconds, 60)
  assert.equal(rows.find(row => row.kind === 'api_key')?.amount, 'provider_unknown')
  assert.ok(rows.every(row => row.costMicroUsd === null && row.chargedByMikka === false))
  assert.equal(rows.find(row => row.kind === 'api_key')?.lane, 'model')
  assert.deepEqual(executionAccountUsage([{ identity: null, seconds: 10 }]), [])
})
