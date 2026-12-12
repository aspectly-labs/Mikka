import assert from 'node:assert/strict'
import test from 'node:test'
import { converterCompatibilityRequest, converterRequest } from './request.mjs'

const origin = 'https://litellm.internal'
const id = 'gen_01ARZ3NDEKTSV4RRFFQ69G5FAV'
const generation = '/v1/mikka/gateway-generation'
const managed = '/v1/mikka/managed-search/haiku'

test('the Gateway receipt converter accepts only one canonical generation ID', () => {
  const url = `${generation}?id=${id}`
  assert.equal(converterRequest(new Request(origin + url))?.url, 'http://litellm' + url)
  for (const path of [generation, `${generation}?ID=${id}`, `${generation}?id=${id}&id=${id}`,
    `${generation}?id=${id}&target=https://example.test`, `${generation}?id=${id}%0A`, `${generation}?id=${id.toLowerCase()}`,
    `${generation}?id=gen_81ARZ3NDEKTSV4RRFFQ69G5FAV`, `${generation}?id=${id}&`, `${generation}?id=%67${id.slice(1)}`,
    `/v1/mikka/catalog?id=${id}`, `/v1/generation?id=${id}`]) {
    assert.equal(converterRequest(new Request(origin + path)), null, path)
  }
  assert.equal(converterRequest(new Request(origin + url, { method: 'POST' })), null)
})

test('the private Gateway inference routes accept fixed POST paths without queries', () => {
  for (const mode of ['stream', 'generate']) {
    const path = `${managed}/${mode}/language-model`
    assert.equal(converterRequest(new Request(origin + path, { method: 'POST' }))?.url, 'http://litellm' + path)
    assert.equal(converterRequest(new Request(origin + path)), null)
    assert.equal(converterRequest(new Request(origin + path + '?override=1', { method: 'POST' })), null)
  }
})

test('the LiteLLM service exposes only model routes', () => {
  const forwarded = converterRequest(new Request('https://anything.example/v1/responses', { method: 'POST', body: '{}' }))
  assert.equal(forwarded.url, 'http://litellm/v1/responses')
  for (const [path, method] of [['/v1/mikka/catalog', 'POST'], ['/v1/responses', 'GET'], ['/v1/responses?debug=1', 'POST'], ['/health', 'GET']]) {
    assert.equal(converterRequest(new Request('https://anything.example' + path, { method, body: method === 'POST' ? '{}' : undefined })), null)
  }
})

test('the shared converter reshapes only the currently serving API’s legacy BYOK request', async () => {
  const url = 'http://litellm/v1/responses'
  const payload = { model: 'openai/provider/nested', api_key: 'person-fixture', api_base: 'https://provider.example/v1', input: 'hi' }
  const request = (headers, body = payload) => new Request(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  const legacy = await converterCompatibilityRequest(request({ authorization: 'Bearer master', 'content-length': '50' },
    { ...payload, custom_llm_provider: 'malicious', fallbacks: ['mikka-title'], mock_response: 'untrusted' }))
  assert.deepEqual(await legacy.json(), { ...payload, model: 'openai/chat_completions/openai/provider/nested',
    custom_llm_provider: 'openai', disable_fallbacks: true, num_retries: 0 })
  assert.equal(legacy.headers.get('content-length'), null)
  const modern = request({ 'x-litellm-api-key': 'Bearer master' }, { ...payload, model: 'openai/provider/nested' })
  assert.equal(await converterCompatibilityRequest(modern), modern)
  const noCredential = request({ authorization: 'Bearer master' }, { model: 'mikka-decision' })
  assert.equal(await converterCompatibilityRequest(noCredential), noCredential)
})

const liveUrl = process.env.MIKKA_LITELLM_TEST_URL, liveMasterKey = process.env.MIKKA_LITELLM_TEST_MASTER_KEY, liveProvider = process.env.MIKKA_LITELLM_TEST_PROVIDER
const liveSkip = !liveUrl || !liveMasterKey || !liveProvider

test('the serving API keeps BYOK working while the shared converter is upgraded', { skip: liveSkip }, async () => {
  const request = new Request(liveUrl + '/v1/messages', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + liveMasterKey, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'zai/glm-5', api_base: liveProvider, api_key: 'sk-person-key', max_tokens: 50,
      stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  })
  const response = await fetch(await converterCompatibilityRequest(request))
  assert.equal(response.status, 200)
  assert.match(await response.text(), /message_delta/)
})
