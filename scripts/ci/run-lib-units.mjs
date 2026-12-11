#!/usr/bin/env node
// Auto-discovering runner for `pnpm test:lib-units`.
// Eliminates manual `package.json` edits (and Mergify merge conflicts) whenever
// a new pure `lib/**/*.test.ts` unit test is added, while preserving every
// existing leg's exact Node loader flags and keeping DB / vitest / other-suite
// tests strictly isolated.
import { spawnSync } from 'node:child_process'
import { existsSync, globSync, readdirSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const REACT_TEST_FILES = [
  'lib/subagent-card.test.ts',
  'lib/devices/dispatchable.test.ts',
  'lib/issue-states.test.ts',
  'lib/bot-models.test.ts',
  'lib/task-work-pulls.test.ts',
  'lib/thread-artifacts.test.ts',
  'lib/thread-child-entries.test.ts',
  'lib/run-origin.test.ts',
  'lib/run-origin-writes.test.ts',
  'lib/device-report-body.test.ts',
  'lib/thread-machine.test.ts',
  'lib/model-display-name.test.ts',
  'lib/api-key-models-view.test.ts',
  'lib/single-flight.test.ts',
  'lib/auth-cookies.test.ts',
  'lib/server-runtime/runtime-entrypoints.test.ts',
  'lib/fresh-session-cookies.test.ts',
  'lib/run-prompt.test.ts',
  'lib/run-prompt-copy.test.ts',
  'lib/live/tab-share.test.ts',
  'lib/base-path.test.ts',
  'lib/mcp/reply-wait.test.ts',
  'lib/mcp/reply-signals.test.ts',
  'lib/mcp/reply-completion.test.ts',
  'lib/run-error-view.test.ts',
  'lib/workflow-run-failure.test.ts',
  'lib/shared-client-contracts.test.ts',
]

export const STRIP_TYPES_TEST_FILES = [
  'packages/daemon/test/device-gateway.node-test.ts',
]

export const STANDARD_EXPLICIT_TEST_FILES = [
  'lib/coordinator/chat-poll.test.ts',
  'lib/list-poll.test.ts',
  'lib/db/egress-sample.test.ts',
  'lib/tracing/tracing.test.ts',
  'lib/tracing/http-client.test.ts',
  'lib/tracing/clients.test.ts',
  'lib/tracing/daemon-settings.test.ts',
  'lib/tracing/run-context.test.ts',
  'lib/tracing/ai.test.ts',
  'lib/tracing/logs.test.ts',
  'lib/live/telemetry.test.ts',
  'lib/db/transport-sample.test.ts',
  'scripts/ops/egress-monitor.test.mjs',
  'scripts/release/zero-install-protocol.test.mjs',
  'scripts/ops/posthog-observability.test.mjs',
  'scripts/ops/posthog-export-evidence.test.mjs',
  'scripts/ops/posthog-replay-evidence.test.mjs',
  'lib/computer/event-stream.test.ts',
  'lib/coordinator/chat-live.test.ts',
  'lib/safe-url.test.ts',
  'lib/deployment-switches.test.ts',
  'lib/board-start-column.test.ts',
  'lib/thread-search.test.ts',
  'lib/new-task-bot.test.ts',
  'lib/mobile-thread-status.test.ts',
  'lib/mobile-task-view.test.ts',
  'lib/task-state.test.ts',
  'lib/user-work-status.test.ts',
  'lib/computer/events.test.ts',
  'lib/agent-history.test.ts',
  'lib/auth-github-profile.test.ts',
  'lib/status-appearance.test.ts',
  'lib/state-mark.test.ts',
  'scripts/project-input.test.ts',
  'scripts/node22-test-compat.test.mjs',
  'tests/factory-migration-order.test.mjs',
]

export const MODULE_MOCK_TEST_FILES = [
  'lib/db/listen.test.ts',
  'lib/mcp/reply-live.test.ts',
  'lib/captures/evidence-origin-route.test.ts',
  'lib/dispatch-target.test.ts',
  'lib/thread-outline.test.ts',
  'lib/action-error-confirm.test.ts',
  'lib/batch-outcome.test.ts',
  'lib/issue-member-role.test.ts',
  'lib/local-setup-failure.test.ts',
  'lib/task-activity-timeline.test.ts',
  'lib/cloud-template-models.test.ts',
  'lib/coordinator/event-line.test.ts',
  'lib/coordinator/personal-skill-grant.test.ts',
  'lib/coordinator/profile-in-prompt.test.ts',
  'lib/profile/repository.test.ts',
  'lib/plugins/personal-skill-prompt.test.ts',
  'lib/resource-access/audience.test.ts',
  'lib/resource-access/confirm-gate.test.ts',
  'lib/factory/artifact-review.test.ts',
  'lib/tracing/workflow-transport.test.ts',
  'lib/mcp/run-delegation.test.ts',
  'lib/mcp/run-pr-status.test.ts',
  'tests/p0-security-routes.test.ts',
  'lib/eve/revoked-scope-siblings.test.ts',
  'lib/legacy-p0-perf.test.ts',
]

export const CODING_WORKSPACE_DIFF_EXTRA_FILES = [
  'lib/bot-settings.test.ts',
  'lib/model-effort.test.ts',
  'lib/model-capabilities.test.ts',
]

export const DELEGATED_SUBSCRIPTS = [
  'test:device-gateway',
  'test:read-cache',
  'test:coding-workspace-diff',
]

// Pre-existing unowned/specialized files under lib/ (e.g. self-managed Docker PG
// `lib/auth-email.test.ts` or standalone legacy tests) that must not be pulled into
// `test:lib-units` unexpectedly. All newly added `lib/**/*.test.ts` files are
// auto-discovered into the standard leg.
const EXCLUDED_PREEXISTING_UNOWNED = new Set([
  'lib/abuse/workflow-model.test.ts',
  'lib/agent-history-import.test.ts',
  'lib/auth-email.test.ts',
  'lib/bot-work-tree.test.ts',
  'lib/cloud-computer/runtime.test.ts',
  'lib/computer/handler.test.ts',
  'lib/computer/official-runtime.test.ts',
  'lib/coordinator/context-usage-view.test.ts',
  'lib/coordinator/context-usage.test.ts',
  'lib/coordinator/decision-timeout.test.ts',
  'lib/eve/approval-recovery.test.ts',
  'lib/first-touch.test.ts',
  'lib/kanban-board-data.test.ts',
  'lib/live/lists.targets.test.ts',
  'lib/main-thread-model.test.ts',
  'lib/postgres-text.test.ts',
  'lib/rich-text/comments-model.test.ts',
  'lib/sidebar-view.test.ts',
  'lib/team-skill-client.test.ts',
  'lib/thread-commands.test.ts',
  'lib/workspace-navigation.test.ts',
])

const DB_OR_SPEC_PATTERN = /(?:\.db\.test\.|-db\.test\.|\.pg\.test\.|-postgres\.test\.|\.spec\.)/

function isNonNodeUnitSource(source) {
  const withoutTypePg = source.replace(/^\s*import\s+type\s+(?:\{[^}]*\}|[\w$]+)\s+from\s*['"]pg['"];?/gm, '')
  return /(?:from\s*['"](?:vitest|pg)['"]|import\(\s*['"]pg['"]\s*\)|\bREQUIRE_DB\b|\bCONVERSATION_READS_REQUIRE_DB\b)/.test(withoutTypePg)
}

function ownedByOtherScripts(root, scripts) {
  const owned = new Set()
  for (const [name, command] of Object.entries(scripts ?? {})) {
    if (name === 'test:lib-units' || typeof command !== 'string') continue
    for (const raw of command.split(/\s+/)) {
      const token = raw.replace(/^['"]|['"]$/g, '')
      if (!token.startsWith('lib/')) continue
      if (/[?*]/.test(token)) {
        for (const match of globSync(token, { cwd: root })) owned.add(match.replaceAll('\\', '/'))
      } else {
        owned.add(token)
      }
    }
  }
  return owned
}

// Auto-discovers newly added pure lib unit test files not owned by any
// other package.json script and not DB/vitest/spec tests.
export function discoverAutoLibUnitFiles(root = process.cwd(), scripts) {
  const pkgScripts = scripts ?? JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).scripts ?? {}
  const owned = ownedByOtherScripts(root, pkgScripts)
  const explicit = new Set([
    ...REACT_TEST_FILES,
    ...STANDARD_EXPLICIT_TEST_FILES,
    ...MODULE_MOCK_TEST_FILES,
    ...CODING_WORKSPACE_DIFF_EXTRA_FILES,
  ])
  const discovered = []
  const libDir = resolve(root, 'lib')
  const walk = (absDir, relDir) => {
    if (!existsSync(absDir)) return
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const rel = posix.join(relDir, entry.name)
      const abs = resolve(absDir, entry.name)
      if (entry.isDirectory()) {
        walk(abs, rel)
      } else if (entry.name.endsWith('.test.ts')) {
        if (DB_OR_SPEC_PATTERN.test(entry.name)) continue
        if (explicit.has(rel) || owned.has(rel) || EXCLUDED_PREEXISTING_UNOWNED.has(rel)) continue
        const source = readFileSync(abs, 'utf8')
        if (isNonNodeUnitSource(source)) continue
        discovered.push(rel)
      }
    }
  }
  walk(libDir, 'lib')
  return discovered.sort((a, b) => a.localeCompare(b, 'en'))
}

/** Complete list of test files covered by `test:lib-units` (for Nx graph & verification). */
export function discoverLibUnitFiles(root = process.cwd(), scripts) {
  const present = file => existsSync(resolve(root, file))
  const all = [
    ...REACT_TEST_FILES.filter(present),
    ...STRIP_TYPES_TEST_FILES.filter(present),
    ...STANDARD_EXPLICIT_TEST_FILES.filter(present),
    ...discoverAutoLibUnitFiles(root, scripts),
    ...MODULE_MOCK_TEST_FILES.filter(present),
    ...CODING_WORKSPACE_DIFF_EXTRA_FILES.filter(present),
  ]
  return [...new Set(all)].sort((a, b) => a.localeCompare(b, 'en'))
}

export function buildExecutionLegs(root = process.cwd(), scripts) {
  const present = file => existsSync(resolve(root, file))
  const autoDiscovered = discoverAutoLibUnitFiles(root, scripts)
  const reactFiles = REACT_TEST_FILES.filter(present)
  const stripFiles = STRIP_TYPES_TEST_FILES.filter(present)
  const standardFiles = [...STANDARD_EXPLICIT_TEST_FILES.filter(present), ...autoDiscovered]
  const mockFiles = MODULE_MOCK_TEST_FILES.filter(present)
  const diffExtras = CODING_WORKSPACE_DIFF_EXTRA_FILES.filter(present)

  const legs = []
  if (reactFiles.length) {
    legs.push({
      name: 'react-lib-units',
      command: process.execPath,
      args: ['--import', './scripts/server-test.mjs', '--import', './tests/support/mikka-real-react.mjs', '--import', 'tsx', '--test', ...reactFiles],
    })
  }
  if (stripFiles.length) {
    legs.push({
      name: 'daemon-strip-types',
      command: process.execPath,
      args: ['--experimental-strip-types', '--test', ...stripFiles],
    })
  }
  if (standardFiles.length) {
    legs.push({
      name: 'standard-lib-units',
      command: process.execPath,
      args: ['--import', './scripts/server-test.mjs', '--import', 'tsx', '--test', ...standardFiles],
    })
  }
  if (mockFiles.length) {
    legs.push({
      name: 'module-mock-lib-units',
      command: process.execPath,
      args: ['--experimental-test-module-mocks', '--import', './scripts/server-test.mjs', '--import', 'tsx', '--test', ...mockFiles],
    })
  }
  legs.push({ name: 'test:device-gateway', command: 'pnpm', args: ['test:device-gateway'] })
  legs.push({ name: 'test:read-cache', command: 'pnpm', args: ['test:read-cache'] })
  legs.push({ name: 'test:coding-workspace-diff', command: 'pnpm', args: ['test:coding-workspace-diff', ...diffExtras] })
  return legs
}

export function main(root = process.cwd(), run = spawnSync) {
  const legs = buildExecutionLegs(root)
  for (const leg of legs) {
    const result = run(leg.command, leg.args, { cwd: root, stdio: 'inherit', env: process.env })
    if (result.status !== 0 || result.signal || result.error) return 1
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main()
}
