import assert from 'node:assert/strict'
import test from 'node:test'
import { makeSnapshot, digest } from './agent-kit/definition'
import { DEFAULT_AGENT_DEFINITION } from './agent-kit/builtin'
import { freezeWorkerDefinition, retryWorkerDefinition, apiKeyWorkerDefinition } from './agent-kit/worker'
import { personalWorkerMailboxTools, personalWorkerMailboxScopeMatches, snapshotMailboxTools } from './personal-mailbox-capability'
import { personalMailboxInstructions } from './personal-mailbox-instructions'
import { executionInstructions } from './agent-kit/execution-instructions'
import { PERSONAL_MESSAGE_INSTRUCTIONS } from './personal-agent-message'

const botId = '28700000-0000-4000-8000-000000000011', namespace = '28700000-0000-4000-8000-000000000012'
const revision = '28700000-0000-4000-8000-000000000013', executionId = '28700000-0000-4000-8000-000000000014'
const snapshot = makeSnapshot(revision, 1, { ...DEFAULT_AGENT_DEFINITION, tools: ['mailbox_inbox'] }, 'HOST', { harness: 'ai_sdk', model: 'synthetic' })

test('only new host-enabled explicit parent selections freeze worker mailbox tools; old defaults remain unchanged', () => {
  const input = { harness: 'codex' as const, instructions: 'Bound', prompt: 'Task', parent: snapshot, executionId }
  const old = freezeWorkerDefinition(input), oldJSON = JSON.stringify(old)
  assert.deepEqual(personalWorkerMailboxTools('codex', old), [])
  const historical = { ...DEFAULT_AGENT_DEFINITION, tools: DEFAULT_AGENT_DEFINITION.tools.filter(name => !name.startsWith('mailbox_')) }
  assert.deepEqual(snapshotMailboxTools(makeSnapshot(revision, 1, historical, 'HOST', { harness: 'ai_sdk', model: 'synthetic' })), [])
  assert.equal(snapshotMailboxTools(makeSnapshot(revision, 1, DEFAULT_AGENT_DEFINITION, 'HOST', { harness: 'ai_sdk', model: 'synthetic' })).length, 5)
  const granted = freezeWorkerDefinition({ ...input, mailboxEnabled: true, mailboxScope: { botId, workspaceId: namespace } })
  assert.deepEqual(personalWorkerMailboxTools('codex', granted), ['mailbox_inbox'])
  assert.notEqual(old.definitionDigest, granted.definitionDigest)
  const retry = retryWorkerDefinition(granted, 'Retry')!
  assert.deepEqual(retry.mailbox, granted.mailbox); assert.equal(retry.definitionDigest, granted.definitionDigest)
  retry.mailbox!.tools.push('mailbox_send')
  assert.deepEqual(personalWorkerMailboxTools('codex', retry), [], 'edited grant fails its frozen checksum')
  assert.equal(JSON.stringify(old), oldJSON)
  for (const raw of [null, { effectiveTools: ['mailbox_send'] }, { ...granted, parent: null }]) assert.deepEqual(personalWorkerMailboxTools('codex', raw), [])
})
test('current prompt overlay retains fixed provenance policy once and names only effective mailbox tools', () => {
  const before = JSON.stringify(snapshot)
  const prompt = personalMailboxInstructions(executionInstructions(snapshot), ['mailbox_inbox'])
  assert.equal(prompt.split(PERSONAL_MESSAGE_INSTRUCTIONS).length - 1, 1)
  assert.match(prompt, /Available personal mailbox tools: mailbox_inbox\./)
  assert.doesNotMatch(prompt, /mailbox_send/)
  assert.equal(JSON.stringify(snapshot), before)
})
test('mailbox admission validates the full frozen model, credential, device and read-only identity', () => {
  const input = { harness: 'codex' as const, instructions: 'Bound', prompt: 'Task', parent: snapshot, executionId,
    mailboxEnabled: true, mailboxScope: { botId, workspaceId: namespace }, model: 'deepseek-flash', pinnedDeviceId: revision, readOnly: true }
  assert.throws(() => freezeWorkerDefinition({ ...input, subscription: { id: revision, modelId: 'frozen-model', route: 'codex_cli' } }), /agentWorkerSubscriptionMismatch/)
  for (const credential of [
    {},
    { apiKey: { keyId: revision, model: 'deepseek-flash' } },
    { model: 'frozen-model', subscription: { id: revision, modelId: 'frozen-model', route: 'codex_cli' } },
  ]) {
    const worker = freezeWorkerDefinition({ ...input, ...credential })
    assert.deepEqual(personalWorkerMailboxTools('codex', worker), ['mailbox_inbox'])
    assert.deepEqual(personalWorkerMailboxTools('codex', retryWorkerDefinition(worker, 'retry')), ['mailbox_inbox'])
    assert.deepEqual(personalWorkerMailboxTools('codex', apiKeyWorkerDefinition(worker, 'quota fallback', { keyId: revision, model: 'deepseek-flash' })), ['mailbox_inbox'])
    for (const patch of [{ model: 'changed' }, { pinnedDeviceId: executionId }, { readOnly: undefined }, { apiKey: { keyId: executionId, model: 'changed' } }, { instructions: 'changed' }]) {
      assert.deepEqual(personalWorkerMailboxTools('codex', { ...worker, ...patch }), [], `Tampered ${Object.keys(patch)[0]} was accepted`)
    }
  }
})
test('worker v2 scope is host-frozen, checksum-bound and retained across retry without retroactive v1 expansion', () => {
  const input = { harness: 'codex' as const, instructions: 'Bound', prompt: 'Task', parent: snapshot, executionId, mailboxEnabled: true }
  assert.deepEqual(personalWorkerMailboxTools('codex', freezeWorkerDefinition(input)), [], 'missing dispatch scope never infers personal access')
  const bound = freezeWorkerDefinition({ ...input, mailboxScope: { botId, workspaceId: namespace } })
  assert.equal(bound.mailbox!.version, 2)
  assert.equal(personalWorkerMailboxScopeMatches('codex', bound, { botId, workspaceId: namespace }), true)
  for (const scope of [{ botId: null, workspaceId: namespace }, { botId, workspaceId: revision }, { botId: revision, workspaceId: namespace }]) {
    assert.equal(personalWorkerMailboxScopeMatches('codex', bound, scope), false)
    const edited = structuredClone(bound); edited.mailbox!.scope = scope
    assert.deepEqual(personalWorkerMailboxTools('codex', edited), [])
  }
  const oldGrant = { version: 1, tools: ['mailbox_inbox'] }
  const historical = { ...bound, mailbox: oldGrant, definitionDigest: digest({ harness: 'codex', instructions: bound.instructions, mailbox: oldGrant }) }
  assert.deepEqual(personalWorkerMailboxTools('codex', historical), [], 'even a valid v1 checksum cannot authorize an inferred namespace')
  const malformed = { ...bound, mailbox: { ...bound.mailbox!, scope: { botId, workspaceId: namespace, origin: 'owner' } } }
  assert.deepEqual(personalWorkerMailboxTools('codex', malformed), [])
  const retry = retryWorkerDefinition(bound, 'Retry')!
  assert.deepEqual(retry.mailbox!.scope, bound.mailbox!.scope)
  retry.mailbox!.scope.botId = null
  assert.equal(bound.mailbox!.scope.botId, botId)
})
