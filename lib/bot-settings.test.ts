// Bot settings aligned with Capy's Captain (decision 2026-11-19-2105): alias and legacy repository keys.
import assert from 'node:assert/strict'
import test from 'node:test'
import { botAliasSchema, botSettingsSchema, legacyRepositoryKey, slackBotAlias } from './bot-settings'
import { legacyRepositoryKey as scriptKey } from '../scripts/bot-environment-backfill.mjs'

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

test('a retired repository becomes an Environment key, the same in the app and the backfill', () => {
  const cases: [string | null, string | null][] = [
    ['Acme/Widgets', 'v2/github.com/acme/widgets'], ['acme/widgets.git', 'v2/github.com/acme/widgets'],
    ['v2/github.com/acme/widgets', 'v2/github.com/acme/widgets'], ['  ', null], [null, null], ['not a repo', null],
    ['v2/github.com/acme/../x', null], ['https://github.com/acme/widgets', null],
  ]
  for (const [input, key] of cases) {
    assert.equal(legacyRepositoryKey(input), key, String(input))
    assert.equal(scriptKey(input), key, `script: ${input}`)
  }
})
