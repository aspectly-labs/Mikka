import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import yaml from 'js-yaml'

const workflow = readFileSync(new URL('../../.github/workflows/ui-policy.yml', import.meta.url), 'utf8')
const docs = readFileSync(new URL('../../docs/dev-workflow.md', import.meta.url), 'utf8')
const guard = "(github.event_name != 'pull_request' || github.event.pull_request.draft != true || needs.changes.outputs.mergify_batch == 'true')"
function job(name) {
  const sections = workflow.split('\njobs:\n')[1].split(/\n(?=  [a-z][a-z0-9-]+:\n)/)
  const result = sections.find(section => section.startsWith('  ' + name + ':\n'))
  assert.ok(result, 'existing job missing: ' + name)
  return result
}

test('draft and ready transitions are both observed', () => {
  assert.match(workflow, /pull_request:\n    types: \[opened, reopened, synchronize, ready_for_review, converted_to_draft\]/)
  assert.match(workflow, /merge_group:/)
  assert.match(workflow, /push:\n    branches: \[main\]/)
})

test('selected PR jobs defer for draft PRs but retain candidate execution', () => {
  for (const name of ['ui-policy-full', 'ui-policy-integrations', 'source-checks', 'daemon-checks']) {
    const source = job(name)
    assert.ok(source.includes(guard), name + ' must exclude draft PRs')
    assert.ok(source.includes('needs: changes'), name + ' must preserve trusted source selection')
  }
})

test('both required aggregation checks execute and fail explicitly on drafts', () => {
  for (const [name, label] of [['ui-policy', 'UI policy (strict)'], ['browser-tests', 'Production build and browser interactions']]) {
    const source = job(name)
    assert.ok(source.includes('name: ' + label))
    assert.ok(source.includes('if: ${{ !cancelled() }}'), name + ' must still run on draft')
    assert.ok(source.includes("if: github.event_name == 'pull_request' && github.event.pull_request.draft == true && needs.changes.outputs.mergify_batch != 'true'"))
    assert.match(source, /Draft PR is not a validated merge candidate[\s\S]*?exit 1/)
    assert.match(source, /Require every selected/)
  }
})

test('local red-green before final CI stays documented', () => {
  assert.match(docs, /CI is the final gate/)
  assert.match(docs, /Development loop:[\s\S]*?red→green/)
  assert.match(docs, /Ready for review/)
})

const evaluate = (expression, context) => runInNewContext(expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '').replace(/\.([\w-]+)/g, '["$1"]'), {
  startsWith: (value, prefix) => String(value ?? '').startsWith(prefix), ...context,
})
const repository = 'aspectly-labs/Mikka'
const batch = () => ({ repository: { full_name: repository }, pull_request: {
  draft: true, user: { login: 'mergify[bot]' },
  head: { ref: 'mergify/merge-queue/main/batch-1', repo: { full_name: repository } },
} })

test('closed and draft text edits cannot displace PR acceptance for an active transition', () => {
  const acceptance = yaml.load(readFileSync(new URL('../../.github/workflows/pr-acceptance.yml', import.meta.url), 'utf8'))
  const job = acceptance.jobs.declaration
  const runs = (action, state, draft, changes) => evaluate(job.if ?? 'true', {
    github: { event: { action, pull_request: { state, draft }, changes } }, toJSON: JSON.stringify,
  })
  const title = { from: 'Previous title' }
  const body = { from: '' }
  const base = { ref: { from: 'main' } }
  assert.equal(runs('edited', 'closed'), false)
  for (const changes of [{ title }, { body }, { title, body }]) {
    assert.equal(runs('edited', 'open', true, changes), false)
    for (const draft of [false, undefined, null, 'true', 1]) {
      assert.equal(runs('edited', 'open', draft, changes), true)
    }
    assert.equal(runs('edited', undefined, true, changes), true)
  }
  for (const changes of [undefined, {}, { unknown: {} }, { base }, { base, title }, { base, title, body }]) {
    assert.equal(runs('edited', 'open', true, changes), true)
  }
  for (const action of ['opened', 'edited', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft']) {
    assert.ok(acceptance.on.pull_request_target.types.includes(action), action)
    assert.equal(runs(action, 'open'), true, action)
    if (action !== 'edited') assert.equal(runs(action, 'open', true, { body }), true, action)
  }
  assert.equal(acceptance.concurrency, undefined, 'skipped edits must not cancel another workflow run')
  assert.deepEqual(job.concurrency, { group: 'pr-acceptance-${{ github.event.pull_request.number }}', 'cancel-in-progress': true })
})

test('only the same-repository Mergify queue author authenticates a batch candidate', () => {
  const selection = yaml.load(readFileSync(new URL('../../.github/workflows/ci-selection.yml', import.meta.url), 'utf8'))
  assert.equal(selection.on.workflow_call.outputs.mergify_batch.value, '${{ jobs.select.outputs.mergify_batch }}')
  const condition = selection.jobs.select.outputs.mergify_batch
  assert.ok(condition, 'selection exposes the authenticated batch event')
  for (const [name, mutate, expected] of [
    ['batch', () => {}, true],
    ['ordinary author', event => { event.pull_request.user.login = 'alexj11324' }, false],
    ['fork', event => { event.pull_request.head.repo.full_name = 'someone/Mikka' }, false],
    ['ordinary branch', event => { event.pull_request.head.ref = 'feature/example' }, false],
    ['prefix lookalike', event => { event.pull_request.head.ref = 'mergify/merge-queue-evil/main' }, false],
  ]) {
    const event = batch(); mutate(event)
    const context = { github: { event_name: 'pull_request', repository, event } }
    assert.equal(evaluate(condition, context), expected, name)
    const screenshots = yaml.load(readFileSync(new URL('../../.github/workflows/frontend-screenshots.yml', import.meta.url), 'utf8'))
    assert.equal(evaluate(screenshots.jobs.require.if, context), !expected, `edited screenshots: ${name}`)
  }
  assert.equal(evaluate(condition, { github: { event_name: 'push', repository, event: {} } }), false)
})

test('authenticated batch drafts run candidate proof and leave screenshots on the original PRs', () => {
  const parsed = yaml.load(workflow)
  for (const [mergify_batch, event, expected] of [['true', 'pull_request', true], ['false', 'pull_request', false], ['false', 'merge_group', true]]) {
    const context = { github: { event_name: event, base_ref: 'main', event: { pull_request: { draft: true } } },
      needs: { changes: { result: 'success', outputs: { mergify_batch, core: 'true', integration: 'true', source: 'true', daemon: 'true', desktop: 'true', analytics: 'true', db: 'true' } } } }
    for (const name of ['ui-policy-full', 'ui-policy-integrations', 'source-checks', 'daemon-checks', 'desktop-checks', 'analytics-checks', 'workspace-governance-checks', 'browser-tests-full', 'candidate-checks']) {
      assert.equal(evaluate(parsed.jobs[name].if, context), expected, `${event}/${mergify_batch}/${name}`)
    }
    for (const name of ['ui-policy', 'browser-tests', 'ci-ok']) {
      assert.equal(evaluate(parsed.jobs[name].steps[0].if, context), event === 'pull_request' && mergify_batch === 'false', name)
    }
    assert.equal(evaluate(parsed.jobs['frontend-screenshots'].if, context), event === 'pull_request' && mergify_batch === 'false')
  }
})

test('batch candidates reuse runtime compatibility once and preserve native merge-group execution', () => {
  const parsed = yaml.load(workflow)
  const lane = parsed.jobs['runtime-compatibility-checks']
  assert.ok(lane, 'batch CI must include the app/Eve/device runtime workload')
  assert.equal(lane.uses, './.github/workflows/local-device-node22.yml')
  for (const [event, mergify_batch, expected] of [
    ['pull_request', 'true', true], ['pull_request', 'false', false], ['merge_group', 'false', false], ['push', 'false', false],
  ]) {
    assert.equal(evaluate(lane.if, { github: { event_name: event }, needs: { changes: { outputs: { mergify_batch } } } }), expected)
  }
  assert(parsed.jobs['ui-policy'].needs.includes('runtime-compatibility-checks'))
})
