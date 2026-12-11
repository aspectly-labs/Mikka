import assert from 'node:assert/strict'
import { test } from 'vitest'
import { assertSameOrigin, canonicalOrigin, CredentialError, otpSchema, submitSchema } from './credential-contracts'
import { checkCredentialRequest, credentialBody, credentialFailure, privateHeaders } from './credential-http'

test('exact HTTPS origin rejects userinfo and IDNA confusables without restricting browsing', () => {
  assert.equal(canonicalOrigin('https://EXAMPLE.com/login'), 'https://example.com')
  assertSameOrigin('https://example.com:443/login', 'https://example.com')
  for (const url of ['http://example.com', 'https://user:pass@example.com', 'https://example.com.', 'javascript:alert(1)']) assert.throws(() => canonicalOrigin(url))
  for (const url of ['https://example.com.evil.test', 'https://ｅxamplе.com', 'https://example.com:444', 'https://sub.example.com']) assert.throws(() => assertSameOrigin(url, 'https://example.com'))
})

test('submission and OTP schemas reject caller-specified identifiers, control characters and excess fields', () => {
  const input = { nonce: 'a'.repeat(43), origin: 'https://example.com', username: 'test', password: 'test-password' }
  assert(submitSchema.safeParse(input).success)
  for (const additional of [{ userId: 'b' }, { credentialId: 'forged' }, { lease: 'replay' }]) assert(!submitSchema.safeParse({ ...input, ...additional }).success)
  for (const password of ['a\rb', 'a\nb', 'a\0b']) assert(!submitSchema.safeParse({ ...input, password }).success)
  assert(otpSchema.safeParse({ nonce: 'a'.repeat(43), origin: 'https://example.com', code: '123456' }).success)
  assert(!otpSchema.safeParse({ nonce: 'a'.repeat(43), origin: 'https://example.com', code: '123456', credentialId: 'forged' }).success)
})

test('CSRF requires exact origin, dedicated header and non-cross-site metadata', () => {
  const request = (headers: Record<string, string>) => new Request('https://app.example/api/credentials', { method: 'POST', headers })
  checkCredentialRequest(request({ origin: 'https://app.example', 'x-mikka-credential': '1' }))
  const rejected: Record<string, string>[] = [{ origin: 'https://evil.example', 'x-mikka-credential': '1' }, { origin: 'https://app.example' }, { origin: 'https://app.example', 'x-mikka-credential': '1', 'sec-fetch-site': 'cross-site' }]
  for (const headers of rejected) assert.throws(() => checkCredentialRequest(request(headers)))
})

test('actual streaming payload limit applies without content-length', async () => {
  await assert.rejects(credentialBody(new Request('https://app.example', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'x'.repeat(13000) }) })), (error: unknown) => error instanceof CredentialError && error.status === 413)
  assert.deepEqual(await credentialBody(new Request('https://app.example', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"ok":true}' })), { ok: true })
})

test('private failure response preserves headers without leaking provider detail', async () => {
  const failure = credentialFailure(new Error('test-secret'))
  assert.equal(failure.status, 503)
  assert.equal(failure.headers.get('cache-control'), privateHeaders['Cache-Control'])
  assert.equal(failure.headers.get('referrer-policy'), 'no-referrer')
  assert.equal((await failure.text()).includes('test-secret'), false)
})
