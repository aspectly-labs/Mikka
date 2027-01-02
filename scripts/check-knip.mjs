// Knip dead-code / unused-export / unused-dependency gate for Mikka.
// Runs BOTH:
//   1. Standard `knip` (`files,dependencies,devDependencies,exports,types`) at strict zero (baseline retired)
//   2. Production `knip --production` (`files,dependencies,exports,types`) against `scripts/knip-production-baseline.json`
//      to block test-only orphan modules/exports that have zero production callers.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const KNIP_BASELINE_PATH = 'scripts/knip-baseline.json'
export const KNIP_PRODUCTION_BASELINE_PATH = 'scripts/knip-production-baseline.json'
export const KNIP_INCLUDE = 'files,dependencies,devDependencies,exports,types'
export const KNIP_PRODUCTION_INCLUDE = 'files,dependencies,exports,types'

export function extractKnipKeys(report) {
  const keys = new Set()
  for (const file of report?.files ?? []) {
    keys.add(`file::${file}`)
  }
  for (const issue of report?.issues ?? []) {
    const file = issue.file ?? '<unknown>'
    for (const item of issue.files ?? []) keys.add(`file::${item.name ?? file}`)
    for (const item of issue.dependencies ?? []) keys.add(`dep::${file}::${item.name}`)
    for (const item of issue.devDependencies ?? []) keys.add(`devDep::${file}::${item.name}`)
    for (const item of issue.exports ?? []) keys.add(`export::${file}::${item.name}`)
    for (const item of issue.types ?? []) keys.add(`type::${file}::${item.name}`)
  }
  return [...keys].sort((a, b) => a.localeCompare(b, 'en'))
}

export function compareKnipFindings(actualKeys, baselineKeys) {
  const allowed = new Set(baselineKeys)
  const actual = new Set(actualKeys)
  const added = actualKeys.filter(key => !allowed.has(key))
  const stale = baselineKeys.filter(key => !actual.has(key))
  return { added, stale }
}

export function compareBaselineMonotonicity(currentEntries, baseEntries) {
  const baseAllowed = new Set(baseEntries)
  return currentEntries.filter(key => !baseAllowed.has(key))
}

export function evaluateKnipGate({ actualKeys, baselineEntries, baseEntries = null, strictRatchet = false }) {
  const { added, stale } = compareKnipFindings(actualKeys, baselineEntries)
  const baselineExpanded = baseEntries ? compareBaselineMonotonicity(baselineEntries, baseEntries) : []
  const ok = added.length === 0 && baselineExpanded.length === 0 && (!strictRatchet || stale.length === 0)
  return { ok, added, stale, baselineExpanded }
}

export function parseCheckKnipArgs(argv) {
  let baseRef = ''
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') {
      baseRef = argv[i + 1] ?? ''
      i += 1
    } else if (argv[i].startsWith('--base=')) {
      baseRef = argv[i].slice('--base='.length)
    }
  }
  return {
    writeMode: argv.includes('--write-baseline'),
    strictRatchet: argv.includes('--strict-ratchet'),
    baseRef,
  }
}

export function loadKnipBaseline(root = process.cwd(), baselineRelPath = KNIP_BASELINE_PATH) {
  const fullPath = resolve(root, baselineRelPath)
  if (!existsSync(fullPath)) return { exists: false, entries: [] }
  const parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
    throw new Error(`${baselineRelPath}: must be a JSON object with an "entries" array`)
  }
  return { exists: true, entries: parsed.entries }
}

function loadKnipBaselineAtRef(root, baseRef, baselineRelPath) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], {
      cwd: root,
      stdio: 'ignore',
    })
  } catch (error) {
    throw new Error(`${baselineRelPath}: cannot resolve --base ref "${baseRef}"`, { cause: error })
  }
  const existsInBase = execFileSync('git', ['ls-tree', '--name-only', baseRef, '--', baselineRelPath], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
  if (!existsInBase) return null
  const text = execFileSync('git', ['show', `${baseRef}:${baselineRelPath}`], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
    throw new Error(`${baseRef}:${baselineRelPath}: must be a JSON object with an "entries" array`)
  }
  return parsed.entries
}

export function runKnipReport(root = process.cwd(), { production = false } = {}) {
  const bin = resolve(root, 'node_modules/.bin/knip')
  const args = [
    '--no-progress',
    ...(production ? ['--production'] : []),
    '--include',
    production ? KNIP_PRODUCTION_INCLUDE : KNIP_INCLUDE,
    '--reporter',
    'json',
  ]
  const res = spawnSync(
    bin,
    args,
    { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  )
  if (res.error) throw new Error(`Failed to execute knip: ${res.error.message}`, { cause: res.error })
  if (res.status !== 0 && res.status !== 1) {
    throw new Error(`knip exited with code ${res.status}:\n${res.stderr || res.stdout}`)
  }
  try {
    return JSON.parse(res.stdout)
  } catch (error) {
    throw new Error(`knip produced invalid JSON:\n${res.stderr || res.stdout}`, { cause: error })
  }
}

function writeBaselineFile(root, baselineRelPath, description, keys) {
  const outPath = resolve(root, baselineRelPath)
  writeFileSync(
    outPath,
    `${JSON.stringify({
      version: 1,
      description,
      count: keys.length,
      entries: keys,
    }, null, 2)}\n`,
  )
  console.log(`knip: wrote ${keys.length} baseline entries to ${baselineRelPath}`)
}

function checkGate(root, { label, baselineRelPath, actualKeys, strictRatchet = false, baseRef = '' }) {
  const baseline = loadKnipBaseline(root, baselineRelPath)
  if (!baseline.exists) {
    console.error(`${label}: missing baseline at ${baselineRelPath}`)
    return false
  }
  let baseEntries = null
  if (baseRef) {
    try {
      baseEntries = loadKnipBaselineAtRef(root, baseRef, baselineRelPath)
    } catch (error) {
      console.error(`${label}: ${error.message}`)
      return false
    }
  }
  const { ok, added, stale, baselineExpanded } = evaluateKnipGate({
    actualKeys,
    baselineEntries: baseline.entries,
    baseEntries,
    strictRatchet,
  })
  if (added.length > 0) {
    console.error(`${label}: found ${added.length} new finding(s):`)
    for (const key of added.slice(0, 50)) console.error(`  + ${key}`)
    if (added.length > 50) console.error(`  ... and ${added.length - 50} more`)
    console.error(`Wire or remove the orphan/dead code rather than expanding ${baselineRelPath}.`)
  }
  if (baselineExpanded.length > 0) {
    console.error(`${label}: ${baselineRelPath} expanded by ${baselineExpanded.length} entry(ies) relative to ${baseRef} (shrink-only):`)
    for (const key of baselineExpanded.slice(0, 50)) console.error(`  + ${key}`)
    if (baselineExpanded.length > 50) console.error(`  ... and ${baselineExpanded.length - 50} more`)
  }
  if (strictRatchet && stale.length > 0) {
    console.error(`${label}: ${stale.length} stale baseline entry(ies) in ${baselineRelPath} (--strict-ratchet):`)
    for (const key of stale.slice(0, 50)) console.error(`  - ${key}`)
    if (stale.length > 50) console.error(`  ... and ${stale.length - 50} more`)
  }
  if (!ok) return false
  const staleNote = stale.length > 0 ? ` (${stale.length} ratchetable via --write-baseline)` : ''
  console.log(`${label}: pass (${actualKeys.length} tracked baseline entries, 0 new findings)${staleNote}`)
  return true
}

function checkStrictZeroGate(root, { label, retiredBaselineRelPath, actualKeys }) {
  if (existsSync(resolve(root, retiredBaselineRelPath))) {
    console.error(`${label}: retired baseline ${retiredBaselineRelPath} must remain deleted (strict zero)`)
    return false
  }
  if (actualKeys.length > 0) {
    console.error(`${label}: found ${actualKeys.length} finding(s) (strict zero):`)
    for (const key of actualKeys.slice(0, 50)) console.error(`  + ${key}`)
    if (actualKeys.length > 50) console.error(`  ... and ${actualKeys.length - 50} more`)
    console.error('Wire, configure dynamic runtime dependencies in knip.json, or delete the dead code.')
    return false
  }
  console.log(`${label}: pass (strict zero, 0 findings)`)
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.cwd()
  const { writeMode, strictRatchet, baseRef } = parseCheckKnipArgs(process.argv.slice(2))
  const standardKeys = extractKnipKeys(runKnipReport(root, { production: false }))
  const productionKeys = extractKnipKeys(runKnipReport(root, { production: true }))

  if (writeMode) {
    if (!checkStrictZeroGate(root, {
      label: 'knip',
      retiredBaselineRelPath: KNIP_BASELINE_PATH,
      actualKeys: standardKeys,
    })) {
      process.exitCode = 1
    } else {
      writeBaselineFile(
        root,
        KNIP_PRODUCTION_BASELINE_PATH,
        'Shrink-only Knip --production ratchet baseline (files, dependencies, exports, types). Blocks new test-only orphan modules and unwired exports.',
        productionKeys,
      )
    }
  } else {
    const okStandard = checkStrictZeroGate(root, {
      label: 'knip',
      retiredBaselineRelPath: KNIP_BASELINE_PATH,
      actualKeys: standardKeys,
    })
    const okProduction = checkGate(root, {
      label: 'knip --production',
      baselineRelPath: KNIP_PRODUCTION_BASELINE_PATH,
      actualKeys: productionKeys,
      strictRatchet,
      baseRef,
    })
    if (!okStandard || !okProduction) {
      process.exitCode = 1
    }
  }
}
