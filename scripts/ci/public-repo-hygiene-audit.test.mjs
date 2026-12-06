// Static public-repository hygiene guard for aspectly-labs/Mikka.
// Prevents hardcoded developer/private-repo absolute paths, plaintext secret/token literals,
// and private-repo relative checkout paths from leaking into the public repository.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const SELF = 'scripts/ci/public-repo-hygiene-audit.test.mjs'
const CODE_ROOT_RE = /^(?:apps|lib|packages|scripts|services|cloudflare|\.github\/workflows)\//
const RUNTIME_ROOT_RE = /^(?:apps|lib|packages|services|cloudflare)\//
const TEXT_FILE_RE = /\.(?:[cm]?[jt]sx?|json|ya?ml|sh|py|mjs|cjs|toml|md|txt)$/
const TEST_FIXTURE_RE = /(?:\.test\.|\.spec\.|\/fixtures\/|\/tests\/support\/|\/tests\/fakes\/)/

const LOCAL_PRIVATE_PATH_PATTERNS = [
  {
    id: 'local-home-private-repo',
    pattern: /(?:\/Users\/[A-Za-z0-9._-]+\/|\/home\/[A-Za-z0-9._-]+\/|C:\\Users\\[A-Za-z0-9._-]+\\)[^\s'"`]*?(?:mikka-hosted-ui|mikka-cloud|\.hosted-ui|\.gemini\/antigravity)/g,
  },
  {
    id: 'macos-applications-bundle',
    pattern: /(?:^|[\s'"`=(])\/Applications\/(?!(?:Xcode|Mikka)[^/\s'"`]*\.app\b)[A-Za-z0-9 ._-]+\.app(?:\/[^\s'"`]*)?/g,
  },
]

const PATH_POLICY_TEST_ALLOWLIST = new Set([
  'scripts/no-competitor-source.test.mjs',
])

const TOKEN_MASKING_TEST_ALLOWLIST = new Set([
  'lib/coordinator/reasoning-mask.test.ts',
])

const PLAINTEXT_TOKEN_PATTERNS = [
  { id: 'github-classic-pat', pattern: /\bghp_[A-Za-z0-9]{36}\b/g },
  { id: 'github-fine-grained-pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{82}\b/g },
  { id: 'anthropic-api-key', pattern: /\bsk-ant-api03-[A-Za-z0-9_-]{24,}\b/g },
  { id: 'stripe-live-secret-key', pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{24,}\b/g },
  { id: 'slack-token', pattern: /\bxox[baprs]-[0-9]{10,}-[0-9]{10,}-[A-Za-z0-9]{20,}\b/g },
  { id: 'aws-access-key-id', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
]

const PRIVATE_REPO_LEAK_PATTERNS = [
  {
    id: 'relative-private-repo-path',
    pattern: /(?:\.\.\/)+(?:mikka-hosted-ui|mikka-cloud)(?:\/[^\s'"`]*)?/g,
  },
  {
    id: 'private-cloud-ops-policy-path',
    pattern: /mikka-cloud\/docs\/operations\/(?:secrets|staging|cutover|smoke-accounts)/g,
  },
]

function scanWithPatterns(file, text, patterns) {
  const hits = []
  for (const { id, pattern } of patterns) {
    pattern.lastIndex = 0
    if (pattern.test(text)) hits.push({ file, rule: id })
  }
  return hits
}

function findLocalPrivatePaths(file, text) {
  return scanWithPatterns(file, text, LOCAL_PRIVATE_PATH_PATTERNS)
}

function findPlaintextTokens(file, text) {
  return scanWithPatterns(file, text, PLAINTEXT_TOKEN_PATTERNS)
}

function findPrivateRepoPathLeaks(file, text) {
  return scanWithPatterns(file, text, PRIVATE_REPO_LEAK_PATTERNS)
}

function trackedPublicFiles() {
  const overlay = process.env.MIKKA_UI_OVERLAY_DIR?.trim().replace(/^\.\//, '').replace(/\/$/, '')
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
    .filter(file => file !== SELF && !file.startsWith('.hosted-ui/') && !(overlay && file.startsWith(`${overlay}/`)))
}

test('tracked public Mikka code contains no hardcoded local private-repo paths or macOS app bundle paths', () => {
  const violations = []
  for (const file of trackedPublicFiles()) {
    if (!CODE_ROOT_RE.test(file) || !TEXT_FILE_RE.test(file) || PATH_POLICY_TEST_ALLOWLIST.has(file)) continue
    violations.push(...findLocalPrivatePaths(file, readFileSync(file, 'utf8')))
  }
  assert.deepEqual(violations, [])
})

test('tracked public Mikka files contain no plaintext API keys or access tokens', () => {
  const violations = []
  for (const file of trackedPublicFiles()) {
    if (!TEXT_FILE_RE.test(file)) continue
    if (file === 'pnpm-lock.yaml' || TOKEN_MASKING_TEST_ALLOWLIST.has(file)) continue
    violations.push(...findPlaintextTokens(file, readFileSync(file, 'utf8')))
  }
  assert.deepEqual(violations, [])
})

test('tracked public Mikka runtime code contains no relative private-repo paths or private ops policy leaks', () => {
  const violations = []
  for (const file of trackedPublicFiles()) {
    if (!RUNTIME_ROOT_RE.test(file) || !TEXT_FILE_RE.test(file) || TEST_FIXTURE_RE.test(file)) continue
    violations.push(...findPrivateRepoPathLeaks(file, readFileSync(file, 'utf8')))
  }
  assert.deepEqual(violations, [])
})

test('findLocalPrivatePaths catches developer home private-repo paths and /Applications/*.app bundles', () => {
  const homePath = `const p = "/Users/dev/work/mikka-hosted-ui/core/index.ts"`
  const appPath = `const app = "/Applications/ExampleDesktop.app/Contents/Resources/app.asar"`
  const safePath = `const ok = "lib/ui-overlay.mjs"`
  assert.deepEqual(findLocalPrivatePaths('scripts/a.mjs', homePath), [{ file: 'scripts/a.mjs', rule: 'local-home-private-repo' }])
  assert.deepEqual(findLocalPrivatePaths('scripts/a.mjs', appPath), [{ file: 'scripts/a.mjs', rule: 'macos-applications-bundle' }])
  assert.deepEqual(findLocalPrivatePaths('scripts/a.mjs', safePath), [])
})

test('findPlaintextTokens catches synthetic GitHub, Anthropic, Stripe, Slack, and AWS token shapes', () => {
  const syntheticTokens = [
    ['github-classic-pat', 'ghp_' + 'A'.repeat(36)],
    ['github-fine-grained-pat', 'github_pat_' + 'b'.repeat(82)],
    ['anthropic-api-key', 'sk-ant-api03-' + 'c'.repeat(28)],
    ['stripe-live-secret-key', 'sk_live_' + 'd'.repeat(26)],
    ['slack-token', 'xoxb-' + '1'.repeat(12) + '-' + '2'.repeat(12) + '-' + 'e'.repeat(24)],
    ['aws-access-key-id', 'AKIA' + '1234567890ABCDEF'],
  ]
  for (const [rule, token] of syntheticTokens) {
    assert.deepEqual(findPlaintextTokens('lib/config.ts', `const t = "${token}"`), [{ file: 'lib/config.ts', rule }])
  }
  assert.deepEqual(findPlaintextTokens('lib/config.ts', 'const ref = "infisical://prod/api-key"'), [])
})

test('findPrivateRepoPathLeaks catches relative private-repo checkouts and private ops policy paths', () => {
  assert.deepEqual(
    findPrivateRepoPathLeaks('lib/runtime.ts', 'import x from "../../mikka-hosted-ui/core/app.tsx"'),
    [{ file: 'lib/runtime.ts', rule: 'relative-private-repo-path' }],
  )
  assert.deepEqual(
    findPrivateRepoPathLeaks('lib/runtime.ts', 'const doc = "mikka-cloud/docs/operations/secrets/prod.md"'),
    [{ file: 'lib/runtime.ts', rule: 'private-cloud-ops-policy-path' }],
  )
  assert.deepEqual(findPrivateRepoPathLeaks('lib/runtime.ts', 'import { uiOverlay } from "./ui-overlay.mjs"'), [])
})
