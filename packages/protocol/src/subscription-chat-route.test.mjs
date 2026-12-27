import assert from 'node:assert/strict'
import { test } from 'vitest'
import { subscriptionChatHost, subscriptionChatPath, subscriptionChatUrl } from './subscription-chat-route.mjs'

test('subscription chat route is one fixed internal service-binding URL', () => {
  assert.equal(subscriptionChatHost, 'subscription-chat.internal')
  assert.equal(subscriptionChatPath, '/mikka/api/internal/subscription/chat')
  assert.equal(subscriptionChatUrl, 'https://subscription-chat.internal/mikka/api/internal/subscription/chat')
  assert.equal(subscriptionChatUrl, 'https://' + subscriptionChatHost + subscriptionChatPath)
  const url = new URL(subscriptionChatUrl)
  assert.equal(url.username, '')
  assert.equal(url.password, '')
  assert.equal(url.search, '')
  assert.equal(url.hash, '')
})
