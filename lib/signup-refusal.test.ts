import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyTurnstile } from './abuse/signup'
import { toMikkaErrorContract } from './primitives/error-contract'

test('Turnstile refuses missing and oversized proof before contacting the provider', async () => {
  const env = { TURNSTILE_SECRET_KEY: 'fixture' }
  for (const token of [undefined, '', 'x'.repeat(2049)]) {
    await assert.rejects(verifyTurnstile(token, env, async () => assert.fail('unexpected request')), /TURNSTILE_REQUIRED/)
  }
  await assert.rejects(
    verifyTurnstile('x'.repeat(2048), env, async () => Response.json({ success: false })),
    /TURNSTILE_INVALID/,
  )
})

test('signup refusals retain their server error classification', () => {
  assert.equal(toMikkaErrorContract({ code: 'DISPOSABLE_EMAIL', status: 400 }).code, 'VALIDATION_ERROR')
  assert.equal(toMikkaErrorContract({ code: 'EMAIL_ALREADY_REGISTERED', status: 422 }).code, 'RESOURCE_CONFLICT')
  assert.equal(toMikkaErrorContract({ status: 429 }).code, 'RATE_LIMITED')
})

test('wrong password and unknown email return the same sign-in action', () => {
  for (const code of ['INVALID_EMAIL_OR_PASSWORD', 'USER_EMAIL_NOT_FOUND', undefined]) {
    const refusal = toMikkaErrorContract({ code, status: 401 })
    assert.equal(refusal.code, 'AUTH_REQUIRED')
    assert.equal(refusal.primaryAction.kind, 'sign_in')
  }
})
