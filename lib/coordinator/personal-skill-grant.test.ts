import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AGENT_TOOL_IDS, PLATFORM_TOOL_ADDED } from '@/lib/agent-kit/registry'
import { DEFAULT_AGENT_DEFINITION, platformEffectiveTools } from '@/lib/agent-kit/builtin'

const personalSkillTool = 'read_personal_skill'

test('the personal skill reader is registered with its platform rollout date', () => {
  assert.ok(AGENT_TOOL_IDS.includes(personalSkillTool))
  assert.equal(PLATFORM_TOOL_ADDED[personalSkillTool], '2026-11-11T04:30:00Z')
})

test('an older version gains the reader while an explicit removal is preserved', () => {
  const builtin = DEFAULT_AGENT_DEFINITION.tools
  const tools = builtin.filter(id => id !== personalSkillTool)
  const older = platformEffectiveTools({
    source: 'user',
    createdAt: '2026-11-11T04:29:59Z',
    tools,
  }, builtin)
  assert.ok(older.includes(personalSkillTool))

  const optedOut = platformEffectiveTools({
    source: 'user',
    createdAt: '2026-11-11T04:30:00Z',
    tools,
  }, builtin)
  assert.equal(optedOut.includes(personalSkillTool), false)
})

test('an undated version keeps exactly its selected tools', () => {
  for (const tools of [
    [],
    ['load_skill'],
    ['web_search', 'list_issues', 'stop_run'],
    [personalSkillTool],
    ['load_skill', personalSkillTool],
  ] as const) {
    const effective = platformEffectiveTools({
      source: 'user',
      createdAt: undefined,
      tools,
    }, DEFAULT_AGENT_DEFINITION.tools)
    assert.deepEqual(effective, tools)
  }
})

test('the on-demand switch defaults on and accepts a temporary override', async () => {
  const { deploymentSwitch, overrideDeploymentSwitch } = await import('@/lib/deployment-switches')
  assert.equal(deploymentSwitch('personalSkillOnDemand'), true)
  overrideDeploymentSwitch('personalSkillOnDemand', false)
  try {
    assert.equal(deploymentSwitch('personalSkillOnDemand'), false)
  } finally {
    overrideDeploymentSwitch('personalSkillOnDemand', undefined)
  }
  assert.equal(deploymentSwitch('personalSkillOnDemand'), true)
})
