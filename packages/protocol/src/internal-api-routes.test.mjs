import assert from 'node:assert/strict'
import { test } from 'vitest'
import { internalOnlyPath, internalOnlyRoutes } from './internal-api-routes.mjs'
import { subscriptionChatPath } from './subscription-chat-route.mjs'

test('internal API routes use the exact release-route comparison without public-edge prefix matching', () => {
  assert.deepEqual(internalOnlyRoutes, [subscriptionChatPath])
  for (const path of [subscriptionChatPath, subscriptionChatPath + '/', '/mikka/api/internal/%73ubscription/chat', '/mikka/api/internal/subscription/%63hat']) assert.equal(internalOnlyPath(path), true)
  for (const path of ['/mikka/api/internal/subscription', '/mikka/api/internal/subscription/chats', '/mikka/api/version']) assert.equal(internalOnlyPath(path), false)
  for (const path of ['/mikka/api/internal/subscription/%2e%2e/chat', '/mikka/api/internal/subscription/%E0%A4%A']) assert.equal(internalOnlyPath(path), false)
})
