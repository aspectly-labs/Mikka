// L4 external architecture approval gate (docs/engineering/HANDBOOK.md#agent-architecture-governance-l1l2l4)
// and Standing Rule #10 hard merge-blocker enforcement (AGENTS.md):
// - Detects changes touching major architectural surfaces (new DB tables/core entities,
//   public protocol contracts, desktop RPC wire contracts, package export visibility,
//   R4 compatibility shims, and CI/governance gates) and verifies ADR/Spec/Issue authority.
// - Rule M1 (HARD FAIL): blocks any NEW *baseline*.json / *allowlist*.json / *exception*.json /
//   *ledger*.json under scripts/ or tests/.
// - Rule M2 (HARD FAIL): blocks any expansion (added key/entry, increased count/cap, or mutated
//   existing entry) in an existing *baseline*.json or scripts/compat-lifecycle-ledger.json
//   (strictly shrink-only or delete-only).
// - Rule M3: HARD FAIL on added inline compiler/lint suppressions in production code (scanned via
//   TypeScript comment trivia tokens); requires an existing/added ADR file
//   (docs/design/decisions/...) + start-of-line Architecture-Approval: for new policy/lint gate
//   scripts (scripts/*-policy.*, scripts/no-*.test.*, scripts/semantic-lint/rules/*).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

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
const TEST_FILE_RE = /(?:\.test\.|\.spec\.|\/__tests__\/)/i
const ADR_FILE_RE = /^docs\/design\/decisions\/20\d{2}-\d{2}-\d{2}-[a-z0-9-]+\.md$/
const ADR_PATH_IN_TEXT_RE = /\bdocs\/design\/decisions\/20\d{2}-\d{2}-\d{2}-[a-z0-9-]+\.md\b/g
const PACKAGE_VISIBILITY_RE = /^(?:package\.json|(?:packages|apps|cloudflare|services)(?:\/[^/]+)*\/package\.json)$/
const PACKAGE_VISIBILITY_EXCLUDED_RE = /(?:^|\/)(?:node_modules|dist|out|build|coverage)(?:\/|$)|(?:^|\/)scripts\/(?:ci|e2b)\/fixtures\/|(?:^|\/)packages\/daemon\/test\/fixtures\//
const PATCH_BASELINE_FILE_RE = /^(?:scripts|tests)\/(?:.+\/)?[^/]*(?:baseline|allowlist|exception|ledger)[^/]*\.json$/i
const EXISTING_SHRINK_ONLY_JSON_RE = /^(?:(?:scripts|tests)\/(?:.+\/)?[^/]*baseline[^/]*\.json|scripts\/compat-lifecycle-ledger\.json)$/i
const PRODUCTION_CODE_RE = /\.(?:[cm]?[jt]sx?)$/i
const NON_PRODUCTION_CODE_RE = /(?:\.test\.|\.spec\.|\/__tests__\/)|^(?:tests|packages\/[^/]+\/test)\/|(?:^|\/)fixtures\//i
const SINGLE_LINE_SUPPRESSION_RE = /^[ \t]*(@ts-(?:ignore|nocheck|expect-error)\b|(?:oxlint|eslint)-disable(?:-next-line|-line)?\b)/i
const BLOCK_LINE_SUPPRESSION_RE = /^[ \t]*(?:\*[ \t]*)?(@ts-(?:ignore|nocheck|expect-error)\b|(?:oxlint|eslint)-disable(?:-next-line|-line)?\b)/i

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
    regex: /^[ \t]*Architecture-Approval:[ \t]+(?![\s`*_"'[])(?!(?:none|n\/a|tbd|pending|self)\b)\S[^\r\n]*/im,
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

function buildEvidenceCorpus({ prTitle = '', prBody = '', commitMessages = [] }) {
  const commitsText = Array.isArray(commitMessages) ? commitMessages.join('\n') : String(commitMessages ?? '')
  return [String(prTitle ?? ''), stripHtmlComments(prBody), commitsText].filter(Boolean).join('\n')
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
  if (/^scripts\/(?:.+\/)?no-[^/]+\.test\.[^/]+$/i.test(normalized)) return true
  if (TEST_FILE_RE.test(normalized)) return false
  if (/^scripts\/(?:.+\/)?[^/]+-policy\.[^/]+$/i.test(normalized)) return true
  if (/^scripts\/semantic-lint\/rules\/.+/i.test(normalized)) return true
  return false
}

export function isProductionSuppressionTarget(filePath) {
  const normalized = normalizePath(filePath)
  return PRODUCTION_CODE_RE.test(normalized) && !NON_PRODUCTION_CODE_RE.test(normalized)
}

function scanCommentTokens(source, filePath = 'source.ts') {
  const isTsx = /\.[cm]?tsx$/i.test(filePath)
  const isJsx = /\.[cm]?jsx$/i.test(filePath)
  const scriptKind = isTsx ? ts.ScriptKind.TSX
    : isJsx ? ts.ScriptKind.JSX
      : /\.[cm]?js$/i.test(filePath) ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  const variant = isTsx || isJsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind)
  const seen = new Set()
  const comments = []

  const scanTrivia = (start, end) => {
    if (end <= start) return
    const spanKey = `${start}:${end}`
    if (seen.has(spanKey)) return
    seen.add(spanKey)
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, source.slice(start, end))
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
      if (token !== ts.SyntaxKind.SingleLineCommentTrivia && token !== ts.SyntaxKind.MultiLineCommentTrivia) continue
      const absStart = start + scanner.getTokenPos()
      const absEnd = start + scanner.getTextPos()
      const tokenKey = `c:${absStart}:${absEnd}`
      if (seen.has(tokenKey)) continue
      seen.add(tokenKey)
      const startLine = sourceFile.getLineAndCharacterOfPosition(absStart).line + 1
      const endLine = sourceFile.getLineAndCharacterOfPosition(Math.max(absStart, absEnd - 1)).line + 1
      comments.push({ kind: token, startLine, endLine, text: source.slice(absStart, absEnd) })
    }
  }

  const visit = node => {
    if (node.kind === ts.SyntaxKind.JsxText) return
    const tokenStart = node.getStart(sourceFile)
    if (tokenStart > node.pos) scanTrivia(node.pos, tokenStart)
    for (const child of node.getChildren(sourceFile)) visit(child)
  }
  visit(sourceFile)
  return comments
}

function commentDirectives(comment) {
  const directives = []
  if (comment.kind === ts.SyntaxKind.SingleLineCommentTrivia) {
    const body = comment.text.replace(/^\/\/\/?/, '')
    const match = SINGLE_LINE_SUPPRESSION_RE.exec(body)
    if (match?.[1]) directives.push(match[1])
    return directives
  }
  const body = comment.text.replace(/^\/\*+/, '').replace(/\*\/$/, '')
  for (const line of body.split(/\r?\n/)) {
    const match = BLOCK_LINE_SUPPRESSION_RE.exec(line)
    if (match?.[1]) directives.push(match[1])
  }
  return directives
}

export function detectInlineSuppressions(source, { filePath = 'source.ts', addedLineNumbers = null } = {}) {
  const text = String(source ?? '')
  if (!text) return []
  const lineSet = addedLineNumbers ? new Set(addedLineNumbers) : null
  const found = new Set()
  for (const comment of scanCommentTokens(text, filePath)) {
    if (lineSet) {
      let overlaps = false
      for (let line = comment.startLine; line <= comment.endLine; line++) {
        if (lineSet.has(line)) {
          overlaps = true
          break
        }
      }
      if (!overlaps) continue
    }
    for (const directive of commentDirectives(comment)) found.add(directive)
  }
  return [...found]
}

export function parseAddedLineNumbersFromDiff(unifiedZeroDiff) {
  const added = new Set()
  for (const line of String(unifiedZeroDiff ?? '').split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!hunk) continue
    const start = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    for (let offset = 0; offset < count; offset++) added.add(start + offset)
  }
  return added
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort((a, b) => a.localeCompare(b)).map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function isCountedBaselineEntry(item) {
  return isPlainObject(item) && typeof item.count === 'number' && Object.keys(item).length > 1
}

function arrayItemIdentity(item) {
  if (isCountedBaselineEntry(item)) {
    const { count: _ignored, ...identity } = item
    return `counted:${stableJson(identity)}`
  }
  return stableJson(item)
}

function validateDesktopFrozenActions(beforeVal, afterVal, violations) {
  if (!Array.isArray(beforeVal) || !Array.isArray(afterVal)) {
    violations.push('frozenActions must remain an array of action names')
    return
  }
  const afterSet = new Set()
  for (const item of afterVal) {
    if (typeof item !== 'string' || !item.trim()) {
      violations.push('frozenActions must contain only non-empty action name strings')
      return
    }
    afterSet.add(item)
  }
  for (const prior of beforeVal) {
    if (!afterSet.has(prior)) {
      violations.push(`frozenActions regressed: removed frozen action ${JSON.stringify(prior)}`)
    }
  }
}

function validateAntiBloatSummary(beforeVal, afterVal, violations) {
  if (!isPlainObject(beforeVal) || !isPlainObject(afterVal)) {
    violations.push('summary must remain a plain object')
    return
  }
  const allowedGrowthKeys = new Set(['filesScanned', 'totalProductionLines'])
  for (const [key, afterChild] of Object.entries(afterVal)) {
    if (!Object.prototype.hasOwnProperty.call(beforeVal, key)) {
      violations.push(`summary.${key} added new key`)
      continue
    }
    if (typeof beforeVal[key] !== 'number' || typeof afterChild !== 'number') {
      violations.push(`summary.${key} must remain a number`)
      continue
    }
    if (!allowedGrowthKeys.has(key) && afterChild > beforeVal[key]) {
      violations.push(`summary.${key} increased from ${beforeVal[key]} to ${afterChild}`)
    }
  }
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
        violations.push(`${label} added or mutated entry ${key}`)
        continue
      }
      usedCounts.set(key, seenIndex + 1)
      if (isCountedBaselineEntry(item) && isCountedBaselineEntry(priorList[seenIndex])) {
        compareShrinkOnly(filePath, priorList[seenIndex].count, item.count, `${label}[${key}].count`, violations)
      }
    }
    return
  }
  if (isPlainObject(beforeVal) && isPlainObject(afterVal)) {
    for (const [key, afterChild] of Object.entries(afterVal)) {
      const childPointer = pointer ? `${pointer}.${key}` : key
      if (!Object.prototype.hasOwnProperty.call(beforeVal, key)) {
        violations.push(`${childPointer} added new key`)
        continue
      }
      if (filePath === 'scripts/desktop-output-schema-baseline.json' && pointer === '' && key === 'frozenActions') {
        validateDesktopFrozenActions(beforeVal[key], afterChild, violations)
        continue
      }
      if (filePath === 'scripts/anti-bloat-baseline.json' && pointer === '' && key === 'summary') {
        validateAntiBloatSummary(beforeVal[key], afterChild, violations)
        continue
      }
      compareShrinkOnly(filePath, beforeVal[key], afterChild, childPointer, violations)
    }
    return
  }
  if (typeof beforeVal !== typeof afterVal || Array.isArray(beforeVal) !== Array.isArray(afterVal)) {
    violations.push(`${label} changed structural JSON type`)
    return
  }
  if (beforeVal !== afterVal && !(pointer === 'description' && typeof beforeVal === 'string')) {
    violations.push(`${label} mutated value from ${JSON.stringify(beforeVal)} to ${JSON.stringify(afterVal)}`)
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

export function detectHardBlocks({
  files,
  addedLinesByFile = null,
  sourceFilesByFile = null,
  jsonDiffsByFile = null,
}) {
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
    if (isProductionSuppressionTarget(path)) {
      let directives = []
      if (sourceFilesByFile && Object.prototype.hasOwnProperty.call(sourceFilesByFile, path)) {
        const entry = sourceFilesByFile[path]
        directives = detectInlineSuppressions(entry?.source ?? '', {
          filePath: path,
          addedLineNumbers: entry?.addedLineNumbers ?? null,
        })
      } else if (addedLinesByFile && Object.prototype.hasOwnProperty.call(addedLinesByFile, path)) {
        directives = detectInlineSuppressions(addedLinesByFile[path], { filePath: path })
      }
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

  const corpus = buildEvidenceCorpus({ prTitle, prBody, commitMessages })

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
  sourceFilesByFile = null,
  jsonDiffsByFile = null,
  prTitle = '',
  prBody = '',
  commitMessages = [],
  adrExists = adrPath => existsSync(resolve(process.cwd(), adrPath)),
}) {
  const triggeredSurfaces = detectArchitecturalSurfaces({ files, addedLinesByFile })
  const hardBlocks = detectHardBlocks({ files, addedLinesByFile, sourceFilesByFile, jsonDiffsByFile })
  const hardBlocked = hardBlocks.length > 0
  const requiresApproval = triggeredSurfaces.length > 0
  const evidence = requiresApproval
    ? extractArchitectureEvidence({ prTitle, prBody, commitMessages, files })
    : []

  const needsPatchGateApproval = triggeredSurfaces.some(surface => surface.surface === 'patch-style-gate')
  const corpus = buildEvidenceCorpus({ prTitle, prBody, commitMessages })
  const citedAdrPaths = [...corpus.matchAll(ADR_PATH_IN_TEXT_RE)].map(match => match[0])
  const hasAdrFile =
    evidence.some(item => item.kind === 'adr_file') ||
    citedAdrPaths.some(adrPath => Boolean(adrExists(adrPath)))
  const hasArchitectureApproval = evidence.some(item => item.kind === 'architecture_approval')

  let ok = true
  let missingReason = null
  if (hardBlocked) {
    ok = false
    missingReason = hardBlocks.map(block => `[${block.rule}] ${block.reason}`).join('\n')
  } else if (needsPatchGateApproval && !(hasAdrFile && hasArchitectureApproval)) {
    ok = false
    missingReason = 'Standing Rule #10: new policy/semantic-lint gate scripts require BOTH an existing/added ADR file (docs/design/decisions/...) proving no underlying type/DB/runtime primitive can enforce the invariant AND a start-of-line Architecture-Approval: declaration (an issue reference like #123 alone is insufficient).'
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

function gitTextAtRef(ref, filePath) {
  try {
    return execFileSync(GIT_BIN, ['show', `${ref}:${filePath}`], {
      encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch { return undefined }
}

function gitJsonAtRef(ref, filePath) {
  const raw = gitTextAtRef(ref, filePath)
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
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

function collectGitUnifiedZeroDiff(baseRef, headRef, filePath) {
  return execFileSync(GIT_BIN, ['diff', '-U0', `${baseRef}...${headRef}`, '--', filePath], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
}

function collectGitAddedLines(baseRef, headRef, filePath) {
  const diff = collectGitUnifiedZeroDiff(baseRef, headRef, filePath)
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
  const sourceFilesByFile = {}
  const jsonDiffsByFile = {}
  for (const { path, status } of files) {
    if (status === 'D') continue
    if (
      path === 'lib/db/schema.ts' ||
      path.startsWith('lib/db/schema/') ||
      path === 'scripts/compat-lifecycle-ledger.json'
    ) {
      addedLinesByFile[path] = collectGitAddedLines(baseRef, headRef, path)
    }
    if (isProductionSuppressionTarget(path)) {
      const source = gitTextAtRef(headRef, path) ?? ''
      const addedLineNumbers = parseAddedLineNumbersFromDiff(collectGitUnifiedZeroDiff(baseRef, headRef, path))
      sourceFilesByFile[path] = { source, addedLineNumbers }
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

  return { files, addedLinesByFile, sourceFilesByFile, jsonDiffsByFile, commitMessages }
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
  const { files, addedLinesByFile, sourceFilesByFile, jsonDiffsByFile, commitMessages } = collectGitChangeSet(opts.base, opts.head)
  const result = evaluateArchitectureApprovalGate({
    files,
    addedLinesByFile,
    sourceFilesByFile,
    jsonDiffsByFile,
    prTitle: opts.prTitle,
    prBody: opts.prBody,
    commitMessages,
    adrExists: adrPath => gitFileExistsAtRef(opts.head, adrPath),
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
