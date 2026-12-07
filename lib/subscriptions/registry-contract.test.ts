import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SUBSCRIPTION_ROUTES, subscriptionRouteSchema } from '@mikka/protocol/subscription'
import {
  assertSubscriptionRegistryIntegrity,
  CHAT_SUBSCRIPTION_ROUTES,
  chatRouteForConnectionProvider,
  connectionProviderForRoute,
  getSubscriptionRouteDescriptor,
  HOSTED_MODEL_SUBSCRIPTION_ROUTES,
  isChatSubscriptionRoute,
  isHostedModelSubscriptionRoute,
  isNativeSubscriptionRoute,
  isSubscriptionRoute,
  NATIVE_SUBSCRIPTION_ROUTES,
  nativeBrokerPathAllowed,
  nativeRouteForHarness,
  SUBSCRIPTION_ROUTE_LIST,
  SUBSCRIPTION_ROUTE_REGISTRY,
  upstreamProviderForRoute,
} from './registry-contract'

test('retains all 5 canonical Mikka subscription routes with 1:1 protocol parity (#4074)', () => {
  assert.deepEqual(
    [...SUBSCRIPTION_ROUTE_LIST],
    ['codex_cli', 'claude_code_cli', 'codex_cpa', 'claude_cpa', 'openai_siwc'],
  )
  assert.deepEqual([...SUBSCRIPTION_ROUTE_LIST], [...subscriptionRouteSchema.options])
  assert.doesNotThrow(() => assertSubscriptionRegistryIntegrity())

  for (const route of SUBSCRIPTION_ROUTE_LIST) {
    const descriptor = getSubscriptionRouteDescriptor(route)
    assert.equal(descriptor.route, route)
    assert.equal(descriptor.retained, true, `${route} must remain retained per Alex 2026-12-06 directive`)
    assert.equal(descriptor.ownerOnlyIsolation, true, `${route} must preserve owner-only isolation`)
    assert.equal(descriptor.billing, 'subscription_only')
    assert.equal(descriptor.provider, SUBSCRIPTION_ROUTES[route].provider)
    assert.equal(descriptor.execution, SUBSCRIPTION_ROUTES[route].execution)
  }
})

test('separates native, chat, and hosted-model route buckets without dropping openai_siwc', () => {
  assert.deepEqual([...NATIVE_SUBSCRIPTION_ROUTES], ['codex_cli', 'claude_code_cli'])
  assert.deepEqual([...CHAT_SUBSCRIPTION_ROUTES], ['codex_cpa', 'claude_cpa'])
  assert.deepEqual([...HOSTED_MODEL_SUBSCRIPTION_ROUTES], ['codex_cpa', 'claude_cpa', 'openai_siwc'])

  assert.equal(isSubscriptionRoute('openai_siwc'), true)
  assert.equal(isSubscriptionRoute('unknown_route'), false)

  assert.equal(isNativeSubscriptionRoute('codex_cli'), true)
  assert.equal(isNativeSubscriptionRoute('claude_code_cli'), true)
  assert.equal(isNativeSubscriptionRoute('codex_cpa'), false)
  assert.equal(isNativeSubscriptionRoute('openai_siwc'), false)

  assert.equal(isChatSubscriptionRoute('codex_cpa'), true)
  assert.equal(isChatSubscriptionRoute('claude_cpa'), true)
  assert.equal(isChatSubscriptionRoute('openai_siwc'), false)

  assert.equal(isHostedModelSubscriptionRoute('codex_cpa'), true)
  assert.equal(isHostedModelSubscriptionRoute('claude_cpa'), true)
  assert.equal(isHostedModelSubscriptionRoute('openai_siwc'), true)
  assert.equal(isHostedModelSubscriptionRoute('codex_cli'), false)
})

test('maps harnesses, connection providers, upstream providers, and isolation boundaries canonically', () => {
  assert.equal(nativeRouteForHarness('codex'), 'codex_cli')
  assert.equal(nativeRouteForHarness('claude_code'), 'claude_code_cli')
  assert.equal(nativeRouteForHarness('ai_sdk'), null)
  assert.equal(nativeRouteForHarness(''), null)

  assert.equal(chatRouteForConnectionProvider('codex'), 'codex_cpa')
  assert.equal(chatRouteForConnectionProvider('claude'), 'claude_cpa')

  assert.equal(connectionProviderForRoute('codex_cli'), 'codex')
  assert.equal(connectionProviderForRoute('codex_cpa'), 'codex')
  assert.equal(connectionProviderForRoute('openai_siwc'), 'codex')
  assert.equal(connectionProviderForRoute('claude_code_cli'), 'claude')
  assert.equal(connectionProviderForRoute('claude_cpa'), 'claude')

  assert.equal(upstreamProviderForRoute('codex_cli'), 'openai')
  assert.equal(upstreamProviderForRoute('codex_cpa'), 'openai')
  assert.equal(upstreamProviderForRoute('openai_siwc'), 'openai')
  assert.equal(upstreamProviderForRoute('claude_code_cli'), 'anthropic')
  assert.equal(upstreamProviderForRoute('claude_cpa'), 'anthropic')

  assert.equal(SUBSCRIPTION_ROUTE_REGISTRY.codex_cli.requiredIsolation, 'verified_runtime')
  assert.equal(SUBSCRIPTION_ROUTE_REGISTRY.claude_code_cli.requiredIsolation, 'verified_runtime')
  assert.equal(SUBSCRIPTION_ROUTE_REGISTRY.codex_cpa.requiredIsolation, 'credential_broker')
  assert.equal(SUBSCRIPTION_ROUTE_REGISTRY.claude_cpa.requiredIsolation, 'credential_broker')
  assert.equal(SUBSCRIPTION_ROUTE_REGISTRY.openai_siwc.requiredIsolation, 'credential_broker')
})

test('enforces allowlisted native broker paths and rejects cross-route paths', () => {
  assert.equal(nativeBrokerPathAllowed('codex_cli', '/responses'), true)
  assert.equal(nativeBrokerPathAllowed('codex_cli', '/v1/messages'), false)

  assert.equal(nativeBrokerPathAllowed('claude_code_cli', '/v1/messages'), true)
  assert.equal(nativeBrokerPathAllowed('claude_code_cli', '/v1/messages?beta=true'), true)
  assert.equal(nativeBrokerPathAllowed('claude_code_cli', '/v1/messages/count_tokens'), true)
  assert.equal(nativeBrokerPathAllowed('claude_code_cli', '/responses'), false)

  assert.equal(nativeBrokerPathAllowed('codex_cpa', '/responses'), false)
  assert.equal(nativeBrokerPathAllowed('claude_cpa', '/v1/messages'), false)
  assert.equal(nativeBrokerPathAllowed('openai_siwc', '/responses'), false)
})
