#!/usr/bin/env node
// Tier 3 Rule-as-Code CI gate: Mechanical Anti-Bloat & No-Speculative-Defense AST Ratchet.
//
// Scans production TypeScript and MJS files with the TypeScript compiler AST.
// The checked-in baseline only covers lib/ and app/. Runtime workspaces use
// the same shrink-only metrics derived directly from the trusted Git base.
//
//   1. File line-count cap: `<= 450` lines for all new production files
//      (existing monoliths locked shrink-only in `fileLines`).
//   2. Function length & max control-flow nesting depth cap: `<= 120` lines per
//      function/method AND max control-flow nesting depth `<= 5`
//      (existing hotspots locked shrink-only in `functionLines` / `functionNesting`).
//   3. Ban silent error swallowing (`silent-catch`): empty/no-op `catch {}`,
//      `catch { return null | undefined | [] | false }`, Promise
//      `.catch(() => {})` / `.catch(() => null | undefined | [] | false)`, and
//      2-arg `.then(onOk, () => {} | null | undefined | [] | false)` WITHOUT
//      an explicit `// boundary-fallback: <real reason>` comment scoped to
//      that catch/rejection handler (existing occurrences locked shrink-only
//      in `silentCatches`).
//   4. Ban `// boundary-fallback:` comment-padding gaming (`boundaryFallbacks`):
//      per-file count of `// boundary-fallback:` annotations across production sources
//      is locked shrink-only so agents cannot silence catches by slapping new
//      annotations onto speculative defensive branches.
//   5. Ban silent rejection swallowing via discarded `Promise.allSettled(...)`
//      (`discardedAllSettled`): `await Promise.allSettled(...)`, `void Promise.allSettled(...)`,
//      or bare statement `Promise.allSettled(...)` whose settlement results are never read
//      (existing occurrences locked shrink-only; new ones must handle/log rejections).
//
// Usage:
//   node scripts/anti-bloat-policy.mjs                    check against baseline + git ratchet base (allows unratcheted reductions so parallel PRs batch cleanly)
//   node scripts/anti-bloat-policy.mjs --strict-ratchet   also fail on stale baseline entries that can be ratcheted down
//   node scripts/anti-bloat-policy.mjs --base <ref>       check monotonicity against explicit git ref
//   node scripts/anti-bloat-policy.mjs --write-baseline   regenerate exact lib/app baseline
//   node scripts/anti-bloat-policy.mjs --json             print scan, heatmap, and audit JSON
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, posix, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

// Read the source and its ratchet through the same system Git, even under pnpm's local bin PATH.
const GIT_BIN = process.platform === 'win32'
  ? 'C:\\Program Files\\Git\\cmd\\git.exe'
  : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find(path => existsSync(path)) ?? '/usr/bin/git'

export const BASELINE_PATH = 'scripts/anti-bloat-baseline.json'
const RUNTIME_ROOTS = ['packages/daemon/src', 'packages/protocol/src', 'apps/desktop/src']
export const SCAN_ROOTS = Object.freeze(['lib', 'app', ...RUNTIME_ROOTS])
export const DEFAULT_THRESHOLDS = Object.freeze({
  maxFileLines: 450,
  maxFunctionLines: 120,
  maxNestingDepth: 5,
})

const CONTROL_FLOW_KEYWORD_RE = /\b(?:if|for|while|do|switch|try|with)\b/g
const isRuntime = file => RUNTIME_ROOTS.some(dir => file.startsWith(`${dir}/`))
const PROD_SOURCE_EXT_RE = /\.(?:tsx?|mts|mjs)$/
const DECLARATION_EXT_RE = /\.d\.[cm]?ts$/
const TEST_OR_SPEC_RE = /\.(?:test|spec)\.[^/]+$/
const EXCLUDED_SEGMENT_RE = /(?:^|\/)(?:generated|node_modules)(?:\/|$)/
const BOUNDARY_FALLBACK_HINT_RE = /boundary-fallback/i
const BOUNDARY_FALLBACK_LINE_RE = /^boundary-fallback\s*:\s*(.*)$/i
const TRIVIAL_FALLBACK_REASONS = new Set([
  'todo',
  'tbd',
  'fixme',
  'none',
  'n/a',
  'na',
  'ok',
  'ignore',
  'ignored',
  'skip',
  'temp',
  'temporary',
  'legacy',
  'fallback',
  'best effort',
  'best-effort',
])

export function isProductionSourcePath(file) {
  const normalized = String(file ?? '').replaceAll('\\', '/').replace(/^\.\//, '')
  if (!SCAN_ROOTS.some(dir => normalized.startsWith(`${dir}/`))) return false
  if (!PROD_SOURCE_EXT_RE.test(normalized) || DECLARATION_EXT_RE.test(normalized)) return false
  if (TEST_OR_SPEC_RE.test(normalized)) return false
  if (isRuntime(normalized) && (/\.node-test\.[^/]+$/.test(normalized) || normalized.includes('/test-fixtures/'))) return false
  if (EXCLUDED_SEGMENT_RE.test(normalized)) return false
  return true
}

export function countLines(source) {
  if (!source.length) return 0
  let count = 1
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) count += 1
  }
  if (source.charCodeAt(source.length - 1) === 10) count -= 1
  return count
}

function walkDirectoryFallback(root) {
  const collected = []
  const walk = absDir => {
    let entries
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      // boundary-fallback: optional scan root directory may not exist in minimal fixture repos
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'generated' || entry.name === '.git') continue
      const absChild = resolve(absDir, entry.name)
      if (entry.isDirectory()) {
        walk(absChild)
      } else if (entry.isFile()) {
        const rel = relative(root, absChild).replaceAll('\\', '/')
        if (isProductionSourcePath(rel)) collected.push(rel)
      }
    }
  }
  for (const dir of SCAN_ROOTS) {
    const abs = resolve(root, dir)
    if (existsSync(abs)) walk(abs)
  }
  return collected.sort()
}

export function productionSourceFiles(root = process.cwd()) {
  const existingRoots = SCAN_ROOTS.filter(dir => existsSync(resolve(root, dir)))
  if (existingRoots.length === 0) return []
  try {
    const raw = execFileSync(
      GIT_BIN,
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...existingRoots],
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    return [...new Set(raw.split('\0'))]
      .filter(file => isProductionSourcePath(file) && existsSync(resolve(root, file)))
      .sort()
  } catch {
    // boundary-fallback: non-git temporary fixture directories fall back to filesystem traversal
    return walkDirectoryFallback(root)
  }
}

function isFunctionNode(node) {
  return (
    ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
  )
}

function unwrapExpression(node) {
  let current = node
  while (
    current
    && (
      ts.isParenthesizedExpression(current)
      || ts.isAsExpression(current)
      || ts.isSatisfiesExpression(current)
      || ts.isTypeAssertionExpression(current)
      || ts.isNonNullExpression(current)
    )
  ) {
    current = current.expression
  }
  return current
}

function propertyNameText(name) {
  if (!name) return null
  if (
    ts.isIdentifier(name)
    || ts.isStringLiteral(name)
    || ts.isNumericLiteral(name)
    || ts.isPrivateIdentifier(name)
  ) {
    return name.text
  }
  return null
}

function inferLocalFunctionName(node, ancestors) {
  if (ts.isConstructorDeclaration(node)) {
    const cls = [...ancestors].reverse().find(ts.isClassLike)
    return `${cls?.name?.text ?? 'Class'}.constructor`
  }
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
    return node.name.text
  }
  if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    const mName = propertyNameText(node.name) ?? '<computed>'
    const parent = ancestors[ancestors.length - 1]
    if (parent && ts.isClassLike(parent) && parent.name) return `${parent.name.text}.${mName}`
    if (ts.isGetAccessorDeclaration(node)) return `get ${mName}`
    if (ts.isSetAccessorDeclaration(node)) return `set ${mName}`
    return mName
  }
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const parent = ancestors[i]
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
    if (ts.isPropertyAssignment(parent)) {
      const key = propertyNameText(parent.name)
      if (key) return key
    }
    if (ts.isPropertyDeclaration(parent)) {
      const key = propertyNameText(parent.name)
      const cls = ancestors[i - 1]
      if (key && cls && ts.isClassLike(cls) && cls.name) return `${cls.name.text}.${key}`
      if (key) return key
    }
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(parent.left)) {
      return parent.left.text
    }
    if (ts.isCallExpression(parent)) {
      const callee = ts.isIdentifier(parent.expression)
        ? parent.expression.text
        : ts.isPropertyAccessExpression(parent.expression)
          ? parent.expression.name.text
          : null
      const grand = ancestors[i - 1]
      if (grand && ts.isVariableDeclaration(grand) && ts.isIdentifier(grand.name)) {
        return callee ? `${grand.name.text}(${callee})` : grand.name.text
      }
      if (grand && ts.isExportAssignment(grand)) return callee ? `default(${callee})` : 'default'
      if (callee) return `<callback:${callee}>`
    }
    if (ts.isExportAssignment(parent)) return 'default'
    if (isFunctionNode(parent)) break
  }
  return '<anonymous>'
}

function computeMaxNestingDepth(body) {
  let maxDepth = 0
  function walk(node, depth, isElseIf = false) {
    if (isFunctionNode(node)) return
    if (ts.isIfStatement(node)) {
      const nextDepth = isElseIf ? depth : depth + 1
      if (nextDepth > maxDepth) maxDepth = nextDepth
      walk(node.expression, depth)
      walk(node.thenStatement, nextDepth)
      if (node.elseStatement) {
        if (ts.isIfStatement(node.elseStatement)) {
          walk(node.elseStatement, nextDepth, true)
        } else {
          walk(node.elseStatement, nextDepth)
        }
      }
      return
    }
    if (
      ts.isForStatement(node)
      || ts.isForInStatement(node)
      || ts.isForOfStatement(node)
      || ts.isWhileStatement(node)
      || ts.isDoStatement(node)
      || ts.isSwitchStatement(node)
      || ts.isTryStatement(node)
      || ts.isWithStatement(node)
    ) {
      const nextDepth = depth + 1
      if (nextDepth > maxDepth) maxDepth = nextDepth
      ts.forEachChild(node, child => walk(child, nextDepth))
      return
    }
    ts.forEachChild(node, child => walk(child, depth))
  }
  ts.forEachChild(body, child => walk(child, 0))
  return maxDepth
}

function isPureTrivialOperand(expr) {
  const unwrapped = unwrapExpression(expr)
  if (!unwrapped) return true
  if (
    ts.isIdentifier(unwrapped)
    || ts.isNumericLiteral(unwrapped)
    || ts.isStringLiteral(unwrapped)
    || ts.isNoSubstitutionTemplateLiteral(unwrapped)
    || unwrapped.kind === ts.SyntaxKind.NullKeyword
    || unwrapped.kind === ts.SyntaxKind.TrueKeyword
    || unwrapped.kind === ts.SyntaxKind.FalseKeyword
  ) {
    return true
  }
  return false
}

function isTrivialFallbackExpression(expr) {
  if (!expr) return true
  const unwrapped = unwrapExpression(expr)
  if (!unwrapped) return true
  if (unwrapped.kind === ts.SyntaxKind.NullKeyword || unwrapped.kind === ts.SyntaxKind.FalseKeyword) return true
  if (ts.isIdentifier(unwrapped) && unwrapped.text === 'undefined') return true
  if (ts.isVoidExpression(unwrapped)) return isPureTrivialOperand(unwrapped.expression)
  if (ts.isArrayLiteralExpression(unwrapped) && unwrapped.elements.length === 0) return true
  return false
}

function isNoOpStatement(stmt) {
  if (ts.isEmptyStatement(stmt)) return true
  if (ts.isBlock(stmt)) return stmt.statements.every(isNoOpStatement)
  if (ts.isExpressionStatement(stmt)) {
    const expr = unwrapExpression(stmt.expression)
    if (!expr) return true
    if (ts.isVoidExpression(expr)) return isPureTrivialOperand(expr.expression)
    if (ts.isIdentifier(expr)) return true
    if (expr.kind === ts.SyntaxKind.NullKeyword || expr.kind === ts.SyntaxKind.FalseKeyword) return true
  }
  return false
}

function classifySilentBlock(block) {
  let effective = block.statements.filter(stmt => !isNoOpStatement(stmt))
  if (effective.length === 0) return 'empty-catch'
  while (effective.length === 1 && ts.isBlock(effective[0])) {
    effective = effective[0].statements.filter(stmt => !isNoOpStatement(stmt))
    if (effective.length === 0) return 'empty-catch'
  }
  if (effective.length === 1 && ts.isReturnStatement(effective[0]) && isTrivialFallbackExpression(effective[0].expression)) {
    return 'return-fallback'
  }
  return null
}

function classifySilentPromiseCallback(callback) {
  if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return null
  if (ts.isBlock(callback.body)) return classifySilentBlock(callback.body)
  if (isTrivialFallbackExpression(callback.body)) return 'return-fallback'
  return null
}

function parseBoundaryFallbackComment(rawComment) {
  let inner = rawComment.trim()
  if (inner.startsWith('//')) {
    inner = inner.slice(2)
  } else if (inner.startsWith('/*') && inner.endsWith('*/')) {
    inner = inner.slice(2, -2)
  } else {
    return null
  }
  for (const rawLine of inner.split('\n')) {
    const cleaned = rawLine.replace(/^\s*\*?\s*/, '').trim()
    const match = BOUNDARY_FALLBACK_LINE_RE.exec(cleaned)
    if (!match) continue
    const reason = match[1].trim()
    const meaningful = reason.replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, '')
    const normalized = reason.toLowerCase().replace(/[.!?;:]+$/, '').trim()
    const valid = reason.length >= 5 && meaningful.length >= 3 && !TRIVIAL_FALLBACK_REASONS.has(normalized)
    return { valid, reason }
  }
  return null
}

function lineNumberAt(sf, pos) {
  return sf.getLineAndCharacterOfPosition(Math.max(0, pos)).line + 1
}

function lineStartOffset(sf, oneBasedLine) {
  return sf.getPositionOfLineAndCharacter(Math.max(0, oneBasedLine - 1), 0)
}

function collectBoundaryFallbackComments(sf, source) {
  if (!BOUNDARY_FALLBACK_HINT_RE.test(source)) return []
  const seen = new Set()
  const comments = []

  const record = ranges => {
    if (!ranges) return
    for (const range of ranges) {
      if (seen.has(range.pos)) continue
      seen.add(range.pos)
      const text = source.slice(range.pos, range.end)
      const parsed = parseBoundaryFallbackComment(text)
      if (!parsed) continue
      comments.push({
        pos: range.pos,
        end: range.end,
        startLine: lineNumberAt(sf, range.pos),
        endLine: lineNumberAt(sf, Math.max(range.pos, range.end - 1)),
        valid: parsed.valid,
        reason: parsed.reason,
      })
    }
  }

  const visit = node => {
    record(ts.getLeadingCommentRanges(source, node.pos))
    record(ts.getTrailingCommentRanges(source, node.end))
    for (const child of node.getChildren(sf)) {
      visit(child)
    }
  }
  visit(sf)
  comments.sort((a, b) => a.pos - b.pos)
  return comments
}

function isPromiseRejectionCall(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false
  const name = node.expression.name.text
  if (name === 'catch' && node.arguments.length >= 1) return true
  if (name === 'then' && node.arguments.length >= 2) return true
  return false
}

function containsErrorHandler(rootNode) {
  let found = false
  function walk(node) {
    if (found) return
    if (ts.isCatchClause(node) || isPromiseRejectionCall(node)) {
      found = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(rootNode)
  return found
}

function hasValidBoundaryFallbackForCatchClause(sf, source, tryNode, catchNode, comments) {
  if (comments.length === 0) return { documented: false, invalidReason: false }
  const catchStart = catchNode.getStart(sf)
  const catchEnd = catchNode.getEnd()
  const catchLine = lineNumberAt(sf, catchStart)
  const catchEndLine = lineNumberAt(sf, Math.max(catchStart, catchEnd - 1))
  const tryStart = tryNode ? tryNode.getStart(sf) : catchStart
  const tryLine = lineNumberAt(sf, tryStart)
  const tryBlockEnd = tryNode ? tryNode.tryBlock.getEnd() : catchStart
  const sameLineTryCatch = tryNode && tryLine === catchLine
  const cleanBeforeTryOnLine =
    sameLineTryCatch && !/[;]|\b(?:try|catch)\b/.test(source.slice(lineStartOffset(sf, tryLine), tryStart))

  let sawInvalid = false
  for (const comment of comments) {
    // 1. Inside `catch (...) { ... }` block.
    const insideCatch = comment.pos >= catchStart && comment.end <= catchEnd
    // 2. Strictly between `try { ... }` closing brace and `catch` keyword (never inside tryBlock!).
    const betweenTryAndCatch =
      tryNode
      && comment.pos >= tryBlockEnd
      && comment.end <= catchStart
      && (comment.endLine === catchLine - 1 || comment.startLine === catchLine)
    // 3. Trailing on same line immediately after `catch { ... }`.
    const trailingAfterCatch =
      comment.pos >= catchEnd
      && comment.startLine === catchEndLine
      && /^[\s;]*$/.test(source.slice(catchEnd, comment.pos))
    // 4. Immediately above a single-line `try { ... } catch { ... }` statement.
    const aboveSingleLineTry =
      cleanBeforeTryOnLine
      && comment.end <= tryStart
      && comment.endLine === tryLine - 1

    if (!insideCatch && !betweenTryAndCatch && !trailingAfterCatch && !aboveSingleLineTry) continue
    if (comment.valid) return { documented: true, invalidReason: false }
    sawInvalid = true
  }
  return { documented: false, invalidReason: sawInvalid }
}

function hasValidBoundaryFallbackForPromiseHandler(sf, source, callNode, handlerArgIndex, comments) {
  if (comments.length === 0) return { documented: false, invalidReason: false }
  const receiver = callNode.expression.expression
  const receiverEnd = receiver.getEnd()
  const callStart = callNode.getStart(sf)
  const callEnd = callNode.getEnd()
  const callStartLine = lineNumberAt(sf, callStart)
  const callEndLine = lineNumberAt(sf, Math.max(callStart, callEnd - 1))
  // For `.catch(cb)`, segment starts strictly after receiver ends (excludes any inner try/catch or earlier .then/.catch).
  // For `.then(onOk, onRejected)`, segment starts strictly after `onOk` ends (excludes receiver AND `onOk`).
  const segmentStart = handlerArgIndex === 0 ? receiverEnd : callNode.arguments[0].getEnd()

  const canUseTopOfStatementComment =
    !containsErrorHandler(receiver)
    && (handlerArgIndex === 0 || !containsErrorHandler(callNode.arguments[0]))
    && !/[;]|\b(?:catch|then)\b/.test(source.slice(lineStartOffset(sf, callStartLine), callStart))

  let sawInvalid = false
  for (const comment of comments) {
    // 1. Inside this handler's own segment (between `.catch` / `, onRejected` and `)`).
    const insideSegment = comment.pos >= segmentStart && comment.end <= callEnd
    // 2. Trailing immediately after `)` on the same line (not crossing into another chained call).
    const trailingAfterCall =
      comment.pos >= callEnd
      && comment.startLine === callEndLine
      && /^[\s;]*$/.test(source.slice(callEnd, comment.pos))
    // 3. Strictly above the call statement when no earlier error handler exists in the chain.
    const aboveSingleHandlerCall =
      canUseTopOfStatementComment
      && comment.end <= callStart
      && comment.endLine === callStartLine - 1

    if (!insideSegment && !trailingAfterCall && !aboveSingleHandlerCall) continue
    if (comment.valid) return { documented: true, invalidReason: false }
    sawInvalid = true
  }
  return { documented: false, invalidReason: sawInvalid }
}

function isPromiseAllSettledCall(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false
  if (node.expression.name.text !== 'allSettled') return false
  const target = unwrapExpression(node.expression.expression)
  return Boolean(target && ts.isIdentifier(target) && target.text === 'Promise')
}

function findDiscardedAllSettledContainer(ancestors) {
  let voidExpr = null
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const parent = ancestors[i]
    if (
      ts.isParenthesizedExpression(parent)
      || ts.isAsExpression(parent)
      || ts.isSatisfiesExpression(parent)
      || ts.isTypeAssertionExpression(parent)
      || ts.isNonNullExpression(parent)
      || ts.isAwaitExpression(parent)
    ) {
      continue
    }
    if (ts.isVoidExpression(parent)) {
      voidExpr = parent
      continue
    }
    if (ts.isExpressionStatement(parent)) return parent
    return voidExpr
  }
  return voidExpr
}

function hasValidBoundaryFallbackForDiscardedAllSettled(sf, source, callNode, containerNode, comments) {
  if (comments.length === 0) return { documented: false, invalidReason: false }
  const callStart = callNode.getStart(sf)
  const callEnd = callNode.getEnd()
  const outerStart = containerNode.getStart(sf)
  const outerEnd = containerNode.getEnd()
  const outerStartLine = lineNumberAt(sf, outerStart)
  const outerEndLine = lineNumberAt(sf, Math.max(outerStart, outerEnd - 1))
  const cleanBeforeOuter = !/[;]/.test(source.slice(lineStartOffset(sf, outerStartLine), outerStart))

  let sawInvalid = false
  for (const comment of comments) {
    const insideCall = comment.pos >= callStart && comment.end <= callEnd
    const trailingAfterOuter =
      comment.pos >= outerEnd
      && comment.startLine === outerEndLine
      && /^[\s;]*$/.test(source.slice(outerEnd, comment.pos))
    const aboveOuter =
      cleanBeforeOuter
      && comment.end <= outerStart
      && comment.endLine === outerStartLine - 1

    if (!insideCall && !trailingAfterOuter && !aboveOuter) continue
    if (comment.valid) return { documented: true, invalidReason: false }
    sawInvalid = true
  }
  return { documented: false, invalidReason: sawInvalid }
}

function needsAstScan(source, lineCount, thresholds) {
  if (lineCount > thresholds.maxFunctionLines) return true
  if (
    source.includes('catch')
    || source.includes('.then')
    || source.includes('allSettled')
    || BOUNDARY_FALLBACK_HINT_RE.test(source)
  ) {
    return true
  }
  CONTROL_FLOW_KEYWORD_RE.lastIndex = 0
  let count = 0
  while (CONTROL_FLOW_KEYWORD_RE.exec(source)) {
    count += 1
    if (count > thresholds.maxNestingDepth) return true
  }
  return false
}

function scriptKindForFile(file) {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (file.endsWith('.mjs')) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function disambiguateFunctionKeys(file, entries) {
  const counts = new Map()
  return entries.map(entry => {
    const seen = (counts.get(entry.baseName) ?? 0) + 1
    counts.set(entry.baseName, seen)
    const name = seen === 1 ? entry.baseName : `${entry.baseName}#${seen}`
    return { ...entry, name, key: `${file}::${name}` }
  })
}

/**
 * Inspects a single production `.ts`/`.tsx`/`.mts`/`.mjs` source file against the five anti-bloat invariants.
 */
export function inspectAntiBloatSource(file, source, thresholds = DEFAULT_THRESHOLDS) {
  const lineCount = countLines(source)
  if (!needsAstScan(source, lineCount, thresholds)) {
    return {
      file,
      lineCount,
      exceedsFileCap: lineCount > thresholds.maxFileLines,
      longFunctions: [],
      deepFunctions: [],
      silentCatches: [],
      boundaryFallbacks: [],
      discardedAllSettled: [],
    }
  }

  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, scriptKindForFile(file))
  const fallbackComments = collectBoundaryFallbackComments(sf, source)

  const rawLongFunctions = []
  const rawDeepFunctions = []
  const silentCatches = []
  const discardedAllSettled = []
  const ancestors = []
  const fnNameStack = []

  function visit(node) {
    let pushedFn = false
    if (isFunctionNode(node) && node.body) {
      const localName = inferLocalFunctionName(node, ancestors)
      const baseName = fnNameStack.length > 0 ? `${fnNameStack[fnNameStack.length - 1]}.${localName}` : localName
      const startPos = node.getStart(sf)
      const startLine = lineNumberAt(sf, startPos)
      const endLine = lineNumberAt(sf, Math.max(startPos, node.getEnd() - 1))
      const fnLines = endLine - startLine + 1
      if (fnLines > thresholds.maxFunctionLines) {
        rawLongFunctions.push({ file, baseName, line: startLine, lineCount: fnLines })
      }
      const depth = computeMaxNestingDepth(node.body)
      if (depth > thresholds.maxNestingDepth) {
        rawDeepFunctions.push({ file, baseName, line: startLine, maxDepth: depth })
      }
      fnNameStack.push(baseName)
      pushedFn = true
    }

    if (ts.isCatchClause(node)) {
      const kind = classifySilentBlock(node.block)
      if (kind) {
        const parentTry = ancestors.length > 0 && ts.isTryStatement(ancestors[ancestors.length - 1])
          ? ancestors[ancestors.length - 1]
          : null
        const check = hasValidBoundaryFallbackForCatchClause(sf, source, parentTry, node, fallbackComments)
        if (!check.documented) {
          silentCatches.push({
            file,
            line: lineNumberAt(sf, node.getStart(sf)),
            kind: kind === 'empty-catch' ? 'try-empty-catch' : 'try-return-fallback',
            invalidReason: check.invalidReason,
          })
        }
      }
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text
      if (methodName === 'catch' && node.arguments.length >= 1) {
        const callback = unwrapExpression(node.arguments[0])
        const kind = classifySilentPromiseCallback(callback)
        if (kind) {
          const check = hasValidBoundaryFallbackForPromiseHandler(sf, source, node, 0, fallbackComments)
          if (!check.documented) {
            silentCatches.push({
              file,
              line: lineNumberAt(sf, node.expression.name.getStart(sf)),
              kind: kind === 'empty-catch' ? 'promise-empty-catch' : 'promise-return-fallback',
              invalidReason: check.invalidReason,
            })
          }
        }
      } else if (methodName === 'then' && node.arguments.length >= 2) {
        const onRejected = unwrapExpression(node.arguments[1])
        const kind = classifySilentPromiseCallback(onRejected)
        if (kind) {
          const check = hasValidBoundaryFallbackForPromiseHandler(sf, source, node, 1, fallbackComments)
          if (!check.documented) {
            silentCatches.push({
              file,
              line: lineNumberAt(sf, node.arguments[1].getStart(sf)),
              kind: kind === 'empty-catch' ? 'promise-then-empty-reject' : 'promise-then-return-fallback',
              invalidReason: check.invalidReason,
            })
          }
        }
      } else if (isPromiseAllSettledCall(node)) {
        const container = findDiscardedAllSettledContainer(ancestors)
        if (container) {
          const check = hasValidBoundaryFallbackForDiscardedAllSettled(sf, source, node, container, fallbackComments)
          if (!check.documented) {
            discardedAllSettled.push({
              file,
              line: lineNumberAt(sf, node.getStart(sf)),
              invalidReason: check.invalidReason,
            })
          }
        }
      }
    }

    ancestors.push(node)
    ts.forEachChild(node, visit)
    ancestors.pop()
    if (pushedFn) fnNameStack.pop()
  }

  visit(sf)

  return {
    file,
    lineCount,
    exceedsFileCap: lineCount > thresholds.maxFileLines,
    longFunctions: disambiguateFunctionKeys(file, rawLongFunctions),
    deepFunctions: disambiguateFunctionKeys(file, rawDeepFunctions),
    silentCatches,
    boundaryFallbacks: fallbackComments.map(comment => ({
      file,
      line: comment.startLine,
      reason: comment.reason,
      valid: comment.valid,
    })),
    discardedAllSettled,
  }
}

export function scanAntiBloatRepository(root = process.cwd(), thresholds = DEFAULT_THRESHOLDS) {
  const startedAt = performance.now()
  const files = productionSourceFiles(root)
  const results = files.map(file => inspectAntiBloatSource(file, readFileSync(resolve(root, file), 'utf8'), thresholds))
  return { ...summarizeScan(results, thresholds), durationMs: Math.round(performance.now() - startedAt) }
}

function summarizeScan(results, thresholds) {
  return {
    thresholds: { ...thresholds },
    filesScanned: results.length,
    totalProductionLines: results.reduce((sum, entry) => sum + entry.lineCount, 0),
    results,
  }
}

function persistedScan(scan) {
  return summarizeScan(scan.results.filter(entry => !isRuntime(entry.file)), scan.thresholds)
}

// Read only source blobs. Object IDs keep even paths containing tabs/newlines
// out of the line-oriented batch protocol. Byte offsets preserve UTF-8 source.
function readComparisonTree(root, ref, thresholds) {
  const options = { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }
  const tree = execFileSync(GIT_BIN, ['ls-tree', '-r', '-z', ref, '--', ...SCAN_ROOTS], options)
  const files = tree.toString().split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t')
    return { file: row.slice(tab + 1), oid: row.slice(0, tab).split(' ')[2] }
  }).filter(({ file }) => isProductionSourcePath(file))
  const input = files.map(({ oid }) => `${oid}\n`).join('')
  const blobs = execFileSync(GIT_BIN, ['cat-file', '--batch'], { ...options, input })
  let offset = 0
  // Shared lib/app totals can lag parallel merges. Count all five roots at
  // the same Git revision, but only parse runtime debt from source.
  const results = []
  let totalProductionLines = 0
  for (const { file, oid } of files) {
    const end = blobs.indexOf(10, offset)
    const [id, kind, size] = blobs.toString('utf8', offset, end).split(' ')
    offset = end + 1 + Number(size)
    if (id !== oid || kind !== 'blob' || blobs[offset] !== 10) throw new Error(`unreadable ${ref}:${file}`)
    const source = blobs.toString('utf8', end + 1, offset)
    offset += 1
    if (isRuntime(file)) results.push(inspectAntiBloatSource(file, source, thresholds))
    else totalProductionLines += countLines(source)
  }
  const runtime = buildBaselineFromScan({ results, thresholds })
  return { runtime, totalProductionLines: totalProductionLines + runtime.summary.totalProductionLines }
}

function sortRecord(map) {
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

export function buildBaselineFromScan(scan, thresholds = scan.thresholds ?? DEFAULT_THRESHOLDS) {
  const fileLines = new Map()
  const functionLines = new Map()
  const functionNesting = new Map()
  const silentCatches = new Map()
  const boundaryFallbacks = new Map()
  const discardedAllSettled = new Map()
  let totalProductionLines = 0

  for (const entry of scan.results) {
    totalProductionLines += entry.lineCount
    if (entry.exceedsFileCap) fileLines.set(entry.file, entry.lineCount)
    for (const fn of entry.longFunctions) functionLines.set(fn.key, fn.lineCount)
    for (const fn of entry.deepFunctions) functionNesting.set(fn.key, fn.maxDepth)
    if (entry.silentCatches.length > 0) silentCatches.set(entry.file, entry.silentCatches.length)
    const fallbackCount = entry.boundaryFallbacks?.length ?? 0
    if (fallbackCount > 0) boundaryFallbacks.set(entry.file, fallbackCount)
    const settledCount = entry.discardedAllSettled?.length ?? 0
    if (settledCount > 0) discardedAllSettled.set(entry.file, settledCount)
  }

  return {
    version: 1,
    thresholds: {
      maxFileLines: thresholds.maxFileLines,
      maxFunctionLines: thresholds.maxFunctionLines,
      maxNestingDepth: thresholds.maxNestingDepth,
    },
    summary: {
      filesScanned: scan.results.length,
      totalProductionLines,
    },
    fileLines: sortRecord(fileLines),
    functionLines: sortRecord(functionLines),
    functionNesting: sortRecord(functionNesting),
    silentCatches: sortRecord(silentCatches),
    boundaryFallbacks: sortRecord(boundaryFallbacks),
    discardedAllSettled: sortRecord(discardedAllSettled),
  }
}

function validateCountMap(obj, section, label, minValue, keyPattern, problems) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    problems.push(`${label}: ${section} must be a JSON object`)
    return
  }
  const keys = Object.keys(obj)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    const value = obj[key]
    if (i > 0 && keys[i - 1] > key) {
      problems.push(`${label}: ${section} keys must be sorted (${keys[i - 1]} > ${key})`)
    }
    if (!keyPattern.test(key)) {
      problems.push(`${label}: invalid ${section} key ${JSON.stringify(key)}`)
    }
    if (!Number.isInteger(value) || value < minValue) {
      problems.push(`${label}: ${section}[${JSON.stringify(key)}] must be an integer >= ${minValue} (got ${JSON.stringify(value)})`)
    }
  }
}

export function validateBaselineSchema(baseline, label = BASELINE_PATH) {
  const problems = []
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    return [`${label}: must be a JSON object`]
  }
  if (baseline.version !== 1) {
    problems.push(`${label}: expected version 1`)
  }
  const t = baseline.thresholds
  if (!t || typeof t !== 'object' || Array.isArray(t)) {
    problems.push(`${label}: missing thresholds object`)
    return problems
  }
  for (const [name, ceiling] of Object.entries(DEFAULT_THRESHOLDS)) {
    if (!Number.isInteger(t[name]) || t[name] <= 0 || t[name] > ceiling) {
      problems.push(`${label}: thresholds.${name} must be a positive integer <= ${ceiling} (got ${JSON.stringify(t[name])})`)
    }
  }
  if (problems.length) return problems

  if (Object.hasOwn(baseline, 'summary') && baseline.summary !== undefined) {
    const s = baseline.summary
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      problems.push(`${label}: summary must be a JSON object`)
    } else {
      if (!Number.isInteger(s.totalProductionLines) || s.totalProductionLines < 0) {
        problems.push(`${label}: summary.totalProductionLines must be a non-negative integer (got ${JSON.stringify(s.totalProductionLines)})`)
      }
      if (!Number.isInteger(s.filesScanned) || s.filesScanned < 0) {
        problems.push(`${label}: summary.filesScanned must be a non-negative integer (got ${JSON.stringify(s.filesScanned)})`)
      }
    }
  }

  const fileKeyRe = /^(?:lib|app)\/.+\.(?:tsx?|mts|mjs)$/
  const fnKeyRe = /^(?:lib|app)\/.+\.(?:tsx?|mts|mjs)::.+$/
  validateCountMap(baseline.fileLines, 'fileLines', label, t.maxFileLines + 1, fileKeyRe, problems)
  validateCountMap(baseline.functionLines, 'functionLines', label, t.maxFunctionLines + 1, fnKeyRe, problems)
  validateCountMap(baseline.functionNesting, 'functionNesting', label, t.maxNestingDepth + 1, fnKeyRe, problems)
  validateCountMap(baseline.silentCatches, 'silentCatches', label, 1, fileKeyRe, problems)
  // Older baselines written before the 4th/5th ratchets omit `boundaryFallbacks` / `discardedAllSettled`; validate whenever present.
  if (Object.hasOwn(baseline, 'boundaryFallbacks') && baseline.boundaryFallbacks !== undefined) {
    validateCountMap(baseline.boundaryFallbacks, 'boundaryFallbacks', label, 1, fileKeyRe, problems)
  }
  if (Object.hasOwn(baseline, 'discardedAllSettled') && baseline.discardedAllSettled !== undefined) {
    validateCountMap(baseline.discardedAllSettled, 'discardedAllSettled', label, 1, fileKeyRe, problems)
  }
  return problems
}

function checkBaselineMonotonicity(baseline, previous, problems, label = BASELINE_PATH) {
  if (!previous || previous === baseline) return
  for (const name of Object.keys(DEFAULT_THRESHOLDS)) {
    const prevVal = previous.thresholds?.[name]
    const currVal = baseline.thresholds?.[name]
    if (Number.isInteger(prevVal) && currVal > prevVal) {
      problems.push(
        `${label}: thresholds.${name} loosened from ${prevVal} to ${currVal}; anti-bloat caps may only tighten`,
      )
    }
  }
  if (Object.hasOwn(previous, 'summary') && previous.summary !== undefined) {
    if (!Object.hasOwn(baseline, 'summary') || baseline.summary === undefined) {
      problems.push(
        `${label}: cannot remove summary section; regenerate via \`--write-baseline\``,
      )
    }
  }
  const sections = ['fileLines', 'functionLines', 'functionNesting', 'silentCatches']
  for (const optionalSection of ['boundaryFallbacks', 'discardedAllSettled']) {
    if (Object.hasOwn(previous, optionalSection) && previous[optionalSection] !== undefined) {
      if (!Object.hasOwn(baseline, optionalSection) || baseline[optionalSection] === undefined) {
        problems.push(
          `${label}: cannot remove ${optionalSection} section; anti-bloat baseline is shrink-only`,
        )
      } else {
        sections.push(optionalSection)
      }
    }
  }
  for (const section of sections) {
    const prevMap = previous[section] ?? {}
    const currMap = baseline[section] ?? {}
    for (const [key, value] of Object.entries(currMap)) {
      if (!Object.hasOwn(prevMap, key)) {
        problems.push(
          `${label}: cannot add ${key} to ${section}; anti-bloat baseline is shrink-only`,
        )
      } else if (value > prevMap[key]) {
        problems.push(
          `${label}: ${section} entry ${key} increased from ${prevMap[key]} to ${value}; anti-bloat baseline is shrink-only`,
        )
      }
    }
  }
}

function formatCatchKind(kind) {
  if (kind === 'try-empty-catch') return 'empty catch {}'
  if (kind === 'try-return-fallback') return 'silent catch { return null/undefined/[]/false }'
  if (kind === 'promise-empty-catch') return 'empty .catch(() => {})'
  if (kind === 'promise-then-empty-reject') return 'empty .then(onOk, () => {}) rejection handler'
  if (kind === 'promise-then-return-fallback') return 'silent .then(onOk, () => null/undefined/[]/false) rejection handler'
  return 'silent .catch(() => null/undefined/[]/false)'
}

export function findStaleBaselineEntries(scan, baseline) {
  const thresholds = baseline.thresholds
  const enforceBoundaryFallbacks = Object.hasOwn(baseline, 'boundaryFallbacks') && baseline.boundaryFallbacks !== undefined
  const enforceDiscardedAllSettled = Object.hasOwn(baseline, 'discardedAllSettled') && baseline.discardedAllSettled !== undefined

  const scannedLinesByFile = new Map()
  const actualLongFns = new Map()
  const actualDeepFns = new Map()
  const actualSilentByFile = new Map()
  const actualBoundaryFallbacksByFile = new Map()
  const actualDiscardedAllSettledByFile = new Map()

  for (const entry of scan.results) {
    scannedLinesByFile.set(entry.file, entry.lineCount)
    for (const fn of entry.longFunctions) actualLongFns.set(fn.key, fn)
    for (const fn of entry.deepFunctions) actualDeepFns.set(fn.key, fn)
    if (entry.silentCatches.length > 0) actualSilentByFile.set(entry.file, entry.silentCatches)
    if ((entry.boundaryFallbacks?.length ?? 0) > 0) actualBoundaryFallbacksByFile.set(entry.file, entry.boundaryFallbacks)
    if ((entry.discardedAllSettled?.length ?? 0) > 0) actualDiscardedAllSettledByFile.set(entry.file, entry.discardedAllSettled)
  }

  const stale = []
  for (const [file, allowed] of Object.entries(baseline.fileLines)) {
    const actual = scannedLinesByFile.get(file)
    if (actual === undefined) {
      stale.push(`${BASELINE_PATH}: stale fileLines entry ${file} (file removed); run \`node scripts/anti-bloat-policy.mjs --write-baseline\``)
    } else if (actual <= thresholds.maxFileLines) {
      stale.push(`${BASELINE_PATH}: stale fileLines entry ${file} is now ${actual} <= ${thresholds.maxFileLines} lines; remove via \`--write-baseline\``)
    } else if (actual < allowed) {
      stale.push(`${BASELINE_PATH}: stale fileLines entry ${file} shrunk from ${allowed} to ${actual} lines; ratchet down via \`--write-baseline\``)
    }
  }

  for (const [key, allowed] of Object.entries(baseline.functionLines)) {
    const actual = actualLongFns.get(key)
    if (!actual) {
      stale.push(`${BASELINE_PATH}: stale functionLines entry ${key} (now <= ${thresholds.maxFunctionLines} lines or removed); shrink via \`--write-baseline\``)
    } else if (actual.lineCount < allowed) {
      stale.push(`${BASELINE_PATH}: stale functionLines entry ${key} shrunk from ${allowed} to ${actual.lineCount} lines; ratchet down via \`--write-baseline\``)
    }
  }

  for (const [key, allowed] of Object.entries(baseline.functionNesting)) {
    const actual = actualDeepFns.get(key)
    if (!actual) {
      stale.push(`${BASELINE_PATH}: stale functionNesting entry ${key} (now <= ${thresholds.maxNestingDepth} or removed); shrink via \`--write-baseline\``)
    } else if (actual.maxDepth < allowed) {
      stale.push(`${BASELINE_PATH}: stale functionNesting entry ${key} shrunk from ${allowed} to ${actual.maxDepth}; ratchet down via \`--write-baseline\``)
    }
  }

  for (const [file, allowed] of Object.entries(baseline.silentCatches)) {
    const actualCount = actualSilentByFile.get(file)?.length ?? 0
    if (actualCount < allowed) {
      const action = actualCount === 0 ? 'remove entry' : `ratchet down to ${actualCount}`
      stale.push(`${BASELINE_PATH}: stale silentCatches entry ${file} shrunk from ${allowed} to ${actualCount}; ${action} via \`--write-baseline\``)
    }
  }

  if (enforceBoundaryFallbacks) {
    for (const [file, allowed] of Object.entries(baseline.boundaryFallbacks)) {
      const actualCount = actualBoundaryFallbacksByFile.get(file)?.length ?? 0
      if (actualCount < allowed) {
        const action = actualCount === 0 ? 'remove entry' : `ratchet down to ${actualCount}`
        stale.push(`${BASELINE_PATH}: stale boundaryFallbacks entry ${file} shrunk from ${allowed} to ${actualCount}; ${action} via \`--write-baseline\``)
      }
    }
  }

  if (enforceDiscardedAllSettled) {
    for (const [file, allowed] of Object.entries(baseline.discardedAllSettled)) {
      const actualCount = actualDiscardedAllSettledByFile.get(file)?.length ?? 0
      if (actualCount < allowed) {
        const action = actualCount === 0 ? 'remove entry' : `ratchet down to ${actualCount}`
        stale.push(`${BASELINE_PATH}: stale discardedAllSettled entry ${file} shrunk from ${allowed} to ${actualCount}; ${action} via \`--write-baseline\``)
      }
    }
  }

  return stale
}

export function auditAntiBloat(scan, baseline, previous = baseline, options = {}) {
  const { strictRatchet = false } = options
  const problems = validateBaselineSchema(baseline, BASELINE_PATH)
  if (problems.length) return problems

  checkBaselineMonotonicity(baseline, previous, problems)

  const thresholds = baseline.thresholds
  const enforceBoundaryFallbacks = Object.hasOwn(baseline, 'boundaryFallbacks') && baseline.boundaryFallbacks !== undefined
  const enforceDiscardedAllSettled = Object.hasOwn(baseline, 'discardedAllSettled') && baseline.discardedAllSettled !== undefined
  const baselineChanged = Boolean(previous && previous !== baseline && JSON.stringify(baseline) !== JSON.stringify(previous))

  if (baselineChanged && Object.hasOwn(baseline, 'summary') && baseline.summary !== undefined) {
    if (baseline.summary.totalProductionLines !== scan.totalProductionLines) {
      problems.push(
        `${BASELINE_PATH}: summary.totalProductionLines (${baseline.summary.totalProductionLines}) does not match actual scan (${scan.totalProductionLines}); regenerate via \`--write-baseline\``,
      )
    }
    if (baseline.summary.filesScanned !== scan.filesScanned) {
      problems.push(
        `${BASELINE_PATH}: summary.filesScanned (${baseline.summary.filesScanned}) does not match actual scan (${scan.filesScanned}); regenerate via \`--write-baseline\``,
      )
    }
  }

  for (const entry of scan.results) {
    if (entry.lineCount > thresholds.maxFileLines) {
      const allowed = baseline.fileLines[entry.file]
      if (!allowed) {
        problems.push(
          `${entry.file}: ${entry.lineCount} lines exceeds maxFileLines (${thresholds.maxFileLines}); split into focused modules instead of creating a new monolith`,
        )
      } else if (entry.lineCount > allowed) {
        problems.push(
          `${entry.file}: ${entry.lineCount} lines exceeds shrink-only baseline (${allowed}); monoliths may not grow`,
        )
      }
    }

    for (const fn of entry.longFunctions) {
      const allowed = baseline.functionLines[fn.key]
      if (!allowed) {
        problems.push(
          `${fn.file}:${fn.line} function \`${fn.name}\` is ${fn.lineCount} lines (cap ${thresholds.maxFunctionLines}); extract cohesive helpers`,
        )
      } else if (fn.lineCount > allowed) {
        problems.push(
          `${fn.file}:${fn.line} function \`${fn.name}\` grew to ${fn.lineCount} lines (shrink-only baseline ${allowed})`,
        )
      }
    }

    for (const fn of entry.deepFunctions) {
      const allowed = baseline.functionNesting[fn.key]
      if (!allowed) {
        problems.push(
          `${fn.file}:${fn.line} function \`${fn.name}\` has nesting depth ${fn.maxDepth} (cap ${thresholds.maxNestingDepth}); flatten control flow with early returns or helpers`,
        )
      } else if (fn.maxDepth > allowed) {
        problems.push(
          `${fn.file}:${fn.line} function \`${fn.name}\` nesting depth grew to ${fn.maxDepth} (shrink-only baseline ${allowed})`,
        )
      }
    }

    if (entry.silentCatches.length > 0) {
      const allowed = baseline.silentCatches[entry.file] ?? 0
      if (allowed === 0) {
        for (const item of entry.silentCatches) {
          const reasonHint = item.invalidReason
            ? 'boundary-fallback comment requires a concrete non-trivial reason (>= 5 chars)'
            : 'handle/propagate the error or document the external contract with `// boundary-fallback: <real reason>`'
          problems.push(`${item.file}:${item.line} ${formatCatchKind(item.kind)}; ${reasonHint}`)
        }
      } else if (entry.silentCatches.length > allowed) {
        const lines = entry.silentCatches.map(item => `L${item.line}`).join(', ')
        problems.push(
          `${entry.file}: ${entry.silentCatches.length} undocumented silent catch(es) (${lines}) exceed shrink-only baseline (${allowed}); propagate errors or document \`// boundary-fallback: <real reason>\``,
        )
      }
    }

    const fileFallbacks = entry.boundaryFallbacks ?? []
    if (fileFallbacks.length > 0 && enforceBoundaryFallbacks) {
      const allowed = baseline.boundaryFallbacks[entry.file] ?? 0
      const lines = fileFallbacks.map(item => `L${item.line}`).join(', ')
      if (allowed === 0) {
        problems.push(
          `${entry.file}: ${fileFallbacks.length} \`// boundary-fallback:\` annotation(s) (${lines}) not in shrink-only baseline; handle/propagate errors or delete speculative catches instead of comment-padding`,
        )
      } else if (fileFallbacks.length > allowed) {
        problems.push(
          `${entry.file}: ${fileFallbacks.length} \`// boundary-fallback:\` annotations (${lines}) exceed shrink-only baseline (${allowed}); \`boundaryFallbacks\` is shrink-only`,
        )
      }
    }

    const fileDiscardedSettled = entry.discardedAllSettled ?? []
    if (fileDiscardedSettled.length > 0 && enforceDiscardedAllSettled) {
      const allowed = baseline.discardedAllSettled[entry.file] ?? 0
      if (allowed === 0) {
        for (const item of fileDiscardedSettled) {
          const reasonHint = item.invalidReason
            ? 'boundary-fallback comment requires a concrete non-trivial reason (>= 5 chars)'
            : 'inspect rejected settlements or handle/log per-promise errors instead of discarding Promise.allSettled(...)'
          problems.push(`${item.file}:${item.line} discarded Promise.allSettled(...); ${reasonHint}`)
        }
      } else if (fileDiscardedSettled.length > allowed) {
        const lines = fileDiscardedSettled.map(item => `L${item.line}`).join(', ')
        problems.push(
          `${entry.file}: ${fileDiscardedSettled.length} discarded Promise.allSettled(...) call(s) (${lines}) exceed shrink-only baseline (${allowed}); inspect rejections or log errors explicitly`,
        )
      }
    }
  }

  // Only fail on stale lower baseline counts when --strict-ratchet is requested.
  // Default CI allows unratcheted reductions so disjoint shrinking PRs do not
  // all edit scripts/anti-bloat-baseline.json and serialize Mergify batches.
  if (strictRatchet) {
    problems.push(...findStaleBaselineEntries(scan, baseline))
  }

  return problems
}

function resolveFallbackBase(root, env, git, hasCommit) {
  if (!hasCommit('HEAD')) return ''
  const mergeBase = (a, b) => {
    try {
      return git('merge-base', a, b)
    } catch {
      // boundary-fallback: shallow or disconnected ref has no shared ancestor
      return ''
    }
  }
  const candidates = []
  if (env.GITHUB_EVENT_PATH) {
    try {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
      candidates.push(event.merge_group?.base_sha, event.pull_request?.base?.sha)
    } catch {
      // boundary-fallback: unreadable event payload falls through to local git refs
    }
  }
  candidates.push('origin/main', 'FETCH_HEAD')
  if (hasCommit('HEAD^2')) candidates.push('HEAD^1')
  const head = git('rev-parse', 'HEAD')
  for (const ref of candidates.filter(Boolean)) {
    if (!hasCommit(ref)) continue
    const base = mergeBase('HEAD', ref)
    if (base && base !== head) return base
  }
  return ''
}

export function resolveRatchetBase(root = process.cwd(), env = process.env, explicitBase = '') {
  const git = (...args) =>
    execFileSync(GIT_BIN, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const hasCommit = ref => {
    try {
      git('rev-parse', '--verify', `${ref}^{commit}`)
      return true
    } catch {
      // boundary-fallback: candidate ref may not exist locally
      return false
    }
  }
  const mergeBaseOrSelf = ref => {
    const resolved = git('rev-parse', '--verify', `${ref}^{commit}`)
    try {
      const mergeBase = git('merge-base', 'HEAD', resolved)
      if (mergeBase) return mergeBase
    } catch {
      // boundary-fallback: shallow or unrelated histories compare directly against resolved ref
    }
    return resolved
  }

  if (explicitBase) {
    if (!hasCommit(explicitBase)) {
      return { base: '', missingRequiredBase: true, reason: `cannot resolve --base ref "${explicitBase}"` }
    }
    return { base: mergeBaseOrSelf(explicitBase), missingRequiredBase: false }
  }

  const eventName = env.GITHUB_EVENT_NAME ?? ''
  let eventBase = ''
  if (env.GITHUB_EVENT_PATH) {
    try {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
      if (eventName === 'pull_request') eventBase = event.pull_request?.base?.sha ?? ''
      else if (eventName === 'merge_group') eventBase = event.merge_group?.base_sha ?? ''
      else if (eventName === 'push' && event.before && !/^0+$/.test(event.before)) eventBase = event.before
    } catch {
      // boundary-fallback: missing or non-JSON event payload falls through to trusted base lookup
    }
  }

  const requiresEventBase = eventName === 'pull_request' || eventName === 'merge_group' || Boolean(eventBase)
  if (eventBase) {
    if (!hasCommit(eventBase)) {
      try {
        execFileSync(GIT_BIN, ['fetch', '--no-tags', '--depth=1', 'origin', eventBase], { cwd: root, stdio: 'ignore' })
      } catch {
        // boundary-fallback: offline or disconnected remote handled by fail-closed check below
      }
    }
    if (hasCommit(eventBase)) {
      return { base: mergeBaseOrSelf(eventBase), missingRequiredBase: false }
    }
  }

  const fallback = resolveFallbackBase(root, env, git, hasCommit)
  if (fallback && hasCommit(fallback)) return { base: fallback, missingRequiredBase: false }
  return {
    base: '',
    missingRequiredBase: requiresEventBase,
    reason: requiresEventBase
      ? `cannot resolve trusted base commit for ${eventName} event; failing closed so the anti-bloat ratchet cannot be bypassed`
      : '',
  }
}

export function parseBaseArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') return argv[i + 1] ?? ''
    if (argv[i].startsWith('--base=')) return argv[i].slice('--base='.length)
  }
  return ''
}

function subsystemForFile(file) {
  const parts = file.split('/')
  if (parts[0] === 'lib') {
    return parts.length >= 3 ? `lib/${parts[1]}/` : 'lib/(root)'
  }
  if (parts[0] === 'app') {
    if (parts[1] === 'api' && parts.length >= 4) return `app/api/${parts[2]}/`
    return parts.length >= 3 ? `app/${parts[1]}/` : 'app/(root)'
  }
  return posix.dirname(file)
}

export function summarizeSubsystemHeatmap(baseline) {
  const buckets = new Map()
  const ensure = subsystem => {
    let row = buckets.get(subsystem)
    if (!row) {
      row = {
        subsystem,
        monolithFiles: 0,
        maxFileLines: 0,
        totalMonolithLines: 0,
        longFunctions: 0,
        deepFunctions: 0,
        silentCatches: 0,
        silentCatchFiles: 0,
        boundaryFallbacks: 0,
        boundaryFallbackFiles: 0,
        discardedAllSettled: 0,
        discardedAllSettledFiles: 0,
      }
      buckets.set(subsystem, row)
    }
    return row
  }

  for (const [file, lines] of Object.entries(baseline.fileLines ?? {})) {
    const row = ensure(subsystemForFile(file))
    row.monolithFiles += 1
    row.totalMonolithLines += lines
    if (lines > row.maxFileLines) row.maxFileLines = lines
  }
  for (const key of Object.keys(baseline.functionLines ?? {})) {
    const file = key.slice(0, key.indexOf('::'))
    ensure(subsystemForFile(file)).longFunctions += 1
  }
  for (const key of Object.keys(baseline.functionNesting ?? {})) {
    const file = key.slice(0, key.indexOf('::'))
    ensure(subsystemForFile(file)).deepFunctions += 1
  }
  for (const [file, count] of Object.entries(baseline.silentCatches ?? {})) {
    const row = ensure(subsystemForFile(file))
    row.silentCatches += count
    row.silentCatchFiles += 1
  }
  for (const [file, count] of Object.entries(baseline.boundaryFallbacks ?? {})) {
    const row = ensure(subsystemForFile(file))
    row.boundaryFallbacks += count
    row.boundaryFallbackFiles += 1
  }
  for (const [file, count] of Object.entries(baseline.discardedAllSettled ?? {})) {
    const row = ensure(subsystemForFile(file))
    row.discardedAllSettled += count
    row.discardedAllSettledFiles += 1
  }

  return [...buckets.values()].sort(
    (a, b) =>
      (b.monolithFiles * 100 + b.longFunctions * 10 + b.deepFunctions * 25 + b.silentCatches * 3 + b.discardedAllSettled * 3 + b.boundaryFallbacks)
        - (a.monolithFiles * 100 + a.longFunctions * 10 + a.deepFunctions * 25 + a.silentCatches * 3 + a.discardedAllSettled * 3 + a.boundaryFallbacks)
      || b.maxFileLines - a.maxFileLines
      || a.subsystem.localeCompare(b.subsystem),
  )
}

function formatLineDelta(delta) {
  if (delta === null || delta === undefined) return ''
  if (delta > 0) return ` (delta +${delta})`
  if (delta < 0) return ` (delta ${delta})`
  return ' (delta ±0)'
}

export function runAntiBloatPolicy(root = process.cwd(), env = process.env, options = {}) {
  const baselineFile = resolve(root, BASELINE_PATH)
  if (!existsSync(baselineFile)) {
    return {
      scan: null,
      baseline: null,
      previous: null,
      totalProductionLines: 0,
      baselineTotalProductionLines: null,
      totalProductionLinesDelta: null,
      problems: [`${BASELINE_PATH}: missing baseline file; run \`node scripts/anti-bloat-policy.mjs --write-baseline\``],
    }
  }
  let baseline
  try {
    baseline = JSON.parse(readFileSync(baselineFile, 'utf8'))
  } catch (error) {
    return {
      scan: null,
      baseline: null,
      previous: null,
      totalProductionLines: 0,
      baselineTotalProductionLines: null,
      totalProductionLinesDelta: null,
      problems: [`${BASELINE_PATH}: invalid JSON (${error.message})`],
    }
  }

  const schemaProblems = validateBaselineSchema(baseline, BASELINE_PATH)
  if (schemaProblems.length) {
    return {
      scan: null,
      baseline,
      previous: null,
      totalProductionLines: 0,
      baselineTotalProductionLines: null,
      totalProductionLinesDelta: null,
      problems: schemaProblems,
    }
  }

  const scan = scanAntiBloatRepository(root, baseline.thresholds)
  const explicitBase = options.baseRef ?? ''
  const { base, missingRequiredBase, reason } = resolveRatchetBase(root, env, explicitBase)
  if (missingRequiredBase) {
    return {
      scan,
      baseline,
      previous: null,
      totalProductionLines: scan.totalProductionLines,
      baselineTotalProductionLines: null,
      totalProductionLinesDelta: null,
      problems: [`${BASELINE_PATH}: ${reason}`],
    }
  }

  let previous = baseline
  const compareRef = base || 'HEAD'
  try {
    const existsInRef = execFileSync(GIT_BIN, ['ls-tree', '--name-only', compareRef, '--', BASELINE_PATH], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (existsInRef) {
      previous = JSON.parse(
        execFileSync(GIT_BIN, ['show', `${compareRef}:${BASELINE_PATH}`], {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      )
    }
  } catch {
    // boundary-fallback: non-git or unborn-HEAD fixture directory has no committed baseline
  }

  const persisted = persistedScan(scan)
  const problems = auditAntiBloat(persisted, baseline, previous, { strictRatchet: Boolean(options.strictRatchet) })
  const staleEntries = findStaleBaselineEntries(persisted, baseline)
  const runtime = scan.results.filter(entry => isRuntime(entry.file))
  let baselineTotalProductionLines = null
  try {
    const before = readComparisonTree(root, compareRef, scan.thresholds)
    const after = buildBaselineFromScan({ ...scan, results: runtime })
    checkBaselineMonotonicity(after, before.runtime, problems, `runtime vs ${compareRef}`)
    baselineTotalProductionLines = before.totalProductionLines
  } catch (error) {
    if (runtime.length || base) {
      problems.push(`cannot read runtime sources from ${compareRef}: ${error.message}`)
    }
  }
  const totalProductionLines = scan.totalProductionLines
  const totalProductionLinesDelta = baselineTotalProductionLines === null ? null : totalProductionLines - baselineTotalProductionLines
  return {
    scan,
    baseline,
    previous,
    totalProductionLines,
    baselineTotalProductionLines,
    totalProductionLinesDelta,
    staleEntries,
    problems,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  const root = process.cwd()
  const baseRef = parseBaseArg(argv)
  const strictRatchet = argv.includes('--strict-ratchet')

  if (argv.includes('--write-baseline')) {
    const scan = scanAntiBloatRepository(root, DEFAULT_THRESHOLDS)
    const nextBaseline = buildBaselineFromScan(persistedScan(scan), DEFAULT_THRESHOLDS)
    const outPath = resolve(root, BASELINE_PATH)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(nextBaseline, null, 2)}\n`, 'utf8')
    const totalSilent = Object.values(nextBaseline.silentCatches).reduce((sum, n) => sum + n, 0)
    const totalFallbacks = Object.values(nextBaseline.boundaryFallbacks).reduce((sum, n) => sum + n, 0)
    const totalDiscardedSettled = Object.values(nextBaseline.discardedAllSettled).reduce((sum, n) => sum + n, 0)
    process.stdout.write(
      `[anti-bloat-policy] wrote ${BASELINE_PATH}: `
      + `${Object.keys(nextBaseline.fileLines).length} monoliths, `
      + `${Object.keys(nextBaseline.functionLines).length} long functions, `
      + `${Object.keys(nextBaseline.functionNesting).length} deep functions, `
      + `${totalSilent} silent catches across ${Object.keys(nextBaseline.silentCatches).length} files, `
      + `${totalFallbacks} boundary-fallbacks across ${Object.keys(nextBaseline.boundaryFallbacks).length} files, `
      + `${totalDiscardedSettled} discarded allSettled across ${Object.keys(nextBaseline.discardedAllSettled).length} files, `
      + `${nextBaseline.summary.totalProductionLines} total LOC `
      + `(scanned ${scan.filesScanned} files in ${scan.durationMs}ms)\n`,
    )
    process.exit(0)
  }

  const {
    scan,
    totalProductionLines,
    baselineTotalProductionLines,
    totalProductionLinesDelta,
    staleEntries = [],
    problems,
  } = runAntiBloatPolicy(root, process.env, { baseRef, strictRatchet })

  const baseline = scan && buildBaselineFromScan(scan)
  const boundaryFallbackEntries = Object.entries(baseline?.boundaryFallbacks ?? {})
  const totalFallbacks = boundaryFallbackEntries.reduce((sum, [, count]) => sum + count, 0)
  const discardedSettledEntries = Object.entries(baseline?.discardedAllSettled ?? {})
  const totalDiscardedSettled = discardedSettledEntries.reduce((sum, [, count]) => sum + count, 0)

  if (argv.includes('--json')) {
    const summary = baseline
      ? {
          filesScanned: scan?.filesScanned ?? baseline.summary?.filesScanned ?? 0,
          totalProductionLines,
          baselineTotalProductionLines,
          totalProductionLinesDelta,
          monolithFiles: Object.keys(baseline.fileLines).length,
          longFunctions: Object.keys(baseline.functionLines).length,
          deepFunctions: Object.keys(baseline.functionNesting).length,
          silentCatchFiles: Object.keys(baseline.silentCatches).length,
          silentCatches: Object.values(baseline.silentCatches).reduce((sum, n) => sum + n, 0),
          boundaryFallbackFiles: boundaryFallbackEntries.length,
          boundaryFallbacks: totalFallbacks,
          discardedAllSettledFiles: discardedSettledEntries.length,
          discardedAllSettled: totalDiscardedSettled,
          ratchetableEntries: staleEntries.length,
        }
      : null
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: problems.length === 0,
          filesScanned: scan?.filesScanned ?? 0,
          totalProductionLines,
          baselineTotalProductionLines,
          totalProductionLinesDelta,
          durationMs: scan?.durationMs ?? 0,
          summary,
          heatmap: baseline ? summarizeSubsystemHeatmap(baseline) : [],
          staleEntries,
          problems,
        },
        null,
        2,
      )}\n`,
    )
    if (problems.length) process.exitCode = 1
    process.exit(problems.length ? 1 : 0)
  }

  if (problems.length) {
    const locSuffix = scan ? ` (scanned ${scan.filesScanned} files, ${totalProductionLines} LOC${formatLineDelta(totalProductionLinesDelta)})` : ''
    process.stderr.write(
      `[anti-bloat-policy] ${problems.length} problem(s)${locSuffix}:\n${problems.map(p => `- ${p}`).join('\n')}\n`,
    )
    process.exit(1)
  }

  const totalSilent = Object.values(baseline.silentCatches).reduce((sum, n) => sum + n, 0)
  const ratchetableSuffix = staleEntries.length > 0 ? `, ${staleEntries.length} ratchetable via --write-baseline` : ''
  process.stdout.write(
    `[anti-bloat-policy] ok: scanned ${scan.filesScanned} production files (${totalProductionLines} LOC${formatLineDelta(totalProductionLinesDelta)}) in ${scan.durationMs}ms `
    + `(ratchet: ${Object.keys(baseline.fileLines).length} monoliths, `
    + `${Object.keys(baseline.functionLines).length} long fns, `
    + `${Object.keys(baseline.functionNesting).length} deep fns, `
    + `${totalSilent} silent catches across ${Object.keys(baseline.silentCatches).length} files, `
    + `${totalFallbacks} boundary-fallbacks across ${boundaryFallbackEntries.length} files, `
    + `${totalDiscardedSettled} discarded allSettled across ${discardedSettledEntries.length} files${ratchetableSuffix})\n`,
  )
}
