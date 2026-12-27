import assert from 'node:assert/strict'
import test from 'node:test'
import { converterCompatibilityRequest } from './request.mjs'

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
