import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computerEventCursor, computerEventPage } from './event-page'

test('cursor pages preserve bigint precision and reject regressions, non-progressing continuations and oversized batches', () => {
  for (const value of ['0', '9007199254740993', '9223372036854775807']) assert.equal(computerEventCursor(value), value)
  for (const value of ['', '-1', '01', '1.2', '9223372036854775808', '1e3', null, 1]) assert.equal(computerEventCursor(value), null)
  const valid = { events: [{ id: '9007199254740994', data: 'fresh' }], cursor: '9007199254740994', hasMore: false }
  assert.equal(computerEventPage(valid, '9007199254740993'), valid)
  for (const invalid of [
    { ...valid, cursor: '9007199254740993' },
    { ...valid, events: [valid.events[0], valid.events[0]] },
    { events: [], cursor: '9007199254740993', hasMore: true },
    { ...valid, events: Array(101).fill(valid.events[0]) },
  ]) assert.equal(computerEventPage(invalid, '9007199254740993'), null)
})
