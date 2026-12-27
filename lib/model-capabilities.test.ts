import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveModelCapabilities } from './model-capabilities'

test('a provider-listed catalogue decides the levels, lowest first, and keeps levels a run cannot carry apart', () => {
  const codex = resolveModelCapabilities({
    advertisedEfforts: ['max', 'low', 'medium', 'high', 'xhigh', 'ultra'], advertisedDefault: 'low', speedModes: ['fast'] })
  assert.deepEqual(codex.efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(codex.defaultEffort, 'low')
  assert.equal(codex.effortSource, 'provider')
  assert.deepEqual(codex.providerOnly, ['ultra'])
  assert.deepEqual(codex.speedModes, ['fast'])
})

test('an empty list is an explicit provider response', () => {
  const none = resolveModelCapabilities({ advertisedEfforts: [] })
  assert.deepEqual(none.efforts, [])
  assert.equal(none.effortSource, 'provider')
})

test('an unreported list supplies no levels or default', () => {
  for (const advertisedEfforts of [undefined, null]) {
    const missing = resolveModelCapabilities({ advertisedEfforts, advertisedDefault: 'high' })
    assert.deepEqual(missing.efforts, [])
    assert.equal(missing.defaultEffort, undefined)
    assert.equal(missing.effortSource, 'none')
  }
})

test('route grouping normalizes provider ids and keeps custom endpoints under their own label', async () => {
  const { modelKeyOf } = await import('./model-capabilities')
  const { groupModelOptions, orderedRouteGroups } = await import('./bot-model-menu-view')
  assert.notEqual(modelKeyOf('team-a/chat', 'custom', 'Proxy'), modelKeyOf('team-b/chat', 'custom', 'Proxy'))
  assert.notEqual(modelKeyOf('vendor/team-a/chat', 'mikka'), modelKeyOf('vendor/team-b/chat', 'mikka'))
  const key = modelKeyOf('anthropic/claude-opus-4.6', 'mikka')
  assert.equal(modelKeyOf('claude-opus-4-6', 'claude'), key)
  assert.equal(modelKeyOf('anthropic/claude-opus-4.6', 'custom', 'Team inference'), 'team inference/anthropic/claude-opus-4.6')
  const groups = (['hosted', 'shared', 'apiKey', 'subscription'] as const).map(kind => ({
    kind, options: [{ id: kind, modelId: 'claude-opus-4-6', modelKey: key, provider: 'anthropic' }],
  }))
  assert.deepEqual(orderedRouteGroups(groups).map(group => group.kind), ['subscription', 'apiKey', 'shared', 'hosted'])
  const [model] = groupModelOptions(groups)
  assert.deepEqual([model.key, model.name, model.routes.map(route => route.id)], [key, 'claude-opus-4-6', ['subscription', 'apiKey', 'shared', 'hosted']])
  const named = { kind: 'hosted' as const, options: [{ ...groups[0].options[0], name: 'Published name' }] }
  assert.equal(groupModelOptions([...groups.slice(1), named])[0].name, 'Published name')
})

test('Daybreak needs its own grant and combines with independently offered speed or Pro', async () => {
  const { NO_MODES, cyberAccessProgram, daybreakTierFor, daybreakTierFromProgram, modesFor, parseDaybreakAccess, supportedModes } = await import('./model-capabilities')
  const withDaybreak = resolveModelCapabilities({ speedModes: ['fast'], daybreak: 'blue' })
  assert.equal(supportedModes(withDaybreak, { ...NO_MODES, fast: true }), true)
  assert.equal(supportedModes(withDaybreak, { ...NO_MODES, daybreak: true }), true)
  assert.equal(supportedModes(withDaybreak, { ...NO_MODES, fast: true, daybreak: true }), true)
  const declared = resolveModelCapabilities({ daybreak: 'blue', pro: true })
  assert.equal(supportedModes(declared, { ...NO_MODES, pro: true, daybreak: true }), true)
  assert.equal(modesFor(withDaybreak, { pro: true }).pro, false)
  for (const request of [{ ultrafast: true }, { pro: true, fast: true }, { pro: true, fast: true, daybreak: true }]) {
    assert.equal(supportedModes(withDaybreak, { ...NO_MODES, ...request }), false)
  }
  assert.deepEqual(modesFor(withDaybreak, { ...NO_MODES, fast: true, daybreak: true }), { fast: true, ultrafast: false, pro: false, daybreak: true })

  const withoutDaybreak = resolveModelCapabilities({ speedModes: ['fast'] })
  assert.equal(supportedModes(withoutDaybreak, { ...NO_MODES, daybreak: true }), false)
  assert.deepEqual(modesFor(withoutDaybreak, { ...NO_MODES, fast: true, daybreak: true }), { fast: true, ultrafast: false, pro: false, daybreak: false })

  assert.equal(cyberAccessProgram('blue'), 'daybreak_blue')
  assert.equal(cyberAccessProgram('red'), 'daybreak_red')
  assert.equal(daybreakTierFromProgram('daybreak_blue'), 'blue')
  assert.equal(daybreakTierFromProgram('daybreak_red'), 'red')
  assert.equal(daybreakTierFromProgram('other'), undefined)

  const parsed = parseDaybreakAccess({
    checkedAt: '2026-11-26T00:00:00.000Z',
    granted: ['gpt-6-cyber', 'gpt-6.1-sol'],
    tiers: ['blue', 'red'],
    grants: [
      { tier: 'blue', granted: ['gpt-6.1-sol'] },
      { tier: 'red', granted: ['gpt-6-cyber'] },
    ],
  })
  assert.deepEqual(parsed, {
    checkedAt: '2026-11-26T00:00:00.000Z',
    granted: ['gpt-6-cyber', 'gpt-6.1-sol'],
    tiers: ['blue', 'red'],
    grants: [
      { tier: 'blue', granted: ['gpt-6.1-sol'] },
      { tier: 'red', granted: ['gpt-6-cyber'] },
    ],
  })
  assert.equal(parseDaybreakAccess({ granted: ['gpt-6-cyber'], tiers: ['green'] }), undefined)
  assert.equal(daybreakTierFor(parsed, 'gpt-6-cyber'), 'red')
  assert.equal(daybreakTierFor(parsed, 'gpt-6.1-sol'), 'blue')
  assert.equal(daybreakTierFor(parsed, 'gpt-5'), undefined)
})
