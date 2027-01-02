import assert from 'node:assert/strict'
import test from 'node:test'
import { parseJsonResult } from './json'

test('parseJsonResult returns parsed value on valid JSON and typed error on malformed text', () => {
  assert.deepEqual(parseJsonResult('{"a":1,"b":["x"]}'), {
    ok: true,
    value: { a: 1, b: ['x'] },
  })
  assert.deepEqual(parseJsonResult('null'), { ok: true, value: null })

  const truncated = parseJsonResult('{"key":"truncated')
  assert.equal(truncated.ok, false)
  assert.ok(truncated.error instanceof SyntaxError)

  const empty = parseJsonResult('')
  assert.equal(empty.ok, false)
  assert.ok(empty.error instanceof SyntaxError)
})
