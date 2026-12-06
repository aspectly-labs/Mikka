// Static pnpm version & lockfile consistency guard across package.json, pnpm-lock.yaml,
// and .github/{workflows,actions}. Prevents --frozen-lockfile drift when lockfiles are
// regenerated with a mismatched pnpm major/minor version.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const EXPECTED_LOCKFILE_VERSION_FOR_PNPM_10 = '9.0'
const EXACT_PNPM_RE = /^pnpm@(\d+\.\d+\.\d+)$/

function parsePackageManagerPnpmVersion(manifest) {
  const raw = manifest?.packageManager
  if (typeof raw !== 'string') return null
  const match = EXACT_PNPM_RE.exec(raw.trim())
  return match ? match[1] : null
}

function parseLockfileVersion(lockfileText) {
  const match = /^lockfileVersion:\s*['"]?([^'"\s]+)['"]?/m.exec(lockfileText)
  return match ? match[1] : null
}

function auditWorkflowPnpmVersions(file, yamlText, expectedVersion) {
  const violations = []
  const lines = yamlText.split(/\r?\n/)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    // 1. Env var PNPM_VERSION: '10.34.3'
    const envMatch = /^\s*PNPM_VERSION:\s*['"]?(\d+\.\d+\.\d+)['"]?\s*(?:#.*)?$/.exec(line)
    if (envMatch && envMatch[1] !== expectedVersion) {
      violations.push({ file, line: i + 1, found: envMatch[1], expected: expectedVersion, rule: 'workflow-env-pnpm-version-mismatch' })
    }

    // 2. Inline pnpm@X.Y.Z (e.g. corepack prepare pnpm@10.34.3 --activate)
    for (const pinMatch of line.matchAll(/\bpnpm@(\d+\.\d+\.\d+)\b/g)) {
      if (pinMatch[1] !== expectedVersion) {
        violations.push({ file, line: i + 1, found: pinMatch[1], expected: expectedVersion, rule: 'workflow-inline-pnpm-pin-mismatch' })
      }
    }

    // 3. pnpm/action-setup step with literal `version: X.Y.Z`
    if (/uses:\s*pnpm\/action-setup@/.test(line)) {
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
        const next = lines[j]
        if (/^\s*-\s+(?:name|uses|run):/.test(next)) break
        const verMatch = /^\s*version:\s*['"]?(\d+\.\d+\.\d+)['"]?\s*(?:#.*)?$/.exec(next)
        if (verMatch && verMatch[1] !== expectedVersion) {
          violations.push({ file, line: j + 1, found: verMatch[1], expected: expectedVersion, rule: 'action-setup-pnpm-version-mismatch' })
        }
      }
    }
  }

  return violations
}

function trackedGithubYamlFiles() {
  return execFileSync('git', ['ls-files', '.github/workflows/*.yml', '.github/actions/*/*.yml'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
}

test('root package.json pins an exact pnpm@X.Y.Z packageManager and pnpm-lock.yaml matches lockfileVersion 9.0', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const pnpmVersion = parsePackageManagerPnpmVersion(pkg)
  assert.ok(pnpmVersion, `expected exact packageManager "pnpm@X.Y.Z" in package.json, got ${JSON.stringify(pkg.packageManager)}`)

  const lockfileHead = readFileSync('pnpm-lock.yaml', 'utf8').slice(0, 256)
  const lockfileVersion = parseLockfileVersion(lockfileHead)
  const major = Number(pnpmVersion.split('.')[0])
  if (major === 10) {
    assert.equal(lockfileVersion, EXPECTED_LOCKFILE_VERSION_FOR_PNPM_10, `expected pnpm-lock.yaml lockfileVersion '${EXPECTED_LOCKFILE_VERSION_FOR_PNPM_10}' for pnpm ${pnpmVersion}`)
  } else {
    assert.ok(lockfileVersion, 'expected lockfileVersion header in pnpm-lock.yaml')
  }
})

test('all .github/workflows and .github/actions pnpm version pins match package.json packageManager', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const expectedVersion = parsePackageManagerPnpmVersion(pkg)
  assert.ok(expectedVersion, 'root package.json must pin pnpm@X.Y.Z')

  const files = trackedGithubYamlFiles()
  assert.ok(files.length > 0, 'expected tracked GitHub workflow/action YAML files')

  const violations = []
  for (const file of files) {
    violations.push(...auditWorkflowPnpmVersions(file, readFileSync(file, 'utf8'), expectedVersion))
  }
  assert.deepEqual(violations, [])
})

test('parsers and workflow auditor catch mismatched pnpm versions and non-exact packageManager specs', () => {
  assert.equal(parsePackageManagerPnpmVersion({ packageManager: 'pnpm@10.34.3' }), '10.34.3')
  assert.equal(parsePackageManagerPnpmVersion({ packageManager: 'pnpm@^10.34.3' }), null)
  assert.equal(parseLockfileVersion("lockfileVersion: '9.0'\n"), '9.0')
  assert.equal(parseLockfileVersion("lockfileVersion: '10.0'\n"), '10.0')

  const badYaml = [
    'env:',
    "  PNPM_VERSION: '11.0.0'",
    'steps:',
    '  - uses: pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1',
    '    with:',
    '      version: 9.15.0',
    '  - run: corepack prepare pnpm@11.25.0 --activate',
    '  - uses: pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1',
    '    with:',
    '      version: 10.34.3',
  ].join('\n')

  const rules = auditWorkflowPnpmVersions('.github/workflows/example.yml', badYaml, '10.34.3')
    .map(v => `${v.rule}:${v.found}`)
    .sort((a, b) => a.localeCompare(b))
  assert.deepEqual(rules, [
    'action-setup-pnpm-version-mismatch:9.15.0',
    'workflow-env-pnpm-version-mismatch:11.0.0',
    'workflow-inline-pnpm-pin-mismatch:11.25.0',
  ])
})
