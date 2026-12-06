// Static ratchet guard for .github/workflows/ cache and apt-get hygiene.
// Prevents introducing new unhardened apt-get installs, uncapped actions/cache
// restores, per-PR setup-node pnpm cache uploads, or uncached Playwright installs.
// Legacy allowlists are strictly monotonic (may only shrink, never grow).
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

const WORKFLOWS_DIR = new URL('../../.github/workflows/', import.meta.url)

// Frozen legacy allowlists as of 2026-12-06. New workflows or newly regressed
// workflows must never be added here; remove entries as legacy workflows are fixed.
const LEGACY_BARE_APT_INSTALL = new Set([
  'cloud-computer.yml',
  'cloudflare-app-deploy.yml',
  'coding-workspace-review.yml',
  'desktop.yml',
  'factory-visual-evidence-acceptance.yml',
])

const LEGACY_APT_WITHOUT_NO_INSTALL_RECOMMENDS = new Set([
  'cloud-computer.yml',
  'cloudflare-app-deploy.yml',
  'desktop.yml',
  'local-device-node22.yml',
  'publish-daemon.yml',
  'ui-policy.yml',
])

const LEGACY_SETUP_NODE_PNPM_CACHE = new Set([
  'cloud-computer.yml',
  'credential-vault.yml',
  'desktop-release.yml',
  'device-gateway.yml',
  'e2b-byos.yml',
  'publish-daemon.yml',
  'site-search.yml',
  'ssh-device-backend.yml',
  'subagents.yml',
  'suggestions-cron.yml',
  'unattended-sandbox.yml',
])

const LEGACY_UNCACHED_PLAYWRIGHT_INSTALL = new Set([
  'analytics-ssr.yml',
  'composer-production-acceptance.yml',
  'desktop.yml',
  'issue1415-deployed-production.yml',
  'nightly-journey.yml',
  'run-trace-acceptance.yml',
  'unattended-sandbox.yml',
])

function analyzeWorkflowSource(source) {
  const codeLines = source.split('\n').filter(line => !line.trim().startsWith('#'))
  const code = codeLines.join('\n')

  const aptInstallLines = codeLines.filter(line => /\bapt-get\b/.test(line) && /\binstall\b/.test(line))
  const hasAptTimeoutsAndRetries = /Acquire::Retries=/.test(code) && /Acquire::http::Timeout=/.test(code)

  return {
    bareAptInstall: aptInstallLines.length > 0 && !hasAptTimeoutsAndRetries,
    aptWithoutNoInstallRecommends: aptInstallLines.some(line => !line.includes('--no-install-recommends')),
    setupNodePnpmCache: /^\s*cache:\s*['"]?pnpm['"]?\s*$/m.test(code),
    uncappedActionsCache: /uses:\s*actions\/cache/.test(code) && !code.includes('SEGMENT_DOWNLOAD_TIMEOUT_MINS'),
    uncachedPlaywrightInstall:
      /playwright\s+install[^\n]*--with-deps/.test(code) && !/uses:\s*actions\/cache/.test(code),
  }
}

function scanWorkflows() {
  const files = readdirSync(WORKFLOWS_DIR)
    .filter(file => /\.ya?ml$/.test(file))
    .sort((a, b) => a.localeCompare(b))
  return files.map(file => ({
    file,
    ...analyzeWorkflowSource(readFileSync(new URL(file, WORKFLOWS_DIR), 'utf8')),
  }))
}

test('zero workflows use actions/cache without SEGMENT_DOWNLOAD_TIMEOUT_MINS', () => {
  const offenders = scanWorkflows()
    .filter(entry => entry.uncappedActionsCache)
    .map(entry => entry.file)
  assert.deepEqual(
    offenders,
    [],
    `Workflows using actions/cache must set SEGMENT_DOWNLOAD_TIMEOUT_MINS to prevent 10-minute hangs: ${offenders.join(', ')}`,
  )
})

test('no new workflows add bare apt-get install without retries and HTTP timeouts', () => {
  const unexpected = scanWorkflows()
    .filter(entry => entry.bareAptInstall && !LEGACY_BARE_APT_INSTALL.has(entry.file))
    .map(entry => entry.file)
  assert.deepEqual(
    unexpected,
    [],
    `New apt-get install calls must configure Acquire::Retries and Acquire::http::Timeout: ${unexpected.join(', ')}`,
  )
})

test('no new workflows add apt-get install without --no-install-recommends', () => {
  const unexpected = scanWorkflows()
    .filter(entry => entry.aptWithoutNoInstallRecommends && !LEGACY_APT_WITHOUT_NO_INSTALL_RECOMMENDS.has(entry.file))
    .map(entry => entry.file)
  assert.deepEqual(
    unexpected,
    [],
    `New apt-get install calls must pass --no-install-recommends: ${unexpected.join(', ')}`,
  )
})

test('no new workflows use per-PR setup-node cache: pnpm instead of ./.github/actions/pnpm-install', () => {
  const unexpected = scanWorkflows()
    .filter(entry => entry.setupNodePnpmCache && !LEGACY_SETUP_NODE_PNPM_CACHE.has(entry.file))
    .map(entry => entry.file)
  assert.deepEqual(
    unexpected,
    [],
    `Use ./.github/actions/pnpm-install (read-only PR restore) instead of setup-node cache: pnpm: ${unexpected.join(', ')}`,
  )
})

test('no new workflows run uncached playwright install --with-deps', () => {
  const unexpected = scanWorkflows()
    .filter(entry => entry.uncachedPlaywrightInstall && !LEGACY_UNCACHED_PLAYWRIGHT_INSTALL.has(entry.file))
    .map(entry => entry.file)
  assert.deepEqual(
    unexpected,
    [],
    `New Playwright CI installs must pair with actions/cache restore for browsers/native-debs: ${unexpected.join(', ')}`,
  )
})

test('workflow hygiene analyzer detects regressions and accepts hardened workflows', () => {
  const badWorkflow = [
    'jobs:',
    '  test:',
    '    steps:',
    '      - uses: actions/cache/restore@v4',
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          cache: pnpm',
    '      - run: sudo apt-get install -y curl',
  ].join('\n')
  assert.deepEqual(analyzeWorkflowSource(badWorkflow), {
    bareAptInstall: true,
    aptWithoutNoInstallRecommends: true,
    setupNodePnpmCache: true,
    uncappedActionsCache: true,
    uncachedPlaywrightInstall: false,
  })

  const uncachedPw = 'steps:\n  - run: pnpm exec playwright install --with-deps chromium\n'
  assert.equal(analyzeWorkflowSource(uncachedPw).uncachedPlaywrightInstall, true)

  const hardenedWorkflow = [
    'env:',
    "  SEGMENT_DOWNLOAD_TIMEOUT_MINS: '2'",
    'jobs:',
    '  test:',
    '    steps:',
    '      - uses: actions/cache/restore@v4',
    '      - uses: ./.github/actions/pnpm-install',
    '      - run: |',
    '          apt_options=(-o Acquire::Retries=3 -o Acquire::http::Timeout=30)',
    '          sudo apt-get "${apt_options[@]}" install -y --no-install-recommends curl',
    '          pnpm exec playwright install --only-shell chromium',
  ].join('\n')
  assert.deepEqual(analyzeWorkflowSource(hardenedWorkflow), {
    bareAptInstall: false,
    aptWithoutNoInstallRecommends: false,
    setupNodePnpmCache: false,
    uncappedActionsCache: false,
    uncachedPlaywrightInstall: false,
  })
})
