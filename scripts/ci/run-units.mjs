import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import tasks from './tasks.json' with { type: 'json' }

// Older trusted selectors (origin/main before Wave 2 UI pruning and OpenUI
// removal) still emit these retired tasks.
const RETIRED_UI_TASKS = new Map([
  ['ci-core-8', 'core'],
  ['ci-core-49', 'core'],
  ['ci-core-52', 'core'],
  ['ci-core-57', 'core'],
  ['ci-core-view-state', 'core'],
])

// Core tasks that invoke system ffmpeg/ffprobe (factory-visual-evidence.test.mjs).
export const FFMPEG_REQUIRED_UNITS = new Set(['ci-core-3'])

// Relative weights for balanced core sharding (LPT greedy bin-packing),
// derived from measured CI durations (including FFmpeg setup on ci-core-3).
export const CORE_TASK_WEIGHTS = {
  'ci-core-54': 60,
  'ci-core-20': 55,
  'ci-core-31': 50,
  'ci-core-3': 45,
  'ci-core-7': 35,
  'ci-core-triage': 30,
  'ci-core-38': 30,
  'ci-core-45': 25,
  'ci-core-35': 25,
  'ci-core-53': 25,
  'ci-core-41': 20,
  'ci-core-47': 20,
}

export function shardUnitNames(names, shard, weights) {
  if (shard === undefined || shard === '') return names
  const parts = typeof shard === 'string' && /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard)
  if (!parts || parts[0] !== shard) throw Error('invalidUnitShard')
  const [index, count] = parts.slice(1).map(Number)
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index > count) throw Error('invalidUnitShard')
  const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (!weights) return sorted.filter((_, position) => position % count === index - 1)
  const weightOf = name => {
    const value = typeof weights === 'function' ? weights(name) : weights[name]
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 10
  }
  const ordered = [...sorted].sort((a, b) => weightOf(b) - weightOf(a) || (a < b ? -1 : a > b ? 1 : 0))
  const buckets = Array.from({ length: count }, () => ({ load: 0, items: [] }))
  for (const name of ordered) {
    let target = buckets[0]
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i].load < target.load) target = buckets[i]
    }
    target.items.push(name)
    target.load += weightOf(name)
  }
  return buckets[index - 1].items.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export function resolveSelectedUnits(kind, env = process.env) {
  if (!['core', 'integration'].includes(kind)) throw Error('unitKindRequired')
  const input = JSON.parse(env.CI_UNITS || 'null')
  if (!Array.isArray(input) || !input.length) throw Error('unitSelectionRequired')
  // A PR or main push can still receive the older trusted selector's standalone
  // docs classifier target. Its tests now run inside the mandatory UI policy suite.
  const selected = [...new Set(input.map(key => key === 'ci-core-6' ? 'ci-core-7' : key))]
  if (selected.some(key => key !== '*' && !Object.hasOwn(tasks, key.replace(/^ci-/, '')) && !RETIRED_UI_TASKS.has(key))) {
    throw Error('invalidUnitSelection')
  }
  const all = Object.entries(tasks).filter(([, task]) => task.kind === kind).map(([key]) => `ci-${key}`)
  const names = selected.includes('*') ? all : selected.filter(key => all.includes(key))
  if (!names.length) {
    if (selected.some(key => RETIRED_UI_TASKS.get(key) === kind)) return { names: [], allCount: 0 }
    throw Error('invalidUnitSelection')
  }
  const weights = kind === 'core' ? CORE_TASK_WEIGHTS : undefined
  return { names: shardUnitNames(names, env.CI_UNIT_SHARD, weights), allCount: names.length }
}

export function needsFfmpeg(kind, env = process.env) {
  const { names } = resolveSelectedUnits(kind, env)
  return names.some(name => FFMPEG_REQUIRED_UNITS.has(name))
}

// Nx defaults FORCE_COLOR to true in children. Keep Actions' non-TTY semantics:
// native-process fixtures and machine-readable CLI output must remain plain.
export const unitEnvironment = env => ({ ...env, FORCE_COLOR: '0', NX_CACHE_PROJECT_GRAPH: 'false', NX_DAEMON: 'false', NX_ISOLATE_PLUGINS: 'false', NX_NO_CLOUD: 'true' })
export function main(kind, env = process.env, run = spawnSync) {
  const { names, allCount } = resolveSelectedUnits(kind, env)
  if (!names.length) {
    if (env.CI_UNIT_SHARD && allCount > 0) {
      console.log(`Shard ${env.CI_UNIT_SHARD}: no ${kind} tasks assigned (${allCount} selected)`)
    }
    return 0
  }
  const result = run('pnpm', ['exec', 'nx', 'run-many', '-t', names.map(n => n.slice(3)).join(','), '--projects', 'ci-tasks', '--parallel=2', '--outputStyle=stream', '--skip-nx-cache'], { stdio: 'inherit', env: unitEnvironment(env) })
  return result.status === 0 && !result.signal && !result.error ? 0 : 1
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes('--needs-ffmpeg')) {
    process.exitCode = needsFfmpeg(process.argv[2]) ? 0 : 1
  } else {
    process.exitCode = main(process.argv[2])
  }
}
