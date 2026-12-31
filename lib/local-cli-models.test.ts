import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { Pool } from 'pg'
import { deviceSupport, localCliModels, planDispatch } from './model-order-plan'
import { savedWorkerRouting } from './factory/worker-contract'
import { threadModelChoice, threadModelKey } from './thread-model-choice'
import { cloudModelSupport } from './cloud-template-models'
import { resolveModelDispatch } from './model-dispatch'

const ownerId = 'owner', deviceId = randomUUID(), agentId = randomUUID()
const scope = { ownerId, workspaceId: randomUUID(), botId: randomUUID() }
const source = { kind: 'local_cli' } as const
const info = { harness: 'codex' as const, installed: true, localCli: true as const,
  models: ['auto', 'shortcut', 'device-only', 'device-only'], modelSlots: [{
    name: 'Device model', model: 'native-id', slot: 'shortcut', efforts: ['high' as const], defaultEffort: 'high' as const,
  }] }
const entry = { harness: info.harness, source, id: 'implementer', model: 'native-id' }
const routing = { place: 'device', deviceId, agentId, harness: entry.harness, model: entry.model, source, effort: 'high' }
const choice = { source, model: entry.model }

test('a local login is a strict owner choice on a specific device, never a cloud route', () => {
  assert.equal(savedWorkerRouting.parse(routing).source?.kind, 'local_cli')
  for (const change of [{ place: 'cloud', deviceId: undefined, agentId: undefined }, { place: 'inherit' },
    { deviceId: undefined }, { agentId: undefined }, { model: 'auto' }, { source: { ...source, keyId: randomUUID() } }])
    assert.equal(savedWorkerRouting.safeParse({ ...routing, ...change }).success, false)
  assert.deepEqual(threadModelChoice.parse(choice), choice)
  assert.notEqual(threadModelKey(choice), threadModelKey({ ...choice, source: { kind: 'api_key', keyId: randomUUID() } }))
  for (const purpose of ['task', 'desktop', 'repository_admission', 'cloudflare_task'] as const)
    assert.equal(cloudModelSupport(entry, purpose), 'cloudModelNotReported')
})

test('local model and effort options use only the installed CLI catalogue, excluding aliases and auto', () => {
  assert.deepEqual(localCliModels([info], 'codex'), [
    { model: 'native-id', efforts: ['high'], defaultEffort: 'high' },
    { model: 'device-only', efforts: [], defaultEffort: null },
  ])
  assert.deepEqual(localCliModels([info], 'claude_code'), [])
  for (const change of [{ installed: false }, { localCli: undefined }, { modelSlots: [], models: [] }])
    assert.deepEqual(localCliModels([{ ...info, ...change }], info.harness), [])
})

test('dispatch checks the exact registered CLI before any managed account, catalogue refresh, or quota lookup', async () => {
  let rows = [{ harnesses: [info] }]
  const db = { async query(_statement: string, values: string[]) {
    assert.deepEqual(values, [ownerId, agentId, info.harness, deviceId])
    return { rows }
  } } as unknown as Pool
  const ask = { harness: info.harness, model: entry.model }
  const options = { harness: info.harness, agentId, exactEntry: entry, requestedModel: { id: entry.model, effort: 'high' as const } }
  const selected = await resolveModelDispatch(db, scope, ask, 'local', deviceId, options)
  assert.deepEqual(selected, { kind: 'device', agentId, deviceId, entry: { ...entry, id: agentId }, model: entry.model, effort: 'high' })
  for (const option of [{ ...options, agentId: undefined }, { ...options, frozenSource: { kind: 'credits' as const } },
    { ...options, requestedModel: { id: entry.model, effort: 'max' as const } }])
    assert.equal((await resolveModelDispatch(db, scope, ask, 'local', deviceId, option)).kind, 'none')
  assert.equal((await resolveModelDispatch(db, scope, ask, 'cloud', deviceId, options)).kind, 'none')
  assert.equal((await resolveModelDispatch(db, scope, ask, 'local', undefined, options)).kind, 'none')
  rows = []
  assert.equal((await resolveModelDispatch(db, scope, ask, 'local', deviceId, options)).kind, 'none')
})

test('the assigned device can resume its CLI while the general scheduler cannot pick one', () => {
  assert.equal(deviceSupport({ harnesses: [info] }, entry), 'ready')
  assert.equal(deviceSupport({ harnesses: [info] }, { ...entry, model: 'not-on-device' }), 'notInstalled')
  assert.equal(deviceSupport({ harnesses: [{ ...info, localCli: undefined }] }, entry), 'notInstalled')
  for (const explicit of [undefined, entry])
    assert.equal(planDispatch({ entries: [entry], explicit, location: 'cloud', cloudReady: true,
      credential: () => assert.fail('local CLI cannot enter managed dispatch'), devices: [] }).kind, 'none')
})

test('a local CLI assignment has no managed account lookup, even for a model also offered on credits', async () => {
  const { runCredentialSource } = await import('./run-credential-source')
  const { cloudRunCredentials } = await import('./computer/dispatch-runtime')
  const query = { query: () => assert.fail('no credential or quota lookup') }
  const model = 'fixture/model'
  const modelDispatch = { mode: 'picked' as const, location: 'local' as const, entry: { ...entry, model, id: agentId } }
  const request = { ...scope, harness: entry.harness, model, subscription: null, selection: { modelDispatch } }
  assert.deepEqual(await runCredentialSource(query, request), { subscription: null })
  for (const selection of [{ modelDispatch, subscriptionBindingId: randomUUID() },
    { modelDispatch: { ...modelDispatch, mode: 'preference' as const } },
    { modelDispatch: { ...modelDispatch, location: 'cloud' as const } }])
    await assert.rejects(runCredentialSource(query, { ...request, selection }), { code: 'executionAccountUnavailable' })
  await assert.rejects(runCredentialSource(query, { ...request, keyId: randomUUID() }), { code: 'executionAccountUnavailable' })
  await assert.rejects(cloudRunCredentials(query, { userId: ownerId, workspaceId: scope.workspaceId },
    { agentId, modelDispatch }, entry.harness, model), { status: 409 })
  const cursorModelDispatch = { mode: 'picked' as const, location: 'local' as const, entry: { harness: 'cursor' as const, source, id: agentId, model } }
  assert.deepEqual(await runCredentialSource(query, { ...scope, harness: 'cursor', model, subscription: null, selection: { modelDispatch: cursorModelDispatch } }), { subscription: null })
  await assert.rejects(runCredentialSource(query, {
    ...scope, harness: 'cursor', model, subscription: null,
    selection: { modelDispatch: { ...cursorModelDispatch, entry: { ...cursorModelDispatch.entry, harness: 'codex' } } },
  }), { code: 'executionAccountUnavailable' })
  await assert.rejects(runCredentialSource(query, {
    ...scope, harness: 'cursor', model, subscription: null,
    selection: { modelDispatch: { ...cursorModelDispatch, entry: { ...cursorModelDispatch.entry, model: 'other/model' } } },
  }), { code: 'executionAccountUnavailable' })
})

test('local continuation retains the exact registration and device and cannot inherit a managed session', async () => {
  const { freezeWorkerDefinition } = await import('./agent-kit/worker')
  const { builtinAgentProfileSelection } = await import('./factory/agent-profile-definition')
  const { hasClaimExecutionAccount, profileNativeSessionMatches } = await import('./factory/profile-native-session')
  const { factoryStageAccountMatches } = await import('./factory/run-scope')
  const { threadRunModel } = await import('./computer/run-model')
  const common = { harness: entry.harness, model: entry.model, instructions: '', prompt: 'Do the task', parent: null, executionId: null }
  const target = { ...entry, id: agentId }
  const local = {
    ...common, pinnedDeviceId: deviceId, agentProfile: builtinAgentProfileSelection(scope, target),
    modelDispatch: { location: 'local' as const, mode: 'picked' as const, entry: target, effort: 'high' as const },
  }
  const worker = freezeWorkerDefinition(local)
  assert.equal(worker.modelSource, 'local_cli')
  assert.equal(threadRunModel(worker)?.modelDispatch?.effort, 'high')
  assert.equal(hasClaimExecutionAccount(worker), true)
  assert.equal(hasClaimExecutionAccount(freezeWorkerDefinition(common)), false)
  assert.throws(() => freezeWorkerDefinition({ ...local, pinnedDeviceId: undefined }))
  assert.throws(() => freezeWorkerDefinition({ ...local, apiKey: { keyId: randomUUID(), model: entry.model } }))
  const db = { query: () => assert.fail('no managed subscription lookup') }
  const task = { userId: ownerId, workspaceId: scope.workspaceId }
  const run = { agentId, agentDefinition: worker }
  assert.equal(await factoryStageAccountMatches(db, task, run, structuredClone(run)), true)
  assert.equal(profileNativeSessionMatches(worker, structuredClone(worker)), true)
  for (const agentDefinition of [freezeWorkerDefinition({ ...common, apiKey: { keyId: randomUUID(), model: entry.model } }),
    freezeWorkerDefinition({ ...local, pinnedDeviceId: randomUUID() }), { ...worker, agentProfile: undefined }]) {
    assert.equal(hasClaimExecutionAccount(worker, agentDefinition), false)
    assert.equal(profileNativeSessionMatches(worker, agentDefinition), false)
    assert.equal(await factoryStageAccountMatches(db, task, run, { agentId, agentDefinition }), false)
  }
  assert.equal(await factoryStageAccountMatches(db, task, run, { ...run, agentId: randomUUID() }), false)
})
