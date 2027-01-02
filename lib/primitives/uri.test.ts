import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeUriComponentResult } from './uri'

test('decodeUriComponentResult decodes valid percent-encoded strings', () => {
  const result = decodeUriComponentResult('San%20Francisco%2C%20CA')
  assert.deepEqual(result, { ok: true, value: 'San Francisco, CA' })
})

test('decodeUriComponentResult returns ok:false with URIError for malformed percent escapes', () => {
  const result = decodeUriComponentResult('%E0%A4%A')
  assert.equal(result.ok, false)
  assert.ok(result.error instanceof URIError)
})
