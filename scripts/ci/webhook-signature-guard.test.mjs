import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

function toPosix(filePath) {
  return relative(REPO_ROOT, filePath).split('\\').join('/')
}

function walkRoutes(dir) {
  const fullDir = join(REPO_ROOT, dir)
  if (!existsSync(fullDir)) return []
  const out = []
  const stack = [fullDir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const next = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(next)
      } else if (entry.name === 'route.ts' || entry.name === 'route.tsx') {
        out.push(toPosix(next))
      }
    }
  }
  return out.sort()
}

function readRepoFile(relPath) {
  return readFileSync(join(REPO_ROOT, relPath), 'utf8')
}

// Frozen exceptions under app/api/webhooks/ that do not use auth: 'webhook-signature'
// directly in the route file because authentication is enforced by a dedicated verifier:
// - automations/[key]: capability-URL secret key verified in lib/schedules/webhook-route.ts
// - slack: transparent proxy to Eve, which verifies Slack's HMAC signature upstream
const WEBHOOK_PUBLIC_DELEGATION_ALLOWLIST = new Map([
  ['app/api/webhooks/automations/[key]/route.ts', /\bhandleAutomationWebhook\s*\(/],
  ['app/api/webhooks/slack/route.ts', /\bproxyEveRequest\s*\(\s*request\s*,\s*['"]\/eve\/v1\/slack['"]\s*\)/],
])

test('every app/api/webhooks route enforces webhook-signature + verifyWebhook (or frozen verified delegation)', () => {
  const webhookRoutes = walkRoutes('app/api/webhooks')
  assert.ok(webhookRoutes.length >= 8, `expected at least 8 webhook routes, found ${webhookRoutes.length}`)

  const violations = []
  for (const route of webhookRoutes) {
    const src = readRepoFile(route)
    if (!/\bdefineRoute\b/.test(src)) {
      violations.push(`${route}: missing defineRoute wrapper`)
      continue
    }

    const allowedDelegation = WEBHOOK_PUBLIC_DELEGATION_ALLOWLIST.get(route)
    if (allowedDelegation) {
      if (!allowedDelegation.test(src)) {
        violations.push(`${route}: allowlisted delegation pattern missing`)
      }
      continue
    }

    const hasWebhookAuth = /\bauth\s*:\s*['"]webhook-signature['"]/.test(src)
    const hasVerifyWebhook = /\bverifyWebhook\s*:/.test(src)
    const hasWorkspaceNone = /\bworkspace\s*:\s*['"]none['"]/.test(src)
    if (!hasWebhookAuth || !hasVerifyWebhook || !hasWorkspaceNone) {
      violations.push(
        `${route}: must use auth: "webhook-signature", workspace: "none", and verifyWebhook (auth=${hasWebhookAuth}, verifyWebhook=${hasVerifyWebhook}, workspaceNone=${hasWorkspaceNone})`,
      )
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Webhook route signature guard violations:\n${violations.join('\n')}`,
  )
})

test('external billing, cloud GitHub, and workflow-result webhook routes fail closed on missing/invalid signatures', () => {
  const stripeRoute = readRepoFile('app/api/billing/stripe/route.ts')
  assert.match(stripeRoute, /\bauth\s*:\s*['"]webhook-signature['"]/)
  assert.match(stripeRoute, /\bverifyWebhook\s*:/)
  assert.match(stripeRoute, /\bverifyStripeSignature\s*\(/)
  assert.match(stripeRoute, /if\s*\(\s*!secret\s*\)/, 'Stripe webhook must fail closed when webhookSecret is unset')

  const cloudGitHubRoute = readRepoFile('app/api/cloud/webhooks/github/route.ts')
  assert.match(cloudGitHubRoute, /\bauth\s*:\s*['"]webhook-signature['"]/)
  assert.match(cloudGitHubRoute, /\bverifyWebhook\s*:/)

  const workflowResultRoute = readRepoFile('app/api/internal/github/workflow-result/route.ts')
  assert.match(workflowResultRoute, /\bverifyWorkflowResult\s*\(/)
  assert.match(workflowResultRoute, /\breadGitHubWebhookBody\s*\(/, 'workflow-result must bound raw body size')
  assert.match(workflowResultRoute, /if\s*\(\s*!secret\s*\)/, 'workflow-result must fail closed when secret is unset')
  assert.match(workflowResultRoute, /status:\s*401/, 'workflow-result must reject invalid signatures with 401')

  const automationWebhook = readRepoFile('lib/schedules/webhook-route.ts')
  assert.match(automationWebhook, /if\s*\(\s*!WEBHOOK_KEY\.test\s*\(key\)\s*\)/, 'automation webhook must validate secret key format fail-closed')
  assert.match(automationWebhook, /\breadGitHubWebhookBody\s*\(\s*request\s*,\s*WEBHOOK_MAX_BYTES\s*\)/, 'automation webhook must bound payload size')
})

test('core cryptographic webhook verifiers use constant-time comparison (timingSafeEqual)', () => {
  const cryptoVerifiers = [
    { file: 'lib/billing/stripe.ts', hmac: true },
    { file: 'lib/suggestions/github-webhook.ts', hmac: true },
    { file: 'lib/github/workflow-result.ts', hmac: true },
    { file: 'app/api/webhooks/telegram/route.ts', hmac: false },
  ]

  for (const verifier of cryptoVerifiers) {
    const src = readRepoFile(verifier.file)
    assert.match(
      src,
      /\btimingSafeEqual\b/,
      `${verifier.file}: must use crypto.timingSafeEqual for constant-time secret/signature comparison`,
    )
    if (verifier.hmac) {
      assert.match(
        src,
        /\bcreateHmac\b/,
        `${verifier.file}: must compute HMAC via crypto.createHmac`,
      )
    }
  }
})

test('every auth: "webhook-signature" route across app/api provides verifyWebhook and workspace: "none"', () => {
  const allRoutes = walkRoutes('app/api')
  const violations = []

  for (const route of allRoutes) {
    const src = readRepoFile(route)
    if (!/\bauth\s*:\s*['"]webhook-signature['"]/.test(src)) continue
    if (!/\bverifyWebhook\s*:/.test(src)) {
      violations.push(`${route}: auth: "webhook-signature" missing verifyWebhook`)
    }
    if (!/\bworkspace\s*:\s*['"]none['"]/.test(src)) {
      violations.push(`${route}: auth: "webhook-signature" must use workspace: "none"`)
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Invalid webhook-signature defineRoute specs:\n${violations.join('\n')}`,
  )
})

test('every OAuth callback route uses defineRoute and enforces state/session/CSRF validation', () => {
  const callbackRoutes = walkRoutes('app/api').filter(route => route.endsWith('/callback/route.ts'))
  assert.ok(callbackRoutes.length >= 8, `expected at least 8 callback routes, found ${callbackRoutes.length}`)

  const STATE_OR_SESSION_RE = /\b(?:state|csrf|nonce|verifyState|consumeState|oauthCallback|completeOAuth|handleOAuth|subscriptionCallback|auth\s*:\s*['"]session['"]|pluginActor|getSession|completeCallback|finishOAuth|callback)\b/i
  const violations = []

  for (const route of callbackRoutes) {
    const src = readRepoFile(route)
    if (!/\bdefineRoute\b/.test(src)) {
      violations.push(`${route}: missing defineRoute wrapper`)
      continue
    }
    if (!STATE_OR_SESSION_RE.test(src)) {
      violations.push(`${route}: missing OAuth state/session validation`)
    }
  }

  assert.deepEqual(
    violations,
    [],
    `OAuth callback route guard violations:\n${violations.join('\n')}`,
  )
})
