// Static concurrency guard for .github/workflows/*.yml:
// 1. PR-triggered workflows must declare top-level `concurrency:` to avoid
//    duplicate runs wasting runner capacity (monotonic ratchet for legacy files).
// 2. Release/deploy/publish/promotion/production workflows must never set
//    unconditional `cancel-in-progress: true` (strict zero).
// 3. Push-to-main workflows must not set unconditional `cancel-in-progress: true`
//    (except the explicit cache-warmer `ci-dependencies.yml`).
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

const WORKFLOWS_DIR = new URL('../../.github/workflows/', import.meta.url)

// Frozen legacy allowlist for PR-triggered workflows missing top-level concurrency (2026-12-06).
const LEGACY_PR_WITHOUT_CONCURRENCY = new Set([
  'cloudflare-api-image.yml',
  'cloudflare-playwright-ci-image.yml',
])

// Explicit non-release cache-warming workflow where superseding an older warm is safe.
const ALLOWED_MAIN_PUSH_CANCEL_IN_PROGRESS = new Set([
  'ci-dependencies.yml',
])

const RELEASE_OR_DEPLOY_NAME = /(?:release|deploy|publish|promotion|production)/i

function analyzeWorkflowConcurrency(file, source) {
  const header = source.split(/^jobs:\s*$/m)[0] ?? ''
  const onBlock = (header.split(/^on:\s*$/m)[1] ?? '').split(/^[a-zA-Z0-9_-]+:/m)[0] ?? ''
  const triggersPr = /^\s{2}pull_request(?::|\s*$)/m.test(onBlock)
  const triggersPush = /^\s{2}push(?::|\s*$)/m.test(onBlock)
  const isReleaseOrDeploy = RELEASE_OR_DEPLOY_NAME.test(file)

  const concMatch = /^concurrency:\s*\n((?:[ \t]+.*\n?)*)/m.exec(header)
  const hasConcurrency = Boolean(concMatch)
  const concBlock = concMatch ? concMatch[1] : ''
  const groupMatch = /^\s+group:\s*(.+?)\s*$/m.exec(concBlock)
  const hasGroup = Boolean(groupMatch && groupMatch[1].trim().length > 0)
  const cancelMatch = /^\s+cancel-in-progress:\s*(.+?)\s*$/m.exec(concBlock)
  const cancelRaw = cancelMatch ? cancelMatch[1].replace(/^['"]|['"]$/g, '').trim() : null

  return {
    file,
    triggersPr,
    triggersPush,
    isReleaseOrDeploy,
    hasConcurrency,
    hasGroup,
    unconditionalCancel: cancelRaw === 'true',
  }
}

function scanWorkflows() {
  return readdirSync(WORKFLOWS_DIR)
    .filter(file => /\.ya?ml$/.test(file))
    .sort((a, b) => a.localeCompare(b))
    .map(file => analyzeWorkflowConcurrency(file, readFileSync(new URL(file, WORKFLOWS_DIR), 'utf8')))
}

test('no new PR-triggered workflow omits top-level concurrency', () => {
  const missing = scanWorkflows()
    .filter(w => w.triggersPr && !w.hasConcurrency && !LEGACY_PR_WITHOUT_CONCURRENCY.has(w.file))
    .map(w => w.file)
  assert.deepEqual(
    missing,
    [],
    `PR-triggered workflows must declare top-level concurrency to prevent duplicate runs: ${missing.join(', ')}`,
  )
})

test('every workflow declaring top-level concurrency provides a non-empty group', () => {
  const missingGroup = scanWorkflows()
    .filter(w => w.hasConcurrency && !w.hasGroup)
    .map(w => w.file)
  assert.deepEqual(missingGroup, [], `concurrency blocks must declare a group: ${missingGroup.join(', ')}`)
})

test('zero release/deploy/publish/promotion/production workflows set unconditional cancel-in-progress: true', () => {
  const offenders = scanWorkflows()
    .filter(w => w.isReleaseOrDeploy && w.unconditionalCancel)
    .map(w => w.file)
  assert.deepEqual(
    offenders,
    [],
    `Release/deploy workflows must never set unconditional cancel-in-progress: true: ${offenders.join(', ')}`,
  )
})

test('no push-triggered workflow sets unconditional cancel-in-progress: true outside the explicit cache-warmer allowlist', () => {
  const offenders = scanWorkflows()
    .filter(w => w.triggersPush && w.unconditionalCancel && !ALLOWED_MAIN_PUSH_CANCEL_IN_PROGRESS.has(w.file))
    .map(w => w.file)
  assert.deepEqual(
    offenders,
    [],
    `Push-triggered workflows must guard cancel-in-progress (e.g. github.ref != 'refs/heads/main'): ${offenders.join(', ')}`,
  )
})

test('concurrency analyzer catches missing PR concurrency and unsafe release cancellation while accepting guarded configs', () => {
  const badPr = [
    'name: Bad PR',
    'on:',
    '  pull_request:',
    'jobs:',
    '  test:',
    '    runs-on: ubuntu-latest',
  ].join('\n')
  const badPrResult = analyzeWorkflowConcurrency('bad-pr.yml', badPr)
  assert.equal(badPrResult.triggersPr, true)
  assert.equal(badPrResult.hasConcurrency, false)

  const unsafeRelease = [
    'name: Unsafe Release',
    'on:',
    '  push:',
    '    branches: [main]',
    'concurrency:',
    '  group: release-${{ github.ref }}',
    '  cancel-in-progress: true',
    'jobs:',
    '  deploy:',
    '    runs-on: ubuntu-latest',
  ].join('\n')
  const unsafeResult = analyzeWorkflowConcurrency('app-deploy.yml', unsafeRelease)
  assert.equal(unsafeResult.isReleaseOrDeploy, true)
  assert.equal(unsafeResult.unconditionalCancel, true)

  const safeMixed = [
    'name: Safe CI',
    'on:',
    '  push:',
    '    branches: [main]',
    '  pull_request:',
    'concurrency:',
    '  group: ci-${{ github.ref }}',
    "  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}",
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-latest',
  ].join('\n')
  const safeResult = analyzeWorkflowConcurrency('ci-safe.yml', safeMixed)
  assert.equal(safeResult.triggersPr, true)
  assert.equal(safeResult.hasConcurrency, true)
  assert.equal(safeResult.hasGroup, true)
  assert.equal(safeResult.unconditionalCancel, false)
})
