import { test } from 'node:test'
import assert from 'node:assert/strict'
import { COORDINATOR_MODEL, TITLE_MODEL } from './model'

test('built-in coordinator model aliases remain stable', () => {
  assert.equal(COORDINATOR_MODEL, 'mikka-default')
  assert.equal(TITLE_MODEL, 'mikka-title')
})
