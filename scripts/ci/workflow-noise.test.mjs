import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import yaml from 'js-yaml'

const directory = new URL('../../.github/workflows/', import.meta.url)
const files = readdirSync(directory).filter(name => /\.ya?ml$/.test(name))
const text = name => readFileSync(new URL(name, directory), 'utf8')
const workflow = name => yaml.load(text(name))

test('no workflow guards on the old repository name alone: the id survives the move, the name did not', () => {
  for (const name of files) {
    for (const line of text(name).split('\n').filter(line => /github\.repository == 'alexj11324\/Mikka'/.test(line)))
      assert.match(line, /github\.repository_id == '1427517699'/, `${name}: ${line.trim()}`)
  }
})

test('the retired one-shot issue workflows stay deleted', () => {
  for (const name of ['issues-1515-1517-cleanup.yml', 'issues-1515-1517-diagnostics.yml', 'issues-1516-welcome-acceptance.yml'])
    assert.ok(!files.includes(name), name)
})

test('no workflow is triggered by pushes to stale codex/* branches', () => {
  for (const name of files) {
    const branches = workflow(name).on?.push?.branches ?? []
    assert.deepEqual(branches.filter(branch => branch.startsWith('codex/')), [], name)
  }
})

test('waiting issues only reopens on close; CI Source checks run the check', () => {
  assert.deepEqual(workflow('waiting-issues.yml').on, { issues: { types: ['closed'] } })
  const source = workflow('ui-policy.yml').jobs['source-checks'].steps.find(step => step.name === 'Check waiting issues')
  assert.equal(source.run, 'node scripts/check-waiting-issues.mjs')
  assert.equal(source.if, 'always()')
})

test('main pushes check Cloudflare source without starting the release workflow chain', () => {
  const image = workflow('cloudflare-api-image.yml')
  assert.deepEqual(Object.keys(image.on).sort(), ['pull_request', 'workflow_dispatch'])
  assert.deepEqual(image.on.pull_request, { branches: ['main'] })
  assert.equal(image.on.workflow_dispatch.inputs.overlay_sha.default, '')
  assert.equal(image.name, 'Cloudflare API image')
  const push = workflow('cloudflare-source.yml')
  assert.deepEqual(push.on, { push: { branches: ['main'] } })
  assert.equal(push.name, 'Cloudflare source checks')
  for (const file of files) {
    const target = workflow(file)
    if (file !== 'cloudflare-source.yml') assert.notEqual(target.name, push.name, file)
    assert.ok(!target.on?.workflow_run?.workflows?.includes(push.name), file)
  }
})

test('Cloudflare pushes, pull requests and rebuilds share the same read-only source suite', () => {
  const push = workflow('cloudflare-source.yml')
  const image = workflow('cloudflare-api-image.yml')
  for (const caller of [push, image]) {
    assert.deepEqual(caller.permissions, { contents: 'read' })
    assert.deepEqual(caller.env, { MIKKA_PRIVATE_GITHUB_OWNER: "${{ vars.MIKKA_PRIVATE_GITHUB_OWNER == 'aspectly-labs' && 'aspectly-labs' || 'alexj11324' }}" })
  }
  const source = {
    'runs-on': 'ubuntu-latest', 'timeout-minutes': 5,
    steps: [
      { uses: 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262', with: { 'persist-credentials': false } },
      { uses: './.github/actions/cloudflare-source' },
    ],
  }
  assert.deepEqual(push.jobs, { source })
  assert.deepEqual(image.jobs.source, { ...source, if: "github.event_name == 'pull_request' || (github.event_name == 'workflow_dispatch' && inputs.overlay_sha == '')" })
  const action = workflow('../actions/cloudflare-source/action.yml')
  assert.equal(action.runs.using, 'composite')
  assert.deepEqual(action.runs.steps, [
    { uses: 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020', with: { 'node-version': 24 } },
    { uses: './.github/actions/zero-install-protocol' },
    { name: 'Verify public API and runtime provenance without credentials', shell: 'bash', run: [
      'node --test scripts/cloudflare-ci.test.mjs scripts/cloudflare-native-oci.test.mjs',
      'scripts/cloudflare-cloud-ci.test.mjs scripts/cloudflare-marketing-ci.test.mjs',
      'scripts/cloudflare-runtime-release.test.mjs scripts/cloudflare-registry-credentials.test.mjs',
      'scripts/load-cloudflare-api-receipt.test.mjs lib/deployment-id.test.mjs',
      'scripts/release/service-builds.test.mjs scripts/release/service-build-ci.test.mjs scripts/release/zero-install-protocol.test.mjs',
    ].join(' ') },
  ])
})

test('production smoke follows deployment runs, not every deployment status', () => {
  const smoke = workflow('production-smoke.yml')
  assert.equal(smoke.on.deployment_status, undefined)
  assert.deepEqual(smoke.on.workflow_run, { workflows: ['Cloudflare application deployment'], types: ['completed'], branches: ['main'] })
  assert.equal(workflow('cloudflare-app-deploy.yml').name, 'Cloudflare application deployment')
  assert.ok(smoke.on.schedule.some(entry => entry.cron === '17 14 * * *'), 'the daily smoke stays')
  for (const job of ['smoke', 'deployment-comparison']) {
    assert.equal(smoke.jobs[job].needs, 'production-promotion', job)
    assert.match(smoke.jobs[job].if, /\(github\.event_name != 'workflow_run' \|\| needs\.production-promotion\.outputs\.promoted == 'true'\)/, job)
    assert.doesNotMatch(smoke.jobs[job].if, /deployment_status/, job)
  }
  const gate = smoke.jobs['production-promotion']
  assert.match(gate.if, /github\.event\.workflow_run\.conclusion == 'success'/)
  assert.equal(gate.steps.at(-1).run, 'node scripts/release/production-promotion.mjs', 'step-level promotion evidence')
})
