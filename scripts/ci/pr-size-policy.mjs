// PR vertical-slice sizing classifier and concurrent Ready PR WIP policy.
// Sweet spot: 200-600 effective lines (`size/M`) with production caller wiring + tests.
// Zero-reference orphan files are mechanically blocked by `knip`.
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

export const DEFAULT_MAX_READY_WIP = 10

export const PR_SIZE_THRESHOLDS = Object.freeze({
  XS_MAX: 49,
  S_MAX: 199,
  M_MAX: 600,
  L_MAX: 1200,
})

const IGNORED_SIZE_PATTERNS = [
  /^pnpm-lock\.yaml$/,
  /(?:^|\/)package-lock\.json$/,
  /\.generated\.json$/,
  /^docs\/generated\//,
  /\.snap$/,
]

export function isIgnoredForPrSize(filePath) {
  const normalized = String(filePath ?? '').replaceAll('\\', '/')
  return IGNORED_SIZE_PATTERNS.some(pattern => pattern.test(normalized))
}

export function sizeLabelForLines(effectiveLines) {
  if (!Number.isFinite(effectiveLines) || effectiveLines < 0) {
    throw new RangeError('PR_SIZE_EFFECTIVE_LINES_INVALID')
  }
  if (effectiveLines <= PR_SIZE_THRESHOLDS.XS_MAX) return 'size/XS'
  if (effectiveLines <= PR_SIZE_THRESHOLDS.S_MAX) return 'size/S'
  if (effectiveLines <= PR_SIZE_THRESHOLDS.M_MAX) return 'size/M'
  if (effectiveLines <= PR_SIZE_THRESHOLDS.L_MAX) return 'size/L'
  return 'size/XL'
}

/**
 * Classify a PR's effective diff size and detect unwired single-file fragments.
 *
 * @param {{
 *   files: Array<{ path: string, additions: number, deletions: number }>,
 *   wiredToProductionCaller?: boolean,
 * }} input
 */
export function classifyPrSize({ files, wiredToProductionCaller = true }) {
  if (!Array.isArray(files)) {
    throw new TypeError('PR_SIZE_FILES_ARRAY_REQUIRED')
  }
  let effectiveAdditions = 0
  let effectiveDeletions = 0
  let ignoredFiles = 0
  const countedPaths = []

  for (const entry of files) {
    const path = String(entry?.path ?? '')
    const additions = Number(entry?.additions ?? 0)
    const deletions = Number(entry?.deletions ?? 0)
    if (!Number.isFinite(additions) || additions < 0 || !Number.isFinite(deletions) || deletions < 0) {
      throw new RangeError(`PR_SIZE_FILE_COUNTS_INVALID:${path}`)
    }
    if (isIgnoredForPrSize(path)) {
      ignoredFiles++
      continue
    }
    effectiveAdditions += additions
    effectiveDeletions += deletions
    countedPaths.push(path)
  }

  const effectiveLines = effectiveAdditions + effectiveDeletions
  const label = sizeLabelForLines(effectiveLines)
  const inSweetSpot = label === 'size/M'
  const nonTestFiles = countedPaths.filter(p => !/(?:\.test\.|\.spec\.|\/__tests__\/)/.test(p))
  const isUnwiredFragment =
    !wiredToProductionCaller &&
    effectiveLines <= PR_SIZE_THRESHOLDS.S_MAX &&
    nonTestFiles.length > 0 &&
    nonTestFiles.length <= 2

  return {
    label,
    effectiveLines,
    effectiveAdditions,
    effectiveDeletions,
    countedFiles: countedPaths.length,
    ignoredFiles,
    inSweetSpot,
    isUnwiredFragment,
    fragmentWarning: isUnwiredFragment
      ? 'Small unwired single-file PR detected: bundle into a 200-600 line vertical slice with production caller wiring (knip blocks 0-reference orphan files).'
      : null,
  }
}

/**
 * Enforce the per-repository concurrent Ready PR WIP ceiling.
 * Overflow PRs must open as `--draft` until queue capacity frees up.
 */
export function evaluateReadyWipLimit({ openReadyPrCount, maxReadyWip = DEFAULT_MAX_READY_WIP }) {
  if (!Number.isInteger(openReadyPrCount) || openReadyPrCount < 0) {
    throw new RangeError('PR_WIP_OPEN_COUNT_INVALID')
  }
  if (!Number.isInteger(maxReadyWip) || maxReadyWip <= 0) {
    throw new RangeError('PR_WIP_MAX_INVALID')
  }
  const withinLimit = openReadyPrCount <= maxReadyWip
  const excess = withinLimit ? 0 : openReadyPrCount - maxReadyWip
  return {
    openReadyPrCount,
    maxReadyWip,
    withinLimit,
    requireDraft: !withinLimit,
    excess,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const raw = process.argv[2]
  if (!raw) {
    console.error('Usage: node scripts/ci/pr-size-policy.mjs <json-payload>')
    process.exitCode = 1
  } else {
    const payload = JSON.parse(raw)
    const size = payload.files ? classifyPrSize(payload) : null
    const wip = payload.openReadyPrCount !== undefined ? evaluateReadyWipLimit(payload) : null
    console.log(JSON.stringify({ size, wip }, null, 2))
  }
}
