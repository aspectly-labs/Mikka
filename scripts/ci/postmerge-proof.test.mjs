import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { matchingRun, matchingCommit, qualifies, requiredJobs } from './postmerge-proof.mjs'

const repo = 'aspectly-labs/Mikka'
const run = { id: 43, run_attempt: 2, workflow_id: 39, path: '.github/workflows/ui-policy.yml',
  repository: { full_name: repo }, head_repository: { full_name: repo },
  event: 'pull_request', actor: { login: 'mergify[bot]' }, head_branch: 'mergify/merge-queue/q',
  head_sha: 'e'.repeat(40), status: 'completed', conclusion: 'success' }
const target = { repo, base: 'a'.repeat(40), tree: 'b'.repeat(40),
  plan: { full: 'true', core: 'true', integration: 'true', db: 'true', units: ['core', 'integration'], suites: ['test:primary-db', 'test:other-db'], shards: ['1/2', '2/2'] } }
const receipt = { version: 1, ...target, run: run.id, attempt: run.run_attempt, head: run.head_sha }
const steps = {
  'CI OK': 'Require every selected CI job; accept only selected skips',
  'Integration': 'Run selected integration tasks through Nx Core',
  'Core': 'Run selected core tasks through Nx Core',
  'Database': 'Required DB suites (temporary Postgres 17, no skips)',
}
const jobs = requiredJobs(target.plan).map(name => ({ name, status: 'completed', conclusion: 'success', head_sha: run.head_sha,
  steps: [{ name: steps[Object.keys(steps).find(key => name.startsWith(key))], status: 'completed', conclusion: 'success' }] }))

test('only successful authenticated same-repo Mergify CI runs qualify', () => {
  assert.equal(matchingRun(run, repo, 39), true)
  for (const changes of [
    { actor: { login: 'not-mergify' } }, { head_branch: 'different' },
    { head_repository: { full_name: 'someone/Mikka' } }, { event: 'push' },
    { status: 'in_progress' }, { conclusion: 'cancelled' }, { workflow_id: 1 },
    { path: '.github/workflows/copied.yml' }, { head_sha: 'bad' }, { run_attempt: null },
  ]) assert.equal(matchingRun({ ...run, ...changes }, repo, 39), false)
})

test('GitHub commit identity independently binds the tree and first parent', () => {
  const commit = { sha: run.head_sha, tree: { sha: target.tree }, parents: [{ sha: target.base }] }
  assert.equal(matchingCommit(commit, target, run), true)
  assert.equal(matchingCommit({ ...commit, tree: { sha: '0'.repeat(40) } }, target, run), false)
  assert.equal(matchingCommit({ ...commit, parents: [{ sha: '0'.repeat(40) }] }, target, run), false)
})

test('a different SHA may have the same tested tree and exact planned coverage; every selected job must succeed', () => {
  assert.equal(qualifies(receipt, target, run, jobs), true)
  for (const changes of [
    { tree: 'd'.repeat(40) }, { base: '0'.repeat(40) }, { run: 44 }, { attempt: 1 },
    { repo: 'someone/Mikka' }, { head: 'c'.repeat(40) }, { version: 2 },
    { plan: { ...target.plan, suites: ['test:primary-db'] } },
    { plan: { ...target.plan, shards: ['1/1'] } },
    { plan: { ...target.plan, units: ['core'] } },
    { plan: { ...target.plan, full: 'false' } },
  ]) assert.equal(qualifies({ ...receipt, ...changes }, target, run, jobs), false)
  for (const [i, job] of jobs.entries()) {
    assert.equal(qualifies(receipt, target, run, jobs.filter((_, j) => i !== j)), false)
    assert.equal(qualifies(receipt, target, run, [...jobs, job]), false)
    assert.equal(qualifies(receipt, target, run, jobs.map((j, index) => i === index ? { ...j, steps: [] } : j)), false)
    for (const result of ['failure', 'skipped', 'cancelled'])
      assert.equal(qualifies(receipt, target, run, jobs.map((j, index) => i === index ? { ...j, conclusion: result } : j)), false)
  }
})

test('only the main-push replay surface consumes proof; exact core, integration, DB conditions remain mandatory elsewhere', () => {
  const source = readFileSync(new URL('../../.github/workflows/ui-policy.yml', import.meta.url), 'utf8')
  const yaml = readFileSync(new URL('../../.github/workflows/ci-selection.yml', import.meta.url), 'utf8')
  assert.match(yaml, /git show "\$base:scripts\/ci\/postmerge-proof.mjs"/)
  assert.match(yaml, /steps.proof.outputs.recorded == 'true'/)
  assert.match(source, /name: Cloud credential access \(OIDC\)[\s\S]*?github.event_name == 'push'/)
  assert.equal(source.split('\n').filter(line => line.includes('outputs.reused_run') && !line.includes("github.event_name != 'push'") && !line.includes("github.event_name == 'push'")).length, 0)
})


test('CLI records the real checkout, accepts a verified Actions receipt, and fails back without all shard evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mikka-ci-dedup-test-'))
  const event = join(dir, 'event.json'), output = join(dir, 'output'), summary = join(dir, 'summary')
  const proofFile = join(dir, 'postmerge-ci-proof.json')
  const argv = fileURLToPath(new URL('./postmerge-proof.mjs', import.meta.url))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  let server
  try {
    git('init', '-b', 'main')
    git('config', 'user.email', 'fixture@example.com')
    git('config', 'user.name', 'CI proof fixture')
    writeFileSync(join(dir, 'test.txt'), 'original')
    git('add', 'test.txt')
    git('commit', '-m', 'base')
    const base = git('rev-parse', 'HEAD')
    writeFileSync(join(dir, 'test.txt'), 'candidate')
    git('commit', '-am', 'candidate')
    const head = git('rev-parse', 'HEAD')
    const tree = git('rev-parse', 'HEAD^{tree}')
    writeFileSync(event, JSON.stringify({ pull_request: {
      user: { login: 'mergify[bot]' }, base: { ref: 'main', sha: base },
      head: { sha: head, ref: 'mergify/merge-queue/q', repo: { full_name: repo } },
    } }))
    const env = {
      ...process.env, GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/42/merge',
      GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: '43', GITHUB_RUN_ATTEMPT: '2', RUNNER_TEMP: dir,
      GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
      CI_PREVIOUS_POLICY: base, CI_PREVIOUS_FULL: 'true', CI_PREVIOUS_CORE: 'true', CI_PREVIOUS_INTEGRATION: 'true', CI_PREVIOUS_DB: 'true',
      CI_PREVIOUS_UNITS: JSON.stringify(target.plan.units), CI_PREVIOUS_SUITES: JSON.stringify(target.plan.suites),
      CI_PREVIOUS_MATRIX: JSON.stringify({ shard: target.plan.shards }),
    }
    execFileSync(process.execPath, [argv, 'record'], { cwd: dir, env })
    assert.equal(JSON.parse(readFileSync(proofFile)).tree, tree)
    execFileSync('zip', ['-q', 'proof.zip', 'postmerge-ci-proof.json'], { cwd: dir })
    const archive = readFileSync(join(dir, 'proof.zip'))
    git('commit', '--amend', '-m', 'merged equivalent tree')
    const after = git('rev-parse', 'HEAD')
    assert.notEqual(head, after)
    assert.equal(git('rev-parse', 'HEAD^{tree}'), tree)
    writeFileSync(event, JSON.stringify({ before: base, after }))
    let failShard = false, wrongGitTree = false, wrongWorkflowId = false
    server = createServer((req, res) => {
      const path = new URL(req.url, 'http://localhost').pathname.split('/').slice(4).join('/')
      const body = path === 'actions/runs/45'
        ? { ...run, head_sha: after, workflow_id: wrongWorkflowId ? 'not-a-workflow-id' : run.workflow_id }
        : path === 'actions/workflows/ui-policy.yml/runs' ? { workflow_runs: [{ ...run, head_sha: head }] }
        : path === 'actions/runs/43/artifacts'
          ? { artifacts: [{ id: 7, name: 'postmerge-ci-proof-2', size_in_bytes: archive.length, workflow_run: { id: 43, head_sha: head } }] }
          : path === `git/commits/${head}`
            ? { sha: head, tree: { sha: wrongGitTree ? 'f'.repeat(40) : tree }, parents: [{ sha: base }] }
          : path === 'actions/runs/43/attempts/2/jobs'
            ? { jobs: jobs.map(j => ({ ...j, head_sha: head, conclusion: failShard && j.name === 'Database checks (2/2)' ? 'failure' : j.conclusion })) }
            : null
      if (path === 'actions/artifacts/7/zip') return res.end(archive)
      if (!body) res.statusCode = 404
      res.end(JSON.stringify(body))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    Object.assign(env, { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main',
      GITHUB_RUN_ID: '45', GITHUB_TOKEN: 'fixture-only', GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_API_URL: 'https://invalid.example' })
    const check = async () => {
      writeFileSync(output, '')
      const origin = `http://127.0.0.1:${server.address().port}`
      const caller = `
        import assert from 'node:assert/strict'
        import { main } from ${JSON.stringify(pathToFileURL(argv).href)}
        await main(process.env, (url, options) => {
          assert.ok(url.startsWith('https://api.github.com/repos/aspectly-labs/Mikka/'))
          return fetch(url.replace('https://api.github.com', ${JSON.stringify(origin)}), options)
        })
      `
      const proc = spawn(process.execPath, ['--input-type=module', '--eval', caller], { cwd: dir, env })
      assert.equal((await once(proc, 'exit'))[0], 0)
      return readFileSync(output, 'utf8')
    }
    assert.equal(await check(), 'reused_run=43\n')
    assert.match(readFileSync(summary, 'utf8'), /actions\/runs\/43\/attempts\/2/)
    wrongWorkflowId = true
    assert.equal(await check(), '')
    wrongWorkflowId = false
    failShard = true
    assert.equal(await check(), '')
    failShard = false
    env.CI_PREVIOUS_POLICY = 'd'.repeat(40)
    assert.equal(await check(), '')
    env.CI_PREVIOUS_POLICY = base
    wrongGitTree = true
    assert.equal(await check(), '')
  } finally {
    if (server) server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
