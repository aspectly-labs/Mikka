// Bot settings aligned with Capy's Captain (decision 2026-11-19-2105): alias.
import assert from 'node:assert/strict'
import test from 'node:test'
import { botAliasSchema, botSettingsSchema, slackBotAlias } from './bot-settings'

test('an alias is 1–32 lowercase characters and Slack finds it as bot=<alias>', () => {
  assert.equal(botAliasSchema.parse('  Release-Bot '), 'release-bot')
  for (const bad of ['', '-x', 'a b', 'x'.repeat(33), 'émoji']) assert.equal(botAliasSchema.safeParse(bad).success, false, bad)
  assert.equal(botAliasSchema.parse('x'.repeat(32)), 'x'.repeat(32))
  assert.equal(slackBotAlias('<@U123> bot=Release_1 please ship'), 'release_1')
  assert.equal(slackBotAlias('bot=reviewer.'), 'reviewer')
  assert.equal(slackBotAlias('robot=reviewer'), null)
  assert.equal(slackBotAlias('no alias here'), null)
  assert.equal(slackBotAlias(undefined), null)
  assert.equal(botSettingsSchema.safeParse({ promote: true }).success, false, 'unknown settings are refused')
})
