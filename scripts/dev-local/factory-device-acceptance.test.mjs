import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { assertDeviceFaultConfiguration, assertLocalWorker, assertOfflineStop, configureLocalWorker, startLocalWork } from './factory-device-acceptance.mjs'
import { localLoopModelAnswer } from './model-scripts.mjs'
import { nativeLocalModelAnswer } from './native-model-script.mjs'

test('fault injection requires a fresh owned Linux stack and the reviewed immutable source pin', () => {
  const config = { existing: false, platform: 'linux', revision: 'a'.repeat(40), expectedSource: 'a'.repeat(40) }
  assertDeviceFaultConfiguration(config)
  for (const change of [{ existing: true }, { platform: 'darwin' }, { revision: 'main', expectedSource: 'main' }, { expectedSource: undefined }, { expectedSource: 'b'.repeat(40) }]) {
    assert.throws(() => assertDeviceFaultConfiguration({ ...config, ...change }))
  }
})

const deviceId = randomUUID(), agentId = randomUUID(), workspaceId = randomUUID()
const source = { kind: 'api_key', keyId: randomUUID() }
const worker = { place: 'device', agentId, deviceId, harness: 'claude_code', model: 'scripted', source, effort: null }
const original = { id: 'run-a', userId: 'owner', issueId: 'issue', deviceId, agentId, deviceRepoId: 'checkout-a',
  sessionId: 'session-a', status: 'running', agentDefinition: { pinnedDeviceId: deviceId, model: worker.model,
    harness: worker.harness, apiKey: { keyId: source.keyId }, executionIdentity: {
      billingAccount: { model: { resourceId: source.keyId }, runtime: { kind: 'local_device', resourceId: deviceId, ownerId: 'owner' } },
      resourceBindings: [{ kind: 'device', id: deviceId, ownerId: 'owner' }],
    } } }

test('only the selected fixture account and registered device are saved through the Worker API', async () => {
  const calls = []
  const config = { workspaceId, deviceId, agentId, choice: { apiKeyModel: worker.model, apiKeyId: source.keyId },
    candidates: [{ ...worker, source: { ...source, keyId: randomUUID() } }, worker],
    json: async (path, body, method) => {
      assert.equal(path, '/api/factory/workers/implementer?workspaceId=' + workspaceId)
      calls.push(method ?? 'GET')
      if (!body) return { worker: { id: 'implementer', version: 4, routing: { place: 'inherit' } } }
      assert.equal(body.version, 4)
      return { worker: body }
    } }
  assert.deepEqual(await configureLocalWorker(config), worker)
  assert.deepEqual(calls, ['GET', 'PATCH'])
  await assert.rejects(configureLocalWorker({ ...config, candidates: config.candidates.slice(0, 1) }))
  await assert.rejects(configureLocalWorker({ ...config, json: async () => ({ worker: { id: 'implementer', routing: worker } }) }))
  assert.deepEqual(calls, ['GET', 'PATCH'])
})

test('wrong device, Agent, model or payer fails before suspending a process', () => {
  assertLocalWorker(original, 'owner', worker)
  for (const mutate of [
    run => { run.deviceId = 'B' },
    run => { run.agentId = 'other-agent' },
    run => { delete run.agentDefinition.pinnedDeviceId },
    run => { run.agentDefinition.model = 'replacement' },
    run => { run.agentDefinition.apiKey.keyId = 'other-account' },
    run => { run.agentDefinition.executionIdentity.billingAccount.model.resourceId = 'other-payer' },
    run => { run.agentDefinition.executionIdentity.billingAccount.runtime.resourceId = 'B' },
  ]) {
    const changed = structuredClone(original)
    mutate(changed)
    assert.throws(() => assertLocalWorker(changed, 'owner', worker))
  }
})

for (const [name, prefix] of [['item9', 'offline'], ['item10', 'watchdog']]) {
  test(name + ' delegates to the saved Worker and the scripted model writes one local marker then waits once', async () => {
    const marker = prefix + '-' + randomUUID()
    let brief
    const run = await startLocalWork({ name, marker, ownerId: 'owner', device: { id: deviceId, worker },
      dispatch: async (_, text) => { brief = text; return original.id }, run: async id => id === original.id && original, until: read => read() })
    assert.equal(run.id, original.id)
    assert.ok(brief.includes('deviceId ' + deviceId))
    const owner = { role: 'user', content: brief + '\n验收标记：' + randomUUID() + '-' + name }
    const result = (toolName, output) => ({ role: 'tool', content: [{ type: 'tool-result', toolName, output }] })
    const dispatch = localLoopModelAnswer({ tools: [{ name: 'create_issue' }, { name: 'dispatch_run' }],
      prompt: [owner, result('create_issue', { id: original.issueId })] }).content[0]
    assert.equal(dispatch.toolName, 'dispatch_run')
    const input = JSON.parse(dispatch.input)
    assert.equal(input.note, owner.content)
    for (const prop of ['agentId', 'model', 'target']) assert.ok(!Object.hasOwn(input, prop))
    const native = (...outputs) => nativeLocalModelAnswer({ tools: [{ name: 'submit' }, { name: 'Bash' }],
      prompt: [owner, ...outputs.map(value => result('Bash', value))] })
    const write = JSON.parse(native().content[0].input)
    assert.ok(write.command.includes(marker + '.txt'))
    assert.doesNotMatch(write.command, /commit|push|sleep/)
    assert.equal(JSON.parse(native(marker).content[0].input).command, 'sleep 300')
    assert.equal(native('file write failed').status, 422)
    assert.equal(native(marker, 'unexpected completion').status, 422)
  })
}

test('a natural lease expiry ends the original session and leaves no assignment on the second online daemon', () => {
  const evidence = { ownerId: 'owner', worker, original, history: [{ id: original.id }], leaseExpiresAt: new Date(1000),
    stopped: { ...original, status: 'failed', stopReason: 'device_lost', finishedAt: new Date(1100) },
    deviceB: { deviceId: 'B', signedIn: true, server: 'online', runs: [] } }
  assertOfflineStop(evidence)
  for (const mutate of [
    e => { e.stopped.status = 'running' },
    e => { e.stopped.stopReason = 'user_stop' },
    e => { e.stopped.finishedAt = new Date(800) },
    e => { e.leaseExpiresAt = null },
    e => { e.stopped.deviceRepoId = 'checkout-b' },
    e => { e.stopped.deviceId = 'B' },
    e => { e.history.push({ id: 'new-attempt' }) },
    e => { e.deviceB.server = 'offline' },
    e => { e.deviceB.deviceId = deviceId },
    e => { e.deviceB.runs.push({ runId: original.id }) },
    e => { e.deviceB.runs.push({ issueId: original.issueId, runId: 'other' }) },
  ]) {
    const rejected = structuredClone(evidence)
    mutate(rejected)
    assert.throws(() => assertOfflineStop(rejected))
  }
})
