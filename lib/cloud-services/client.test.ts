import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { cloudEndpoint, cloudServiceUrl, selfHostedAddress } from './config'
import { CloudServiceError } from './errors'
import { cloudJson, parseCloudToken, readCloudJson } from './transport'

test('configured service and callback preserve the exact authority and mount', () => {
  const origin = 'https://self.example'
  const own = `${origin}/mikka/cloud`
  const env = { BETTER_AUTH_URL: origin }
  assert.equal(cloudServiceUrl(env), own)
  assert.equal(cloudServiceUrl({ ...env, MIKKA_EDITION: 'community', MIKKA_CLOUD_URL: own }), own)
  assert.equal(cloudServiceUrl({ MIKKA_EDITION: 'cloud' }), 'https://app.aspectlylabs.com/mikka/cloud')
  for (const address of ['https://app.aspectlylabs.com/mikka/cloud', 'https://other.example/mikka/cloud', 'https://self.example/other', 'http://127.0.0.1:9999']) {
    assert.throws(() => cloudServiceUrl({ ...env, MIKKA_CLOUD_URL: address }), { code: 'cloud_invalid_request' })
  }
  assert.equal(cloudServiceUrl({ BETTER_AUTH_URL: 'http://localhost:3100', MIKKA_CLOUD_URL: 'http://127.0.0.1:3200/cloud' }), 'http://127.0.0.1:3200/cloud')
  assert.deepEqual(selfHostedAddress({ BETTER_AUTH_URL: 'https://self.example', MIKKA_BASE_PATH: '/mikka' }), { origin: 'https://self.example', basePath: '/mikka', redirectUri: 'https://self.example/mikka/api/cloud/callback' })
  for (const address of ['https://user:password@self.example', 'https://self.example/mikka', 'http://not-loopback.example', 'https://self.example?next=elsewhere', 'data:text/plain,hello']) assert.throws(() => selfHostedAddress({ BETTER_AUTH_URL: address }), { code: 'cloud_invalid_request' })
  for (const path of ['//attacker.example/token', '/v1/../token', 'https://attacker.example', '/v1/%2e%2e']) assert.throws(() => cloudEndpoint('https://cloud.example', path))
  assert.equal(cloudEndpoint('https://cloud.example/mikka/cloud', '/oauth/token'), 'https://cloud.example/mikka/cloud/oauth/token')
})

test('real HTTP token exchange is form-encoded and rejects redirects, unbounded bodies and malformed grants', async t => {
  const seen: { path: string; contentType: string | undefined; body: string }[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
    seen.push({ path: request.url!, contentType: request.headers['content-type'], body: Buffer.concat(chunks).toString() })
    if (request.url!.endsWith('/redirect')) { response.writeHead(302, { location: '/should-not-follow' }); response.end(); return }
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() }))
  const address = server.address() as { port: number }, origin = `http://127.0.0.1:${address.port}`
  assert.deepEqual(await cloudJson(origin, '/oauth/token', new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'synthetic-opaque-value' })), { ok: true })
  assert.equal(seen[0].contentType, 'application/x-www-form-urlencoded')
  assert.equal(new URLSearchParams(seen[0].body).get('refresh_token'), 'synthetic-opaque-value')
  await assert.rejects(cloudJson(origin, '/redirect', {}), { code: 'cloud_unavailable', detail: 'network' })
  assert.equal(seen.some(item => item.path === '/should-not-follow'), false)
  await assert.rejects(readCloudJson(new Response('x'.repeat(65 * 1024))), { code: 'cloud_unavailable' })
  await assert.rejects(readCloudJson(Response.json({ code: 'cloud_server_revoked', error: 'invalid_token' }, { status: 401 })), { code: 'cloud_server_revoked' })
  const response = { access_token: 'a'.repeat(128), token_type: 'Bearer', expires_in: 3600, scope: 'github models', server_id: 'server', workspace_id: 'workspace', subject: 'user:person', grant_type: 'user', refresh_token: 'r'.repeat(43) }
  assert.equal(parseCloudToken(response, 'server', 1000).expiresAt, 3_601_000)
  for (const invalid of [{ ...response, server_id: 'other' }, { ...response, expires_in: 7200 }, { ...response, scope: 'github root' }, { ...response, refresh_token: undefined }]) assert.throws(() => parseCloudToken(invalid, 'server'), { code: 'cloud_unavailable' })
})

test('provider errors reject inherited names and non-string codes', async () => {
  for (const code of ['__proto__', 'constructor', 'toString', ['cloud_server_revoked']]) {
    await assert.rejects(readCloudJson(Response.json({ code }, { status: 401 })), { code: 'cloud_unavailable', detail: 'response' })
  }
})

test('provider errors retain causes without exposing upstream response text', async () => {
  const cause = new Error('secret-bearing provider failure')
  await assert.rejects(cloudJson('https://cloud.example', '/oauth/token', {}, async () => { throw cause }), (error: unknown) => {
    assert.ok(error instanceof CloudServiceError); assert.equal(error.cause, cause); assert.ok(!error.message.includes('secret-bearing')); return true
  })
})
