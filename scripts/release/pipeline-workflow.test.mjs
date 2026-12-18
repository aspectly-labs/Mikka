import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { committedPromoters, isBreakGlassPhase, promoterGateExpression } from './release-policy.mjs'
import test from 'node:test'
const require = createRequire(import.meta.url)
const yaml = require('js-yaml')
const source = await readFile(new URL('../../.github/workflows/cloudflare-app-deploy.yml', import.meta.url), 'utf8')
const workflow = yaml.load(source)

test('main build completion uses a non-cancelling shared deployment queue and preserves manual phases', () => {
  assert.deepEqual(workflow.on.workflow_run, { workflows: ['Cloudflare API image'], types: ['completed'], branches: ['main'] })
  assert.deepEqual(workflow.concurrency, { group: 'cloudflare-application-deployment', queue: 'max', 'cancel-in-progress': false })
  const phases = workflow.on.workflow_dispatch.inputs.phase.options
  for (const phase of ['production-migrate-database', 'gateway-observe', 'service-production', 'pipeline-stage', 'pipeline-rollback'])
    assert.ok(phases.includes(phase))
  assert.match(workflow.jobs['deploy-application'].if, /workflow_dispatch/)
  assert.match(workflow.jobs['deploy-application'].if, /!startsWith\(inputs.phase, 'pipeline-'\)/)
  assert.equal(workflow.jobs['deploy-application'].concurrency, undefined)
})

for (const [file, firstJob, sourceEvent] of [
  ['e2b-official-runtime.yml', 'test', 'workflow_dispatch'],
  ['desktop-release.yml', 'preflight', 'workflow_run'],
]) test(`${file} allocates its first runner only for a compatible Cloudflare completion or a direct trigger`, async () => {
  const release = yaml.load(await readFile(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8'))
  const github = { repository: 'aspectly-labs/Mikka', repository_id: '1427517699', repository_owner_id: '359279274',
    ref: 'refs/heads/main', actor_id: '183887963', actor: 'alexj11324', triggering_actor: 'alexj11324' }
  const starts = context => evaluate(release.jobs[firstJob].if ?? 'true', { github: { ...github, ...context } })
  const deployment = { event: sourceEvent, path: '.github/workflows/cloudflare-app-deploy.yml', head_branch: 'main',
    conclusion: 'success', head_repository: { id: 1427517699 } }
  const completion = patch => ({ event_name: 'workflow_run',
    event: { repository: { id: 1427517699 }, workflow_run: { ...deployment, ...patch } } })
  assert.equal(starts(completion({})), true)
  assert.equal(starts({ ...completion({}), repository: 'alexj11324/Mikka', repository_owner_id: '183887963' }), true)
  for (const patch of [{ conclusion: 'skipped' }, { conclusion: 'failure' }, { conclusion: 'cancelled' },
    { event: sourceEvent === 'workflow_run' ? 'workflow_dispatch' : 'workflow_run' }, { event: 'push' },
    { path: '.github/workflows/other.yml' }, { head_branch: 'other' }, { head_repository: { id: 7 } }])
    assert.equal(starts(completion(patch)), false, JSON.stringify(patch))
  assert.equal(starts({ ...completion({}), repository_id: '7' }), false)
  assert.equal(starts({ ...completion({}), ref: 'refs/heads/other' }), false)
  assert.equal(starts({ event_name: 'push' }), true)
  assert.equal(starts({ event_name: 'workflow_dispatch' }), true)
  if (firstJob === 'preflight') assert.equal(starts({ event_name: 'workflow_dispatch', triggering_actor: 'outsider' }), false)
})

test('only actual successful same-repository main pushes or explicit recovery acquire staging credentials', () => {
  const job = workflow.jobs.pipeline
  for (const required of ["github.repository_id == '1427517699'", "github.ref == 'refs/heads/main'",
    "github.event_name == 'workflow_run'", "github.event.workflow_run.event == 'push'", "github.event.workflow_run.conclusion == 'success'",
    'github.event.workflow_run.head_repository.id == github.event.repository.id']) assert.ok(job.if.includes(required))
  assert.equal(job.environment, 'cloudflare-runtime-release')
  assert.deepEqual(job.permissions, { contents: 'read', actions: 'read', issues: 'read', 'id-token': 'write' })
  const select = job.steps.find(step => step.id === 'select')
  assert.equal(select.run, 'node scripts/release/pipeline-inputs.mjs')
  const token = job.steps.find(step => step.name === 'Read the existing Cloudflare deployment identity')
  assert.equal(token.if, "steps.select.outputs.status == 'selected'")
  const apply = job.steps.find(step => step.name === 'Deploy and verify staged service manifest')
  assert.equal(apply.run, 'node operations/public-release.mjs')
  assert.equal(apply['working-directory'], 'operations')
  assert.equal(apply.if, "steps.select.outputs.status == 'selected'")
  assert.doesNotMatch(source, /GITHUB_EVENT_NAME:\s|GITHUB_REF:\s|GITHUB_ACTOR_ID:\s/)
})

for (const [id, login] of [['118344674', 'github-merge-queue[bot]'], ['37929162', 'mergify[bot]']])
test(`automatic staging accepts the ${login} pair but manual recovery is promoter-only`, () => {
  const allowed = (github, inputs) => evaluate(workflow.jobs.pipeline.if, { github, inputs })
  const github = { repository_id: '1427517699', repository_owner_id: '359279274', ref: 'refs/heads/main',
    actor_id: id, actor: login, triggering_actor: login, event_name: 'workflow_run', event: {
      repository: { id: 1427517699 }, workflow_run: { actor: { id: Number(id) },
        event: 'push', head_branch: 'main', conclusion: 'success', head_repository: { id: 1427517699 } } } }
  assert.equal(allowed(github, {}), true)
  assert.equal(allowed({ ...github, triggering_actor: 'alexj11324' }, {}), true)
  assert.equal(allowed({ ...github, actor_id: '183887963', actor: 'alexj11324' }, {}), true)
  for (const patch of [{ actor_id: '7' }, { actor: 'outsider' }, { actor_id: undefined }, { triggering_actor: 'outsider' },
    { ref: 'refs/heads/feature' }, { repository_id: '7' }, { repository_owner_id: '7' },
    { actor_id: id === '37929162' ? '118344674' : '37929162' },
    { triggering_actor: login === 'mergify[bot]' ? 'github-merge-queue[bot]' : 'mergify[bot]' }])
    assert.equal(allowed({ ...github, ...patch }, {}), false)
  for (const patch of [{ event: 'workflow_dispatch' }, { head_branch: 'feature' }, { conclusion: 'failure' }, { head_repository: { id: 7 } }])
    assert.equal(allowed({ ...github, event: { ...github.event, workflow_run: { ...github.event.workflow_run, ...patch } } }, {}), false)
  for (const phase of ['pipeline-stage', 'pipeline-rollback']) {
    // Manual recovery is promoter-only: merge automation cannot dispatch it, the owner and Devin can.
    assert.equal(allowed({ ...github, event_name: 'workflow_dispatch' }, { phase }), false)
    const owner = { actor_id: '183887963', actor: 'alexj11324', triggering_actor: 'alexj11324' }
    assert.equal(allowed({ ...github, ...owner, event_name: 'workflow_dispatch' }, { phase }), true)
    assert.equal(allowed({ ...github, actor_id: '158243242', actor: 'devin-ai-integration[bot]', triggering_actor: 'devin-ai-integration[bot]', event_name: 'workflow_dispatch' }, { phase }), true)
    assert.equal(allowed({ ...github, ...owner, event_name: 'workflow_dispatch' }, { phase: 'stage-all' }), false)
  }
  const needs = { pipeline: { result: 'success', outputs: { selected: 'selected', 'production-enabled': 'false' } },
    'pipeline-record': { result: 'success' } }
  assert.equal(evaluate(workflow.jobs['pipeline-production'].if, { github, inputs: {}, needs }), false)
  needs.pipeline.outputs['production-enabled'] = 'true'
  for (const triggering_actor of [login, 'alexj11324']) {
    assert.equal(evaluate(workflow.jobs['pipeline-production'].if, { github: { ...github, triggering_actor }, inputs: {}, needs }),
      login === 'github-merge-queue[bot]')
  }
})

test('a trusted rebuild of main starts staging; production follows autoProduction for a promoter\'s rebuild only', () => {
  const allowed = github => evaluate(workflow.jobs.pipeline.if, { github, inputs: {} })
  const rebuild = (actor_id, actor, patch = {}) => ({ repository_id: '1427517699', repository_owner_id: '359279274', ref: 'refs/heads/main',
    event_name: 'workflow_run', actor_id, actor, triggering_actor: actor, event: { repository: { id: 1427517699 }, workflow_run: {
      actor: { id: Number(actor_id) }, event: 'workflow_dispatch', run_attempt: 1, head_branch: 'main', conclusion: 'success',
      head_repository: { id: 1427517699 }, ...patch } } })
  for (const [id, login] of [['183887963', 'alexj11324'], ['158243242', 'devin-ai-integration[bot]'], ['359292689', 'mikka-aspectly-labs[bot]']])
    assert.equal(allowed(rebuild(id, login)), true, login)
  for (const github of [rebuild('7', 'outsider'), rebuild('37929162', 'mergify[bot]'), rebuild('41898282', 'github-actions[bot]'),
    { ...rebuild('359292689', 'mikka-aspectly-labs[bot]'), triggering_actor: 'outsider' },
    rebuild('359292689', 'mikka-aspectly-labs[bot]', { run_attempt: 2 }), rebuild('359292689', 'mikka-aspectly-labs[bot]', { head_branch: 'feature' }),
    rebuild('359292689', 'mikka-aspectly-labs[bot]', { conclusion: 'failure' }), rebuild('359292689', 'mikka-aspectly-labs[bot]', { head_repository: { id: 7 } }),
    rebuild('359292689', 'mikka-aspectly-labs[bot]', { event: 'pull_request' }), { ...rebuild('359292689', 'mikka-aspectly-labs[bot]'), ref: 'refs/heads/feature' }])
    assert.equal(allowed(github), false, JSON.stringify(github))
  const needs = enabled => ({ pipeline: { result: 'success', outputs: { selected: 'selected', 'production-enabled': String(enabled) } },
    'pipeline-record': { result: 'success' } })
  // A promoter's rebuild follows autoProduction; the release bot's only stages, like a Mergify merge.
  const devin = rebuild('158243242', 'devin-ai-integration[bot]')
  assert.equal(evaluate(workflow.jobs['pipeline-production'].if, { github: devin, inputs: {}, needs: needs(false) }), false)
  assert.equal(evaluate(workflow.jobs['pipeline-production'].if, { github: devin, inputs: {}, needs: needs(true) }), true)
  const bot = rebuild('359292689', 'mikka-aspectly-labs[bot]')
  assert.equal(evaluate(workflow.jobs['pipeline-production'].if, { github: bot, inputs: {}, needs: needs(true) }), false)
  assert.equal(evaluate(workflow.jobs['pipeline-production'].if, { github: { ...devin, triggering_actor: 'mikka-aspectly-labs[bot]' }, inputs: {}, needs: needs(true) }), false)
})

test('public records cannot receive the private rollback receipt or runtime credentials', () => {
  const upload = workflow.jobs.pipeline.steps.find(step => step.name === 'Upload pipeline receipts')
  assert.equal(upload.with.name, 'deploy-pipeline-${{ github.run_id }}-${{ github.run_attempt }}')
  assert.equal(upload.with['if-no-files-found'], 'error')
  assert.deepEqual(upload.with.path.trim().split('\n'), [
    '${{ runner.temp }}/deploy-pipeline/release-manifest.json',
    '${{ runner.temp }}/deploy-pipeline/previous-manifest.json',
    '${{ runner.temp }}/deploy-pipeline/pipeline-summary.json',
  ])
  const record = workflow.jobs['pipeline-record']
  assert.deepEqual(record.permissions, { contents: 'read', actions: 'read', deployments: 'write', issues: 'write' })
  assert.equal(record.needs, 'pipeline')
  assert.doesNotMatch(JSON.stringify(record), /Infisical|HOSTED_UI|CLOUDFLARE_API_TOKEN|source-token|overlay-token|MIKKA_OVERLAY_READ_TOKEN|id-token|private\.json/)
  for (const [jobName, target, path] of [['pipeline-record', 'staging', 'pipeline-report'], ['pipeline-production-record', 'production', 'production-report']]) {
    const steps = workflow.jobs[jobName].steps
    const download = steps.find(step => step.uses?.startsWith('actions/download-artifact@'))
    assert.ok(download.with['artifact-ids'])
    assert.equal(download.with['merge-multiple'], true, 'Artifact IDs must extract the summary at the record reader root')
    assert.equal(download.with.path, path)
    const write = steps.find(step => step.run === 'node scripts/release/pipeline-record.mjs')
    assert.equal(write.env.PIPELINE_TARGET, target)
    assert.match(write.env.PIPELINE_SOURCE, /\|\| github\.sha/, 'Manual selection failures need an authentic main source')
    assert.equal(write.env.PIPELINE_REPORT_DIRECTORY ?? 'pipeline-report', path)
  }
})

test('production waits for verified staging records and its separately reviewed policy', () => {
  const job = workflow.jobs['pipeline-production']
  assert.deepEqual(job.needs, ['pipeline', 'pipeline-record'])
  for (const guard of ["github.event_name == 'workflow_run'", "needs.pipeline.result == 'success'",
    "needs.pipeline-record.result == 'success'", "needs.pipeline.outputs.production-enabled == 'true'"]) assert.ok(job.if.includes(guard))
  assert.equal(job.environment, 'cloudflare-runtime-release')
  assert.equal(job.env.MIKKA_DEPLOYMENT_PHASE, "${{ github.event_name == 'workflow_dispatch' && inputs.phase == 'pipeline-recover-production' && 'pipeline-recover-production' || 'pipeline-promote' }}")
  for (const [context, phase] of [[{ github: { event_name: 'workflow_run' }, inputs: {} }, 'pipeline-promote'],
    [{ github: { event_name: 'workflow_dispatch' }, inputs: { phase: 'pipeline-promote' } }, 'pipeline-promote'],
    [{ github: { event_name: 'workflow_dispatch' }, inputs: { phase: 'pipeline-recover-production' } }, 'pipeline-recover-production']])
    assert.equal(evaluate(job.env.MIKKA_DEPLOYMENT_PHASE.slice(3, -2).trim(), context), phase)
  assert.equal(job.steps.find(step => step.id === 'select').run, 'node scripts/release/pipeline-inputs.mjs promote')
  const upload = job.steps.find(step => step.name === 'Upload production receipts')
  assert.equal(upload.with.name, 'deploy-production-${{ github.run_id }}-${{ github.run_attempt }}')
  assert.ok(upload.with.path.trim().split('\n').every(path => path.startsWith('${{ runner.temp }}/deploy-production/')))
  assert.doesNotMatch(JSON.stringify(workflow.jobs['pipeline-production-record']), /Infisical|HOSTED_UI|CLOUDFLARE_API_TOKEN|source-token|overlay-token|MIKKA_OVERLAY_READ_TOKEN|id-token|private\.json/)
})

test('failure exercise is an explicit manual staging input and never a production input', () => {
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.staging_failure_drill, {
    description: 'Staging-only acceptance exercise that must fail the real route registration probe',
    type: 'choice', options: ['none', 'route-404'], default: 'none', required: false,
  })
  assert.match(workflow.jobs.pipeline.env.MIKKA_STAGING_FAILURE_DRILL, /github.event_name == 'workflow_dispatch'/)
  assert.equal(workflow.jobs['pipeline-production'].env.MIKKA_STAGING_FAILURE_DRILL, undefined)
  assert.equal(workflow.jobs['deploy-application'].env.MIKKA_STAGING_FAILURE_DRILL, undefined)
})

test('read-only migration admission precedes candidate preparation and deployment credentials for both targets', () => {
  const command = 'node operations/business-api/pipeline-preflight.mjs'
  const expectedToken = '${{ steps.source-token.outputs.token }}'
  const expectedOverlayToken = '${{ steps.overlay-token.outputs.token }}'
  for (const [name, applyName, uploadName] of [
    ['pipeline', 'Deploy and verify staged service manifest', 'Upload pipeline receipts'],
    ['pipeline-production', 'Promote and verify the staged service manifest', 'Upload production receipts'],
  ]) {
    const job = workflow.jobs[name]
    const overlayMint = job.steps.find(step => step.id === 'overlay-token')
    assert.ok(overlayMint, name + ' requires a scoped read-only overlay verification token')
    assert.equal(overlayMint.uses, 'actions/create-github-app-token@fee1f7d63c2ff003460e3d139729b119787bc349')
    assert.equal(overlayMint.with.repositories, 'mikka-hosted-ui')
    assert.equal(overlayMint.with['permission-contents'], 'read')
    assert.equal(overlayMint.with['permission-actions'], 'read')
    assert.equal(overlayMint.with['permission-checks'], 'read')
    const clearStep = job.steps.findIndex(step => step.name === 'Remove App credentials before loading private operations code')
    assert.ok(clearStep > job.steps.indexOf(overlayMint), name + ' must clear App credentials after minting overlay token')
    const admissions = job.steps.filter(step => step.run === command)
    assert.equal(admissions.length, 1, name + ' requires one independent admission step')
    const admission = admissions[0]
    const index = job.steps.indexOf(admission)
    assert.equal(admission['working-directory'], 'operations')
    assert.equal(admission.if, "steps.select.outputs.status == 'selected'")
    assert.deepEqual(admission.env, {
      GH_TOKEN: expectedToken,
      MIKKA_OVERLAY_READ_TOKEN: expectedOverlayToken,
      MIKKA_PUBLIC_ACTIONS_TOKEN: '${{ github.token }}',
    })
    assert.equal(admission['continue-on-error'], undefined)
    assert.equal(workflow.env?.CLOUDFLARE_API_TOKEN, undefined)
    assert.equal(job.env?.CLOUDFLARE_API_TOKEN, undefined)
    const tools = job.steps.findIndex(step => step.name === 'Install deployment tools without rebuilding the product')
    assert.ok(tools >= 0 && tools < index, 'admission only needs installed private tools')
    assert.doesNotMatch(JSON.stringify(job.steps.slice(0, index + 1)), /CLOUDFLARE_API_TOKEN/)
    assert.equal(job.steps.slice(0, index).some(step => step.run && step['working-directory'] === 'operations/product'), false)
    for (const stepName of ['Install pinned product client and verification dependencies', 'Prepare Ubuntu package mirrors',
      'Install immutable image inspection tools', 'Read the existing Cloudflare deployment identity', applyName]) {
      const later = job.steps.findIndex(step => step.name === stepName)
      assert.ok(later > index, stepName + ' must wait for admission')
      assert.equal(job.steps[later].if, "steps.select.outputs.status == 'selected'", 'the default success condition must stop later work')
      assert.equal(job.steps[later]['continue-on-error'], undefined)
    }
    const applyStep = job.steps.find(step => step.name === applyName)
    assert.deepEqual(applyStep.env, {
      GH_TOKEN: expectedToken,
      MIKKA_OVERLAY_READ_TOKEN: expectedOverlayToken,
      MIKKA_PUBLIC_ACTIONS_TOKEN: '${{ github.token }}',
    })
    const upload = job.steps.find(step => step.name === uploadName)
    assert.equal(upload.if, "always() && steps.select.outputs.status == 'selected'", 'a rejection must retain safe evidence')
  }
  assert.equal(workflow.jobs['deploy-application'].steps.some(step => step.run === command), false)
})

// GitHub expression subset used by these job conditions, evaluated with JavaScript semantics.
function condition(expression) {
  const body = expression.replace(/\.([A-Za-z_][A-Za-z0-9_]*-[A-Za-z0-9_-]+)/g, '["$1"]')
  return new Function('github', 'inputs', 'needs', 'cancelled', 'always', 'startsWith', 'contains', 'fromJSON', `return ${body}`)
}
function evaluate(expression, { github, inputs = {}, needs = {} }) {
  return condition(expression)(github, inputs, needs, () => false, () => true,
    (value, prefix) => String(value ?? '').startsWith(prefix), (list, item) => list.includes(item), JSON.parse)
}

// Runs the workflow's own inline policy reader against a fixture operations checkout.
async function policyDecision(policy, intent = '') {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-production-policy-'))
  try {
    if (policy !== undefined) {
      await mkdir(join(directory, 'docs/operations/releases'), { recursive: true })
      await writeFile(join(directory, 'docs/operations/releases/deploy-pipeline.json'), typeof policy === 'string' ? policy : JSON.stringify(policy))
    }
    const step = workflow.jobs.pipeline.steps.find(item => item.id === 'policy')
    const script = /<<'JS'\n([\s\S]*)\nJS\s*$/.exec(step.run)[1]
    const output = join(directory, 'output')
    await writeFile(output, '')
    execFileSync(process.execPath, ['--input-type=module'], { cwd: directory, input: script,
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, RELEASE_INTENT: intent }, stdio: ['pipe', 'pipe', 'pipe'] })
    return /^enabled=(true|false)$/m.exec(await readFile(output, 'utf8'))[1]
  } finally { await rm(directory, { recursive: true, force: true }) }
}

test('the private autoProduction switch in manual mode leaves production to an owner dispatch only', async () => {
  // The policy reader fails closed without failing staging: only an exact true enables automatic promotion.
  assert.equal(await policyDecision({ version: 1, autoProduction: true, mobileProduction: true }), 'true')
  for (const policy of [{ version: 1, autoProduction: false, mobileProduction: true }, { version: 1 }, { version: 2, autoProduction: true },
    { version: 1, autoProduction: 'true' }, '{not json', undefined]) assert.equal(await policyDecision(policy), 'false', JSON.stringify(policy))
  // A promoter's one-button release opens the switch for its own run, but only over a readable policy.
  assert.equal(await policyDecision({ version: 1, autoProduction: false, mobileProduction: false }, 'production'), 'true')
  assert.equal(await policyDecision({ version: 1, autoProduction: false, mobileProduction: false }, 'staging'), 'false')
  for (const policy of [{ version: 1 }, { version: 2, autoProduction: false }, { version: 1, autoProduction: 'false' }, '{not json', undefined])
    assert.equal(await policyDecision(policy, 'production'), 'false', JSON.stringify(policy))
  const step = workflow.jobs.pipeline.steps.find(item => item.id === 'policy')
  assert.equal(step.env.RELEASE_INTENT, '${{ steps.select.outputs.release-intent }}')

  const production = workflow.jobs['pipeline-production'].if
  const bot = { actor_id: '118344674', actor: 'github-merge-queue[bot]', triggering_actor: 'github-merge-queue[bot]' }
  const github = { repository_id: '1427517699', repository_owner_id: '359279274', ref: 'refs/heads/main', ...bot,
    event_name: 'workflow_run', event: { repository: { id: 1427517699 },
      workflow_run: { actor: { id: Number(bot.actor_id) }, event: 'push', head_branch: 'main',
        conclusion: 'success', head_repository: { id: 1427517699 } } } }
  const staged = enabled => ({ pipeline: { result: 'success', outputs: { selected: 'selected', 'production-enabled': enabled } },
    'pipeline-record': { result: 'success' } })
  // Automatic promotion after a merge happens only while the switch reads true.
  assert.equal(evaluate(production, { github, needs: staged('true') }), true)
  const rerun = { ...github, actor_id: '183887963', actor: 'alexj11324', triggering_actor: 'alexj11324',
    event: { ...github.event, workflow_run: { ...github.event.workflow_run, actor: { id: 37929162 } } } }
  assert.equal(evaluate(workflow.jobs.pipeline.if, { github: rerun }), true)
  assert.equal(evaluate(production, { github: rerun, needs: staged('true') }), false)
  assert.equal(evaluate(production, { github, needs: staged('false') }), false)
  assert.equal(evaluate(production, { github, needs: staged('') }), false)
  assert.equal(evaluate(production, { github, needs: { ...staged('true'), pipeline: { result: 'failure', outputs: { 'production-enabled': 'true' } } } }), false)
  assert.equal(evaluate(production, { github, needs: { ...staged('true'), 'pipeline-record': { result: 'failure' } } }), false)
  // Staging still runs on every merge regardless of the switch.
  assert.equal(evaluate(workflow.jobs.pipeline.if, { github }), true)
  // A held-back automatic promotion (selector status not-ready, job successful) skips every writer step
  // and the production record job, which files failure issues; a real failure is still recorded.
  const productionRecord = workflow.jobs['pipeline-production-record'].if
  const outcome = (selected, result) => ({ 'pipeline-production': { result, outputs: { selected } } })
  assert.equal(evaluate(productionRecord, { github, needs: outcome('not-ready', 'success') }), false)
  assert.equal(evaluate(productionRecord, { github, needs: outcome('', 'failure') }), true)
  assert.equal(evaluate(productionRecord, { github, needs: outcome('selected', 'success') }), true)
  const afterSelect = workflow.jobs['pipeline-production'].steps.slice(workflow.jobs['pipeline-production'].steps.findIndex(step => step.id === 'select') + 1)
  for (const step of afterSelect) assert.match(step.if ?? '', /steps\.select\.outputs\.status == 'selected'/, step.name ?? step.uses)

  // The manual path: a dispatch of pipeline-promote on main reaches the selector, which admits only
  // listed promoters on evidence (scripts/release/pipeline-inputs.test.mjs) before any deploy credential.
  const skipped = { pipeline: { result: 'skipped', outputs: {} }, 'pipeline-record': { result: 'skipped' } }
  const owner = { ...github, event_name: 'workflow_dispatch', actor_id: '183887963', actor: 'alexj11324', triggering_actor: 'alexj11324' }
  assert.equal(evaluate(production, { github: owner, inputs: { phase: 'pipeline-promote' }, needs: skipped }), true)
  assert.equal(evaluate(production, { github: { ...owner, actor_id: '158243242', actor: 'devin-ai-integration[bot]' }, inputs: { phase: 'pipeline-promote' }, needs: skipped }), true)
  const steps = workflow.jobs['pipeline-production'].steps
  assert.ok(steps.findIndex(step => step.id === 'select') < steps.findIndex(step => step.name === 'Read the existing Cloudflare deployment identity'),
    'promoter and evidence gates run before the deployment credential')
  assert.equal(evaluate(workflow.jobs.pipeline.if, { github: owner, inputs: { phase: 'pipeline-promote' } }), false)
  assert.equal(evaluate(workflow.jobs['deploy-application'].if, { github: owner, inputs: { phase: 'pipeline-promote' } }), false)
  for (const phase of ['pipeline-stage', 'pipeline-rollback', 'service-production', 'gateway-observe', undefined])
    assert.equal(evaluate(production, { github: owner, inputs: { phase }, needs: skipped }), false, String(phase))
  // Production recovery runs in the same job, behind the same gates; no other job takes it.
  assert.ok(workflow.on.workflow_dispatch.inputs.phase.options.includes('pipeline-recover-production'))
  assert.equal(evaluate(production, { github: owner, inputs: { phase: 'pipeline-recover-production' }, needs: skipped }), true)
  for (const name of ['pipeline', 'deploy-application'])
    assert.equal(evaluate(workflow.jobs[name].if, { github: owner, inputs: { phase: 'pipeline-recover-production' } }), false, name)
  assert.equal(evaluate(production, { github: { ...owner, repository_id: '7' }, inputs: { phase: 'pipeline-recover-production' }, needs: skipped }), false)
  for (const patch of [{ ref: 'refs/heads/feature' }, { repository_id: '7' }, { repository_owner_id: '7' }])
    assert.equal(evaluate(production, { github: { ...owner, ...patch }, inputs: { phase: 'pipeline-promote' }, needs: skipped }), false, JSON.stringify(patch))
  // The dispatch carries the staging run and the exact commit to promote into the selector.
  assert.ok(workflow.on.workflow_dispatch.inputs.phase.options.includes('pipeline-promote'))
  assert.equal(workflow.on.workflow_dispatch.inputs.promote_source.type, 'string')
  const select = workflow.jobs['pipeline-production'].steps.find(step => step.id === 'select')
  assert.equal(select.env.INPUT_PIPELINE_RUN, '${{ inputs.pipeline_run }}')
  assert.equal(select.env.INPUT_PROMOTE_SOURCE, '${{ inputs.promote_source }}')
  assert.equal(select.env.INPUT_CLOUD_SOURCE, '${{ inputs.cloud_source_sha }}')
})

test('every manual deployment job is gated on the committed promoters list before any secret is read', () => {
  const gate = promoterGateExpression()
  assert.deepEqual(committedPromoters().map(entry => entry.login), ['alexj11324', 'devin-ai-integration[bot]'])
  for (const name of ['deploy-application', 'pipeline', 'pipeline-production'])
    assert.equal(workflow.jobs[name].if.split(gate).length - 1, 1, name + ' must carry the promoter gate exactly once')
  const promoter = { repository_id: '1427517699', repository_owner_id: '359279274', ref: 'refs/heads/main', event_name: 'workflow_dispatch' }
  const skipped = { pipeline: { result: 'skipped', outputs: {} }, 'pipeline-record': { result: 'skipped' } }
  const breakGlass = ['service-production', 'production-web', 'production-api', 'production-migrate-database', 'cloud-services-production',
    'eve-retire', 'gateway-observe']
  assert.ok(breakGlass.every(isBreakGlassPhase) && !['stage-all', 'gateway-prepare', 'service-stage', 'pipeline-promote', 'cloud-services-promote'].some(isBreakGlassPhase))
  const cases = [...breakGlass.map(phase => ['deploy-application', phase]), ['deploy-application', 'stage-all'], ['deploy-application', 'gateway-prepare'],
    ['deploy-application', 'service-stage'], ['deploy-application', 'cloud-services-stage'], ['deploy-application', 'cloud-services-promote'],
    ['pipeline', 'pipeline-stage'], ['pipeline', 'pipeline-rollback'], ['pipeline-production', 'pipeline-promote'],
    ['pipeline-production', 'pipeline-recover-production']]
  for (const [name, phase] of cases) {
    const run = github => evaluate(workflow.jobs[name].if, { github: { ...promoter, ...github }, inputs: { phase }, needs: skipped })
    assert.equal(run({ actor_id: '183887963', actor: 'alexj11324', triggering_actor: 'alexj11324' }), true, name + phase)
    // Break-glass phases carry no pipeline-promote evidence: owner only. Everything else: any promoter.
    assert.equal(run({ actor_id: '158243242', actor: 'devin-ai-integration[bot]', triggering_actor: 'devin-ai-integration[bot]' }),
      !breakGlass.includes(phase), name + phase)
    if (breakGlass.includes(phase)) assert.equal(run({ actor_id: '183887963', actor: 'alexj11324', triggering_actor: 'devin-ai-integration[bot]' }), false, 're-run ' + phase)
    // A non-listed writer, a re-run of a listed dispatch by someone else, a renamed account and merge automation never start the job.
    for (const github of [{ actor_id: '7', actor: 'outsider', triggering_actor: 'outsider' },
      { actor_id: '183887963', actor: 'alexj11324', triggering_actor: 'outsider' },
      { actor_id: '183887963', actor: 'renamed', triggering_actor: 'renamed' },
      { actor_id: '118344674', actor: 'github-merge-queue[bot]', triggering_actor: 'github-merge-queue[bot]' },
      { actor_id: '37929162', actor: 'mergify[bot]', triggering_actor: 'mergify[bot]' },
      { actor_id: '41898282', actor: 'github-actions[bot]', triggering_actor: 'github-actions[bot]' }])
      assert.equal(run(github), false, name + phase + JSON.stringify(github))
  }
})

test('the build workflow names a rebuild by its release intent; nothing else can carry that name', async () => {
  const image = yaml.load(await readFile(new URL('../../.github/workflows/cloudflare-api-image.yml', import.meta.url), 'utf8'))
  assert.deepEqual(image.on.workflow_dispatch.inputs.release, { description: image.on.workflow_dispatch.inputs.release.description,
    type: 'choice', options: ['staging', 'production'], default: 'staging', required: false })
  const name = image['run-name'].replace(/^\$\{\{\s*|\s*\}\}$/g, '')
  const title = (github, inputs = {}) => evaluate(name, { github, inputs })
  const dispatch = { event_name: 'workflow_dispatch' }
  assert.equal(title(dispatch, { overlay_sha: '', release: 'production' }), 'Release main to production')
  assert.equal(title(dispatch, { overlay_sha: '', release: 'staging' }), 'Rebuild main')
  assert.equal(title(dispatch, { overlay_sha: 'a'.repeat(40), release: 'production' }), 'Publish API image')
  assert.equal(title({ event_name: 'push', event: { head_commit: { message: 'Release main to production' } } }), 'Release main to production',
    'a push may carry any title: only a dispatch is read as intent (rebuild-provenance.mjs)')
  assert.equal(title({ event_name: 'pull_request', event: { pull_request: { title: 'feat: x' } } }), 'feat: x')
})
