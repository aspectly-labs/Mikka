// L4 external architecture approval gate (docs/engineering/HANDBOOK.md#agent-architecture-governance-l1l2l4).
// Detects changes touching major architectural surfaces (new DB tables/core entities,
// public protocol contracts, desktop RPC wire contracts, package export visibility,
// R4 compatibility shims, and CI/governance gates) and
// verifies that the PR or commits carry an ADR, Spec, or Issue authority reference.
// Zero false positives on ordinary bug fixes and approved-architecture slices.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const GIT_BIN =
  ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find(p => existsSync(p)) ?? '/usr/bin/git'

export const REQUIRED_CODEOWNERS_PATHS = Object.freeze([
  '/AGENTS.md',
  '/.specify/',
  '/docs/engineering/HANDBOOK.md',
  '/lib/db/schema.ts',
  '/drizzle/',
  '/packages/protocol/',
  '/scripts/compat-lifecycle-ledger.json',
  '/lib/desktop-rpc/output-schemas.ts',
  '/lib/desktop-rpc/registry.ts',
  '/lib/desktop-rpc/schemas.ts',
  '/lib/desktop-rpc/version.ts',
  '/lib/desktop-rpc/wire.ts',
  '/scripts/desktop-output-schema-baseline.json',
  '/scripts/check-desktop-output-schemas.mjs',
  '/scripts/generate-desktop-rpc-contract.mjs',
  '/docs/architecture/desktop-rpc-contract.generated.json',
  '/docs/architecture/desktop-rpc-contracts.md',
  '/.github/workflows/',
  '/scripts/ci/',
])

const DB_SCHEMA_STRUCTURAL_RE = /\b(?:pgTable|pgEnum|pgSchema|foreignKey|uniqueIndex|check)\s*\(|\.\s*references\s*\(/
const COMPAT_SHIM_ADDITION_RE = /"(?:id|path)"\s*:/
const TEST_FILE_RE = /(?:\.test\.|\.spec\.|\/__tests__\/)/
const ADR_FILE_RE = /^docs\/design\/decisions\/20\d{2}-\d{2}-\d{2}-[a-z0-9-]+\.md$/
const PACKAGE_VISIBILITY_RE = /^(?:package\.json|(?:packages|apps|cloudflare|services)(?:\/[^/]+)*\/package\.json)$/
const PACKAGE_VISIBILITY_EXCLUDED_RE = /(?:^|\/)(?:node_modules|dist|out|build|coverage)(?:\/|$)|(?:^|\/)scripts\/(?:ci|e2b)\/fixtures\/|(?:^|\/)packages\/daemon\/test\/fixtures\//
export const DESKTOP_WIRE_CONTRACT_PATHS = new Set([
  'lib/desktop-rpc/output-schemas.ts',
  'lib/desktop-rpc/registry.ts',
  'lib/desktop-rpc/schemas.ts',
  'lib/desktop-rpc/version.ts',
  'lib/desktop-rpc/wire.ts',
  'scripts/desktop-output-schema-baseline.json',
  'scripts/check-desktop-output-schemas.mjs',
  'scripts/generate-desktop-rpc-contract.mjs',
  'docs/architecture/desktop-rpc-contract.generated.json',
  'docs/architecture/desktop-rpc-contracts.md',
])

const EVIDENCE_PATTERNS = Object.freeze([
  {
    kind: 'adr',
    regex: /\bdocs\/design\/decisions\/20\d{2}-\d{2}-\d{2}-[a-z0-9-]+\.md\b|\bADR[-:\s#]+(?:20\d{2}-\d{2}-\d{2}(?:-\d{4})?|\d+)\b/i,
  },
  {
    kind: 'spec',
    regex: /\.specify\/[A-Za-z0-9._/-]+|\b(?:Spec|RFC|Design\s+Doc)\s*[:#]\s*[A-Za-z0-9._/#-]+/i,
  },
  {
    kind: 'issue',
    regex: /(?:^|[\s([])(?:MIK-\d+|#\d+)\b|\bArchitecture-Approval:\s*\S+/i,
  },
])

function normalizePath(filePath) {
  return String(filePath ?? '').replaceAll('\\', '/').replace(/^\.\//, '')
}

export function stripHtmlComments(text) {
  return String(text ?? '').replace(/<!--[\s\S]*?-->/g, '')
}

function normalizeFileEntries(files) {
  return files.map(entry => {
    if (typeof entry === 'string') {
      return { path: normalizePath(entry), status: 'M' }
    }
    return {
      path: normalizePath(entry?.path),
      status: String(entry?.status ?? 'M').toUpperCase(),
      exportVisibility: entry?.exportVisibility === true,
    }
  })
}

export function detectArchitecturalSurfaces({ files, addedLinesByFile = null }) {
  if (!Array.isArray(files)) {
    throw new TypeError('ARCH_GATE_FILES_ARRAY_REQUIRED')
  }
  const normalized = normalizeFileEntries(files)
  const triggered = []

  for (const entry of normalized) {
    const { path, status } = entry
    if (!path) continue
    if (entry.exportVisibility) {
      triggered.push({ surface: 'public-package-visibility', path, reason: 'Workspace or deployment package public exports visibility change' })
      continue
    }
    if (DESKTOP_WIRE_CONTRACT_PATHS.has(path)) {
      triggered.push({ surface: 'public-wire-contract', path, reason: 'Desktop RPC wire contract, freeze ledger, generated schema artifact, or codec change' })
      continue
    }
    if (status === 'D') continue
    const isTest = TEST_FILE_RE.test(path)
    const hasDiff = addedLinesByFile !== null && Object.prototype.hasOwnProperty.call(addedLinesByFile, path)
    const addedLines = hasDiff ? String(addedLinesByFile[path] ?? '') : null

    if (/^drizzle\/[^/]+\.sql$/.test(path)) {
      triggered.push({ surface: 'db-schema-entity', path, reason: 'SQL migration under drizzle/' })
      continue
    }

    if ((path === 'lib/db/schema.ts' || path.startsWith('lib/db/schema/')) && !isTest) {
      if (addedLines === null || DB_SCHEMA_STRUCTURAL_RE.test(addedLines)) {
        triggered.push({ surface: 'db-schema-entity', path, reason: 'DB table/entity schema change' })
      }
      continue
    }

    if ((path.startsWith('packages/protocol/src/') && !isTest) || (path === 'packages/protocol/package.json' && !entry.exportVisibility)) {
      triggered.push({ surface: 'public-protocol-contract', path, reason: 'Public @mikka/protocol contract change' })
      continue
    }

    if (path === 'scripts/compat-lifecycle-ledger.json') {
      if (addedLines === null || COMPAT_SHIM_ADDITION_RE.test(addedLines)) {
        triggered.push({ surface: 'compat-shim-ledger', path, reason: 'New or modified R4 compatibility shim entry' })
      }
      continue
    }

    if (
      path === 'AGENTS.md' ||
      path === 'docs/engineering/HANDBOOK.md' ||
      path === '.github/CODEOWNERS' ||
      path.startsWith('.specify/') ||
      path.startsWith('.github/workflows/') ||
      (path.startsWith('scripts/ci/') && !isTest)
    ) {
      triggered.push({ surface: 'governance-and-ci-gates', path, reason: 'Governance or CI gate rule change' })
    }
  }

  return triggered
}

export function extractArchitectureEvidence({ prTitle = '', prBody = '', commitMessages = [], files = [] }) {
  const evidence = []
  const normalized = normalizeFileEntries(files)
  for (const { path, status } of normalized) {
    if (status !== 'D' && ADR_FILE_RE.test(path)) {
      evidence.push({ kind: 'adr_file', match: path })
    }
  }

  const commitsText = Array.isArray(commitMessages) ? commitMessages.join('\n') : String(commitMessages ?? '')
  const corpus = [String(prTitle ?? ''), stripHtmlComments(prBody), commitsText].filter(Boolean).join('\n')

  for (const { kind, regex } of EVIDENCE_PATTERNS) {
    const m = regex.exec(corpus)
    if (m) {
      evidence.push({ kind, match: m[0].trim() })
    }
  }

  return evidence
}

export function evaluateArchitectureApprovalGate({
  files,
  addedLinesByFile = null,
  prTitle = '',
  prBody = '',
  commitMessages = [],
}) {
  const triggeredSurfaces = detectArchitecturalSurfaces({ files, addedLinesByFile })
  const requiresApproval = triggeredSurfaces.length > 0
  const evidence = requiresApproval
    ? extractArchitectureEvidence({ prTitle, prBody, commitMessages, files })
    : []
  const ok = !requiresApproval || evidence.length > 0

  return {
    ok,
    requiresApproval,
    triggeredSurfaces,
    evidence,
    missingReason: ok
      ? null
      : 'Changes touch major architectural or governance surfaces without an ADR, Spec, or Issue reference in the PR title/body or commit messages (docs/engineering/HANDBOOK.md#agent-architecture-governance-l1l2l4).',
  }
}

export function validateCodeownersCoverage(codeownersText, expectedOwner = '@alexj11324') {
  const lines = String(codeownersText ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))

  const missing = []
  for (const requiredPath of REQUIRED_CODEOWNERS_PATHS) {
    const matched = lines.some(line => {
      const [pattern, ...owners] = line.split(/\s+/)
      return pattern === requiredPath && owners.includes(expectedOwner)
    })
    if (!matched) {
      missing.push(requiredPath)
    }
  }

  return { ok: missing.length === 0, missing }
}

export function packageExportsChanged(before, after) {
  return JSON.stringify(before?.exports ?? null) !== JSON.stringify(after?.exports ?? null)
}

export function isPackageVisibilityManifestPath(filePath) {
  return PACKAGE_VISIBILITY_RE.test(filePath) && !PACKAGE_VISIBILITY_EXCLUDED_RE.test(filePath)
}

export function packageVisibilityState({ beforeExists, afterExists, before, after }) {
  if (!beforeExists && !afterExists) return false
  return packageExportsChanged(before, after)
}

function gitFileExistsAtRef(ref, filePath) {
  try {
    execFileSync(GIT_BIN, ['cat-file', '-e', `${ref}:${filePath}`], { stdio: ['ignore', 'ignore', 'ignore'] })
    return true
  } catch { return false }
}

function gitJsonAtRef(ref, filePath) {
  try {
    return JSON.parse(execFileSync(GIT_BIN, ['show', `${ref}:${filePath}`], {
      encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    }))
  } catch { return undefined }
}

function packageVisibilityChanged(baseRef, headRef, filePath) {
  if (!isPackageVisibilityManifestPath(filePath)) return false
  const beforeExists = gitFileExistsAtRef(baseRef, filePath)
  const afterExists = gitFileExistsAtRef(headRef, filePath)
  return packageVisibilityState({
    beforeExists,
    afterExists,
    before: beforeExists ? gitJsonAtRef(baseRef, filePath) : undefined,
    after: afterExists ? gitJsonAtRef(headRef, filePath) : undefined,
  })
}

function collectGitAddedLines(baseRef, headRef, filePath) {
  const diff = execFileSync(GIT_BIN, ['diff', '-U0', `${baseRef}...${headRef}`, '--', filePath], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
  return diff
    .split(/\r?\n/)
    .filter(line => line.startsWith('+') && !line.startsWith('+++'))
    .map(line => line.slice(1))
    .join('\n')
}

export function parseGitNameStatus(rawStatus, exportVisibilityFor = () => false) {
  const files = []
  for (const line of String(rawStatus ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const status = parts[0]?.[0] ?? 'M'
    if (status === 'R' && parts[1]) {
      files.push({ path: normalizePath(parts[1]), status: 'D', exportVisibility: exportVisibilityFor(parts[1]) })
    }
    const path = status === 'R' || status === 'C' ? parts[2] : parts[1]
    if (path) files.push({ path: normalizePath(path), status, exportVisibility: exportVisibilityFor(path) })
  }
  return files
}

function collectGitChangeSet(baseRef, headRef) {
  const rawStatus = execFileSync(GIT_BIN, ['diff', '--name-status', `${baseRef}...${headRef}`], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
  const mergeBase = execFileSync(GIT_BIN, ['merge-base', baseRef, headRef], { encoding: 'utf8' }).trim()
  const files = parseGitNameStatus(rawStatus, path => packageVisibilityChanged(mergeBase, headRef, path))

  const addedLinesByFile = {}
  for (const { path, status } of files) {
    if (status === 'D') continue
    if (
      path === 'lib/db/schema.ts' ||
      path.startsWith('lib/db/schema/') ||
      path === 'scripts/compat-lifecycle-ledger.json'
    ) {
      addedLinesByFile[path] = collectGitAddedLines(baseRef, headRef, path)
    }
  }

  const rawCommits = execFileSync(GIT_BIN, ['log', '--format=%s%n%b', `${baseRef}..${headRef}`], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
  const commitMessages = rawCommits.trim() ? [rawCommits.trim()] : []

  return { files, addedLinesByFile, commitMessages }
}

function parseCliArgs(argv) {
  const opts = {
    base: process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/main',
    head: 'HEAD',
    prTitle: process.env.PR_TITLE ?? '',
    prBody: process.env.PR_BODY ?? '',
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--base' && argv[i + 1]) opts.base = argv[++i]
    else if (arg === '--head' && argv[i + 1]) opts.head = argv[++i]
    else if (arg === '--pr-title' && argv[i + 1]) opts.prTitle = argv[++i]
    else if (arg === '--pr-body-file' && argv[i + 1]) opts.prBody = readFileSync(argv[++i], 'utf8')
    else if (arg === '--json') opts.json = true
  }
  return opts
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const opts = parseCliArgs(process.argv.slice(2))
  const { files, addedLinesByFile, commitMessages } = collectGitChangeSet(opts.base, opts.head)
  const result = evaluateArchitectureApprovalGate({
    files,
    addedLinesByFile,
    prTitle: opts.prTitle,
    prBody: opts.prBody,
    commitMessages,
  })

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
  } else if (!result.requiresApproval) {
    console.log('L4 architecture approval gate: PASS (no major architectural surfaces touched)')
  } else if (result.ok) {
    const surfaces = [...new Set(result.triggeredSurfaces.map(s => s.surface))].join(', ')
    const refs = result.evidence.map(e => `${e.kind}:${e.match}`).join(', ')
    console.log(`L4 architecture approval gate: PASS (surfaces=[${surfaces}], evidence=[${refs}])`)
  } else {
    console.error(`L4 architecture approval gate: FAIL\n${result.missingReason}`)
    for (const s of result.triggeredSurfaces) {
      console.error(`  - [${s.surface}] ${s.path}: ${s.reason}`)
    }
  }

  if (!result.ok) process.exitCode = 1
}
