// Static monotonic ratchet guard ensuring every runnable job in .github/workflows/
// declares a bounded `timeout-minutes` (preventing runaway runners from hanging
// up to GitHub Actions' 360-minute default).
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

const WORKFLOWS_DIR = new URL('../../.github/workflows/', import.meta.url)

// Default ceiling for standard CI jobs, and absolute hard ceiling even for heavy release builds.
const MAX_STANDARD_TIMEOUT_MINUTES = 60
const MAX_HARD_TIMEOUT_MINUTES = 120

// Frozen legacy allowlists as of 2026-12-06 (may only shrink, never grow).
const LEGACY_MISSING_TIMEOUT_JOBS = new Set([
  'cloudflare-app-deploy.yml:serving-release',
  'e2b-official-runtime.yml:test',
])

const LEGACY_HIGH_TIMEOUT_JOBS = new Map([
  ['cloud-services-ci.yml:qualify', 90],
  ['desktop-release.yml:macos', 90],
  ['e2b-official-runtime.yml:web-ready', 95],
  ['e2b-runtime-release.yml:await-web', 95],
  ['e2b-template.yml:build', 90],
  ['mobile-next-ios.yml:ios', 120],
  ['thread-lifecycle-acceptance.yml:acceptance', 85],
])

function parseTimeoutMaxMinutes(rawValue) {
  const trimmed = rawValue.trim()
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed)
  }
  // Support bounded GitHub Actions expressions like `${{ cond && 60 || 30 }}`
  // by extracting numeric branches after removing quoted string literals.
  if (trimmed.startsWith('${{') && trimmed.endsWith('}}')) {
    const withoutStrings = trimmed.replace(/'[^']*'|"[^"]*"/g, '')
    const numbers = [...withoutStrings.matchAll(/\b\d+(?:\.\d+)?\b/g)].map(m => Number(m[0]))
    if (numbers.length > 0 && numbers.every(n => Number.isFinite(n) && n > 0)) {
      return Math.max(...numbers)
    }
  }
  return Number.NaN
}

function inspectWorkflowTimeouts(file, source) {
  const jobsSection = source.split(/^jobs:\s*$/m)[1] ?? ''
  const matches = [...jobsSection.matchAll(/^  ([A-Za-z0-9_-]+):\s*$/gm)]
  const results = []
  for (let i = 0; i < matches.length; i++) {
    const jobId = matches[i][1]
    const block = jobsSection.slice(matches[i].index, matches[i + 1]?.index ?? jobsSection.length)
    // Reusable workflow caller jobs (`uses:`) do not accept `timeout-minutes`.
    if (!/^    runs-on:/m.test(block)) continue
    const match = /^    timeout-minutes:\s*(.+?)\s*$/m.exec(block)
    if (!match) {
      results.push({ key: `${file}:${jobId}`, status: 'missing', minutes: null })
      continue
    }
    const minutes = parseTimeoutMaxMinutes(match[1])
    if (!Number.isFinite(minutes) || minutes <= 0) {
      results.push({ key: `${file}:${jobId}`, status: 'invalid', minutes: null, raw: match[1] })
      continue
    }
    results.push({ key: `${file}:${jobId}`, status: 'ok', minutes })
  }
  return results
}

function scanAllWorkflowTimeouts() {
  const files = readdirSync(WORKFLOWS_DIR)
    .filter(file => /\.ya?ml$/.test(file))
    .sort((a, b) => a.localeCompare(b))
  return files.flatMap(file =>
    inspectWorkflowTimeouts(file, readFileSync(new URL(file, WORKFLOWS_DIR), 'utf8')),
  )
}

test('no new runnable workflow jobs omit timeout-minutes or use invalid values', () => {
  const entries = scanAllWorkflowTimeouts()
  const invalid = entries.filter(e => e.status === 'invalid').map(e => `${e.key}=${e.raw}`)
  assert.deepEqual(invalid, [], `Invalid timeout-minutes declarations: ${invalid.join(', ')}`)

  const unexpectedMissing = entries
    .filter(e => e.status === 'missing' && !LEGACY_MISSING_TIMEOUT_JOBS.has(e.key))
    .map(e => e.key)
  assert.deepEqual(
    unexpectedMissing,
    [],
    `Every new runnable job must declare timeout-minutes: ${unexpectedMissing.join(', ')}`,
  )
})

test('every runnable workflow job stays within the 60-minute standard cap or its frozen legacy ceiling (hard max 120m)', () => {
  const entries = scanAllWorkflowTimeouts().filter(e => e.status === 'ok')
  const overHardCap = entries
    .filter(e => e.minutes > MAX_HARD_TIMEOUT_MINUTES)
    .map(e => `${e.key}=${e.minutes}`)
  assert.deepEqual(
    overHardCap,
    [],
    `No job may exceed the hard ${MAX_HARD_TIMEOUT_MINUTES}-minute timeout cap: ${overHardCap.join(', ')}`,
  )

  const overStandard = []
  for (const entry of entries) {
    if (entry.minutes <= MAX_STANDARD_TIMEOUT_MINUTES) continue
    const legacyCap = LEGACY_HIGH_TIMEOUT_JOBS.get(entry.key)
    if (legacyCap === undefined || entry.minutes > legacyCap) {
      overStandard.push(`${entry.key}=${entry.minutes} (max ${legacyCap ?? MAX_STANDARD_TIMEOUT_MINUTES})`)
    }
  }
  assert.deepEqual(
    overStandard,
    [],
    `Jobs exceeding ${MAX_STANDARD_TIMEOUT_MINUTES} minutes without a legacy cap or exceeding their ratchet: ${overStandard.join(', ')}`,
  )
})

test('timeout inspector catches missing, invalid, and excessive timeouts while ignoring reusable workflow callers', () => {
  const sample = [
    'jobs:',
    '  caller:',
    '    uses: ./.github/workflows/other.yml',
    '  good:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '  expr-ok:',
    '    runs-on: ubuntu-latest',
    "    timeout-minutes: ${{ inputs.fast == 'true' && 10 || 45 }}",
    '  missing:',
    '    runs-on: ubuntu-latest',
    '  invalid:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 0',
    '  too-high:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 180',
  ].join('\n')

  const inspected = inspectWorkflowTimeouts('sample.yml', sample)
  assert.deepEqual(inspected, [
    { key: 'sample.yml:good', status: 'ok', minutes: 15 },
    { key: 'sample.yml:expr-ok', status: 'ok', minutes: 45 },
    { key: 'sample.yml:missing', status: 'missing', minutes: null },
    { key: 'sample.yml:invalid', status: 'invalid', minutes: null, raw: '0' },
    { key: 'sample.yml:too-high', status: 'ok', minutes: 180 },
  ])
})
