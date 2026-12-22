import assert from 'node:assert/strict'
import test from 'node:test'
import { applicationEnvironment } from './environment.mjs'
import { LEGACY_PUBLIC_ENV, publicEnvValue } from '@mikka/protocol/public-env-names'

const id = 'aaaaaaaaaaaa-1949-1'

test('the private API receives its sign-in and product bindings without inheriting deployment or broker authority', async (t) => {
  const logs = ['log', 'info', 'warn', 'error', 'debug'].map(method => t.mock.method(console, method, () => {}))
  const origin = 'https://app.example'
  const preserved = Object.fromEntries([
    'MIKKA_CLOUD_WORKER_URL', 'GITHUB_APP_ID', 'GITHUB_APP_SLUG',
    'MIKKA_PUBLIC_POSTHOG_KEY', 'MIKKA_PUBLIC_STRIPE_PUBLISHABLE_KEY',
    'LINEAR_CLIENT_ID', 'LINEAR_CLIENT_SECRET', 'LINEAR_TOKEN_ENCRYPTION_KEY', 'LINEAR_WEBHOOK_SECRET', 'CRON_SECRET',
    'TELEGRAM_BOT_TOKEN', 'TELEGRAM_BOT_USERNAME', 'TELEGRAM_WEBHOOK_SECRET_TOKEN', 'EXPO_ACCESS_TOKEN', 'NEON_API_KEY',
    'MIKKA_BYOS_INFISICAL_ORIGIN', 'MIKKA_BYOS_INFISICAL_PROJECT', 'MIKKA_BYOS_INFISICAL_ENVIRONMENT', 'MIKKA_BYOS_INFISICAL_PATH',
    'MIKKA_BYOS_ACCESS_INFISICAL_PATH', 'MIKKA_BYOS_ACCESS_INFISICAL_PROJECT',
    'MIKKA_BYOS_SHARED_CUSTODY_IDENTITY', 'MIKKA_BYOS_CUSTODY_CLIENT_ID', 'MIKKA_BYOS_CUSTODY_CLIENT_SECRET',
    'MIKKA_BYOS_ACCESS_CLIENT_ID', 'MIKKA_BYOS_ACCESS_CLIENT_SECRET',
    'MIKKA_BYOS_ENABLED', 'MIKKA_BYOS_CLAUDE_OAUTH', 'MIKKA_BYOS_CODEX_OAUTH', 'MIKKA_BYOS_ENROLLMENT_ENABLED',
    'MIKKA_BYOS_ENROLLMENT_ATTEMPT_PATH', 'MIKKA_BYOS_ENROLLMENT_CLAIM_PATH', 'MIKKA_BYOS_ENROLLMENT_GRANT_PATH',
  ].map(name => [name, `production-marker-${name}`]))
  assert.equal(Object.keys(preserved).length, 33)
  const allowed = {
    ...preserved,
    SLACK_APP_ID: 'AEXAMPLE', SLACK_CLIENT_ID: 'client-fixture', SLACK_CLIENT_SECRET: 'oauth-fixture',
    E2B_API_KEY: 'platform-only', E2B_TEAM_ID: 'test-account',
    MIKKA_CLOUDFLARE_TASK_WORKSPACES: 'legacy-cloudflare-workspace',
    MIKKA_TASK_MACHINE_PLAN_LIMITS: '{"free":{"vcpu":1,"ramGib":4}}',
    E2B_BYO_COMPUTER_TEMPLATE: 'desktop-release', E2B_CLAUDE_TEMPLATE: 'claude-release', E2B_CODEX_TEMPLATE: 'codex-release',
    MIKKA_CLOUD_TEMPLATE_MODELS: 'verified-catalogue', MIKKA_CLOUD_WORKER_SHA: 'a'.repeat(40),
    MIKKA_CLOUD_WORKER_SOURCE_COMMIT: 'b'.repeat(40), MIKKA_CLOUD_RUNTIME_PREVIOUS: 'previous-verified-catalogue',
    GOOGLE_CLIENT_ID: 'google', GOOGLE_CLIENT_SECRET: 'google-credential',
    GITHUB_CLIENT_ID: 'github', GITHUB_CLIENT_SECRET: 'github-credential', GITHUB_WEBHOOK_SECRET: 'existing-hook',
    BETTER_AUTH_SECRET: 'auth', TURNSTILE_SECRET_KEY: 'signup-verification', MIKKA_CLOUDFLARE_TASKS_DISABLED: 'sponsor',
    MIKKA_DEPLOYMENT_ID: id, MIKKA_DEPLOYMENT_STAGE: 'preview', MIKKA_WORKFLOW_QUEUE_PUBLIC_KEY: 'public-verification-key',
    MIKKA_LITELLM_URL: 'http://litellm.internal:4000', MIKKA_LITELLM_MASTER_KEY: 'converter-fixture',
    DEVICE_GATEWAY_URL: 'https://gateway.example', DEVICE_GATEWAY_PUSH_SECRET: 'device-signing',
    WORKSPACE_SECRETS_KEY: 'workspace-sealing',
    COMPOSIO_API_KEY: 'integrations', COMPOSIO_WEBHOOK_SECRET: 'hook-verification',
    COMPOSIO_CALLBACK_VERIFIER_URL: origin + '/mikka/api/integrations/composio/callback',
  }
  const unexpected = {
    AI_GATEWAY_API_KEY: 'upstream', NEON_AI_GATEWAY_TOKEN: 'neon', DECISIONS_API_KEY: 'obsolete', ZEROCAT_API_KEY: 'retired',
    SLACK_SIGNING_SECRET: 'event-signing', SLACK_BOT_TOKEN: 'tenant-token', SLACK_USER_BINDINGS: 'tenant-map',
    GITHUB_APP_PRIVATE_KEY: 'app-signing', AWS_ACCESS_KEY_ID: 'aws', AWS_SECRET_ACCESS_KEY: 'aws-secret',
    CREDENTIAL_MASTER_KEY: 'self-hosted-vault', CREDENTIAL_BROKER_ROLE_ARN: 'broker', EVE_QUEUE_SIGNING_KEY: 'world-signing',
    INFISICAL_CLIENT_SECRET: 'deploy', CLOUDFLARE_API_TOKEN: 'deploy', VERCEL_OIDC_TOKEN: 'legacy',
    VERCEL_TEAM_TOKEN: 'release-only',
    NODE_OPTIONS: '--inspect', BETTER_AUTH_URL: 'https://incorrect.example', MIKKA_API_INGRESS: 'other',
    STRIPE_WEBHOOK_SECRET: {}, SMTP_URL: '', TASK_MACHINE: { destroy() {} },
  }
  assert.deepEqual(applicationEnvironment({ PUBLIC_ORIGIN: origin, ...allowed, ...unexpected }), {
    BETTER_AUTH_URL: origin, MIKKA_API_INGRESS: 'cloudflare', ...allowed,
  })
  for (const log of logs) assert.equal(log.mock.callCount(), 0)
})

test('an empty public binding is not forwarded, so the shared public-environment contract falls back to the legacy name', async () => {
  for (const name of ['MIKKA_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'MIKKA_PUBLIC_POSTHOG_KEY']) {
    const legacy = LEGACY_PUBLIC_ENV[name]
    const forwarded = applicationEnvironment({ PUBLIC_ORIGIN: 'https://app.example', [name]: '', [legacy]: 'legacy-fixture' })
    assert.equal(Object.hasOwn(forwarded, name), false)
    assert.equal(forwarded[legacy], 'legacy-fixture')
    assert.equal(publicEnvValue(name, forwarded), 'legacy-fixture')
    // Unsetting both names turns the setting off at the edge and through the shared runtime compatibility contract.
    const off = applicationEnvironment({ PUBLIC_ORIGIN: 'https://app.example', [name]: '', [legacy]: '' })
    assert.equal(Object.hasOwn(off, name), false)
    assert.equal(Object.hasOwn(off, legacy), false)
    assert.equal(publicEnvValue(name, off), undefined)
    const current = applicationEnvironment({ PUBLIC_ORIGIN: 'https://app.example', [name]: 'current-fixture', [legacy]: 'legacy-fixture' })
    assert.equal(current[name], 'current-fixture')
    assert.equal(publicEnvValue(name, current), 'current-fixture')
  }
})

test('the Stripe top-up Product selector reaches only the private Business API under its exact binding name', () => {
  const origin = 'https://app.example'
  const pointsProduct = 'prod_fixture_credits'
  const aliases = {
    MIKKA_PUBLIC_STRIPE_POINTS_PRODUCT_ID: 'prod_untrusted_alias',
    NEXT_PUBLIC_STRIPE_POINTS_PRODUCT_ID: 'prod_legacy_alias',
  }
  const base = { BETTER_AUTH_URL: origin, MIKKA_API_INGRESS: 'cloudflare' }
  assert.deepEqual(applicationEnvironment({ PUBLIC_ORIGIN: origin, ...aliases, STRIPE_POINTS_PRODUCT_ID: pointsProduct }), {
    ...base, STRIPE_POINTS_PRODUCT_ID: pointsProduct,
  })
  for (const value of [undefined, null, '', 123, true]) {
    assert.deepEqual(applicationEnvironment({ PUBLIC_ORIGIN: origin, ...aliases, STRIPE_POINTS_PRODUCT_ID: value }), base)
  }
})
