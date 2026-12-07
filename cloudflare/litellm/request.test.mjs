import assert from 'node:assert/strict'
import test from 'node:test'
import { converterRequest } from './request.mjs'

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
