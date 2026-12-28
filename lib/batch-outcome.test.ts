import assert from 'node:assert/strict'
import test from 'node:test'
import { planInvitations } from './batch-outcome'

test('one link per new address, with an ordered outcome for every occurrence', () => {
  const first = 'first@example.invalid', member = 'member@example.invalid', last = 'last@example.invalid'
  const { response: { data, outcomes }, hashes } = planInvitations([first, member, first, last, member, first], new Set([member]))
  assert.deepEqual(data.map(link => link.email), [first, last])
  assert.deepEqual([...hashes.keys()], [first, last])
  const duplicate = { email: first, created: false, reason: 'duplicate' }
  const existing = { email: member, created: false, reason: 'alreadyMember' }
  assert.deepEqual(outcomes, [
    { ...data[0], created: true }, existing, duplicate, { ...data[1], created: true }, existing, duplicate,
  ])
  assert.notEqual(data[0].path, data[1].path)
  for (const { path } of data) assert.match(path, /^\/invite\/[a-f0-9]{64}$/)
})

test('an empty plan has no links or writes', () => {
  assert.deepEqual(planInvitations([], new Set()), { response: { data: [], outcomes: [] }, hashes: new Map() })
})
