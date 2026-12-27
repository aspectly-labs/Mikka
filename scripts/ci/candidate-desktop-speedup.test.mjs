import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import yaml from 'js-yaml'

const readWorkflow = name => readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8')
const parseWorkflow = name => yaml.load(readWorkflow(name))

test('desktop.yml caches pnpm store, Playwright headless shell and Electron without PR cache writes or orphaned backend archive', () => {
  const source = readWorkflow('desktop.yml')
  const workflow = parseWorkflow('desktop.yml')

  assert.ok(!source.includes('desktop-api-build'), 'orphaned desktop-api-build archive must stay removed')

  assert.equal(workflow.jobs.checks['runs-on'], 'ubuntu-24.04', 'desktop checks must use a pinned apt-stable Linux image')
  assert.equal(workflow.jobs.smoke['runs-on'], 'ubuntu-24.04', 'desktop smoke must use a pinned apt-stable Linux image')

  const checksSteps = workflow.jobs.checks.steps
  assert.ok(checksSteps.some(s => s.uses?.startsWith('actions/cache/restore@') && s.with?.key?.startsWith('pnpm-store-v1-')))

  const smokeSteps = workflow.jobs.smoke.steps
  assert.ok(
    [...checksSteps, ...smokeSteps].every(s => s.with?.cache !== 'pnpm'),
    'desktop.yml must not upload per-PR setup-node pnpm caches',
  )
  for (const prefix of ['pnpm-store-v1-', 'playwright-shell-v1-', 'electron-v1-']) {
    assert.ok(
      smokeSteps.some(s => s.uses?.startsWith('actions/cache/restore@') && s.with?.key?.startsWith(prefix)),
      `desktop.yml smoke must restore ${prefix}`,
    )
  }

  // Every cache save in desktop.yml must be gated to main or merge_group (no per-PR cache writes).
  for (const step of [...checksSteps, ...smokeSteps]) {
    if (step.uses?.startsWith('actions/cache/save@')) {
      assert.match(step.if ?? '', /refs\/heads\/main/, `cache save "${step.name}" must be gated to main/merge_group`)
    }
  }

  const sysDeps = smokeSteps.find(s => s.name === 'Install Chromium and desktop X11 system dependencies')
  assert.ok(sysDeps)
  assert.ok(sysDeps['timeout-minutes'] <= 8, 'system dependency apt step must have a bounded timeout')
  assert.ok(!source.includes('native-debs'), 'do not replay system packages from the cache on the desktop smoke runner')
  assert.match(sysDeps.run, /playwright install-deps chromium/)
  assert.match(sysDeps.run, /apt-get .* install -y --no-install-recommends/)
  assert.match(sysDeps.run, /Acquire::Retries=3/)
  assert.match(sysDeps.run, /Acquire::http::Timeout=10/)
  assert.match(sysDeps.run, /Acquire::https::Timeout=10/)

  const shellStep = smokeSteps.find(s => s.name === 'Install Playwright Chromium headless shell')
  assert.ok(shellStep)
  assert.match(shellStep.run, /playwright install --only-shell chromium/)
  assert.ok(!shellStep.run.includes('--with-deps'), 'headless shell step must not re-run apt')
})

test('desktop E2E setup owns the one tracked migration application before real Electron acceptance', () => {
  const workflow = parseWorkflow('desktop.yml')
  const steps = workflow.jobs.smoke.steps
  assert.equal(steps.some(step => step.run?.trim() === 'pnpm migrate'), false)
  const setupSteps = steps.filter(step => step.run === 'pnpm test:e2e:setup')
  assert.equal(setupSteps.length, 1)
  const setup = steps.indexOf(setupSteps[0])
  const build = steps.findIndex(step => step.run === 'pnpm build:app')
  assert.ok(setup >= 0 && setup < build)
  const source = readFileSync(new URL('../setup-e2e-db.mjs', import.meta.url), 'utf8')
  assert.match(source, /execFileSync\(process.execPath, \['scripts\/migrate.mjs'\]/)
  assert.match(source, /assert.deepEqual\(applied, expected,/)
})

test('candidate-checks apt-get jobs cache native debs with bounded timeouts and retry/timeout options', () => {
  for (const [file, jobName, stepName] of [
    ['cloud-computer.yml', 'local-driver-linux', 'Install isolated X11 system dependencies'],
    ['coding-workspace-review.yml', 'ingress-kernel', 'Install namespace and netfilter tools'],
    ['unattended-sandbox.yml', 'runtime', 'Install isolated browser acceptance dependencies'],
  ]) {
    const workflow = parseWorkflow(file)
    assert.equal(workflow.env?.SEGMENT_DOWNLOAD_TIMEOUT_MINS, '2', `${file} must cap cache segment download timeout`)
    const steps = workflow.jobs[jobName].steps
    assert.ok(steps.some(s => s.uses?.startsWith('actions/cache/restore@') && s.with?.path === '~/native-debs'), `${file} must restore ~/native-debs`)
    for (const step of steps) {
      if (step.uses?.startsWith('actions/cache/save@')) {
        assert.match(step.if ?? '', /refs\/heads\/main/, `${file} cache save "${step.name}" must be gated to main/merge_group`)
      }
    }
    const aptStep = steps.find(s => s.name === stepName)
    assert.ok(aptStep, `${file} missing step ${stepName}`)
    assert.ok(aptStep['timeout-minutes'] <= 8, `${file} apt step must have a bounded timeout`)
    assert.match(aptStep.run, /dpkg -i/, `${file} apt step must fast-path cached .debs`)
    if (file !== 'unattended-sandbox.yml') {
      assert.match(aptStep.run, /Acquire::Retries=3/, `${file} must set apt retries`)
      assert.match(aptStep.run, /Acquire::http::Timeout=10/, `${file} must set apt HTTP timeout`)
      assert.match(aptStep.run, /Acquire::https::Timeout=10/, `${file} must set apt HTTPS timeout`)
      assert.match(aptStep.run, /--no-install-recommends/, `${file} must pass --no-install-recommends`)
    }
  }
})

test('candidate-checks pnpm sub-workflows reuse ./.github/actions/pnpm-install instead of per-PR setup-node caches', () => {
  for (const file of [
    'cloud-computer.yml',
    'credential-vault.yml',
    'e2b-byos.yml',
    'site-search.yml',
    'ssh-device-backend.yml',
    'unattended-sandbox.yml',
  ]) {
    const source = readWorkflow(file)
    const workflow = parseWorkflow(file)
    assert.ok(source.includes('uses: ./.github/actions/pnpm-install'), `${file} must reuse ./.github/actions/pnpm-install`)
    const allSteps = Object.values(workflow.jobs ?? {}).flatMap(job => job.steps ?? [])
    assert.ok(
      allSteps.every(s => s.with?.cache !== 'pnpm'),
      `${file} must not upload per-PR setup-node pnpm caches`,
    )
  }
  const candidate = parseWorkflow('ci-merge-candidate.yml')
  assert.equal(candidate.env?.SEGMENT_DOWNLOAD_TIMEOUT_MINS, '2')
})
