import test from 'node:test'
import assert from 'node:assert/strict'
import { fullSource } from './source'
import type { ExternalNotification } from '@/lib/suggestions/notification'
import type { ComposioActionName, ComposioActionResult } from '@/lib/composio-actions'

const notice: ExternalNotification = { userId: 'u', source: 'gmail', externalId: 'msg', matterKey: 'gmail:t', action: 'reply', title: 't', url: null, actor: null, occurredAt: new Date(), required: false, direct: false, fromSelf: false, automated: false, excerpt: '' }
test('source rereads use the originating account and never fall back when missing', async () => {
  const calls: unknown[][] = []
  const execute = async (...args: [string, ComposioActionName, unknown, string?]): Promise<ComposioActionResult> => { calls.push(args); return { data: { messageText: 'body', messages: [{ text: 'hello' }] }, accountId: args[3]! } }
  assert.equal(await fullSource(notice, execute), null)
  assert.deepEqual(calls, [])
  assert.match((await fullSource({ ...notice, connectedAccountId: 'source-a' }, execute))!, /body/)
  assert.equal(calls[0][3], 'source-a')
  assert.match((await fullSource({ ...notice, source: 'slack', matterKey: 'slack:C1:123', connectedAccountId: 'source-b' }, execute))!, /hello/)
  assert.equal(calls[1][3], 'source-b')
})

test('source reread failures log cause name and code only, never raw error messages', async () => {
  const errors: unknown[][] = []
  const originalError = console.error
  console.error = (...args: unknown[]) => { errors.push(args) }
  try {
    const secret = 'xoxb-synthetic-token-body'
    const execute = async (): Promise<ComposioActionResult> => {
      throw Object.assign(new Error(`provider body leaked ${secret}`), { code: 'ECONNRESET' })
    }
    assert.equal(await fullSource({ ...notice, connectedAccountId: 'source-a' }, execute), null)
    assert.equal(errors.length, 1)
    assert.equal(JSON.stringify(errors[0]).includes(secret), false)
    assert.deepEqual(errors[0][1], { causes: [{ name: 'Error', code: 'ECONNRESET' }] })
  } finally {
    console.error = originalError
  }
})
