import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isPrivateAddress } from './private-address'

test('isPrivateAddress blocks loopback, private and link-local addresses', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) assert.equal(isPrivateAddress(address), true, address)
  for (const address of ['140.82.112.3', '2606:4700::1111']) assert.equal(isPrivateAddress(address), false, address)
})
