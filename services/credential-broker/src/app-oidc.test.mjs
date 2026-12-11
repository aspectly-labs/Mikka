import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@vercel/oidc') {
    return { url: 'data:text/javascript,' + encodeURIComponent('export async function verifyVercelOidcToken() { throw globalThis.__oidcVerifyFailure ?? new Error("fixture OIDC verification failure") }'), shortCircuit: true }
  }
  return nextResolve(specifier, context)
} })
const { verifyAppOidc } = await import('./app-oidc.ts')
hooks.deregister()

test('Vercel OIDC verification failures retain their cause behind the safe credential error', async t => {
  const providerError = new Error('sensitive OIDC provider details')
  globalThis.__oidcVerifyFailure = providerError
  t.after(() => { delete globalThis.__oidcVerifyFailure })
  await assert.rejects(verifyAppOidc('fixture-token', 'preview'), error =>
    error.code === 'credential_denied' && error.status === 403 && error.message === 'credential_denied' && error.cause === providerError)
})
