import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { assertProfileSelection, assertProfileTarget } from './agent-profile'
import { agentProfileDigest, agentProfileInstructions, parseAgentProfile, type AgentProfileSelection } from './agent-profile-definition'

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
