// Fast-feedback and protected-aggregator guard for PR CI.
// Verifies docs-only changes stay on the fast path (never triggering heavy DB,
// Desktop, Daemon, or candidate lanes) and locks required aggregator check names
// against accidental renaming.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { hasUnsafeModes, isDocsOnly } from '../ci-docs-only.mjs'

const UI_POLICY_PATH = new URL('../../.github/workflows/ui-policy.yml', import.meta.url)
const CANDIDATE_PATHS_PATH = new URL('./merge-candidate-paths.json', import.meta.url)

function readUiPolicyJobs() {
  const source = readFileSync(UI_POLICY_PATH, 'utf8')
  const jobsSection = source.split(/^jobs:\s*$/m)[1] ?? ''
  const matches = [...jobsSection.matchAll(/^  ([a-z0-9-]+):\s*$/gm)]
  const jobs = new Map()
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index
    const end = matches[i + 1]?.index ?? jobsSection.length
    const block = jobsSection.slice(start, end)
    const nameMatch = /^    name:\s*(.+?)\s*$/m.exec(block)
    const ifMatch = /^    if:\s*(.+?)\s*$/m.exec(block)
    jobs.set(matches[i][1], {
      block,
      name: nameMatch ? nameMatch[1].replace(/^['"]|['"]$/g, '') : null,
      ifExpr: ifMatch ? ifMatch[1] : null,
    })
  }
  return { source, jobs }
}

function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.*/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
  return new RegExp(`^${escaped}$`)
}

test('docs-only changes are classified as docs_only while code, workflows and unsafe modes fail closed', () => {
  const docsSamples = [
    ['README.md'],
    ['CONTRIBUTING.md'],
    ['AGENTS.md'],
    ['docs/architecture/five-tier-truth.md'],
    ['.github/workflows/README.md'],
    ['apps/desktop/README.md', 'packages/daemon/README.md'],
    ['.claude/skills/local-first/SKILL.md'],
  ]
  for (const files of docsSamples) {
    assert.equal(isDocsOnly(files), true, `expected docs_only=true for ${files.join(', ')}`)
  }

  const nonDocsSamples = [
    [],
    ['README.md', 'lib/threads/example.ts'],
    ['.github/workflows/desktop.yml'],
    ['package.json'],
    ['drizzle/0001_example.sql'],
    ['apps/desktop/AGENTS.md'],
    ['scripts/ci/select.mjs'],
  ]
  for (const files of nonDocsSamples) {
    assert.equal(isDocsOnly(files), false, `expected docs_only=false for ${files.join(', ')}`)
  }

  // Symlink or executable mode on a docs path must fail closed.
  assert.equal(isDocsOnly(['README.md'], true), false)
  assert.equal(hasUnsafeModes(':100644 120000 0000 0000 M\0README.md\0'), true)
  assert.equal(hasUnsafeModes(':100644 100755 0000 0000 M\0README.md\0'), true)
  assert.equal(hasUnsafeModes(':100644 100644 0000 0000 M\0README.md\0'), false)
})

test('docs-only paths never match heavy merge-candidate acceptance path filters', () => {
  const candidateMap = JSON.parse(readFileSync(CANDIDATE_PATHS_PATH, 'utf8'))
  const docsPaths = [
    'README.md',
    'CONTRIBUTING.md',
    'AGENTS.md',
    'docs/engineering/HANDBOOK.md',
    '.github/workflows/README.md',
    '.claude/skills/local-first/SKILL.md',
  ]
  for (const [lane, patterns] of Object.entries(candidateMap)) {
    const regexes = patterns.map(globToRegExp)
    for (const docPath of docsPaths) {
      const matched = regexes.some(rx => rx.test(docPath))
      assert.equal(matched, false, `docs path "${docPath}" must not trigger heavy candidate lane "${lane}"`)
    }
  }
})

test('ui-policy.yml gates heavy lanes behind changes outputs and never uses paths-ignore', () => {
  const { source, jobs } = readUiPolicyJobs()
  const header = source.split(/^jobs:\s*$/m)[0] ?? ''
  assert.ok(!/^\s*paths-ignore:/m.test(header), 'ui-policy.yml must not use paths-ignore (would hang required checks)')

  for (const heavyJob of [
    'ui-policy-full',
    'ui-policy-integrations',
    'source-checks',
    'daemon-checks',
    'analytics-checks',
    'desktop-checks',
    'browser-tests-full',
  ]) {
    const job = jobs.get(heavyJob)
    assert.ok(job, `missing job ${heavyJob}`)
    assert.match(
      job.ifExpr ?? '',
      /needs\.changes\.outputs\./,
      `heavy job ${heavyJob} must remain gated on trusted changes outputs`,
    )
  }
})

test('all required CI aggregator and protected check names in ui-policy.yml stay locked', () => {
  const { jobs } = readUiPolicyJobs()

  const exactRequired = [
    ['ci-ok', 'CI OK'],
    ['ui-policy', 'UI policy (strict)'],
    ['browser-tests', 'Production build and browser interactions'],
    ['source-checks', 'Source checks'],
    ['ui-policy-integrations', 'Integration unit checks'],
    ['daemon-checks', 'Daemon checks'],
    ['frontend-screenshots', 'Frontend changes include a screenshot'],
  ]
  for (const [jobId, expectedName] of exactRequired) {
    const job = jobs.get(jobId)
    assert.ok(job, `missing required job ${jobId}`)
    assert.equal(job.name, expectedName, `required check name for ${jobId} must remain "${expectedName}"`)
  }

  for (const [jobId, prefix] of [
    ['ui-policy-full', 'Core unit checks'],
    ['browser-tests-full', 'Database checks'],
  ]) {
    const job = jobs.get(jobId)
    assert.ok(job, `missing sharded job ${jobId}`)
    assert.ok(
      job.name?.startsWith(prefix),
      `sharded job ${jobId} name "${job.name}" must start with "${prefix}"`,
    )
  }
})
