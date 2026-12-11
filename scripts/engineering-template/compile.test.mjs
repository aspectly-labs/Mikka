import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const template = fileURLToPath(new URL('./template', import.meta.url))
const release = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.build.split(' && ')
const polluted = ['DATABASE_URL', 'MIKKA_DATABASE_URL', 'E2E_DATABASE_URL', 'MIKKA_DATABASE_URL_UNPOOLED', 'CUSTOM_DATABASE_URL_UNPOOLED',
  'OPS_POSTGRES_URL', 'WORKFLOW_POSTGRES_URL', 'EVE_ENV_WORKFLOW_POSTGRES_URL', 'POSTGRES_URL_NON_POOLING', 'POSTGRES_PRISMA_URL',
  'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGPASSFILE', 'PGSERVICE', 'PGSERVICEFILE', 'PGSYSCONFDIR', 'PGOPTIONS']
const compileStages = release.slice(0, -1)
const fixtureKeys = ['DATABASE_URL', 'MIKKA_DATABASE_URL', 'E2E_DATABASE_URL']

function run(t, mode, fail = '') {
  const dir = mkdtempSync(join(tmpdir(), 'mikka-compile-contract-'))
  t.after(() => rmSync(dir, { recursive: true, force: true })) // stubs and command trace only
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const trace = join(dir, 'trace')
  writeFileSync(trace, '')
  const pgTrace = join(dir, 'pg-trace')
  writeFileSync(pgTrace, '')
  const runner = join(bin, 'runner')
  // Record names only. No database, connection or service runs in this contract test.
  writeFileSync(runner, `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const tool = require('node:path').basename(process.argv[1])
const cmd = [tool, ...process.argv.slice(2)].join(' ')
const keys = JSON.parse(process.env.KEYS).filter(key => Object.hasOwn(process.env, key))
const expectedUrl = 'postgresql://fixture@127.0.0.1:55432/mikka_e2e'
const local = keys.filter(key => process.env[key] === expectedUrl)
const step = JSON.stringify({cmd, keys, local, migrate:process.env.MIGRATE, label:process.env.POSTGRES_UI_LABEL}) + '\\n'
if (['node','pnpm'].includes(tool) && cmd !== 'node --version' && cmd !== 'pnpm --version' && !cmd.startsWith('node -p ')) appendFileSync(process.env.TRACE, step)
if (['initdb','createdb','psql'].includes(tool)) appendFileSync(process.env.PG_TRACE, step)
if (cmd === 'id -u') console.log('1234')
if (cmd === 'id -un') console.log('fixture')
if (cmd === process.env.FAIL_AT) process.exit(41)
`, { mode: 0o755 })
  for (const cmd of ['node', 'pnpm', 'initdb', 'pg_ctl', 'createdb', 'psql', 'postgres', 'ffmpeg', 'ffprobe', 'chromium', 'git', 'cc', 'df', 'du', 'cat', 'id']) {
    symlinkSync(runner, join(bin, cmd))
  }
  const result = spawnSync('bash', [template, mode], { cwd: root, encoding: 'utf8',
    env: { PATH: [bin, '/usr/bin', '/bin'].join(delimiter), HOME: dir, TMPDIR: dir, TRACE: trace, PG_TRACE: pgTrace, POSTGRES_UI_LABEL: 'preserved', KEYS: JSON.stringify(polluted),
      FAIL_AT: fail, MIGRATE: '1', ...Object.fromEntries(polluted.map(key => [key, 'fixture-only'])) } })
  const steps = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s))
  const pg = readFileSync(pgTrace, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s))
  return { result, steps, pg }
}

test('ordinary compile matches release artifacts and typechecks without inheriting a database or running migration', t => {
  assert.equal(release.at(-1), 'node scripts/migrate.mjs', 'protected release retains its separate migration')
  const { result, steps } = run(t, 'compile')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(steps, compileStages.map(cmd => ({ cmd, keys: [], local: [], migrate: '0', label: 'preserved' })))
})

test('ordinary compile propagates failure without running later stages or migrating', t => {
  const { result, steps } = run(t, 'compile', 'pnpm build:installation')
  assert.equal(result.status, 41, result.stderr)
  assert.deepEqual(steps.map(s => s.cmd), compileStages.slice(0, compileStages.indexOf('pnpm build:installation') + 1))
})

test('acceptance verify initializes its own database explicitly, then compiles without inheriting it', t => {
  const { result, steps, pg } = run(t, 'verify')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(steps.map(s => s.cmd), ['pnpm test:e2e:setup', 'pnpm test:pat-api-db', ...compileStages, 'pnpm check'])
  assert.equal(pg.length, 3)
  for (const step of pg) {
    assert.deepEqual(step.keys, [], 'no inherited connection settings during local database initialization')
    assert.equal(step.migrate, '0')
  }
  for (const step of steps) {
    assert.equal(step.label, 'preserved', 'unrelated build configuration must survive')
    if (compileStages.includes(step.cmd)) {
      assert.deepEqual(step.keys, [], step.cmd)
      assert.equal(step.migrate, '0', step.cmd)
    } else {
      assert.deepEqual(step.keys, fixtureKeys, step.cmd)
      assert.deepEqual(step.local, fixtureKeys, 'only the new local *_e2e target may reach explicit setup and tests')
      assert.equal(step.migrate, '0', 'only test:e2e:setup explicitly opts into migration internally')
    }
  }
})
