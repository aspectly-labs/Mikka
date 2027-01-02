import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import yaml from 'js-yaml'
import { inspectAcceptance } from './ci/pr-acceptance-check.mjs'

const WORKFLOW_URL = new URL('../.github/workflows/daily-baseline-ratchet.yml', import.meta.url)

test('daily-baseline-ratchet workflow is valid YAML with daily cron, workflow_dispatch, minimal permissions, and timeout', () => {
  const raw = readFileSync(WORKFLOW_URL, 'utf8')
  const workflow = yaml.load(raw)

  assert.equal(typeof workflow?.name, 'string')
  assert.ok(Array.isArray(workflow.on?.schedule) && workflow.on.schedule.length === 1)
  assert.match(workflow.on.schedule[0].cron, /^\d+\s+\d+\s+\*\s+\*\s+\*$/)
  assert.ok(Object.hasOwn(workflow.on, 'workflow_dispatch'))
  assert.equal(workflow.on.pull_request, undefined, 'daily ratchet workflow must not trigger on pull_request')
  assert.equal(workflow.on.push, undefined, 'daily ratchet workflow must not trigger on push')

  // Minimal permissions: contents: write + pull-requests: write only (no id-token, actions, issues, packages).
  assert.deepEqual(workflow.permissions, {
    contents: 'write',
    'pull-requests': 'write',
  })

  const jobs = Object.values(workflow.jobs ?? {})
  assert.equal(jobs.length, 1)
  const [job] = jobs
  assert.equal(job['timeout-minutes'], 15)
  assert.equal(job['runs-on'], 'ubuntu-22.04')

  const checkout = job.steps.find(step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'))
  assert.ok(checkout, 'workflow must check out repository with SHA-pinned actions/checkout')
  assert.match(checkout.uses, /^actions\/checkout@[a-f0-9]{40}$/)
  assert.equal(checkout.with?.ref, 'main')
  assert.equal(checkout.with?.['fetch-depth'], 0)
  assert.equal(checkout.with?.['persist-credentials'], false)

  const install = job.steps.find(step => step.uses === './.github/actions/pnpm-install')
  assert.ok(install, 'workflow must use the shared pnpm-install composite action')
  assert.equal(install.with?.['node-version'], 24)
  assert.equal(install.with?.['ffmpeg-github-token'], undefined, 'write-scoped workflow must not opt in to ffmpeg-github-token')
})

test('daily-baseline-ratchet workflow verifies strict shrink-only safety before opening a queued PR and never pushes directly to main', () => {
  const raw = readFileSync(WORKFLOW_URL, 'utf8')
  const workflow = yaml.load(raw)
  const [job] = Object.values(workflow.jobs)
  const steps = job.steps

  const writeIndex = steps.findIndex(step => /anti-bloat-policy\.mjs --write-baseline/.test(step.run ?? ''))
  const verifyIndex = steps.findIndex(step => /anti-bloat-policy\.mjs --strict-ratchet --base origin\/main/.test(step.run ?? ''))
  const diffIndex = steps.findIndex(step => /git diff --quiet/.test(step.run ?? ''))
  const prIndex = steps.findIndex(step => /gh pr create/.test(step.run ?? ''))

  assert.ok(writeIndex >= 0, 'missing baseline writer step')
  assert.ok(verifyIndex > writeIndex, 'strict shrink-only verification must run AFTER baseline writers')
  assert.ok(diffIndex > verifyIndex, 'clean-diff check must run AFTER strict shrink-only verification')
  assert.ok(prIndex > diffIndex, 'push/PR creation must run AFTER clean-diff check')

  const writeRun = steps[writeIndex].run
  for (const script of [
    'scripts/anti-bloat-policy.mjs --write-baseline',
    'scripts/check-knip.mjs --write-baseline',
    'scripts/route-guard-policy.mjs --write-baseline',
    'scripts/architecture-boundaries.mjs --write-baseline',
  ]) {
    assert.ok(writeRun.includes(script), `writer step must run ${script}`)
  }

  const verifyRun = steps[verifyIndex].run
  for (const check of [
    'scripts/anti-bloat-policy.mjs --strict-ratchet --base origin/main',
    'scripts/check-knip.mjs --strict-ratchet --base origin/main',
    'scripts/route-guard-policy.mjs --strict-ratchet --base origin/main',
    'scripts/architecture-boundaries.mjs --strict-ratchet --base origin/main',
    'node scripts/check-copy.mjs',
    'scripts/external-client-mock-policy.mjs --strict-ratchet',
  ]) {
    assert.ok(verifyRun.includes(check), `verify step must run ${check}`)
  }
  assert.doesNotMatch(raw, /scripts\/(?:knip-baseline|check-copy-baseline)\.json/, 'retired strict-zero baselines must not appear in daily-baseline-ratchet.yml')

  const prStep = steps[prIndex]
  assert.match(prStep.if ?? '', /steps\.changes\.outputs\.changed == 'true'/)
  const prRun = prStep.run
  assert.match(prRun, /BRANCH='chore\/daily-baseline-ratchet'/)
  assert.doesNotMatch(prRun, /\bgit\s+push\b[^\n]*\b(?:main|HEAD:refs\/heads\/main)\b/, 'workflow must NEVER push directly to main')
  assert.doesNotMatch(prRun, /\bgh\s+pr\s+merge\b/, 'workflow must NEVER bypass Mergify queue with gh pr merge')
  assert.match(prRun, /push --force-with-lease="refs\/heads\/\$\{BRANCH\}" origin "HEAD:refs\/heads\/\$\{BRANCH\}"/)
  assert.match(prRun, /--title 'chore\(ci\): daily baseline ratchet'/)
  assert.match(prRun, /--label 'queue'/)
  assert.match(prRun, /--add-label 'queue'/)

  // Extract the PR body template and validate it against Mikka's real PR acceptance and screenshot rules.
  const bodyMatch = prRun.match(/BODY=\$\(cat <<EOF\n([\s\S]*?)\nEOF\n\)/)
  assert.ok(bodyMatch, 'PR step must define a heredoc BODY')
  const renderedBody = bodyMatch[1].replace('${DIFF_STAT}', ' scripts/anti-bloat-baseline.json | 4 ----')
  const acceptance = inspectAcceptance({
    body: renderedBody,
    files: ['scripts/anti-bloat-baseline.json'],
    draft: false,
  })
  assert.equal(acceptance.status, 'pass', `rendered PR body must pass PR acceptance check: ${JSON.stringify(acceptance)}`)
  assert.match(renderedBody, /screenshots?:\s*not needed:\s*\S.{7,}/i)
})
