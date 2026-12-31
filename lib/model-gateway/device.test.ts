import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { defaultModelConfigured } from '../default-model-config'
import { createDeviceModel, deviceProvider } from './device'
import { gatewayLiteLlm } from './config'

const device = {
  MIKKA_DEVICE_FOREMAN: '1', MIKKA_EDITION: 'community', MIKKA_LOCAL_MODEL: 'local/qwen:8b',
  MIKKA_LOCAL_MODEL_URL: 'http://127.0.0.1:11434/v1',
  MIKKA_LITELLM_URL: 'https://unreachable.invalid', MIKKA_LITELLM_MASTER_KEY: 'fixture',
}

test('device route is explicit, exclusive and rejects ambiguous addresses', () => {
  assert.equal(defaultModelConfigured(device), false)
  assert.equal(gatewayLiteLlm(device), null)
  assert.equal(deviceProvider({ ...device, MIKKA_DEVICE_FOREMAN: undefined }), null)
  assert.throws(() => deviceProvider({ ...device, MIKKA_EDITION: 'cloud' }))
  for (const address of ['http://example.test/v1', 'http://127.0.0.1:80/v1', 'http://key@127.0.0.1:11434/v1',
    'http://localhost:9999/v1', 'http://127.0.0.1:8080/v1?x', 'http://127.0.0.1:9999/foo/../v1']) {
    assert.throws(() => deviceProvider({ ...device, MIKKA_LOCAL_MODEL_URL: address }))
  }
  assert.throws(() => deviceProvider({ ...device, MIKKA_LOCAL_MODEL_URL: 'http://host.docker.internal:1234/v1' }))
})

test('the SDK uses the configured device model without hosted credentials, identity or fallback', async t => {
  const calls: { path?: string; auth?: string; body: Record<string, unknown> }[] = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const part of req) text += part
    calls.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(text) })
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      id: 'local-generation', model: device.MIKKA_LOCAL_MODEL, created: 1,
      choices: [{ index: 0, message: { role: 'assistant', content: 'local answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const baseURL = 'http://127.0.0.1:' + address.port + '/v1'
  const previous = new Map(Object.keys(device).map(key => [key, process.env[key]]))
  Object.assign(process.env, device, { MIKKA_LOCAL_MODEL_URL: baseURL })
  t.after(() => {
    if (server.listening) server.close()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const request = { prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Question' }] }] }
  const result = await createDeviceModel(device.MIKKA_LOCAL_MODEL).doGenerate({
    ...request, headers: { Authorization: 'test-sentinel' },
  })
  assert.equal(result.response?.id, 'local-generation')
  assert.equal(result.content[0]?.type, 'text')
  assert.equal(calls.length, 1)
  for (const { path, auth, body } of calls) {
    assert.equal(path, '/v1/chat/completions')
    assert.equal(auth, undefined)
    assert.equal(body.user, undefined)
    assert.equal(body.model, device.MIKKA_LOCAL_MODEL)
  }
  assert.throws(() => createDeviceModel('openai/other'))
  server.close()
  await once(server, 'close')
  const urls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    urls.push(String(url))
    throw new Error('offline')
  })
  await assert.rejects(async () => createDeviceModel(device.MIKKA_LOCAL_MODEL).doGenerate(request), /offline/)
  assert.deepEqual(urls, [baseURL + '/chat/completions'])
})
