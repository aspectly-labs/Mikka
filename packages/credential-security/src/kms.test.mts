import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  const modules: Record<string, string> = {
    '@vercel/oidc': 'export async function getVercelOidcToken() { return "vercel.fixture.token" }',
    aws4fetch: 'export class AwsClient { constructor(options) { this.options = options } }',
  }
  if (modules[specifier]) return { url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]), shortCircuit: true }
  return nextResolve(specifier, context)
} })
const { assumeVercelRole, localKms, open, seal, sealSession } = await import('./kms.ts')
hooks.deregister()

test('local envelope keys bind owner, credential, origin and payload purpose', async () => {
  const env = { CREDENTIAL_MASTER_KEY: randomBytes(32).toString('base64') }
  const app = localKms('app', env), broker = localKms('broker', env)
  const context = { userId: 'owner', credentialId: 'credential', origin: 'https://login.example.test' }
  const secret = Buffer.from('synthetic-password')
  const envelope = await seal(app, context, secret)
  assert.ok(secret.every(byte => byte === 0))
  assert.equal(envelope.wrappedDek.startsWith('local:v1:'), true)
  const opened = await open(broker, context, envelope)
  assert.equal(opened.toString(), 'synthetic-password'); opened.fill(0)
  for (const other of [{ ...context, userId: 'other' }, { ...context, credentialId: 'other' }, { ...context, origin: 'https://other.test' }]) {
    await assert.rejects(open(broker, other, envelope), { code: 'credential_unavailable' })
  }
  const tampered = { ...envelope, wrappedDek: envelope.wrappedDek.slice(0, -5) + 'AAAAA' }
  await assert.rejects(open(broker, context, tampered))
  await assert.rejects(open(localKms('broker', { CREDENTIAL_MASTER_KEY: randomBytes(32).toString('base64') }), context, envelope))
  await assert.rejects(open(broker, context, envelope, 'session'))
  const session = await sealSession(broker, context, envelope.wrappedDek, Buffer.from('{"cookies":[]}'))
  const snapshot = await open(broker, context, session, 'session')
  assert.equal(snapshot.toString(), '{"cookies":[]}'); snapshot.fill(0)
  await assert.rejects(open(app, context, envelope))
  await assert.rejects(broker.generate(context))
})

test('missing and noncanonical local master keys fail without provider access', async () => {
  for (const key of ['', 'not-base64', randomBytes(16).toString('base64'), randomBytes(32).toString('base64') + '\n']) {
    await assert.rejects(localKms('app', { CREDENTIAL_MASTER_KEY: key }).generate({ userId: 'u', credentialId: 'c', origin: 'https://example.test' }))
  }
})

function roleEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    CREDENTIAL_RUNTIME: 'cloudflare', CREDENTIAL_ENVIRONMENT: 'preview',
    CREDENTIAL_APP_ROLE_ARN: 'arn:aws:iam::123456789012:role/mikka-credential-app-preview',
    ...overrides,
  }
}

test('the real STS exchange uses the private runtime token and requests exactly 900 seconds for its own role', async t => {
  const env = roleEnv()
  const requests: { url: unknown; init?: RequestInit }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url, init })
    if (url === 'https://identity.internal/token') return Response.json({ token: 'cloudflare.fixture.token' })
    return new Response('<Credentials><AccessKeyId>fixture-access</AccessKeyId><SecretAccessKey>fixture-secret</SecretAccessKey><SessionToken>fixture-session</SessionToken></Credentials>')
  })
  await assumeVercelRole('app', env)
  assert.deepEqual(requests.map(request => request.url), ['https://identity.internal/token', 'https://sts.amazonaws.com/'])
  assert.equal(requests[0].init?.method, 'POST')
  assert.equal(requests[0].init?.body, undefined)
  assert.equal(requests[0].init?.headers, undefined)
  assert.equal(requests[0].init?.redirect, 'error')
  assert.equal(requests[0].init?.cache, 'no-store')
  assert.deepEqual(Object.fromEntries(requests[1].init?.body as URLSearchParams), {
    Action: 'AssumeRoleWithWebIdentity', Version: '2011-06-15',
    RoleArn: env.CREDENTIAL_APP_ROLE_ARN, RoleSessionName: 'mikka-credential-app',
    DurationSeconds: '900', WebIdentityToken: 'cloudflare.fixture.token',
  })
  await assert.rejects(assumeVercelRole('broker', env), { code: 'credential_unavailable' })
  assert.equal(requests.length, 2)
})

test('legacy deployments retain the Vercel exchange when the Cloudflare runtime is absent', async t => {
  const env = roleEnv()
  delete env.CREDENTIAL_RUNTIME
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(url, 'https://sts.amazonaws.com/')
    assert.equal((init?.body as URLSearchParams).get('WebIdentityToken'), 'vercel.fixture.token')
    return new Response('<AccessKeyId>fixture</AccessKeyId><SecretAccessKey>fixture</SecretAccessKey><SessionToken>fixture</SessionToken>')
  })
  await assumeVercelRole('app', env)
})

test('identity failures never fall through to Vercel or expose provider bodies', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    calls++
    assert.equal(url, 'https://identity.internal/token')
    return new Response('sensitive-provider-body', { status: 503 })
  })
  await assert.rejects(assumeVercelRole('app', roleEnv()), (error: unknown) => error instanceof Error && error.message === 'credential_unavailable' && (error as { cause?: unknown }).cause === undefined)
  assert.equal(calls, 1)
})
