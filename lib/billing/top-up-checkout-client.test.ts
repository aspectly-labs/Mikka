import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { BillingManagementError } from './management-client'
import { readBillingTopUpCheckoutStatus } from './top-up-checkout-client'

test('top-up status client accepts only a valid HTTP 200 status representation', async t => {
  const lookup = { workspaceId: randomUUID(), requestId: randomUUID() }
  const status = (code: number, body: unknown) =>
    readBillingTopUpCheckoutStatus(lookup, async () => Response.json(body, { status: code }))
  const pending = (code: number) => (error: unknown) =>
    error instanceof BillingManagementError && error.code === 'billingCheckoutPending' && error.status === code
  await t.test('200 admits both terminal states', async () => {
    assert.deepEqual(await status(200, { state: 'credited' }), { state: 'credited' })
    assert.deepEqual(await status(200, { state: 'expired' }), { state: 'expired' })
  })
  await t.test('202 cannot signal credited', () => assert.rejects(status(202, { state: 'credited' }), pending(202)))
  await t.test('206 cannot signal expired', () => assert.rejects(status(206, { state: 'expired' }), pending(206)))
  await t.test('200 still requires strict payload and 403 retains its route error', async () => {
    await assert.rejects(status(200, { state: 'credited', extra: true }), pending(200))
    await assert.rejects(status(403, { error: 'workspaceAccessDenied' }), (error: unknown) =>
      error instanceof BillingManagementError && error.code === 'workspaceAccessDenied' && error.status === 403)
  })
})
