import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isSubscriptionCapabilityEnabled,
  resolveSubscriptionCapabilities,
  SUBSCRIPTION_CAPABILITY_ROUTES,
  SUBSCRIPTION_ROUTE_CAPABILITY_MATRIX,
  type SubscriptionCatalogSnapshot,
} from './provider-capability-contract'

const FIXTURE_CATALOG: SubscriptionCatalogSnapshot = {
  revision: 4,
  models: [
    {
      modelId: 'fixture-model-alpha',
      efforts: ['low', 'medium', 'high'],
      speedModes: ['standard', 'fast'],
      webSearch: true,
      pro: true,
      cyberTiers: ['blue'],
    },
    {
      modelId: 'fixture-model-minimal',
    },
  ],
}

test('covers all 5 Mikka subscription routes with distinct structural envelopes', () => {
  assert.deepEqual(
    [...SUBSCRIPTION_CAPABILITY_ROUTES],
    ['codex_cli', 'claude_code_cli', 'codex_cpa', 'claude_cpa', 'openai_siwc'],
  )

  assert.equal(SUBSCRIPTION_ROUTE_CAPABILITY_MATRIX.codex_cli.isolation, 'verified_runtime')
  assert.equal(SUBSCRIPTION_ROUTE_CAPABILITY_MATRIX.claude_code_cli.isolation, 'verified_runtime')
  assert.equal(SUBSCRIPTION_ROUTE_CAPABILITY_MATRIX.codex_cpa.isolation, 'credential_broker')
  assert.equal(SUBSCRIPTION_ROUTE_CAPABILITY_MATRIX.claude_cpa.isolation, 'credential_broker')
  assert.equal(SUBSCRIPTION_ROUTE_CAPABILITY_MATRIX.openai_siwc.isolation, 'credential_broker')
})

test('fails closed on missing, stale-revision, or unmatched catalog metadata', () => {
  const missing = resolveSubscriptionCapabilities({
    route: 'codex_cpa',
    modelId: 'fixture-model-alpha',
    connectionRevision: 4,
    catalog: null,
  })
  assert.equal(missing.catalogStatus, 'missing')
  assert.equal(missing.supportsHostedStreaming, true)
  assert.equal(missing.supportsNativeWebSearch, false)
  assert.equal(missing.supportsReasoningEffort, false)
  assert.equal(missing.supportsFastServiceTier, false)
  assert.equal(missing.supportsProReasoning, false)
  assert.equal(missing.supportsCyberAccessProgram, false)

  const stale = resolveSubscriptionCapabilities({
    route: 'codex_cpa',
    modelId: 'fixture-model-alpha',
    connectionRevision: 5,
    catalog: FIXTURE_CATALOG,
  })
  assert.equal(stale.catalogStatus, 'stale_revision')
  assert.equal(stale.supportsNativeWebSearch, false)
  assert.equal(stale.supportsFastServiceTier, false)

  const unknownModel = resolveSubscriptionCapabilities({
    route: 'openai_siwc',
    modelId: 'fixture-model-unknown',
    connectionRevision: 4,
    catalog: FIXTURE_CATALOG,
  })
  assert.equal(unknownModel.catalogStatus, 'model_not_in_catalog')
  assert.equal(unknownModel.supportsNativeWebSearch, false)
  assert.equal(unknownModel.supportsReasoningEffort, false)
})

test('intersects verified catalog metadata with route envelope constraints across all 5 routes', () => {
  const codexCpa = resolveSubscriptionCapabilities({
    route: 'codex_cpa',
    modelId: 'fixture-model-alpha',
    connectionRevision: 4,
    catalog: FIXTURE_CATALOG,
  })
  assert.equal(codexCpa.catalogStatus, 'verified')
  assert.equal(isSubscriptionCapabilityEnabled(codexCpa, 'hosted_streaming'), true)
  assert.equal(isSubscriptionCapabilityEnabled(codexCpa, 'native_cli_tools'), false)
  assert.equal(isSubscriptionCapabilityEnabled(codexCpa, 'native_web_search'), true)
  assert.equal(isSubscriptionCapabilityEnabled(codexCpa, 'reasoning_effort'), true)
  assert.equal(isSubscriptionCapabilityEnabled(codexCpa, 'fast_service_tier'), true)
  assert.equal(isSubscriptionCapabilityEnabled(codexCpa, 'pro_reasoning'), true)
  assert.equal(isSubscriptionCapabilityEnabled(codexCpa, 'cyber_access_program'), true)

  const claudeCli = resolveSubscriptionCapabilities({
    route: 'claude_code_cli',
    modelId: 'fixture-model-alpha',
    connectionRevision: 4,
    catalog: FIXTURE_CATALOG,
  })
  assert.equal(claudeCli.catalogStatus, 'verified')
  assert.equal(isSubscriptionCapabilityEnabled(claudeCli, 'native_cli_tools'), true)
  assert.equal(isSubscriptionCapabilityEnabled(claudeCli, 'hosted_streaming'), false)
  assert.equal(isSubscriptionCapabilityEnabled(claudeCli, 'native_web_search'), false)
  assert.equal(isSubscriptionCapabilityEnabled(claudeCli, 'pro_reasoning'), false)
  assert.equal(isSubscriptionCapabilityEnabled(claudeCli, 'cyber_access_program'), false)

  const siwc = resolveSubscriptionCapabilities({
    route: 'openai_siwc',
    modelId: 'fixture-model-alpha',
    connectionRevision: 4,
    catalog: FIXTURE_CATALOG,
  })
  assert.equal(siwc.catalogStatus, 'verified')
  assert.equal(isSubscriptionCapabilityEnabled(siwc, 'hosted_streaming'), true)
  assert.equal(isSubscriptionCapabilityEnabled(siwc, 'native_web_search'), true)
  assert.equal(isSubscriptionCapabilityEnabled(siwc, 'cyber_access_program'), false)

  const minimal = resolveSubscriptionCapabilities({
    route: 'claude_cpa',
    modelId: 'fixture-model-minimal',
    connectionRevision: 4,
    catalog: FIXTURE_CATALOG,
  })
  assert.equal(minimal.catalogStatus, 'verified')
  assert.equal(minimal.supportsReasoningEffort, false)
  assert.equal(minimal.supportsFastServiceTier, false)
  assert.equal(minimal.supportsNativeWebSearch, false)
})
