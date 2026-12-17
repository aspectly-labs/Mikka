import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  DEFAULT_LOCAL_APP_ORIGIN,
  GITHUB_REDELIVERY_ORIGIN,
  INTERNAL_PRODUCT_HOSTNAME,
  INTERNAL_PRODUCT_ORIGIN,
  LOOPBACK_HOSTS,
  LOOPBACK_IPV4,
  loopbackUrl,
} from './host-constants.mjs'

test('host constants expose stable loopback and internal service facts', () => {
  assert.equal(LOOPBACK_IPV4, '127.0.0.1')
  assert.deepEqual([...LOOPBACK_HOSTS], ['127.0.0.1', 'localhost', '[::1]', '::1'])
  assert.equal(DEFAULT_LOCAL_APP_ORIGIN, 'http://127.0.0.1:3000')
  assert.equal(INTERNAL_PRODUCT_HOSTNAME, 'product.internal')
  assert.equal(INTERNAL_PRODUCT_ORIGIN, 'https://product.internal')
  assert.equal(GITHUB_REDELIVERY_ORIGIN, 'https://github-redelivery.internal')
})

test('loopbackUrl normalizes the path without changing the loopback host', () => {
  assert.equal(loopbackUrl(4123, '/return'), 'http://127.0.0.1:4123/return')
  assert.equal(loopbackUrl(4123, 'return'), 'http://127.0.0.1:4123/return')
  assert.equal(loopbackUrl(4123), 'http://127.0.0.1:4123/')
})
