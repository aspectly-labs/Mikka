import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computerEventCursor } from './event-page'

test('event cursors preserve bigint precision and reject noncanonical or out-of-range values', () => {
  for (const value of ['0', '9007199254740993', '9223372036854775807']) assert.equal(computerEventCursor(value), value)
  for (const value of ['', '-1', '01', '1.2', '9223372036854775808', '1e3', null, 1]) assert.equal(computerEventCursor(value), null)
})
