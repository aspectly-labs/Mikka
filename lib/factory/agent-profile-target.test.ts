import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import type { Pool } from 'pg'
import type { OrderEntry } from '../model-order-plan'
import type { TaskRunSettings } from '../task-run-settings-schema'
import { agentProfileDigest, agentProfileInstructions, builtinAgentProfileSelection, parseAgentProfile, type AgentProfileSelection } from './agent-profile-definition'

// This is a query-boundary test, not a PostgreSQL emulator. Real SQL predicates,
// row locks and membership commit fences are covered by agent-profile.db.test.ts.
const memberships: string[] = []
const inactive = new Set<string>()
let providerCalls = 0, gatewayReads = 0
let cloud = true, configured = true
mock.module(new URL('../edition.ts', import.meta.url).href, { namedExports: {
  ...await import('../edition'), isCloudEdition: () => cloud,
} })
mock.module(new URL('../model-gateway/config.ts', import.meta.url).href, { namedExports: {
  ...await import('../model-gateway/config'), gatewayLiteLlm: () => configured ? { url: 'https://gateway.invalid', masterKey: 'test' } : null,
} })
const { SELF_HOSTED_DEFAULT_CATALOG_ID } = await import('../model-gateway/config')
mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
  if (String(url) !== 'https://gateway.invalid/v1/mikka/catalog') {
    providerCalls++
    throw new Error('unexpected provider HTTP')
  }
  gatewayReads++
  return Response.json({ data: ['openai/future', 'openai/gpt-6-luna', 'openai/unpriced', SELF_HOSTED_DEFAULT_CATALOG_ID].map(id => ({
    id, owned_by: id.split('/')[0], type: 'language', tags: ['tool-use'],
    pricing: id === 'openai/unpriced' ? null : { input: '0.000001', output: '0.000002' },
    reasoning_options: [{ values: ['high'] }], speed_modes: ['fast'],
  })) })
})
mock.module(new URL('../subscription-runtime.ts', import.meta.url).href, { namedExports: {
  authorizeSubscriptionWorkspace: async (ownerId: string) => {
    memberships.push(ownerId)
    if (inactive.has(ownerId)) throw new Error('workspaceAccessDenied')
  },
  authorizeSubscriptionUse: () => assert.fail('target validation must not prepare a provider'),
  subscriptionRuntime: () => { providerCalls++; throw new Error('unexpected provider access') },
} })
mock.module(new URL('../rule-dispatch.ts', import.meta.url).href, { namedExports: { cloudReady: async () => true } })
mock.module(new URL('../cloud-template-models.ts', import.meta.url).href, { namedExports: { cloudModelSupport: () => 'ready' } })
const scope = { ownerId: 'requester', workspaceId: randomUUID() }
const resourcePolicySql = "select w.kind,l.\"organizationId\",p.\"modelCredentialSharing\",p.\"mcpSharing\",p.\"allowedModelProviders\" from mikka_workspaces w left join mikka_organization_workspaces l on l.\"workspaceId\"=w.id left join mikka_organization_resource_policies p on p.\"organizationId\"=l.\"organizationId\" where w.id=$1"
const unexpectedWorkspace = () => { throw new Error('Unexpected Workspace operation in fixed-target fixture') }
mock.module(new URL('../workspace-db.ts', import.meta.url).href, { namedExports: {
  workspaceDb: { select: unexpectedWorkspace, transaction: unexpectedWorkspace },
  workspacePool: { query: async (sql: string, params: unknown[]) => {
    assert.equal(sql.replace(/\s+/g, ' ').trim(), resourcePolicySql)
    assert.deepEqual(params, [scope.workspaceId])
    // Only this known non-Org Team is modeled. Production resource policy
    // remains in the call graph; other statements and tenants fail loudly.
    return { rows: [{ kind: 'team', organizationId: null, modelCredentialSharing: null, mcpSharing: null, allowedModelProviders: null }], rowCount: 1 }
  } },
} })
const { assertFrozenModelTarget, assertProfileTarget, assertProfileSelection } = await import('./agent-profile')
const { resolveModelDispatch } = await import('../model-dispatch')

type Connection = { id: string; ownerId: string; provider: 'claude' | 'codex'; models: string[]; state: string; paused: boolean; removed: boolean; epoch: string; bindingEpoch: string; quota: unknown; revision?: string; effortSupport?: Record<string, string[]> }
type Key = { modelSettings?: import('../enabled-models-policy').ModelSettings; id: string; ownerId: string | null; workspaceId: string | null; provider: 'custom' | 'deepseek' | 'openai'; name: null; baseUrl: string; protocol: 'openai' | 'anthropic'; last4: string; models: string[]; modelsError: string | null; responsesApi: boolean }
type Call = { kind: string; params: unknown[]; rows: number }
const quota = (used = .1, age = 0) => ({ vendor: 'codex', source: 'official', status: 'ok', plan: null, observedAt: new Date(Date.now() - age).toISOString(), windows: [{ kind: 'five_hour', used, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] })
function fixture(settings: { defaultEffort?: string; defaultServiceTier?: string } = {}) {
  const connection = (ownerId: string): Connection => ({ id: randomUUID(), ownerId, provider: 'codex', models: ['fixed-model', 'other-model'], state: 'connected', paused: false, removed: false, epoch: '1', bindingEpoch: '1', quota: quota() })
  // A key is a person's or a workspace's, never shared (decision 2026-11-27-1740).
  const key = (ownerId: string | null, workspaceId: string | null = null): Key => ({ id: randomUUID(), ownerId, workspaceId, provider: 'deepseek', name: null, baseUrl: 'https://example.invalid', protocol: 'openai', last4: 'fake', models: ['fixed-model', 'other-model'], modelsError: null, responsesApi: true })
  const connections = [connection(scope.ownerId), connection(scope.ownerId), connection('payor'), connection('unrelated-payor')]
  const keys = [key(scope.ownerId), key(scope.ownerId), key(null, scope.workspaceId), key('unrelated-payor')]
  const shares = new Set(['payor', 'unrelated-payor'])
  const calls: Call[] = []
  const hosted = { enabled: true }
  let allowed = true, health: unknown[] = [], afterLock: (() => void) | undefined, profile: AgentProfileSelection | undefined
  let profileState: { archivedAt?: Date; enabled?: boolean; version?: number; ownerId?: string; workspaceId?: string } = {}
  const mayUse = (owner: string) => owner === scope.ownerId || (allowed && shares.has(owner))
  const mayUseKey = (row: Key) => row.ownerId === scope.ownerId || row.workspaceId === scope.workspaceId
  const query = async (sql: string, params: unknown[] = []) => {
    let kind: string, rows: unknown[]
    if (sql.includes('FROM model_order_settings')) {
      kind = 'settings'; rows = [{ location: 'cloud', customized: false, preferredHarness: 'codex', autoModelRouting: false, ...settings }]
    } else if (sql.includes("'hostedModelEnabled'")) {
      assert.deepEqual(params, [scope.ownerId])
      kind = 'hosted'; rows = [hosted]
    } else if (sql.includes('FROM factory_agent_profiles')) {
      kind = 'profile_lock'
      rows = profile && params[0] === profile.profileId && params[1] === (profileState.ownerId ?? scope.ownerId) && params[2] === (profileState.workspaceId ?? scope.workspaceId)
        ? [{ id: profile.profileId, ownerId: scope.ownerId, workspaceId: scope.workspaceId, version: profileState.version ?? profile.version, definition: { ...profile.definition, enabled: profileState.enabled ?? true }, skills: profile.skills, digest: profile.digest, archivedAt: profileState.archivedAt ?? null }] : []
    } else if (sql.includes('WITH choices AS')) {
      kind = 'catalogue'
      rows = connections.filter(row => row.ownerId === params[0] && row.state === 'connected' && !row.paused && !row.removed && row.epoch === row.bindingEpoch)
        .flatMap(row => row.models.map(model => ({ ownerId: row.ownerId, modelId: model, connectionId: row.id, provider: row.provider, _preferred: true, _at: new Date().toISOString(), _id: randomUUID() })))
        .filter(row => params.length === 6 || (row.connectionId === params[6] && row.modelId === params[7]))
    } else if (sql.startsWith('SELECT c."ownerId"') && sql.includes('FROM byos_connections c')) {
      kind = 'selected_owner'
      rows = connections.filter(row => row.id === params[0] && mayUse(row.ownerId)).map(row => ({ ownerId: row.ownerId }))
    } else if (sql.includes('"modelCatalog"->\'models\' AS models')) {
      kind = 'catalogue_rank'
      rows = connections.filter(row => (params[0] as string[]).includes(row.id)).map(row => ({ id: row.id, models: row.models }))
    } else if (sql.includes('AS "effortSupport"')) {
      kind = 'capabilities'
      rows = connections.filter(row => (params[0] as string[]).includes(row.id))
    } else if (sql.startsWith('SELECT subscriptions FROM workspace_personal_policies')) {
      kind = 'share_policy'; rows = [{ subscriptions: allowed }]
    } else if (sql.startsWith('SELECT CASE WHEN sh."allowOthers" THEN NOT EXISTS')) {
      kind = 'fresh_share'; rows = [{ allowOthers: allowed && shares.has(String(params[0])) }]
    } else if (sql.startsWith('SELECT id FROM byos_connections') || sql.startsWith('SELECT id FROM model_api_keys')) {
      kind = 'source_lock'; rows = [{ id: params[0] }]; afterLock?.()
    } else if (sql.includes('FROM byos_connections c JOIN unnest')) {
      kind = 'connection_state'; rows = connections.filter(row => (params[0] as string[]).includes(row.id) && (params[1] as string[]).includes(row.ownerId))
    } else if (sql.includes('WITH requested AS')) {
      kind = 'provider_health'; rows = health
    } else if (sql.includes('FROM model_api_keys k') && sql.includes('JOIN unnest')) {
      kind = 'key_state'; rows = keys.filter(row => (params[0] as string[]).includes(row.id) && (params[1] as string[]).includes(row.ownerId ?? row.workspaceId!) && mayUseKey(row))
    } else if (sql.includes('WHERE ("ownerId"=$1 OR "workspaceId"=$2::uuid)')) {
      kind = 'usable_keys'; rows = keys.filter(row => (row.ownerId === params[0] || (row.workspaceId !== null && row.workspaceId === params[1])) && (params.length === 2 || row.id === params[2]))
    } else if (sql.includes('FROM bot_model_choices c')) {
      kind = 'daybreak_choice'; rows = []
    } else if (sql.includes('FROM devices d WHERE d."ownerId"=$1')) {
      kind = 'device'; rows = [{ id: 'local', enabled: true, sessionOpenedAt: new Date(), createdAt: new Date(), harnesses: [{ harness: 'codex', installed: true }] }]
    } else if (sql.startsWith('SELECT id FROM agents WHERE "userId"=$1')) {
      assert.deepEqual(params, [scope.ownerId, 'local', 'codex', null])
      kind = 'agent'; rows = [{ id: 'agent' }]
    } else assert.fail(`Unrecognized query: ${sql}`)
    calls.push({ kind, params: structuredClone(params), rows: rows.length })
    return { rows, rowCount: rows.length }
  }
  const source = (kind: 'subscription' | 'api_key', shared = false): OrderEntry => ({ id: randomUUID(), harness: 'codex', model: 'fixed-model', source: kind === 'subscription' ? { kind, connectionId: connections[shared ? 2 : 0].id } : { kind, keyId: keys[shared ? 2 : 0].id } })
  const selection = (entry: OrderEntry): AgentProfileSelection => {
    const definition = parseAgentProfile({ name: 'Fixed target fixture', harness: entry.harness, model: { mode: 'fixed', harness: entry.harness, model: entry.model, source: entry.source } })
    profile = { profileId: randomUUID(), version: 1, digest: agentProfileDigest(definition, []), name: definition.name, source: 'explicit', reason: 'explicit', scope, definition, skills: [], instructions: agentProfileInstructions(definition, []), targetEntry: entry }
    return profile
  }
  return { query: { query } as unknown as Pick<Pool, 'query'>, calls, connections, keys, shares, hosted, source, selection,
    policy(value: boolean) { allowed = value }, health(value: unknown[]) { health = value }, afterLock(value: () => void) { afterLock = value }, profileState(value: typeof profileState) { profileState = value } }
}
const result = async (fn: () => Promise<void>) => {
  try { await fn(); return { ok: true } } catch (error) {
    if (!(error instanceof Error) || !('code' in error)) throw error
    return { code: error.code, detail: 'detail' in error ? error.detail : undefined }
  }
}
const reset = () => { memberships.length = 0; inactive.clear(); providerCalls = 0 }

// A subscription serves its owner only (decision 2026-11-17): no shared subscription variant.
test('fixed subscription dispatch avoids unrelated sources while retaining fresh credential refusal', async () => {
  reset()
  const f = fixture({ defaultEffort: 'high' }), entry = f.source('subscription')
  assert.ok(entry.source.kind === 'subscription')
  const connectionId = entry.source.connectionId
  const resolve = () => resolveModelDispatch(f.query as Pool, { ...scope, botId: null }, undefined, 'cloud', undefined,
    { exactEntry: entry, bindSubscription: false, skipCatalogueRefresh: true, probeQuota: false })
  const selected = await resolve()
  assert.equal(selected.kind, 'cloud')
  assert.deepEqual(selected.entry, entry)
  assert.equal(f.calls.some(call => ['pooled_owners', 'catalogue_rank', 'usable_keys'].includes(call.kind)), false)
  assert.equal(f.calls.filter(call => call.kind === 'catalogue').length, 1)
  assert.ok(f.calls.filter(call => call.kind === 'catalogue').every(call => call.params[6] === connectionId && call.params[7] === entry.model))
  f.connections[0].paused = true
  assert.equal((await resolve()).kind, 'none', 'the next call cannot reuse the prior positive source snapshot')
  assert.deepEqual(f.calls.filter(call => call.kind === 'capabilities').map(call => call.params), [[[connectionId]]])
  assert.equal(providerCalls, 0)
})

test('dispatch uses only the selected account’s current, exact effort list for requests and preferences', async () => {
  const before = gatewayReads, f = fixture({ defaultEffort: 'high' }), entry = f.source('subscription')
  const seat = f.connections[0]
  seat.revision = seat.epoch
  seat.effortSupport = { [entry.model]: ['high', 'medium', 'ultra'] }
  const effort = async (requestedModel?: TaskRunSettings['model']) => {
    const target = await resolveModelDispatch(f.query as Pool, { ...scope, botId: null }, undefined, 'cloud', undefined,
      { exactEntry: entry, requestedModel, skipCatalogueRefresh: true, probeQuota: false })
    assert.equal(target.kind, 'cloud')
    return target.effort
  }
  assert.equal(await effort(), 'high')
  assert.equal(await effort({ id: entry.model, effort: 'medium' }), 'medium')
  assert.equal(await effort({ id: entry.model, effort: 'low' }), undefined)
  assert.equal(await effort({ id: 'other-model', effort: 'medium' }), 'high')
  seat.revision = '0'
  assert.equal(await effort(), undefined)
  seat.revision = seat.epoch
  seat.models.push('gpt-6-luna')
  entry.model = 'gpt-6-luna'
  assert.equal(await effort(), undefined)
  seat.effortSupport[entry.model] = []
  assert.equal(await effort({ id: entry.model, effort: 'low' }), undefined)
  assert.equal(gatewayReads, before)
})

test('key speeds override the exact Gateway route and a model name cannot grant Pro', async () => {
  const settings = { defaultEffort: 'high', defaultServiceTier: 'fast' }
  const f = fixture(settings)
  const model = 'openai/future', key = f.keys[0]
  const resolve = async (id = model, reads = 1) => {
    const before = gatewayReads
    const target = await resolveModelDispatch(f.query as Pool, { ...scope, botId: null }, { harness: 'codex', model: id }, 'cloud', undefined,
      { skipCatalogueRefresh: true, probeQuota: false })
    assert.equal(target.kind, 'cloud')
    assert.equal(gatewayReads - before, reads)
    assert.equal('pro' in target, false)
    return [target.entry.source.kind, target.effort, target.serviceTier]
  }
  key.provider = 'custom'
  key.models = [model]
  assert.deepEqual(await resolve(), ['api_key', 'high', 'fast'])
  key.modelSettings = { autoEnable: true, models: {}, speedModes: { [model]: [] } }
  assert.deepEqual(await resolve(), ['api_key', 'high', undefined])
  key.provider = 'deepseek'
  key.modelSettings.speedModes = { [model]: ['fast'] }
  assert.deepEqual(await resolve(), ['api_key', undefined, 'fast'])
  key.models = []
  assert.deepEqual(await resolve(), ['credits', 'high', 'fast'])
  assert.deepEqual(await resolve('openai/gpt-6-luna'), ['credits', 'high', 'fast'])
  key.models = [model]
  settings.defaultEffort = 'medium'
  assert.deepEqual(await resolve(model, 0), ['api_key', undefined, 'fast'])
})

test('a qualified model can use its enabled preset’s native ID on the requested harness with credits off', async () => {
  const f = fixture(), [key, direct] = f.keys
  const model = 'deepseek/deepseek-chat', native = 'deepseek-chat'
  f.hosted.enabled = false
  key.models = [native]
  const resolve = (id = model, exactEntry?: OrderEntry) => resolveModelDispatch(f.query as Pool, { ...scope, botId: null },
    { harness: 'codex', model: id }, 'cloud', undefined, { exactEntry, skipCatalogueRefresh: true, probeQuota: false })
  const target = await resolve()
  assert.equal(target.kind, 'cloud')
  assert.equal(target.matchedCatalogId, model)
  assert.deepEqual([target.model, target.entry.model, target.entry.source], [native, native, { kind: 'api_key', keyId: key.id }])
  assert.equal(f.calls.some(call => call.kind === 'hosted'), false)
  assert.equal((await resolve('openai/deepseek-chat')).kind, 'none')
  assert.equal((await resolve(model, { ...f.source('api_key'), model })).kind, 'none', 'a fixed source requires the exact ID')
  direct.provider = 'custom'
  direct.models = [model]
  const picked = await resolve()
  assert.equal(picked.kind, 'cloud')
  assert.equal(picked.matchedCatalogId, undefined)
  assert.deepEqual([picked.model, picked.entry.source], [model, { kind: 'api_key', keyId: direct.id }])
  direct.models = [native]
  key.modelsError = 'invalid'
  const rejected = await resolve()
  assert.equal(rejected.kind, 'none')
  assert.equal(rejected.reason, 'pickedUnavailable')
  key.modelsError = null
  key.responsesApi = false
  assert.equal((await resolve()).kind, 'none')
  key.responsesApi = true
  key.modelSettings = { autoEnable: true, models: { [native]: { enabled: false, fresh: false, manual: true } } }
  assert.equal((await resolve()).kind, 'none', 'a custom key with the same bare ID cannot replace a disabled preset')
})

test('an unscoped run cannot use a workspace key or a disabled personal model', async () => {
  const { runCredentialSource } = await import('../run-credential-source')
  const f = fixture(), [personal, , workspace, foreign] = f.keys
  const model = 'deepseek/future'
  personal.models = workspace.models = foreign.models = ['future']
  personal.modelSettings = { autoEnable: true, models: { future: { enabled: false, fresh: false, manual: true } } }
  const resolve = (workspaceId: string | null) => runCredentialSource(f.query, { ownerId: scope.ownerId, botId: null, harness: 'codex',
    model, botWorkspaceId: null, choiceWorkspaceId: workspaceId, subscription: null })
  assert.deepEqual((await resolve(scope.workspaceId)).apiKey, { keyId: workspace.id, model: 'future' })
  assert.equal((await resolve(null)).apiKey, undefined)
})

for (const [effort, defaultEffort, expected] of [['high', 'medium', 'high'], ['low', 'high', undefined]] as const) test(`a qualified preset rechecks its key and ${effort} effort on device recovery`, async () => {
  const f = fixture({ defaultEffort }), key = f.keys[0]
  key.provider = 'openai'
  key.models = ['future']
  const model = 'openai/future'
  const target = await resolveModelDispatch(f.query as Pool, { ...scope, botId: null }, { harness: 'codex', model }, 'cloud', undefined,
    { requestedModel: { id: model, effort }, skipCatalogueRefresh: true, probeQuota: false })
  assert.equal(target.kind, 'cloud')
  assert.deepEqual([target.model, target.entry.source, target.effort], ['future', { kind: 'api_key', keyId: key.id }, expected])
  const retry = () => resolveModelDispatch(f.query as Pool, { ...scope, botId: null }, target.entry, undefined, undefined, {
    withoutCloud: true, harness: target.harness, exactEntry: target.entry, skipCatalogueRefresh: true,
    requestedModel: { id: target.model, effort },
  })
  const local = await retry()
  assert.equal(local.kind, 'device')
  assert.deepEqual([local.entry, local.effort], [target.entry, expected])
  f.keys[1].models = key.models
  key.models = []
  assert.equal((await retry()).kind, 'none', 'another key cannot replace the withdrawn selection')
})

test('credits require an enabled, priced Cloud offer or the configured self-hosted alias', async t => {
  const f = fixture()
  const resolve = (model: string) => resolveModelDispatch(f.query as Pool, { ...scope, botId: null },
    { harness: 'codex', model }, 'cloud', undefined, { skipCatalogueRefresh: true, probeQuota: false })
  for (const model of ['openai/gpt-5.3-codex', 'openai/unpriced']) {
    const refused = await resolve(model)
    assert.equal(refused.kind, 'none', model)
    assert.equal(refused.reason, 'notOffered')
  }
  const before = gatewayReads
  f.hosted.enabled = false
  assert.equal((await resolve('openai/future')).kind, 'none')
  f.keys[0].models = ['openai/unpriced']
  f.connections[0].models = ['openai/gpt-5.3-codex']
  for (const [model, source] of [['openai/unpriced', 'api_key'], ['openai/gpt-5.3-codex', 'subscription']] as const) {
    const target = await resolve(model)
    assert.equal(target.kind, 'cloud')
    assert.equal(target.entry.source.kind, source)
  }
  f.hosted.enabled = true
  cloud = false
  t.after(() => { cloud = true; configured = true })
  assert.equal(gatewayReads, before)
  assert.equal((await resolve('openai/future')).kind, 'none')
  const alias = await resolve(SELF_HOSTED_DEFAULT_CATALOG_ID)
  assert.equal(alias.kind, 'cloud')
  assert.equal(alias.entry.source.kind, 'credits')
  configured = false
  assert.equal((await resolve(SELF_HOSTED_DEFAULT_CATALOG_ID)).kind, 'none')
  assert.equal(gatewayReads, before + 2)
})

test('a harness-only dispatch keeps its preference model even with a conflicting exact source', async () => {
  reset()
  const f = fixture(), entry = { ...f.source('subscription'), model: 'other-model' }
  const resolved = await resolveModelDispatch(f.query as Pool, { ...scope, botId: null }, { harness: 'codex' }, 'cloud', undefined,
    { exactEntry: entry, bindSubscription: false, skipCatalogueRefresh: true, probeQuota: false })
  assert.equal(resolved.kind, 'none')
  if (resolved.kind === 'none') assert.equal(resolved.reason, 'notOffered')
  assert.ok(f.calls.some(call => call.kind === 'catalogue'), 'a harness-only request reads the full own catalogue')
  assert.equal(providerCalls, 0)
})

for (const [shared, kind] of [[false, 'subscription'], [false, 'api_key'], [true, 'api_key']] as const) test(`fixed ${shared ? 'workspace' : 'own'} ${kind} reads only its selected source, with the original final fences`, async t => {
  reset()
  const f = fixture(), entry = f.source(kind, shared), selected = f.selection(entry)
  const baseline = await result(() => assertFrozenModelTarget(f.query, scope, entry))
  const originalCalls = f.calls.splice(0), originalMemberships = memberships.splice(0)
  assert.deepEqual(baseline, { ok: true })
  assert.deepEqual(await result(() => assertProfileTarget(f.query, scope, selected)), baseline)
  const finalFences = (calls: Call[]) => calls.filter(call => ['source_lock', 'fresh_share', 'connection_state', 'key_state', 'provider_health'].includes(call.kind))
  assert.deepEqual(finalFences(f.calls), finalFences(originalCalls), 'same source lock, fresh shared authorization, state and health reads')
  assert.equal(providerCalls, 0)
  assert.ok(f.calls.length < originalCalls.length, 'a frozen fixed target avoids the full catalogue round trips')
  if (kind === 'subscription') {
    assert.equal(f.calls.some(call => call.kind.endsWith('_keys') || call.kind === 'catalogue_rank'), false)
    assert.deepEqual(f.calls.filter(call => call.kind === 'catalogue').map(call => [call.params[0], call.rows]), [[shared ? 'payor' : scope.ownerId, 1]])
    assert.deepEqual(memberships, shared ? ['payor'] : [])
  } else {
    assert.equal(f.calls.some(call => call.kind === 'catalogue' || call.kind === 'pooled_owners'), false)
    assert.equal(f.calls.filter(call => call.kind.endsWith('_keys')).reduce((sum, call) => sum + call.rows, 0), 1)
    assert.deepEqual(memberships, [])
  }
  t.diagnostic(JSON.stringify({ kind, shared, originalQueries: originalCalls.length, selectedQueries: f.calls.length, originalMembershipChecks: originalMemberships.length, selectedMembershipChecks: memberships.length, providerCalls }))
})

for (const scenario of ['paused', 'removed', 'reconnect', 'epoch_changed', 'model_gone', 'quota', 'stale_quota', 'share_revoked', 'team_denied', 'payor_left', 'health'] as const) test(`fixed subscription keeps the full implementation refusal: ${scenario}`, async () => {
  reset()
  const f = fixture(), shared = ['share_revoked', 'team_denied', 'payor_left'].includes(scenario), entry = f.source('subscription', shared), selected = f.selection(entry), connection = f.connections[shared ? 2 : 0]
  if (scenario === 'paused') connection.paused = true
  if (scenario === 'removed') connection.removed = true
  if (scenario === 'reconnect') connection.state = 'reconnect_required'
  if (scenario === 'epoch_changed') connection.epoch = '2'
  if (scenario === 'model_gone') connection.models = ['other-model']
  if (scenario === 'quota') connection.quota = quota(1)
  if (scenario === 'stale_quota') connection.quota = quota(.1, 300_000)
  if (scenario === 'share_revoked') f.shares.delete('payor')
  if (scenario === 'team_denied') f.policy(false)
  if (scenario === 'payor_left') inactive.add('payor')
  if (scenario === 'health') f.health([{ kind: 'subscription', id: connection.id, harness: null, model: null, failure: { kind: 'balance', retryable: false, status: 402 }, observedAt: new Date() }])
  const baseline = await result(() => assertFrozenModelTarget(f.query, scope, entry))
  assert.equal(baseline.code, 'agentProfileModelUnavailable')
  assert.deepEqual(await result(() => assertProfileTarget(f.query, scope, selected)), baseline)
  assert.equal(providerCalls, 0)
})

for (const scenario of ['workspace_removed', 'models_error', 'model_gone', 'protocol', 'responses', 'health'] as const) test(`fixed API key keeps the full implementation refusal: ${scenario}`, async () => {
  reset()
  const f = fixture(), shared = scenario === 'workspace_removed', entry = f.source('api_key', shared), selected = f.selection(entry), key = f.keys[shared ? 2 : 0]
  if (scenario === 'workspace_removed') key.workspaceId = randomUUID()
  if (scenario === 'models_error') key.modelsError = 'invalid'
  if (scenario === 'model_gone') key.models = ['other-model']
  if (scenario === 'protocol') { key.provider = 'custom'; key.protocol = 'anthropic' }
  if (scenario === 'responses') key.responsesApi = false
  if (scenario === 'health') f.health([{ kind: 'api_key', id: key.id, harness: null, model: null, failure: { kind: 'auth', retryable: false, status: 401 }, observedAt: new Date() }])
  const baseline = await result(() => assertFrozenModelTarget(f.query, scope, entry))
  assert.equal(baseline.code, 'agentProfileModelUnavailable')
  assert.deepEqual(await result(() => assertProfileTarget(f.query, scope, selected)), baseline)
  assert.equal(providerCalls, 0)
})

for (const change of ['pause', 'workspace_key'] as const) test(`the original post-lock fresh read still sees ${change}`, async () => {
  reset()
  const run = async (full: boolean) => {
    const f = fixture(), entry = f.source(change === 'workspace_key' ? 'api_key' : 'subscription', change !== 'pause'), selected = f.selection(entry)
    f.afterLock(() => { if (change === 'pause') f.connections[0].paused = true; else f.keys[2].workspaceId = randomUUID() })
    return result(() => full ? assertFrozenModelTarget(f.query, scope, entry) : assertProfileTarget(f.query, scope, selected))
  }
  const baseline = await run(true)
  assert.equal(baseline.code, 'agentProfileModelUnavailable')
  assert.deepEqual(await run(false), baseline)
})

for (const mode of ['builtin', 'inherit'] as const) test(`${mode} target retains the complete catalogue and its ordering path`, async () => {
  reset()
  const f = fixture(), entry = f.source('subscription'), selected = mode === 'builtin' ? builtinAgentProfileSelection(scope, entry) : f.selection(entry)
  if (mode === 'inherit') selected.definition = { ...selected.definition, model: { mode: 'inherit' } }
  await assertFrozenModelTarget(f.query, scope, entry)
  const originalCalls = f.calls.splice(0), originalMemberships = memberships.splice(0)
  await assertProfileTarget(f.query, scope, selected)
  assert.deepEqual(f.calls, originalCalls)
  assert.deepEqual(memberships, originalMemberships)
})

for (const change of ['archived', 'disabled', 'revision', 'owner', 'workspace', 'definition', 'pin'] as const) test(`fixed Profile admission still refuses ${change} before reading its source`, async () => {
  reset()
  const f = fixture(), selected = f.selection(f.source('subscription'))
  if (change === 'archived') f.profileState({ archivedAt: new Date() })
  if (change === 'disabled') f.profileState({ enabled: false })
  if (change === 'revision') f.profileState({ version: 2 })
  if (change === 'owner') f.profileState({ ownerId: 'other' })
  if (change === 'workspace') f.profileState({ workspaceId: randomUUID() })
  if (change === 'definition') selected.name = 'forged'
  if (change === 'pin') selected.targetEntry = { ...selected.targetEntry, model: 'other-model' }
  const outcome = await result(() => assertProfileSelection(f.query, scope, selected))
  assert.equal(outcome.code, ({ archived: 'agentProfileArchived', disabled: 'agentProfileDisabled', revision: 'agentProfileVersionConflict', owner: 'agentProfileNotFound', workspace: 'agentProfileNotFound', definition: 'agentProfileSelectionInvalid', pin: 'agentProfilePinConflict' })[change])
  assert.deepEqual(f.calls.map(call => call.kind), ['profile_lock'])
  assert.equal(providerCalls, 0)
})
