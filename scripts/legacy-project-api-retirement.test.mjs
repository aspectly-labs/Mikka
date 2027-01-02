import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'

const ROOT = new URL('..', import.meta.url).pathname

function walkRoutes(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkRoutes(full))
    else if (entry.isFile() && entry.name === 'route.ts') out.push(relative(ROOT, full).replaceAll('\\', '/'))
  }
  return out.sort()
}

/**
 * Legacy `/api/**` project compatibility bridge routes are completely retired
 * (18 -> 11 -> 6 -> 2 -> 1 -> 0; ADR 2026-12-06-1325).
 */
test('Legacy /api/**/project* routes stay at zero (complete retirement)', () => {
  const actual = walkRoutes(join(ROOT, 'app/api')).filter(file => /project/i.test(file))
  assert.deepEqual(
    actual,
    [],
    `Unexpected legacy project API route(s) found (complete retirement gate): ${actual.join(', ')}`,
  )
})

test('Wave 2, Wave 8 & Wave 12 anti-regression: removed fake stubs, dead shells, and retired legacy project routes cannot return', () => {
  assert.equal(existsSync(join(ROOT, 'lib/plugins/skills-and-mcp-contract.ts')), false)
  assert.equal(existsSync(join(ROOT, 'lib/project-resources/device-checkouts.ts')), false)
  for (const retiredPath of [
    'app/api/projects/[projectId]/decisions/route.ts',
    'app/api/projects/[projectId]/decisions/from-message',
    'app/api/projects/[projectId]/decisions/from-message/route.ts',
    'app/api/projects/[projectId]/map',
    'app/api/projects/[projectId]/map/route.ts',
    'app/api/projects/[projectId]/map/path/route.ts',
    'app/api/projects/[projectId]/map/nodes/[nodeId]/route.ts',
    'app/api/projects/[projectId]/map/overview/route.ts',
    'app/api/projects/[projectId]/map/sources/[sourceRef]/route.ts',
    'app/api/workspaces/[workspaceId]/personal-default-project/route.ts',
    'app/api/workspaces/[workspaceId]/service-identities/[identityId]/projects/route.ts',
    'app/api/service-identity/projects/route.ts',
    'app/api/service-identity/projects/[projectId]/route.ts',
    'lib/resource-access/personal-project-selection.ts',
    'lib/governance/service-project-access.ts',
    'lib/project-map',
    'lib/project-map/contracts.ts',
    'lib/project-map/decisions.ts',
    'lib/project-map/http.ts',
    'lib/project-map/mcp-tool.ts',
    'lib/project-map/scope.ts',
    'lib/project-map/sources.ts',
    'lib/project-map/read-http.ts',
    'lib/project-map/graph.ts',
    'lib/live/project-map.ts',
    'lib/project-decision-prompt.ts',
    'lib/secrets/project-map-mask.ts',
    'apps/desktop/src/main/offline.ts',
    'app/actions/projects.ts',
    'lib/resource-access/projects.ts',
    'lib/resource-access/project-creation-default.ts',
    'lib/project-lifecycle.ts',
    'lib/project-input.ts',
  ]) {
    assert.equal(existsSync(join(ROOT, retiredPath)), false, `Retired project path must stay deleted: ${retiredPath}`)
  }

  const linearSync = readFileSync(join(ROOT, 'app/actions/linear-sync.ts'), 'utf8')
  const exportedActions = [...linearSync.matchAll(/^export\s+async\s+function\s+(\w+)/gm)].map(m => m[1]).sort()
  assert.deepEqual(exportedActions, ['disconnectLinearAccount', 'startLinearOAuth'])

  const agentProfileDef = readFileSync(join(ROOT, 'lib/factory/agent-profile-definition.ts'), 'utf8')
  assert.doesNotMatch(agentProfileDef, /\bagentProfilePresetSchema\b/)

  const billingCategories = readFileSync(join(ROOT, 'lib/billing/usage-categories.ts'), 'utf8')
  assert.doesNotMatch(billingCategories, /'review'/)
})

test('Wave 2 unified Warp Factory execution entrypoints declare Stripe defineRoute guards, real Idempotency-Key forwarding, and capability-sealing enforcement', () => {
  const guardedRoutes = [
    'app/api/threads/[runId]/side-threads/route.ts',
    'app/api/threads/[runId]/automation/route.ts',
    'app/api/conversations/[id]/messages/route.ts',
    'app/api/bots/[botId]/subagents/route.ts',
    'app/api/webhooks/automations/[key]/route.ts',
  ]
  for (const file of guardedRoutes) {
    const source = readFileSync(join(ROOT, file), 'utf8')
    assert.match(source, /idempotency:\s*'optional'/, `${file} must declare idempotency: 'optional'`)
    assert.match(source, /maxBodyBytes:\s*DEFAULT_MAX_BODY_BYTES/, `${file} must declare maxBodyBytes: DEFAULT_MAX_BODY_BYTES`)
  }

  for (const [file, symbol] of [
    ['lib/thread-lifecycle.ts', 'startFactoryThread'],
    ['lib/coordinator/group-turns.ts', 'buildFactoryExecutionEnvelope'],
    ['lib/coordinator/group-factory.ts', 'buildFactoryExecutionEnvelope'],
    ['lib/schedules/runtime.ts', 'buildFactoryExecutionEnvelope'],
    ['lib/cloud-computer/route.ts', 'buildWebSubagentExecutionEnvelope'],
    ['lib/factory/store.ts', 'routeFactoryTask'],
    ['lib/factory/store-recovery.ts', 'enforceSourceFactoryExecution'],
    ['lib/cloud-computer/route.ts', 'createWithReceipt'],
  ]) {
    const source = readFileSync(join(ROOT, file), 'utf8')
    assert.match(source, new RegExp(`\\b${symbol}\\b`), `${file} must wire ${symbol}`)
  }
})
