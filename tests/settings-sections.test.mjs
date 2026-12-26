import assert from 'node:assert/strict'
import test from 'node:test'
import { isSettingsSectionParam } from '../lib/settings-sections.ts'

test('desktop sign-in returns accept current settings and legacy section names', () => {
  for (const id of ['preferences', 'security', 'mcp', 'skills-mcp', 'developer', 'members', 'teams', 'billing', 'cloud', 'profile', 'devices', 'workspace', 'bots']) {
    assert.equal(isSettingsSectionParam(id), true, id)
  }
})

test('withheld, retired and unknown section names cannot be used for sign-in returns', () => {
  for (const id of ['review-repositories', 'review-config', 'referrals', 'experiments', 'cloud-credentials', 'bot-permissions', 'unknown', 'constructor']) {
    assert.equal(isSettingsSectionParam(id), false, id)
  }
})
