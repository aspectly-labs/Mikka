// Supply-chain guard enforcing strict-zero unpinned external GitHub Actions:
// every external `uses:` in .github/workflows/*.yml and .github/actions/*/action.yml
// must pin a full 40-character lowercase hex commit SHA (not a mutable tag/branch).
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

const WORKFLOWS_DIR = new URL('../../.github/workflows/', import.meta.url)
const ACTIONS_DIR = new URL('../../.github/actions/', import.meta.url)

const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/

function findUnpinnedActions(label, source) {
  const unpinned = []
  const lines = source.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim().startsWith('#')) continue
    const match = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/.exec(line)
    if (!match) continue
    const ref = match[1].replace(/^['"]|['"]$/g, '')
    // Local repo actions and reusable workflows (./...) are bound to the checkout commit.
    if (ref.startsWith('./')) continue
    // Docker actions must pin a sha256 digest if ever used.
    if (ref.startsWith('docker://')) {
      if (!/@sha256:[0-9a-f]{64}$/.test(ref)) {
        unpinned.push(`${label}:${i + 1} ${ref}`)
      }
      continue
    }
    const atIndex = ref.lastIndexOf('@')
    const pinnedRef = atIndex === -1 ? '' : ref.slice(atIndex + 1)
    if (!FULL_COMMIT_SHA.test(pinnedRef)) {
      unpinned.push(`${label}:${i + 1} ${ref}`)
    }
  }
  return unpinned
}

test('every external GitHub Action in .github/workflows/ is pinned to a 40-char commit SHA', () => {
  const files = readdirSync(WORKFLOWS_DIR)
    .filter(file => /\.ya?ml$/.test(file))
    .sort((a, b) => a.localeCompare(b))
  const unpinned = files.flatMap(file =>
    findUnpinnedActions(file, readFileSync(new URL(file, WORKFLOWS_DIR), 'utf8')),
  )
  assert.deepEqual(
    unpinned,
    [],
    `All external GitHub Actions must pin a full 40-char commit SHA:\n${unpinned.join('\n')}`,
  )
})

test('every external GitHub Action in .github/actions/ composite actions is pinned to a 40-char commit SHA', () => {
  if (!existsSync(ACTIONS_DIR)) return
  const dirs = readdirSync(ACTIONS_DIR).sort((a, b) => a.localeCompare(b))
  const unpinned = []
  for (const dir of dirs) {
    const actionFile = new URL(`${dir}/action.yml`, ACTIONS_DIR)
    if (!existsSync(actionFile)) continue
    unpinned.push(...findUnpinnedActions(`actions/${dir}/action.yml`, readFileSync(actionFile, 'utf8')))
  }
  assert.deepEqual(
    unpinned,
    [],
    `All composite action external references must pin a full 40-char commit SHA:\n${unpinned.join('\n')}`,
  )
})

test('action pinning analyzer rejects mutable tags/branches/short SHAs and accepts 40-char SHAs and local paths', () => {
  const bad = [
    'steps:',
    '  - uses: actions/checkout@v4',
    '  - uses: actions/setup-node@main',
    '  - uses: pnpm/action-setup@b906aff',
    '  - uses: docker://alpine:3.20',
  ].join('\n')
  assert.equal(findUnpinnedActions('bad.yml', bad).length, 4)

  const good = [
    'steps:',
    '  # - uses: actions/checkout@v4 (comment ignored)',
    '  - uses: ./.github/actions/pnpm-install',
    '  - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4',
    '  - uses: docker://alpine@sha256:' + 'a'.repeat(64),
  ].join('\n')
  assert.deepEqual(findUnpinnedActions('good.yml', good), [])
})
