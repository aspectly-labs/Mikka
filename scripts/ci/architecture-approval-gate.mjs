// L4 external architecture approval gate (docs/engineering/HANDBOOK.md#agent-architecture-governance-l1l2l4)
// and Standing Rule #10 hard merge-blocker enforcement (AGENTS.md):
// - Detects changes touching major architectural surfaces (new DB tables/core entities,
//   public protocol contracts, desktop RPC wire contracts, package export visibility,
//   R4 compatibility shims, and CI/governance gates) and verifies ADR/Spec/Issue authority.
// - Rule M1 (HARD FAIL): blocks any NEW *baseline*.json / *allowlist*.json / *exception*.json /
//   *ledger*.json under scripts/ or tests/.
// - Rule M2 (HARD FAIL): blocks any expansion (added key/entry or increased count/cap) in an
//   existing *baseline*.json or scripts/compat-lifecycle-ledger.json (shrink-only or delete-only).
// - Rule M3: HARD FAIL on added inline compiler/lint suppressions in production code; requires
//   an ADR file (docs/design/decisions/...) + explicit Architecture-Approval: for new policy/lint
//   gate scripts (scripts/*-policy.*, scripts/no-*.test.*, scripts/semantic-lint/rules/*).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const GIT_BIN =
  ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find(p => existsSync(p)) ?? '/usr/bin/git'

export const REQUIRED_CODEOWNERS_PATHS = Object.freeze([
  '/AGENTS.md',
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
const ADR_PATH_IN_TEXT_RE = /\bdocs\/design\/decisions\/20\d{2}-\d{2}-\d{2}-[a-z0-9-]+\.md\b/
const PACKAGE_VISIBILITY_RE = /^(?:package\.json|(?:packages|apps|cloudflare|services)(?:\/[^/]+)*\/package\.json)$/
const PACKAGE_VISIBILITY_EXCLUDED_RE = /(?:^|\/)(?:node_modules|dist|out|build|coverage)(?:\/|$)|(?:^|\/)scripts\/(?:ci|e2b)\/fixtures\/|(?:^|\/)packages\/daemon\/test\/fixtures\//
const PATCH_BASELINE_FILE_RE = /^(?:scripts|tests)\/(?:.+\/)?[^/]*(?:baseline|allowlist|exception|ledger)[^/]*\.json$/i
const EXISTING_SHRINK_ONLY_JSON_RE = /^(?:(?:scripts|tests)\/(?:.+\/)?[^/]*baseline[^/]*\.json|scripts\/compat-lifecycle-ledger\.json)$/i
const PRODUCTION_CODE_RE = /\.(?:[cm]?[jt]sx?)$/
const NON_PRODUCTION_CODE_RE = /(?:\.test\.|\.spec\.|\/__tests__\/)|^(?:tests|packages\/[^/]+\/test)\/|(?:^|\/)fixtures\//
const INLINE_SUPPRESSION_RE = /(?:\/\/\/?|\/\*+|\*)[ \t]*(@ts-(?:ignore|nocheck)\b|(?:oxlint|eslint)-disable(?:-next-line|-line)?\b)/g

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
    regex: /\b(?:Spec|RFC|Design\s+Doc)\s*[:#]\s*[A-Za-z0-9._/#-]+/i,
  },
  {
    kind: 'architecture_approval',
    regex: /\bArchitecture-Approval:[ \t]+(?![`*_])[^\r\n]+/i,
  },
  {
    kind: 'issue',
    regex: /(?:^|[\s([])(?:MIK-\d+|#\d+)\b/i,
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

export function isNewPatchBaselinePath(filePath) {
  return PATCH_BASELINE_FILE_RE.test(normalizePath(filePath))
}

export function isShrinkOnlyBaselinePath(filePath) {
  return EXISTING_SHRINK_ONLY_JSON_RE.test(normalizePath(filePath))
}

export function isNewPolicyScriptPath(filePath) {
  const normalized = normalizePath(filePath)
  if (/^scripts\/(?:.+\/)?no-[^/]+\.test\.[^/]+$/.test(normalized)) return true
  if (TEST_FILE_RE.test(normalized)) return false
  if (/^scripts\/(?:.+\/)?[^/]+-policy\.[^/]+$/.test(normalized)) return true
  if (/^scripts\/semantic-lint\/rules\/.+/.test(normalized)) return true
  return false
}

export function isProductionSuppressionTarget(filePath) {
  const normalized = normalizePath(filePath)
  return PRODUCTION_CODE_RE.test(normalized) && !NON_PRODUCTION_CODE_RE.test(normalized)
}

export function detectInlineSuppressions(addedLines) {
  const found = new Set()
  for (const match of String(addedLines ?? '').matchAll(INLINE_SUPPRESSION_RE)) {
    if (match[1]) found.add(match[1])
  }
  return [...found]
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function arrayItemIdentity(item) {
  if (isPlainObject(item)) {
    if (typeof item.id === 'string') {
      return typeof item.path === 'string' ? `id:${item.id}::path:${item.path}` : `id:${item.id}`
    }
    if (typeof item.count === 'number') {
      const { count: _ignored, ...identity } = item
      return `counted:${stableJson(identity)}`
    }
  }
  return stableJson(item)
}

function isAllowedPositiveProgressField(filePath, pointer, key) {
  if (pointer !== '') return false
  // anti-bloat-baseline.json summary records informational repo totals written by --write-baseline.
  if (filePath === 'scripts/anti-bloat-baseline.json' && key === 'summary') return true
  // desktop-output-schema-baseline.json frozenActions grows as actions move out of unfrozenActions/unfrozenCount.
  if (filePath === 'scripts/desktop-output-schema-baseline.json' && key === 'frozenActions') return true
  return false
}

function compareShrinkOnly(filePath, beforeVal, afterVal, pointer, violations) {
  const label = pointer || '<root>'
  if (typeof beforeVal === 'number' && typeof afterVal === 'number') {
    if (afterVal > beforeVal) violations.push(`${label} increased from ${beforeVal} to ${afterVal}`)
    return
  }
  if (Array.isArray(beforeVal) && Array.isArray(afterVal)) {
    if (afterVal.length > beforeVal.length) {
      violations.push(`${label} entry count increased from ${beforeVal.length} to ${afterVal.length}`)
    }
    const beforeBuckets = new Map()
    for (const item of beforeVal) {
      const key = arrayItemIdentity(item)
      const list = beforeBuckets.get(key) ?? []
      list.push(item)
      beforeBuckets.set(key, list)
    }
    const usedCounts = new Map()
    for (const item of afterVal) {
      const key = arrayItemIdentity(item)
      const priorList = beforeBuckets.get(key) ?? []
      const seenIndex = usedCounts.get(key) ?? 0
      if (seenIndex >= priorList.length) {
        violations.push(`${label} added new or expanded entry ${key}`)
        continue
      }
      usedCounts.set(key, seenIndex + 1)
      if (isPlainObject(item) && isPlainObject(priorList[seenIndex])) {
        compareShrinkOnly(filePath, priorList[seenIndex], item, `${label}[${key}]`, violations)
      }
    }
    return
  }
  if (isPlainObject(beforeVal) && isPlainObject(afterVal)) {
    for (const [key, afterChild] of Object.entries(afterVal)) {
      if (isAllowedPositiveProgressField(filePath, pointer, key)) continue
      const childPointer = pointer ? `${pointer}.${key}` : key
      if (!Object.prototype.hasOwnProperty.call(beforeVal, key)) {
        violations.push(`${childPointer} added new key`)
        continue
      }
      compareShrinkOnly(filePath, beforeVal[key], afterChild, childPointer, violations)
    }
    return
  }
  if (typeof beforeVal !== typeof afterVal || Array.isArray(beforeVal) !== Array.isArray(afterVal)) {
    violations.push(`${label} changed structural JSON type`)
  }
}

export function detectBaselineJsonGrowth(filePath, before, after) {
  if (after === undefined) return []
  const normalized = normalizePath(filePath)
  if (before === undefined || before === null || after === null) {
    return [`${normalized}: cannot verify shrink-only diff due to missing or null JSON baseline`]
  }
  const violations = []
  compareShrinkOnly(normalized, before, after, '', violations)
  return violations
}

export function detectHardBlocks({ files, addedLinesByFile = null, jsonDiffsByFile = null }) {
  const normalized = normalizeFileEntries(files)
  const hardBlocks = []

  for (const { path, status } of normalized) {
    if (!path || status === 'D') continue

    // Rule M1: adding a new *baseline* / *allowlist* / *exception* / *ledger* JSON under scripts/ or tests/.
    if ((status === 'A' || status === 'C' || status === 'R') && isNewPatchBaselinePath(path)) {
      hardBlocks.push({
        rule: 'M1',
        path,
        reason: `Standing Rule #10 (hard block): adding new patch baseline/allowlist/exception/ledger file "${path}" is forbidden. Solve the defect from the underlying type, DB, or runtime primitive instead of creating a new baseline.`,
      })
      continue
    }

    // Rule M2: modifying an existing *baseline*.json or compat-lifecycle-ledger.json may only shrink or delete.
    if (status === 'M' && isShrinkOnlyBaselinePath(path) && jsonDiffsByFile && Object.prototype.hasOwnProperty.call(jsonDiffsByFile, path)) {
      const diff = jsonDiffsByFile[path]
      if (diff?.error) {
        hardBlocks.push({
          rule: 'M2',
          path,
          reason: `Standing Rule #10 (hard block): cannot verify shrink-only baseline "${path}" (${diff.error}).`,
        })
      } else {
        const growth = detectBaselineJsonGrowth(path, diff?.before, diff?.after)
        if (growth.length > 0) {
          hardBlocks.push({
            rule: 'M2',
            path,
            reason: `Standing Rule #10 (hard block): existing baseline/ledger "${path}" is strictly shrink-only or delete-only (${growth.join('; ')}).`,
          })
        }
      }
    }

    // Rule M3a: adding inline compiler/lint suppressions in non-test production JS/TS files.
    if (isProductionSuppressionTarget(path) && addedLinesByFile && Object.prototype.hasOwnProperty.call(addedLinesByFile, path)) {
      const directives = detectInlineSuppressions(addedLinesByFile[path])
      if (directives.length > 0) {
        hardBlocks.push({
          rule: 'M3',
          path,
          reason: `Standing Rule #10 (hard block): added inline compiler/lint suppression (${directives.join(', ')}) in production source "${path}". Fix the underlying type or lint root cause instead of suppressing it.`,
        })
      }
    }
  }

  return hardBlocks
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

    // Rule M3b: creating a new policy or semantic-lint gate script requires ADR file + Architecture-Approval:.
    if ((status === 'A' || status === 'C' || status === 'R') && isNewPolicyScriptPath(path)) {
      triggered.push({
        surface: 'patch-style-gate',
        path,
        reason: 'New policy or semantic-lint gate script requires an ADR file (docs/design/decisions/...) proving no underlying type/DB/runtime primitive can enforce the invariant plus explicit Architecture-Approval:',
      })
      continue
    }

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
  jsonDiffsByFile = null,
  prTitle = '',
  prBody = '',
  commitMessages = [],
}) {
  const triggeredSurfaces = detectArchitecturalSurfaces({ files, addedLinesByFile })
  const hardBlocks = detectHardBlocks({ files, addedLinesByFile, jsonDiffsByFile })
  const hardBlocked = hardBlocks.length > 0
  const requiresApproval = triggeredSurfaces.length > 0
  const evidence = requiresApproval
    ? extractArchitectureEvidence({ prTitle, prBody, commitMessages, files })
    : []

  const needsPatchGateApproval = triggeredSurfaces.some(surface => surface.surface === 'patch-style-gate')
  const commitsText = Array.isArray(commitMessages) ? commitMessages.join('\n') : String(commitMessages ?? '')
  const corpus = [String(prTitle ?? ''), stripHtmlComments(prBody), commitsText].filter(Boolean).join('\n')
  const hasAdrFile = evidence.some(item => item.kind === 'adr_file') || ADR_PATH_IN_TEXT_RE.test(corpus)
  const hasArchitectureApproval = evidence.some(item => item.kind === 'architecture_approval')

  let ok = true
  let missingReason = null
  if (hardBlocked) {
    ok = false
    missingReason = hardBlocks.map(block => `[${block.rule}] ${block.reason}`).join('\n')
  } else if (needsPatchGateApproval && !(hasAdrFile && hasArchitectureApproval)) {
    ok = false
    missingReason = 'Standing Rule #10: new policy/semantic-lint gate scripts require BOTH an ADR file (docs/design/decisions/...) proving no underlying type/DB/runtime primitive can enforce the invariant AND explicit Architecture-Approval: (an issue reference like #123 alone is insufficient).'
  } else if (requiresApproval && evidence.length === 0) {
    ok = false
    missingReason = 'Changes touch major architectural or governance surfaces without an ADR, Spec, or Issue reference in the PR title/body or commit messages (docs/engineering/HANDBOOK.md#agent-architecture-governance-l1l2l4).'
  }

  return {
    ok,
    hardBlocked,
    hardBlocks,
    requiresApproval,
    triggeredSurfaces,
    evidence,
    missingReason,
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
  const jsonDiffsByFile = {}
  for (const { path, status } of files) {
    if (status === 'D') continue
    if (
      path === 'lib/db/schema.ts' ||
      path.startsWith('lib/db/schema/') ||
      path === 'scripts/compat-lifecycle-ledger.json' ||
      isProductionSuppressionTarget(path)
    ) {
      addedLinesByFile[path] = collectGitAddedLines(baseRef, headRef, path)
    }
    if (status === 'M' && isShrinkOnlyBaselinePath(path)) {
      const before = gitJsonAtRef(mergeBase, path)
      const after = gitJsonAtRef(headRef, path)
      jsonDiffsByFile[path] = before === undefined || after === undefined
        ? { error: 'failed to read or parse JSON at merge-base or head' }
        : { before, after }
    }
  }

  const rawCommits = execFileSync(GIT_BIN, ['log', '--format=%s%n%b', `${baseRef}..${headRef}`], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
  const commitMessages = rawCommits.trim() ? [rawCommits.trim()] : []

  return { files, addedLinesByFile, jsonDiffsByFile, commitMessages }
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
  const { files, addedLinesByFile, jsonDiffsByFile, commitMessages } = collectGitChangeSet(opts.base, opts.head)
  const result = evaluateArchitectureApprovalGate({
    files,
    addedLinesByFile,
    jsonDiffsByFile,
    prTitle: opts.prTitle,
    prBody: opts.prBody,
    commitMessages,
  })

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.hardBlocked) {
    console.error('L4 architecture approval gate: HARD BLOCKED (Standing Rule #10)')
    for (const block of result.hardBlocks) {
      console.error(`  - [${block.rule}] ${block.path}: ${block.reason}`)
    }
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
