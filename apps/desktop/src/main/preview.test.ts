import assert from 'node:assert/strict'
import test from 'node:test'

import { PREVIEW_CSP_HEADER } from '@mikka/protocol/preview'

import { PreviewStore, previewProtocol } from './preview'

test('a preview page gets a stable opaque-scheme URL and a no-network response', async () => {
  const store = new PreviewStore(() => 1000)
  const url = store.add('<!DOCTYPE html><p>hello</p>')
  assert.match(url, /^mikka-preview:\/\/preview\/[0-9a-f-]{36}$/)
  const handler = previewProtocol(store)
  const response = await handler(new Request(url))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(response.headers.get('content-security-policy'), PREVIEW_CSP_HEADER)
  assert.match(PREVIEW_CSP_HEADER, /^sandbox allow-scripts/)
  assert.match(PREVIEW_CSP_HEADER, /default-src 'none'/)
  assert.doesNotMatch(PREVIEW_CSP_HEADER, /connect-src|https?:|allow-same-origin/)
  assert.equal(await response.text(), '<!DOCTYPE html><p>hello</p>')
})

test('the store rejects non-html input and pages over the protocol limit', () => {
  const store = new PreviewStore()
  assert.throws(() => store.add(null), /Invalid preview HTML/)
  assert.throws(() => store.add('x'.repeat(5 * 1024 * 1024 + 1)), /Invalid preview HTML/)
})

test('unknown, malformed and expired preview URLs return 404', async () => {
  let now = 1000
  const store = new PreviewStore(() => now)
  const url = store.add('<p>hello</p>')
  const handler = previewProtocol(store)
  assert.equal((await handler(new Request('mikka-preview://preview/not-a-page'))).status, 404)
  assert.equal((await handler(new Request('mikka-preview://evil/00000000-0000-0000-0000-000000000000'))).status, 404)
  now += 31 * 60 * 1000
  assert.equal((await handler(new Request(url))).status, 404)
})

test('the store is bounded and evicts the oldest page first', async () => {
  const store = new PreviewStore(() => 1000)
  const urls = Array.from({ length: 33 }, (_, index) => store.add(`<p>${index}</p>`))
  const handler = previewProtocol(store)
  assert.equal((await handler(new Request(urls[0]))).status, 404)
  assert.equal((await handler(new Request(urls[1]))).status, 200)
  assert.equal((await handler(new Request(urls[32]))).status, 200)
})

test('HEAD and unsupported methods do not expose a body', async () => {
  const store = new PreviewStore()
  const url = store.add('<p>hello</p>')
  const handler = previewProtocol(store)
  const head = await handler(new Request(url, { method: 'HEAD' }))
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
  assert.equal((await handler(new Request(url, { method: 'POST' }))).status, 405)
})
