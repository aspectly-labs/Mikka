import assert from 'node:assert/strict'
import test from 'node:test'
import { messageReferences } from './composer-references'

const task = '11111111-1111-4111-8111-111111111111'
const run = '22222222-2222-4222-8222-222222222222'
const chat = '33333333-3333-4333-8333-333333333333'
const pr = 'https://github.com/acme/mikka/pull/2837'

test('a message lists its typed references with their places in the stored text', () => {
  const text = `Compare ${pr} with [[issue:${task}]] and continue in [[run:${run}]] or [[chat:${chat}]].`
  const references = messageReferences(text)
  assert.deepEqual(references.map(item => [item.type, item.id]), [['pr', pr], ['task', task], ['thread', run], ['chat', chat]])
  assert.deepEqual(references.map(({ offset, length }) => text.slice(offset, offset + length)), [
    pr, `[[issue:${task}]]`, `[[run:${run}]]`, `[[chat:${chat}]]`,
  ])
  // A bare id, a labelled link and another site's URL stay words.
  assert.deepEqual(messageReferences(`${task} [the PR](${pr}) https://github.com.example/a/b/pull/1`), [])
})
