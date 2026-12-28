import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { CORE_TASK_WEIGHTS, FFMPEG_REQUIRED_UNITS, main, needsFfmpeg, shardUnitNames } from './run-units.mjs'
const SHARD_ENV_KEYS = ['CI_UNIT_SHARD', 'CI_CORE_SHARD_INDEX', 'CI_CORE_SHARD_TOTAL']
const isolatedEnv = (base = process.env, overrides = {}) => {
  const next = { ...base, ...overrides }
  for (const key of SHARD_ENV_KEYS) {
    if (!Object.hasOwn(overrides, key)) delete next[key]
  }
  return next
}
const env = isolatedEnv(process.env, { CI_UNITS: '["ci-core-6"]', FORCE_COLOR: 'true' })
test('task children retain plain numeric process output despite inherited Nx color settings', () => {
  const status = main('core',env,(_command,_args,options) => {
    const child = spawnSync(process.execPath,['-e','console.log(4321)'],{env:options.env,encoding:'utf8'})
    assert.equal(child.stdout,'4321\n')
    assert.equal(Number(child.stdout.trim()),4321)
    return child
  })
  assert.equal(status,0)
})
test('a failed, signalled or unspawnable scheduler never passes the unit lane', () => {
  for (const result of [{status:1},{status:null,signal:'SIGTERM'},{status:0,signal:'SIGTERM'},{status:0,error:new Error('spawn failure')}]) assert.equal(main('core',env,()=>result),1)
  assert.throws(()=>main('core',{CI_UNITS:'[]'}),/unitSelectionRequired/)
  assert.throws(()=>main('core',{CI_UNITS:'["ci-unregistered"]'}),/invalidUnitSelection/)
})

test('current and older trusted selectors schedule the docs classifier and loopback owners once', () => {
  for (const [old, owner] of [['core-6', 'core-7'], ['core-19', 'core-54']]) {
    for (const selection of [[`ci-${old}`], [`ci-${old}`, `ci-${owner}`], [`ci-${owner}`], ['*']]) {
      const result = main('core', { CI_UNITS: JSON.stringify(selection) }, (_command, args) => {
        const targets = args[args.indexOf('-t') + 1].split(',')
        assert.equal(targets.filter(target => target === owner).length, 1)
        assert.ok(!targets.includes(old))
        return { status: 0 }
      })
      assert.equal(result, 0)
    }
  }
})

test('core and integration lanes ignore retired public Web UI and OpenUI tasks from older trusted selectors', () => {
  const retired = ['ci-core-8', 'ci-core-12', 'ci-core-49', 'ci-core-52', 'ci-core-57', 'ci-core-view-state']
  const combined = ['ci-core-7', ...retired, 'ci-integration-2']
  for (const [kind, expected] of [['core', ['core-7']], ['integration', ['integration-2']]]) {
    const result = main(kind, { CI_UNITS: JSON.stringify(combined) }, (_command, args) => {
      const targets = args[args.indexOf('-t') + 1].split(',')
      assert.deepEqual(targets, expected)
      return { status: 0 }
    })
    assert.equal(result, 0)
  }
  for (const selection of [retired, ['ci-core-8', 'ci-integration-2']]) {
    let spawned = false
    const result = main('core', { CI_UNITS: JSON.stringify(selection) }, () => {
      spawned = true
      return { status: 0 }
    })
    assert.equal(result, 0)
    assert.equal(spawned, false)
  }
  assert.throws(() => main('core', { CI_UNITS: JSON.stringify(['ci-core-7', 'ci-unknown']) }), /invalidUnitSelection/)
  assert.throws(() => main('core', { CI_UNITS: '["ci-integration-2"]' }), /invalidUnitSelection/)
  assert.throws(() => main('integration', { CI_UNITS: '["ci-core-8"]' }), /invalidUnitSelection/)
})

test('core unit sharding is disjoint, exhaustive, weight-balanced, and gates FFmpeg only on the shard that needs it', () => {
  const allCore = Object.keys(CORE_TASK_WEIGHTS).concat(['ci-core-2', 'ci-core-4', 'ci-core-5'])
  const shards = ['1/3', '2/3', '3/3'].map(shard => shardUnitNames(allCore, shard, CORE_TASK_WEIGHTS))
  const combined = shards.flat()
  assert.equal(new Set(combined).size, allCore.length, 'core shards must not overlap')
  assert.deepEqual([...combined].sort(), [...allCore].sort(), 'core shards must cover every selected task')
  // Top 3 heaviest tasks must land on 3 distinct shards.
  const heavy = ['ci-core-54', 'ci-core-20', 'ci-core-31']
  assert.equal(new Set(heavy.map(task => shards.findIndex(shard => shard.includes(task)))).size, 3)

  // Only the single shard containing ci-core-3 requires FFmpeg.
  const ffmpegShards = ['1/3', '2/3', '3/3'].filter(shard => needsFfmpeg('core', { CI_UNITS: '["*"]', CI_UNIT_SHARD: shard }))
  assert.equal(ffmpegShards.length, 1)
  assert.equal(FFMPEG_REQUIRED_UNITS.has('ci-core-3'), true)
  // A PR that does not select ci-core-3 needs FFmpeg on zero shards.
  for (const shard of ['1/3', '2/3', '3/3']) {
    assert.equal(needsFfmpeg('core', { CI_UNITS: '["ci-core-7"]', CI_UNIT_SHARD: shard }), false)
  }

  // Narrow PRs with fewer selected core tasks than shards succeed cleanly on empty shards without spawning Nx.
  let spawned = 0
  for (const shard of ['1/3', '2/3', '3/3']) {
    const status = main('core', { CI_UNITS: '["ci-core-7"]', CI_UNIT_SHARD: shard }, () => { spawned++; return { status: 0 } })
    assert.equal(status, 0)
  }
  assert.equal(spawned, 1)

  for (const bad of ['0/3', '4/3', '1/0', 'abc', '1/3/2']) {
    assert.throws(() => shardUnitNames(allCore, bad, CORE_TASK_WEIGHTS), /invalidUnitShard/)
  }
})

test('CI_UNIT_JUNIT_FILE emits valid JUnit XML for passing, failing, and empty shards', async t => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'mikka-unit-junit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const passPath = join(dir, 'pass.xml')
  assert.equal(main('core', { CI_UNITS: '["ci-core-7"]', CI_UNIT_SHARD: '1/3', CI_UNIT_JUNIT_FILE: passPath }, () => ({ status: 0 })), 0)
  assert.match(readFileSync(passPath, 'utf8'), /<testsuites name="Core unit checks \(1\/3\)" tests="1" failures="0"/)

  const failPath = join(dir, 'fail.xml')
  assert.equal(main('core', { CI_UNITS: '["ci-core-7"]', CI_UNIT_SHARD: '1/3', CI_UNIT_JUNIT_FILE: failPath }, () => ({ status: 2 })), 1)
  assert.match(readFileSync(failPath, 'utf8'), /<failure message="Exited with code 2"/)

  const emptyPath = join(dir, 'empty.xml')
  assert.equal(main('core', { CI_UNITS: '["ci-core-7"]', CI_UNIT_SHARD: '2/3', CI_UNIT_JUNIT_FILE: emptyPath }, () => ({ status: 0 })), 0)
  assert.match(readFileSync(emptyPath, 'utf8'), /<testsuites name="Core unit checks \(2\/3\)" tests="0" failures="0"/)
})

test('isolatedEnv strips inherited CI shard variables so unit tests stay deterministic on non-1/N shards', () => {
  const shardedParent = { ...process.env, CI_UNIT_SHARD: '3/3', CI_CORE_SHARD_INDEX: '3', CI_CORE_SHARD_TOTAL: '3' }
  const clean = isolatedEnv(shardedParent, { CI_UNITS: '["ci-core-6"]', FORCE_COLOR: 'true' })
  assert.equal(clean.CI_UNIT_SHARD, undefined)
  assert.equal(clean.CI_CORE_SHARD_INDEX, undefined)
  assert.equal(clean.CI_CORE_SHARD_TOTAL, undefined)
  assert.equal(main('core', clean, () => ({ status: 1 })), 1)
})
