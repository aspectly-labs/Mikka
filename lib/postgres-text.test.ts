import test from 'node:test'
import assert from 'node:assert/strict'
import { postgresText } from './postgres-text'

test('postgresText removes NUL and lone surrogates without breaking valid unicode', () => {
  assert.equal(postgresText('a\0b'), 'a�b')
  assert.equal(postgresText('bad \uD800 trailing'), 'bad � trailing')
  assert.equal(postgresText('bad \uDC00 leading'), 'bad � leading')
  assert.equal(postgresText('valid 🚀 unicode'), 'valid 🚀 unicode')
})
