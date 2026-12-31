import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertRunEvidence, assertWorkspaceBotsIdle, assertOwnerThreadsIdle, caseOrderPlan, orderFingerprint, ownedSource, ownSubscription, providerReceipt, verifyCheckRuns } from './model-order-cases.mjs'

const OWNER = 'acceptance-owner'
const WS = '10000000-0000-4000-8000-000000000001'
const BOT = '10000000-0000-4000-8000-000000000002'
const ISSUE = '10000000-0000-4000-8000-000000000003'
const RUN = '10000000-0000-4000-8000-000000000004'
const KEY = '10000000-0000-4000-8000-000000000005'
const CLAUDE = '10000000-0000-4000-8000-000000000006'
const CODEX = '10000000-0000-4000-8000-000000000007'
const BINDING = '10000000-0000-4000-8000-000000000008'
// Only the read-only readiness driver includes the owner's API-key metadata.
const CASES = [
  { id: 'api_deepseek', model: 'deepseek-flash', provider: 'deepseek', harness: 'claude_code', kind: 'api_key' },
  { id: 'official_claude', model: 'claude-haiku-5-5', provider: 'claude', harness: 'claude_code', kind: 'subscription' },
  { id: 'official_codex', model: 'gpt-6-luna', provider: 'codex', harness: 'codex', kind: 'subscription' },
]

function inventory() {
  const candidates = CASES.map((item, index) => ({ harness: item.harness, model: item.model, provider: item.provider,
    credentialOwnerId: OWNER, source: item.kind === 'api_key' ? { kind: item.kind, keyId: KEY } : { kind: item.kind, connectionId: index === 1 ? CLAUDE : CODEX } }))
  const entries = candidates.map((candidate, index) => ({ ...candidate, id: `entry-${index}`, block: null }))
  return { ownerId: OWNER, keys: { keys: [{ id: KEY, provider: 'deepseek' }] },
    connections: { connections: [{ id: CLAUDE, provider: 'claude', state: 'connected', paused: false }, { id: CODEX, provider: 'codex', state: 'connected', paused: false }] },
    order: { location: 'cloud', customized: true, preferredHarness: 'claude_code', cloudReady: true, candidates, entries,
      cloudModels: Object.fromEntries(entries.map(entry => [entry.id, 'ready'])) } }
}

test('source discovery respects the selected model and requires an existing own source', () => {
  for (const item of CASES) assert.equal(ownedSource(item, inventory()).model, item.model)
  const shared = inventory()
  shared.order.candidates[0].credentialOwnerId = 'other-member'
  assert.throws(() => ownedSource(CASES[0], shared), /source_missing/)
  const changed = inventory()
  changed.order.candidates[1].model = 'remote-fir'
  assert.equal(ownedSource({ ...CASES[1], model: undefined }, changed).model, 'remote-fir')
  assert.throws(() => ownedSource(CASES[1], changed), /source_missing/)
  const absent = inventory()
  absent.keys.keys = []
  assert.throws(() => ownedSource(CASES[0], absent), /source_missing/)
  const mismatched = inventory()
  mismatched.order.candidates[0].provider = 'other'
  assert.throws(() => ownedSource(CASES[0], mismatched), /source_missing/)
  const stale = inventory()
  stale.order.entries[2].block = { reason: 'quota' }
  assert.throws(() => ownedSource(CASES[2], stale), error => error.message === 'source_blocked' && error.detail.block === 'quota')
})

test('the saved subscription wins over the catalog without moving a pinned source', () => {
  const state = inventory(), { order } = state, item = { ...CASES[1], model: undefined }
  const saved = order.candidates[1], other = { ...saved, model: 'remote-fir' }
  order.candidates.unshift(other)
  order.entries.push({ ...other, id: 'alternate' })
  order.cloudModels.alternate = 'ready'
  assert.equal(ownSubscription(order, item.harness, OWNER).candidate, saved)
  assert.equal(ownedSource(item, state), saved)
  assert.equal(ownedSource({ ...item, model: other.model }, state), other)
  // A named agent is pinned to the first harness entry, here an API key.
  assert.deepEqual(ownSubscription(order, item.harness, OWNER, true), { failure: 'missing' })
  order.entries[1].block = { reason: 'quota' }
  assert.throws(() => ownedSource(item, state), /source_blocked/)
  order.entries.shift()
  order.entries[0].source = { kind: 'subscription', connectionId: CODEX }
  assert.deepEqual(ownSubscription(order, item.harness, OWNER, true), { failure: 'missing' })
})

test('without a matching saved entry only one distinct subscription model is selectable', () => {
  const state = inventory(), { order } = state, item = { ...CASES[1], model: undefined }
  const source = order.candidates[1]
  order.entries[1].model = 'retired'
  order.candidates.push({ ...source })
  assert.deepEqual(ownSubscription(order, item.harness, OWNER).candidate, source)
  assert.deepEqual(ownedSource(item, state), source)
  order.candidates.push({ ...source, model: 'remote-fir' })
  assert.throws(() => ownedSource(item, state), /source_ambiguous/)
  assert.deepEqual(ownSubscription(order, item.harness, OWNER), { failure: 'ambiguous' })
  assert.equal(ownedSource(CASES[1], state).model, source.model)
})

test('the order comparison includes identities, harness, order and location but not changing health projections', () => {
  const before = inventory().order
  const after = structuredClone(before)
  after.entries[0].block = { reason: 'balance' }
  assert.equal(orderFingerprint(before), orderFingerprint(after))
  after.entries.reverse()
  assert.notEqual(orderFingerprint(before), orderFingerprint(after))
  after.entries.reverse(); after.entries[0].source.keyId = CODEX
  assert.notEqual(orderFingerprint(before), orderFingerprint(after))
  after.entries[0].source.keyId = KEY; after.location = 'local'
  assert.notEqual(orderFingerprint(before), orderFingerprint(after))
})

test('Factory order limits the producer and checks to the selected account candidate', () => {
  const state = inventory()
  const opus = { ...state.order.candidates[1], model: 'claude-opus', source: { kind: 'subscription', connectionId: BINDING }, credentialOwnerId: 'other-member' }
  state.order.candidates.push(opus)
  state.order.entries.unshift({ ...opus, id: 'shared-opus', block: null })
  for (const item of CASES.slice(1)) {
    const selected = ownedSource(item, state)
    const plan = caseOrderPlan(state.order, selected, OWNER)
    assert.equal(plan.already, false)
    assert.deepEqual(plan.wanted.map(entry => [entry.model, entry.credentialOwnerId]), [[item.model, OWNER]])
    assert.throws(() => caseOrderPlan({ ...state.order, customized: false }, selected, OWNER), /order_restore_unavailable/)
  }
  assert.throws(() => caseOrderPlan(state.order, opus, OWNER), /run_identity/)
  assert.throws(() => caseOrderPlan(state.order, { ...state.order.candidates[1], model: 'unlisted' }, OWNER), /run_identity/)
})

function evidence(item = CASES[1]) {
  const resourceId = BINDING
  return { run: { id: RUN, issueId: ISSUE, botId: BOT, status: 'succeeded', model: item.model, harness: item.harness,
    credentialType: item.kind, subscriptionRoute: item.harness === 'codex' ? 'codex_cli' : 'claude_code_cli',
    executionIdentity: { version: 1, requester: OWNER, executionPrincipal: OWNER, outputOwner: OWNER, botId: BOT, botOwner: OWNER,
      workspaceId: WS, personalResourcePolicy: 'requester_only',
      resourceBindings: [{ kind: item.kind, id: resourceId, ownerId: OWNER, access: 'owner' }],
      billingAccount: { model: { kind: item.kind, ownerId: OWNER, resourceId }, runtime: { kind: 'e2b', ownerId: OWNER } } } }, artifacts: [] }
}
const scope = (item = CASES[1]) => ({ ownerId: OWNER, workspaceId: WS, botId: BOT, issueId: ISSUE, model: item.model, harness: item.harness })

test('frozen execution evidence must match owner, workspace, bot, model and official CLI route', () => {
  for (const item of CASES.slice(1)) assert.equal(assertRunEvidence(evidence(item), scope(item)).model, item.model)
  for (const mutate of [
    value => { value.run.botId = CODEX }, value => { value.run.issueId = CODEX },
    value => { value.run.model = 'claude-opus' }, value => { value.run.subscriptionRoute = 'openai_siwc' },
    value => { value.run.credentialType = 'api_key' },
    value => { value.run.executionIdentity.workspaceId = CODEX },
    value => { value.run.executionIdentity.requester = 'other-user' },
    value => { value.run.executionIdentity.billingAccount.model.ownerId = 'other-user' },
    value => { value.run.executionIdentity.resourceBindings[0].access = 'workspace_share' },
    value => { value.run.executionIdentity.billingAccount.runtime.ownerId = 'other-user' },
  ]) { const value = evidence(); mutate(value); assert.throws(() => assertRunEvidence(value, scope())) }
  const wrongBinding = evidence(); wrongBinding.run.executionIdentity.billingAccount.model.resourceId = CODEX
  assert.throws(() => assertRunEvidence(wrongBinding, scope()), /run_identity/)
})

test('a passed review still requires selected model, own-source and native-route evidence', async () => {
  const checks = [{ stage: 'review', runId: RUN }]
  for (const item of CASES.slice(1)) {
    const read = async runId => { const found = evidence(item); found.run.id = runId; return found }
    for (const invalid of [[], [...checks, ...checks], [{ stage: 'execute', runId: RUN }]]) {
      await assert.rejects(verifyCheckRuns(invalid, scope(item), read))
    }
    const accepted = await verifyCheckRuns(checks, scope(item), read)
    assert.deepEqual(accepted.map(check => [check.stage, check.model, check.subscriptionRoute]),
      checks.map(check => [check.stage, item.model, item.harness === 'codex' ? 'codex_cli' : 'claude_code_cli']))
    for (const mutate of [
      found => { found.run.model = item.harness === 'codex' ? 'gpt-other' : 'claude-opus' },
      found => { found.run.credentialType = 'api_key'; found.run.subscriptionRoute = null },
      found => { found.run.subscriptionRoute = 'openai_siwc' },
      found => { found.run.executionIdentity.billingAccount.model.ownerId = 'shared-owner' },
      found => { found.run.executionIdentity.resourceBindings[0].access = 'workspace_share' },
      found => { found.run.executionIdentity.workspaceId = CODEX },
    ]) await assert.rejects(verifyCheckRuns(checks, scope(item), async runId => {
      const found = await read(runId)
      mutate(found)
      return found
    }))
  }
})

test('only host terminal provider chunks produce provider evidence', () => {
  const host = { type: 'data-run-state', data: { state: 'failed', stopReason: 'provider_failure', error: 'Model provider failed (balance: insufficient_balance; HTTP 402)' } }
  assert.deepEqual(providerReceipt({ chunks: [{ chunk: host }] }), { kind: 'balance', code: 'insufficient_balance', status: 402 })
  assert.equal(providerReceipt({ chunks: [{ chunk: { type: 'text-delta', delta: host.data.error } }] }), null)
  assert.equal(providerReceipt({ chunks: [{ chunk: { ...host, data: { ...host.data, stopReason: 'error' } } }] }), null)
  assert.equal(providerReceipt({ chunks: [{ chunk: { ...host, data: { ...host.data, state: 'cancelled' } } }] }), null)
  assert.equal(providerReceipt({ chunks: [{ chunk: { ...host, data: { ...host.data, error: 'HTTP 402 Authorization: secret' } } }] }), null)
})

test('the workspace inventory must show no unfinished Bot work', () => {
  assertWorkspaceBotsIdle({ bots: [{ status: 'idle', runningThreads: 0 }] })
  for (const bot of [
    { status: 'running', runningThreads: 1 }, { status: 'idle', runningThreads: 1 }, { status: 'running', runningThreads: 0 },
  ]) assert.throws(() => assertWorkspaceBotsIdle({ bots: [{ status: 'idle', runningThreads: 0 }, bot] }), /workspace_busy/)
  for (const state of [
    null, { bots: null }, { bots: [null] }, { bots: [{ status: 'idle', runningThreads: '0' }] },
    { bots: [{ status: 'unknown', runningThreads: 0 }] }, { bots: [{ status: 'idle', runningThreads: -1 }] },
  ]) assert.throws(() => assertWorkspaceBotsIdle(state), /response_invalid/)
})

test('standalone work and incomplete or mis-scoped owner snapshots cannot authorize a model change', () => {
  const scope = { ownerId: OWNER, workspaceId: WS }, version = 'a'.repeat(32)
  const row = { id: RUN, botId: null, status: 'succeeded' }
  const page = { live: scope, items: [row], version, positions: [{ id: RUN, version }] }
  assertOwnerThreadsIdle(page, scope)
  for (const status of ['queued', 'preparing', 'running', 'waiting_input', 'paused', 'finishing'])
    assert.throws(() => assertOwnerThreadsIdle({ ...page, items: [{ ...row, status }] }, scope), /workspace_busy/)
  for (const invalid of [
    { live: { ...scope, ownerId: 'other' } }, { live: { ...scope, workspaceId: BOT } },
    { truncated: true }, { hasMore: true }, { nextCursor: 'next' }, { delta: true }, { unchanged: true },
    { items: Array(200).fill(row) }, { positions: [] }, { positions: [{ id: ISSUE, version }] },
    { items: [{ ...row, status: 'unknown' }] }, { items: [row, row], positions: [...page.positions, ...page.positions] },
  ]) assert.throws(() => assertOwnerThreadsIdle({ ...page, ...invalid }, scope), /response_invalid/)
})
