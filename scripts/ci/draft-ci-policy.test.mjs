import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import yaml from 'js-yaml'

const workflow = readFileSync(new URL('../../.github/workflows/ui-policy.yml', import.meta.url), 'utf8')
const docs = readFileSync(new URL('../../docs/dev-workflow.md', import.meta.url), 'utf8')
const guard = "(github.event_name != 'pull_request' || github.event.pull_request.draft != true || needs.changes.outputs.mergify_batch == 'true')"
const mergeQueueGuard = "(github.event_name != 'pull_request' || needs.changes.outputs.mergify_batch == 'true' || (github.base_ref != 'main' && github.event.pull_request.draft != true))"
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

test('selected PR jobs defer for draft PRs and heavy duplicate lanes defer to the merge queue on PRs to main', () => {
  const sourceChecks = job('source-checks')
  assert.ok(sourceChecks.includes(guard), 'source-checks must exclude draft PRs while running on ready PRs')
  assert.ok(sourceChecks.includes('needs: changes'), 'source-checks must preserve trusted source selection')
  for (const name of ['ui-policy-full', 'ui-policy-integrations', 'daemon-checks', 'desktop-checks', 'analytics-checks', 'browser-tests-full']) {
    const source = job(name)
    assert.ok(source.includes(mergeQueueGuard), name + ' must exclude draft PRs and defer regular PRs targeting main to the merge queue')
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

test('an edit after closure cannot run PR acceptance or displace a reopened PR', () => {
  const acceptance = yaml.load(readFileSync(new URL('../../.github/workflows/pr-acceptance.yml', import.meta.url), 'utf8'))
  const job = acceptance.jobs.declaration
  const runs = (action, state) => evaluate(job.if ?? 'true', { github: { event: { action, pull_request: { state } } } })
  assert.equal(runs('edited', 'closed'), false)
  assert.equal(runs('edited', undefined), true)
  for (const action of ['opened', 'edited', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft']) {
    assert.ok(acceptance.on.pull_request_target.types.includes(action), action)
    assert.equal(runs(action, 'open'), true, action)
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

test('two-tier CI: ordinary ready PRs to main skip heavy duplicate lanes while Mergify batches, non-main PRs, pushes and dispatch retain full heavy lanes', () => {
  const parsed = yaml.load(workflow)
  const gateEnv = parsed.jobs['ui-policy'].steps.find(step => step.name === 'Require every selected CI job').env
  const allOutputs = {
    docs_only: 'false', core: 'true', integration: 'true', source: 'true',
    daemon: 'true', desktop: 'true', analytics: 'true', db: 'true', reused_run: '',
  }
  const regularMainPr = {
    github: { event_name: 'pull_request', base_ref: 'main', event: { pull_request: { draft: false } } },
    needs: { changes: { result: 'success', outputs: { ...allOutputs, mergify_batch: 'false' } } },
  }
  assert.equal(evaluate(parsed.jobs['source-checks'].if, regularMainPr), true, 'regular PR runs source-checks')
  assert.equal(evaluate(parsed.jobs['frontend-screenshots'].if, regularMainPr), true, 'regular PR runs frontend-screenshots')
  for (const name of [
    'ui-policy-full', 'ui-policy-integrations', 'daemon-checks', 'desktop-checks',
    'analytics-checks', 'workspace-governance-checks', 'browser-tests-full', 'candidate-checks', 'runtime-compatibility-checks',
  ]) {
    assert.equal(evaluate(parsed.jobs[name].if, regularMainPr), false, `regular PR to main skips ${name}`)
  }
  assert.equal(evaluate(gateEnv.EXPECT_SOURCE, regularMainPr), 'true')
  assert.equal(evaluate(gateEnv.EXPECT_SCREENSHOTS, regularMainPr), true)
  for (const key of ['EXPECT_CORE', 'EXPECT_INTEGRATION', 'EXPECT_DAEMON', 'EXPECT_DESKTOP', 'EXPECT_ANALYTICS', 'EXPECT_GOVERNANCE', 'EXPECT_CANDIDATE', 'EXPECT_RUNTIME']) {
    assert.equal(evaluate(gateEnv[key], regularMainPr), false, `regular PR gate ${key}`)
  }

  const mergifyBatchPr = {
    github: { event_name: 'pull_request', base_ref: 'main', event: { pull_request: { draft: true } } },
    needs: { changes: { result: 'success', outputs: { ...allOutputs, mergify_batch: 'true' } } },
  }
  for (const name of [
    'source-checks', 'ui-policy-full', 'ui-policy-integrations', 'daemon-checks', 'desktop-checks',
    'analytics-checks', 'workspace-governance-checks', 'browser-tests-full', 'candidate-checks', 'runtime-compatibility-checks',
  ]) {
    assert.equal(evaluate(parsed.jobs[name].if, mergifyBatchPr), true, `Mergify batch runs ${name}`)
  }
  for (const key of ['EXPECT_CORE', 'EXPECT_INTEGRATION', 'EXPECT_DAEMON', 'EXPECT_DESKTOP', 'EXPECT_ANALYTICS', 'EXPECT_GOVERNANCE', 'EXPECT_CANDIDATE', 'EXPECT_RUNTIME']) {
    assert.equal(evaluate(gateEnv[key], mergifyBatchPr), true, `Mergify batch gate ${key}`)
  }

  const nonMainPr = {
    github: { event_name: 'pull_request', base_ref: 'dev', event: { pull_request: { draft: false } } },
    needs: { changes: { result: 'success', outputs: { ...allOutputs, mergify_batch: 'false' } } },
  }
  for (const name of ['source-checks', 'ui-policy-full', 'ui-policy-integrations', 'daemon-checks', 'desktop-checks', 'analytics-checks', 'workspace-governance-checks', 'browser-tests-full']) {
    assert.equal(evaluate(parsed.jobs[name].if, nonMainPr), true, `non-main PR runs ${name}`)
  }

  for (const event_name of ['push', 'workflow_dispatch']) {
    const ctx = {
      github: { event_name, base_ref: '', event: {} },
      needs: { changes: { result: 'success', outputs: { ...allOutputs, mergify_batch: 'false' } } },
    }
    for (const name of ['source-checks', 'ui-policy-full', 'ui-policy-integrations', 'daemon-checks', 'browser-tests-full']) {
      assert.equal(evaluate(parsed.jobs[name].if, ctx), true, `${event_name} runs ${name}`)
    }
    if (event_name === 'workflow_dispatch') {
      for (const name of ['desktop-checks', 'analytics-checks']) {
        assert.equal(evaluate(parsed.jobs[name].if, ctx), true, `workflow_dispatch runs ${name}`)
      }
    }
  }
})

test('Mergify queue uses 1 active batch, 3 min coalescing window, light queue_conditions and full strict merge_conditions', () => {
  const mergify = yaml.load(readFileSync(new URL('../../.mergify.yml', import.meta.url), 'utf8'))
  assert.equal(mergify.merge_queue?.max_parallel_checks, 1)
  const rule = mergify.queue_rules?.find(entry => entry.name === 'default')
  assert.ok(rule, 'default queue rule must exist')
  assert.equal(rule.merge_method, 'merge')
  assert.deepEqual(rule.batch_size, { min: 1, max: 8 })
  assert.equal(rule.batch_max_wait_time, '3 min')
  assert.deepEqual(rule.queue_conditions, [
    'base = main',
    '-draft',
    'check-success = @github-actions/UI policy (strict)',
  ])
  assert.deepEqual(rule.merge_conditions, [
    'check-success = @github-actions/UI policy (strict)',
    'check-success = @github-actions/Production build and browser interactions',
    'check-success = @github-actions/Browser tests (before merge)',
    'check-success = @github-actions/CI OK',
  ])
})
