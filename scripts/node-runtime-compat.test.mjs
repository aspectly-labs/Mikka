import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import yaml from 'js-yaml'

const root = new URL('../', import.meta.url)
const read = path => readFileSync(new URL(path, root), 'utf8')
const load = path => yaml.load(read(path))

test('product engines use Node 24 by default and Eve requires it', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--', '**/package.json', 'package.json'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
  for (const file of files) {
    const pkg = JSON.parse(read(file))
    if (pkg.engines?.node) assert.equal(pkg.engines.node, '>=22', file)
  }
  assert.equal(read('.node-version').trim(), '24')
  assert.equal(read('.nvmrc').trim(), '24')
  assert.equal(JSON.parse(read('node_modules/eve/package.json')).engines.node, '>=24')
  const workspace = load('pnpm-workspace.yaml')
  assert.equal(workspace.patchedDependencies['eve@1.9.0'], 'patches/eve@1.9.0.patch')
})

test('Node bundles target 22 rather than relying on the compiler host version', () => {
  for (const file of ['packages/daemon/scripts/build-cloud-worker.mjs', 'services/credential-broker/build.mjs',
    'scripts/build-cloudflare-world.mjs', 'apps/api/workflow-development-aliases.mjs', 'apps/api/scripts/finalize-build.mjs']) {
    assert.match(read(file), /target: 'node22'/, file)
    assert.doesNotMatch(read(file), /target: 'node24'/, file)
  }
})

test('runtime version gates accept 22/24 and still reject 20 before any application code', () => {
  // Exercise the shipped entries in subprocesses. Downstream configuration or
  // missing build files may fail, but must not be mistaken for a version refusal.
  for (const version of ['22.23.5', '24.22.1', '20.19.0']) {
    for (const [file, expected] of [['scripts/self-hosted-start.mjs', 'SELF_HOSTED_NODE22_REQUIRED'],
      ['cloudflare/api/start.mjs', 'CLOUDFLARE_API_NODE22_REQUIRED']]) {
      const code = `Object.defineProperty(process, 'version', {value: 'v${version}'}); Object.defineProperty(process.versions, 'node', {value: '${version}'}); process.argv[1] = ${JSON.stringify(new URL(file, root).pathname)}; await import(${JSON.stringify(new URL(file, root).href)});`
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 5_000 })
      assert.equal(result.status, 1, `${file} ${version}: ${result.stderr}`)
      if (version.startsWith('20.')) assert.match(result.stderr, new RegExp(expected))
      else assert.doesNotMatch(result.stderr, /NODE_?2[24]_REQUIRED/)
    }
  }
})

// CI runs Node 24 only (decision 2026-11-22-1430); the checks above still guard 22 in source.
test('CI installs, builds and starts the real runtime on Node 24 only, without a daemon-only duplicate', () => {
  const compat = load('.github/workflows/local-device-node22.yml')
  assert(Object.hasOwn(compat.on, 'merge_group'))
  assert(Object.hasOwn(compat.on, 'workflow_call'), 'batch candidates reuse the same runtime workload')
  assert(!Object.hasOwn(compat.on, 'pull_request'))
  const job = compat.jobs['node22-unit']
  assert.equal(job.strategy, undefined)
  const setup = job.steps.find(step => step.uses === './.github/actions/pnpm-install')
  assert.equal(setup.with['node-version'], 24)
  const commands = job.steps.map(step => step.run ?? '').join('\n')
  assert.match(commands, /pnpm build:app/)
  assert.match(commands, /bash scripts\/ci\/run-node-compatibility.sh/)
  const desktop = load('.github/workflows/desktop.yml')
  const steps = desktop.jobs.smoke.steps
  const node = steps.find(step => step.run?.includes('bash scripts/ci/run-node-compatibility.sh'))
  const build = steps.find(step => step.run === 'pnpm build:app')
  assert.equal(node.if, 'inputs.node_compatibility')
  assert.equal(node['continue-on-error'], undefined)
  assert.ok(steps.indexOf(build) < steps.indexOf(node))
  assert.equal(steps.filter(step => step.run === 'pnpm build:app').length, 1)
  const shared = readFileSync(new URL('scripts/ci/run-node-compatibility.sh', root), 'utf8')
  for (const command of ['node scripts/runtime-compatibility-smoke.mjs', 'pnpm test:eve', 'pnpm --filter @mikka/daemon test', 'apps/desktop/src/main/ssh-install.test.ts apps/desktop/src/main/local-install.test.ts']) assert(shared.includes(command), command)

  const ci = load('.github/workflows/ui-policy.yml')
  for (const key of ['ui-policy-full', 'ui-policy-integrations', 'browser-tests-full']) {
    const job = ci.jobs[key]
    assert.equal(job.strategy?.matrix?.node, undefined, key)
    assert.doesNotMatch(job.name, /Node 22/, key)
    assert.equal(job.steps.find(step => step.uses === './.github/actions/pnpm-install').with['node-version'], 24, key)
  }
  assert.equal(ci.jobs['browser-tests-full'].strategy.matrix.shard, '${{ fromJSON(needs.changes.outputs.db_matrix).shard }}')
  const action = load('.github/actions/pnpm-install/action.yml')
  assert.equal(action.inputs['node-version'].default, '24')
  assert.equal(action.runs.steps.find(step => step.uses?.startsWith('actions/setup-node@')).with['node-version'], '${{ inputs.node-version }}')
})
