// #2886: integration tests retain the actual provider client and substitute HTTP.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

const baselinePath = 'scripts/external-client-mock-baseline.json'
const clients = new Set(['e2b', '@slack/web-api', '@slack/bolt', '@chat-adapter/slack', '@octokit/rest', '@octokit/core', 'octokit',
  'lib/computer/e2b-provider', 'lib/factory/merge', 'lib/slack/automation-notice', 'lib/slack/install-provider',
  'lib/github/user-access', 'lib/github/cloud', 'lib/github/official-cloud-relay', 'lib/github/pull-directory',
  'lib/github/pull-detail', 'lib/github/pull-merge', 'lib/github/mcp'])

function modulePath(file, value) {
  const path = value.startsWith('@/') ? value.slice(2) : value.startsWith('.') ? posix.normalize(posix.join(dirname(file), value)) : value
  return path.replace(/\.[cm]?[jt]sx?$/, '')
}

function literal(node) {
  if (!node) return null
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'href') return literal(node.expression)
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') return literal(node.arguments?.[0])
  return null
}

export function externalClientMocks(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true), found = []
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'module') {
      const value = literal(node.arguments[0]), target = value && modulePath(file, value)
      if (target && clients.has(target)) found.push({ file, module: target, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1 })
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

export function findStaleExternalClientMocks(findings, baseline) {
  const counts = new Map()
  for (const item of findings) {
    const key = `${item.file}:${item.module}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const stale = []
  for (const [key, count] of Object.entries(baseline)) {
    if (!Number.isInteger(count) || count < 1) continue
    const actual = counts.get(key) ?? 0
    if (actual < count) {
      stale.push(`${baselinePath}: stale entry (${key}: baseline ${count}, actual ${actual}); ${actual ? `lower to ${actual}` : 'remove entry'}`)
    }
  }
  return stale
}

export function auditExternalClientMocks(findings, baseline, previous = baseline, options = {}) {
  const errors = [], counts = new Map()
  for (const item of findings) {
    const key = `${item.file}:${item.module}`, count = (counts.get(key) ?? 0) + 1
    counts.set(key, count)
    if (count > (baseline[key] ?? 0)) errors.push(`${item.file}:${item.line} provider-module-mock: ${item.module}; use tests/fakes HTTP service`)
  }
  for (const [key, count] of Object.entries(baseline)) {
    if (!Number.isInteger(count) || count < 1 || count > (previous[key] ?? 0)) {
      errors.push(`${baselinePath}: baseline may only shrink (${key})`)
    }
  }
  // Only fail on stale lower baseline entries when --strict-ratchet is requested.
  // Default CI allows unratcheted reductions so parallel PRs do not conflict on shared baselines.
  if (options.strictRatchet) {
    errors.push(...findStaleExternalClientMocks(findings, baseline))
  }
  return errors
}

export function repositoryExternalClientMocks(root = process.cwd()) {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0')
  return [...new Set(files)].filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/(?:^|\/)(?:node_modules|\.hosted-ui|\.output)\//.test(file) && existsSync(resolve(root, file)))
    .flatMap(file => externalClientMocks(file, readFileSync(resolve(root, file), 'utf8')))
}

// Merge-queue candidates check out a synthetic ref (gh-readonly-queue/...) with
// no origin/main. Resolve the trusted base from the event payload, a fetched
// ref, or the merge commit's first parent (the base side on queue checkouts).
export function trustedPolicyBase(root = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const has = ref => { try { git('rev-parse', '--verify', `${ref}^{commit}`); return true } catch { return false } }
  // merge-base exits nonzero when a shallow checkout has no shared ancestor — a
  // present-but-disconnected ref must skip to the next candidate, not crash.
  const mergeBase = (a, b) => { try { return git('merge-base', a, b) } catch { return '' } }
  const candidates = []
  try {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8'))
    candidates.push(event.merge_group?.base_sha, event.pull_request?.base?.sha)
  } catch {}
  candidates.push('origin/main', 'FETCH_HEAD')
  if (has('HEAD^2')) candidates.push('HEAD^1')
  const head = git('rev-parse', 'HEAD')
  for (const ref of candidates.filter(Boolean)) {
    // A merge base equal to HEAD means the ref IS the candidate (FETCH_HEAD
    // after checkout) — never trusted, or increases would compare to themselves.
    if (has(ref)) {
      const base = mergeBase('HEAD', ref)
      if (base && base !== head) return base
    }
  }
  try { execFileSync('git', ['fetch', '--depth=100', 'origin', 'main'], { cwd: root, stdio: 'ignore' }) } catch {}
  return mergeBase('HEAD', 'origin/main')
}

export function runExternalClientMockPolicy(root = process.cwd(), options = {}) {
  const baseline = JSON.parse(readFileSync(resolve(root, baselinePath), 'utf8'))
  if (Object.keys(baseline).length > 0) {
    return [`${baselinePath}: permanently locked at 0 entries (found ${Object.keys(baseline).length}); use tests/fakes HTTP service instead of provider module mocks`]
  }
  // Compare against the merge base so the same PR cannot enlarge its allowance.
  // On the introducing PR there is no older allowance; later PRs can only remove.
  const base = trustedPolicyBase(root)
  // No resolvable base means no older allowance to compare against, same as the
  // introducing PR: the baseline only needs the not-above-baseline check.
  const exists = base && execFileSync('git', ['ls-tree', '--name-only', base, '--', baselinePath], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const previous = exists ? JSON.parse(execFileSync('git', ['show', `${base}:${baselinePath}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) : baseline
  return auditExternalClientMocks(repositoryExternalClientMocks(root), baseline, previous, {
    strictRatchet: Boolean(options.strictRatchet),
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const strictRatchet = process.argv.includes('--strict-ratchet')
  const errors = runExternalClientMockPolicy(process.cwd(), { strictRatchet })
  for (const error of errors) console.error(error)
  process.exitCode = errors.length ? 1 : 0
}
