import assert from 'node:assert/strict'
import test from 'node:test'
import { readFormDataResult, readJsonBodyResult } from './http-body'

test('readJsonBodyResult returns ok value for valid JSON and typed failure for malformed or empty bodies', async () => {
  const valid = new Request('https://mikka.test/api/example', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'readAll', count: 3 }),
  })
  assert.deepEqual(await readJsonBodyResult(valid), {
    ok: true,
    value: { action: 'readAll', count: 3 },
  })

  const malformed = new Request('https://mikka.test/api/example', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{bad json',
  })
  const malformedResult = await readJsonBodyResult(malformed)
  assert.equal(malformedResult.ok, false)
  assert.ok(malformedResult.error instanceof SyntaxError)

  const empty = new Request('https://mikka.test/api/example', { method: 'POST' })
  const emptyResult = await readJsonBodyResult(empty)
  assert.equal(emptyResult.ok, false)
  assert.ok(emptyResult.error instanceof Error)
})

test('readFormDataResult returns ok FormData for valid payloads and typed failure for malformed bodies', async () => {
  const valid = new Request('https://mikka.test/api/mobile/open', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'csrf=token-123',
  })
  const okResult = await readFormDataResult(valid)
  assert.equal(okResult.ok, true)
  if (okResult.ok) {
    assert.equal(okResult.value.get('csrf'), 'token-123')
  }

  const malformed = new Response('not-a-multipart-payload', {
    headers: { 'content-type': 'multipart/form-data; boundary=missing' },
  })
  const failed = await readFormDataResult(malformed)
  assert.equal(failed.ok, false)
  assert.ok(failed.error instanceof Error)
})
