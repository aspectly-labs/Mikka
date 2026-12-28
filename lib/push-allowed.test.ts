import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DND_DAYS, NOTIFICATION_SOUNDS } from './push-allowed'
import { SETTINGS_REGISTRY, parseSettingsPatch, resolveSettingValue, settingsSchema } from './settings/registry'

const WS_C_KEYS = [
  'memoryAutoApprove',
  'dndEnabled',
  'dndStart',
  'dndEnd',
  'dndDays',
  'notifyMobileDecide',
  'notifyMobileReview',
  'notifyMobileFinished',
  'notifyMobileBriefing',
  'notifyDesktopDecide',
  'notifyDesktopReview',
  'notifyDesktopFinished',
  'notifyDesktopBriefing',
  'notifyEmailInvitations',
  'notificationSound',
] as const

test('every WS-C personal setting resolves null -> default and explicit override -> personal without workspace leakage', () => {
  const sampleOverrides: Record<(typeof WS_C_KEYS)[number], boolean | string | string[]> = {
    memoryAutoApprove: true,
    dndEnabled: true,
    dndStart: '21:30',
    dndEnd: '07:15',
    dndDays: ['mon', 'tue', 'wed', 'thu', 'fri'],
    notifyMobileDecide: false,
    notifyMobileReview: false,
    notifyMobileFinished: false,
    notifyMobileBriefing: false,
    notifyDesktopDecide: false,
    notifyDesktopReview: false,
    notifyDesktopFinished: false,
    notifyDesktopBriefing: false,
    notifyEmailInvitations: false,
    notificationSound: 'chime',
  }

  for (const key of WS_C_KEYS) {
    const def = SETTINGS_REGISTRY[key]
    assert.deepEqual(resolveSettingValue(key, null, null), { value: def.defaultValue, source: 'default' }, `${key} null falls back to default`)
    // Personal-only settings ignore any hypothetical workspace value.
    assert.deepEqual(resolveSettingValue(key, null, sampleOverrides[key]), { value: def.defaultValue, source: 'default' }, `${key} ignores workspace value`)
    assert.deepEqual(resolveSettingValue(key, sampleOverrides[key], null), { value: sampleOverrides[key], source: 'personal' }, `${key} explicit override resolves as personal`)
    // Explicit false / empty array still resolves as personal override, never default.
    if (def.type === 'boolean') {
      assert.deepEqual(resolveSettingValue(key, false, null), { value: false, source: 'personal' })
      assert.deepEqual(resolveSettingValue(key, true, null), { value: true, source: 'personal' })
    }
  }
  assert.deepEqual(resolveSettingValue('dndDays', [], null), { value: [], source: 'personal' })

  const schema = settingsSchema()
  for (const key of WS_C_KEYS) {
    const entry = schema.find(item => item.key === key)
    assert.ok(entry, `${key} is in settingsSchema`)
    assert.deepEqual(entry.scope, ['personal'])
    assert.deepEqual(entry.writeAccess, { personal: 'owner' })
    assert.equal(entry.page, key === 'memoryAutoApprove' ? 'instructions' : 'notifications')
    assert.equal(entry.group, key === 'memoryAutoApprove' ? 'memory' : 'notifications')
    assert.ok(entry.label.en.length > 0 && entry.label['zh-CN'].length > 0)
  }
})

test('parseSettingsPatch validates HH:mm, weekday arrays, sound presets, and rejects workspace writes', () => {
  for (const key of WS_C_KEYS) {
    assert.throws(() => parseSettingsPatch('workspace', { values: { [key]: SETTINGS_REGISTRY[key].defaultValue } }), `${key} rejects workspace scope`)
  }
  for (const badTime of ['8:00', '24:00', '22:60', '22:00:00', 'night', 2200]) {
    assert.throws(() => parseSettingsPatch('personal', { values: { dndStart: badTime } }))
    assert.throws(() => parseSettingsPatch('personal', { values: { dndEnd: badTime } }))
  }
  for (const badDays of [['monday'], ['mon', 'mon'], 'mon', [1]]) {
    assert.throws(() => parseSettingsPatch('personal', { values: { dndDays: badDays } }))
  }
  for (const badSound of ['custom.mp3', 'loud', '', false, 42]) {
    assert.throws(() => parseSettingsPatch('personal', { values: { notificationSound: badSound } }))
  }
  for (const sound of NOTIFICATION_SOUNDS) {
    assert.deepEqual(parseSettingsPatch('personal', { values: { notificationSound: sound } }), { notificationSound: sound })
  }
  assert.deepEqual(
    parseSettingsPatch('personal', { values: { dndEnabled: true, dndStart: '00:00', dndEnd: '23:59', dndDays: [...DND_DAYS], memoryAutoApprove: null } }),
    { dndEnabled: true, dndStart: '00:00', dndEnd: '23:59', dndDays: [...DND_DAYS], memoryAutoApprove: null },
  )
})
