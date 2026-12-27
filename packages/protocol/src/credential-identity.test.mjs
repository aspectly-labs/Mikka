import assert from 'node:assert/strict'
import test from 'node:test'
import { cloudflareCredentialToken, credentialRuntimeEnvironment } from './credential-identity.ts'

test('runtime selection requires the Cloudflare protocol and a deployment label', () => {
  assert.equal(credentialRuntimeEnvironment({}), null)
  for (const environment of ['preview', 'production', 'customer_stage']) {
    assert.equal(credentialRuntimeEnvironment({ CREDENTIAL_RUNTIME: 'cloudflare', CREDENTIAL_ENVIRONMENT: environment }), environment)
  }
  for (const env of [{ CREDENTIAL_RUNTIME: 'other' }, { CREDENTIAL_RUNTIME: 'cloudflare' },
    { CREDENTIAL_RUNTIME: 'cloudflare', CREDENTIAL_ENVIRONMENT: '' },
    { CREDENTIAL_RUNTIME: 'cloudflare', CREDENTIAL_ENVIRONMENT: 42 }]) assert.throws(() => credentialRuntimeEnvironment(env))
})

test('the private identity response has a streaming size bound and requires a JWT', async t => {
  const env = { CREDENTIAL_RUNTIME: 'cloudflare', CREDENTIAL_ENVIRONMENT: 'production' }
  for (const body of ['{}', '{"token":"opaque"}', JSON.stringify({ token: 'a'.repeat(16_385) })]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(body))
    await assert.rejects(cloudflareCredentialToken(env))
    t.mock.restoreAll()
  }
})
