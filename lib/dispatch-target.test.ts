import assert from 'node:assert/strict'
import test from 'node:test'

test('a named computer honors an explicit Agent and otherwise requires one matching harness', async () => {
  const { chooseDeviceAgent } = await import('./dispatch-target')
  const claude = { id: 'claude-agent', harness: 'claude_code' }
  const codex = { id: 'codex-agent', harness: 'codex' }
  const another = { id: 'another-codex', harness: 'codex' }
  const agents = [claude, codex, another]
  assert.deepEqual(chooseDeviceAgent(agents, another.id), { id: another.id })
  assert.deepEqual(chooseDeviceAgent(agents, another.id, 'codex'), { id: another.id })
  assert.deepEqual(chooseDeviceAgent(agents, undefined, 'codex'), { id: codex.id })
  assert.deepEqual(chooseDeviceAgent(agents), { error: 'agentRequired' })
  assert.deepEqual(chooseDeviceAgent(agents, codex.id, 'claude_code'), { error: 'agentHarnessMissing' })
  assert.deepEqual(chooseDeviceAgent([claude], codex.id), { error: 'agentHarnessMissing' })
  assert.deepEqual(chooseDeviceAgent(agents, undefined, 'cursor'), { error: 'agentHarnessMissing' })
  assert.deepEqual(chooseDeviceAgent([codex]), { id: codex.id })
  assert.deepEqual(chooseDeviceAgent([codex, another]), { id: codex.id })
})
