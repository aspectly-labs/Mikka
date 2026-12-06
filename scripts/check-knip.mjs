// Shrink-only Knip dead-code / unused-export / unused-dependency gate for Mikka.
// Runs `knip --no-progress --include files,dependencies,devDependencies,exports,types --reporter json`
// and fails closed on any new dead file, unused dependency, or unused export/type
// not recorded in scripts/knip-baseline.json.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const KNIP_BASELINE_PATH = 'scripts/knip-baseline.json'
export const KNIP_INCLUDE = 'files,dependencies,devDependencies,exports,types'

export function extractKnipKeys(report) {
  const keys = new Set()
  for (const file of report?.files ?? []) {
    keys.add(`file::${file}`)
  }
  for (const issue of report?.issues ?? []) {
    const file = issue.file ?? '<unknown>'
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

export function runKnipReport(root = process.cwd()) {
  const bin = resolve(root, 'node_modules/.bin/knip')
  const res = spawnSync(
    bin,
    ['--no-progress', '--include', KNIP_INCLUDE, '--reporter', 'json'],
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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.cwd()
  const writeMode = process.argv.includes('--write-baseline')
  const report = runKnipReport(root)
  const actualKeys = extractKnipKeys(report)

  if (writeMode) {
    const outPath = resolve(root, KNIP_BASELINE_PATH)
    writeFileSync(
      outPath,
      `${JSON.stringify({
        version: 1,
        description: 'Shrink-only Knip ratchet baseline (files, dependencies, devDependencies, exports, types). Zero new dead code permitted.',
        count: actualKeys.length,
        entries: actualKeys,
      }, null, 2)}\n`,
    )
    console.log(`knip: wrote ${actualKeys.length} baseline entries to ${KNIP_BASELINE_PATH}`)
  } else {
    const baseline = loadKnipBaseline(root)
    if (!baseline.exists) {
      console.error(`knip: missing baseline at ${KNIP_BASELINE_PATH}`)
      process.exitCode = 1
    } else {
      const { added, stale } = compareKnipFindings(actualKeys, baseline.entries)
      if (added.length > 0) {
        console.error(`knip: found ${added.length} new dead-code / unused-export / unused-dependency finding(s):`)
        for (const key of added.slice(0, 50)) console.error(`  + ${key}`)
        if (added.length > 50) console.error(`  ... and ${added.length - 50} more`)
        console.error('Remove the dead code/export/dependency rather than expanding scripts/knip-baseline.json.')
        process.exitCode = 1
      } else {
        const staleNote = stale.length > 0 ? ` (${stale.length} baseline entries can be shrunk with --write-baseline)` : ''
        console.log(`knip: pass (${actualKeys.length} tracked baseline entries, 0 new findings)${staleNote}`)
      }
    }
  }
}
