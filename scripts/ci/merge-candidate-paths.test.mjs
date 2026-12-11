import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import yaml from 'js-yaml'

const script = new URL('./merge-candidate-paths.mjs', import.meta.url).pathname
const repository = 'aspectly-labs/Mikka'
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mikka-candidate-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'candidate@example.invalid'); git('config', 'user.name', 'Candidate test')
  const commit = files => {
    for (const [file, value] of Object.entries(files)) { mkdirSync(dirname(join(cwd, file)), { recursive: true }); writeFileSync(join(cwd, file), value) }
    git('add', '.'); git('commit', '-m', 'candidate fixture'); return git('rev-parse', 'HEAD')
  }
  const base = commit({ 'README.md': 'base\n' })
  const head = commit({ 'lib/search/example.ts': 'export const example = true\n' })
  const batch = () => ({ pull_request: { user: { login: 'mergify[bot]' }, draft: true,
    base: { sha: base }, head: { sha: head, ref: 'mergify/merge-queue/main/batch-1', repo: { full_name: repository } } } })
  const run = (event, eventName = 'pull_request', command = script, extra = {}) => {
    const eventPath = join(cwd, 'event.json'), output = join(cwd, 'output')
    writeFileSync(eventPath, JSON.stringify(event)); writeFileSync(output, '')
    const result = spawnSync(process.execPath, [command], { cwd, encoding: 'utf8', env: { ...process.env,
      GITHUB_EVENT_NAME: eventName, GITHUB_REPOSITORY: repository, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output, ...extra } })
    return { ...result, outputs: Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map(line => line.split('='))) }
  }
  return { cwd, git, commit, base, head, batch, run }
}

test('real PR and merge-group event ranges select the same affected acceptance from Git commits', t => {
  const { base, head, batch, run } = fixture(t)
  const pr = run(batch())
  const group = run({ merge_group: { base_sha: base, head_sha: head } }, 'merge_group')
  assert.equal(pr.status, 0, pr.stderr); assert.equal(group.status, 0, group.stderr)
  assert.deepEqual(pr.outputs, group.outputs)
  assert.equal(pr.outputs['site-search'], 'true')
  assert.equal(pr.outputs['app-icon'], 'false')
})


test('shared credential and event-lock packages select their owning acceptance lanes', t => {
  const { batch, commit, run } = fixture(t)
  const credentialHead = commit({ 'packages/credential-security/src/access.ts': 'export const changed = true\n' })
  const credentialEvent = batch(); credentialEvent.pull_request.head.sha = credentialHead
  const credential = run(credentialEvent)
  assert.equal(credential.status, 0, credential.stderr)
  assert.equal(credential.outputs['credential-vault'], 'true')
  assert.equal(credential.outputs['cloud-computer'], 'false')

  const eventHead = commit({ 'packages/subagent-events/src/locking.ts': 'export const changed = true\n' })
  const eventLockEvent = batch(); eventLockEvent.pull_request.head.sha = eventHead
  const eventLock = run(eventLockEvent)
  assert.equal(eventLock.status, 0, eventLock.stderr)
  assert.equal(eventLock.outputs['credential-vault'], 'true')
  assert.equal(eventLock.outputs['cloud-computer'], 'true')
})

test('candidate selection rejects impersonation and malformed SHAs before writing any outputs', t => {
  const { batch, run } = fixture(t)
  for (const [name, mutate, eventName = 'pull_request'] of [
    ['author', e => { e.pull_request.user.login = 'alexj11324' }],
    ['fork', e => { e.pull_request.head.repo.full_name = 'fork/Mikka' }],
    ['branch', e => { e.pull_request.head.ref = 'feature/example' }],
    ['lookalike', e => { e.pull_request.head.ref = 'mergify/merge-queue-evil/main' }],
    ['head SHA', e => { e.pull_request.head.sha = '--output=bad' }],
    ['base SHA', e => { e.pull_request.base.sha = 'main' }],
    ['wrong event', () => {}, 'push'],
  ]) {
    const event = batch(); mutate(event)
    const result = run(event, eventName)
    assert.equal(result.status, 1, name); assert.deepEqual(result.outputs, {}, name)
  }
})

test('the reusable selector loads base-owned policy and falls back to full coverage during its first rollout', t => {
  const { cwd, git, commit, base, batch } = fixture(t)
  const workflow = yaml.load(readFileSync(new URL('../../.github/workflows/ci-merge-candidate.yml', import.meta.url), 'utf8'))
  const selector = workflow.jobs.paths.steps.find(step => step.id === 'select')
  const policyFiles = ['merge-candidate-paths.mjs', 'merge-candidate-paths.json', 'merge-candidate-event.mjs']
  const trusted = commit(Object.fromEntries(policyFiles.map(file => [`scripts/ci/${file}`, readFileSync(new URL(file, import.meta.url), 'utf8')])))
  // A candidate cannot loosen the trusted filter; policy changes must select all lanes.
  const head = commit({ 'scripts/ci/merge-candidate-paths.json': '{}\n' })
  for (const [policyBase, full] of [[base, 'true'], [trusted, 'false']]) {
    const event = batch(); event.pull_request.base.sha = policyBase; event.pull_request.head.sha = head
    const eventPath = join(cwd, 'event.json'), output = join(cwd, 'output')
    writeFileSync(eventPath, JSON.stringify(event)); writeFileSync(output, '')
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selector.run], { cwd, encoding: 'utf8', env: { ...process.env,
      BASE_SHA: policyBase, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: repository,
      GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output, TMPDIR: cwd } })
    assert.equal(result.status, 0, result.stderr)
    const outputs = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('=')))
    assert.equal(outputs.full, full)
    if (full === 'false') {
      assert.equal(outputs['site-search'], 'true'); assert.equal(outputs['app-icon'], 'true')
    }
  }
  assert.equal(git('rev-parse', 'HEAD'), head)
})
