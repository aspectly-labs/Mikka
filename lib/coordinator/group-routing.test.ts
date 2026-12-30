import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addsNothing, followUpInstructions, mentionRoute, UnknownMentionError } from './group-routing'

const members = [
  { id: 'lead', name: 'Tech Lead', description: 'Plans and reviews architecture' },
  { id: 'ui', name: 'UI Designer', description: 'Layouts, visuals, interaction' },
  { id: 'infra', name: 'Backend & Infra', description: 'Databases, deploys, CI' },
]

test('an @mention goes straight to that agent, in mention order', () => {
  assert.deepEqual(mentionRoute({ text: 'hi', mentions: ['ui', 'infra', 'ui'] }, members), { by: 'mention', responders: ['ui', 'infra'] })
  assert.equal(mentionRoute({ text: 'hi', mentions: [] }, members), null)
})

test('mentioning a non-member is an error', () => {
  assert.throws(() => mentionRoute({ text: 'hi', mentions: ['ghost'] }, members), UnknownMentionError)
})

test('later members add only what is new, or stay silent', () => {
  assert.equal(followUpInstructions([]), '')
  assert.match(followUpInstructions([{ author: 'UI Designer', text: 'Use a sheet' }]), /UI Designer: Use a sheet[\s\S]*\[nothing to add\]/)
  assert.ok(addsNothing(' [nothing to add]\n'))
  assert.ok(!addsNothing('One more thing'))
})
