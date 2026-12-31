import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { SubscriptionBinding } from '@mikka/protocol/subscription'
import { freezeWorkerDefinition } from '../agent-kit/worker'
import { SubscriptionRepository } from '../subscription-repository'
import { assertProfileSelection, assertProfileTarget } from './agent-profile'
import { agentProfileDigest, agentProfileInstructions, parseAgentProfile, type AgentProfileSelection } from './agent-profile-definition'
import { factoryStageAccountMatches } from './run-scope'

test('a frozen Profile refuses a foreign scope or changed pin before reading credentials', async () => {
  const scope = { ownerId: 'requester', workspaceId: randomUUID() }
  const entry = { id: randomUUID(), harness: 'codex', model: 'fixed', source: { kind: 'subscription', connectionId: randomUUID() } } as const
  const definition = parseAgentProfile({ name: 'Frozen', harness: entry.harness,
    model: { mode: 'fixed', harness: entry.harness, model: entry.model, source: entry.source } })
  const selection: AgentProfileSelection = {
    profileId: randomUUID(), version: 1, digest: agentProfileDigest(definition, []), name: definition.name,
    source: 'explicit', reason: 'explicit', scope, definition, skills: [], instructions: agentProfileInstructions(definition, []), targetEntry: entry,
  }
  const unread = { query: () => assert.fail('unexpected database read') }
  for (const foreign of [{ ...scope, ownerId: 'other' }, { ...scope, workspaceId: randomUUID() }]) {
    await assert.rejects(assertProfileSelection(unread, foreign, selection), { code: 'agentProfileScopeNotFound' })
    await assert.rejects(assertProfileTarget(unread, foreign, selection), { code: 'agentProfileScopeNotFound' })
  }
  for (const targetEntry of [
    { ...entry, harness: 'claude_code' as const },
    { ...entry, model: 'other' },
    { ...entry, source: { ...entry.source, connectionId: randomUUID() } },
  ]) await assert.rejects(assertProfileTarget(unread, scope, { ...selection, targetEntry }), { code: 'agentProfilePinConflict' })
})

test('a repeated stage keeps its actual API key or credits even when the model name is unchanged', async () => {
  const task = { userId: 'requester', workspaceId: randomUUID() }
  const model = 'example/model'
  const worker = { harness: 'codex', instructions: '', prompt: '', parent: null, executionId: null, model } as const
  const key = (keyId: string) => freezeWorkerDefinition({ ...worker, apiKey: { keyId, model } })
  const original = key(randomUUID()), other = key(randomUUID())
  const credits = freezeWorkerDefinition({ ...worker, credits: { model } })
  const unbound = freezeWorkerDefinition(worker)
  const run = (agentDefinition: typeof original | null) => ({ agentDefinition, agentId: randomUUID() })
  const tx = { query: () => assert.fail('no subscription was selected') }
  for (const source of [original, credits]) {
    assert.equal(await factoryStageAccountMatches(tx, task, run(source), run(structuredClone(source))), true)
    for (const target of [other, credits, unbound, null, { ...other, modelDispatch: original.modelDispatch }]) {
      if (target === source) continue
      assert.equal(await factoryStageAccountMatches(tx, task, run(source), run(target)), false)
      assert.equal(await factoryStageAccountMatches(tx, task, run(target), run(source)), false)
    }
  }
})

test('a different Agent can repeat a stage only on the original subscription and authorization revision', async t => {
  const task = { userId: 'requester', workspaceId: randomUUID() }
  const connectionId = randomUUID()
  const bindings = new Map<string, SubscriptionBinding & { modelId: string }>()
  const worker = (connection: string, revision: number, model = 'example-model') => {
    const agentId = randomUUID()
    const binding = { id: randomUUID(), ownerId: task.userId, workspaceId: task.workspaceId, consumerId: agentId,
      connectionId: connection, connectionRevision: revision, route: 'codex_cli' as const, modelId: model }
    bindings.set(binding.id, binding)
    return { agentId, agentDefinition: freezeWorkerDefinition({
      harness: 'codex', instructions: '', prompt: '', parent: null, executionId: null, model, subscription: binding,
    }) }
  }
  t.mock.method(SubscriptionRepository.prototype, 'nativeBinding',
    async (_owner: string, _consumer: string, _harness: string, bindingId?: string) => bindingId ? bindings.get(bindingId) ?? null : null)
  const tx = { query: () => assert.fail('expected a subscription lookup') }
  const origin = worker(connectionId, 1), moved = worker(connectionId, 1)
  const matches = (next: typeof origin) => factoryStageAccountMatches(tx, task, origin, next)
  assert.equal(await matches(structuredClone(origin)), true)
  assert.equal(await matches(moved), true)
  assert.equal(await matches(worker(connectionId, 1, 'next-model')), true)
  assert.equal(await matches(worker(randomUUID(), 1)), false)
  assert.equal(await matches(worker(connectionId, 2)), false)
  bindings.delete(origin.agentDefinition.subscription!.bindingId)
  assert.equal(await matches(moved), false)
})
