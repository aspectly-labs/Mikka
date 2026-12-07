// Shrink-only Knip dead-code / unused-export / unused-dependency gate for Mikka.
// Runs BOTH:
//   1. Standard `knip` (`files,dependencies,devDependencies,exports,types`) against `scripts/knip-baseline.json`
//   2. Production `knip --production` (`files,dependencies,exports,types`) against `scripts/knip-production-baseline.json`
//      to block test-only orphan modules/exports that have zero production callers.
import { spawnSync } from 'node:child_process'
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

export function loadKnipBaseline(root = process.cwd(), baselineRelPath = KNIP_BASELINE_PATH) {
  const fullPath = resolve(root, baselineRelPath)
  if (!existsSync(fullPath)) return { exists: false, entries: [] }
  const parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
    throw new Error(`${baselineRelPath}: must be a JSON object with an "entries" array`)
  }
  return { exists: true, entries: parsed.entries }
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

function checkGate(root, { label, baselineRelPath, actualKeys }) {
  const baseline = loadKnipBaseline(root, baselineRelPath)
  if (!baseline.exists) {
    console.error(`${label}: missing baseline at ${baselineRelPath}`)
    return false
  }
  const { added, stale } = compareKnipFindings(actualKeys, baseline.entries)
  if (added.length > 0) {
    console.error(`${label}: found ${added.length} new finding(s):`)
    for (const key of added.slice(0, 50)) console.error(`  + ${key}`)
    if (added.length > 50) console.error(`  ... and ${added.length - 50} more`)
    console.error(`Wire or remove the orphan/dead code rather than expanding ${baselineRelPath}.`)
    return false
  }
  const staleNote = stale.length > 0 ? ` (${stale.length} baseline entries can be shrunk with --write-baseline)` : ''
  console.log(`${label}: pass (${actualKeys.length} tracked baseline entries, 0 new findings)${staleNote}`)
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.cwd()
  const writeMode = process.argv.includes('--write-baseline')
  const standardKeys = extractKnipKeys(runKnipReport(root, { production: false }))
  const productionKeys = extractKnipKeys(runKnipReport(root, { production: true }))

  if (writeMode) {
    writeBaselineFile(
      root,
      KNIP_BASELINE_PATH,
      'Shrink-only Knip ratchet baseline (files, dependencies, devDependencies, exports, types). Zero new dead code permitted.',
      standardKeys,
    )
    writeBaselineFile(
      root,
      KNIP_PRODUCTION_BASELINE_PATH,
      'Shrink-only Knip --production ratchet baseline (files, dependencies, exports, types). Blocks new test-only orphan modules and unwired exports.',
      productionKeys,
    )
  } else {
    const okStandard = checkGate(root, {
      label: 'knip',
      baselineRelPath: KNIP_BASELINE_PATH,
      actualKeys: standardKeys,
    })
    const okProduction = checkGate(root, {
      label: 'knip --production',
      baselineRelPath: KNIP_PRODUCTION_BASELINE_PATH,
      actualKeys: productionKeys,
    })
    if (!okStandard || !okProduction) {
      process.exitCode = 1
    }
  }
}
