import test from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, writeFile, readFile, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { recordOverlay, productionOverlay, assertNoSourceMaps, desktopOverlayEvidence } from './hosted-ui.mjs'
const require = createRequire(import.meta.url)
const yaml = require('js-yaml')
const SHA = 'a'.repeat(40), OTHER = 'b'.repeat(40)
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'hosted-ui-'))
  t.after(() => rm(path, { force: true, recursive: true }))
  return path
}
test('records an immutable private checkout and rejects mismatch before exporting build env', async t => {
  const path = await directory(t), envFile = join(path, 'env')
  execFileSync('git', ['init', '-q', path])
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: path })
  const { overlaySha } = await recordOverlay(path, { env: { GITHUB_ENV: envFile } })
  assert.match(overlaySha, /^[a-f0-9]{40}$/)
  const before = await readFile(envFile, 'utf8')
  assert.equal(before, `MIKKA_UI_OVERLAY_DIR=${path}\nMIKKA_UI_OVERLAY_SHA=${overlaySha}\n`)
  await assert.rejects(recordOverlay(path, { env: { GITHUB_ENV: envFile, MIKKA_UI_OVERLAY_SHA: SHA } }), /checkoutMismatch/)
  assert.equal(await readFile(envFile, 'utf8'), before)
  const cleared = join(path, 'cleared-env')
  await recordOverlay(path, { env: { GITHUB_ENV: cleared, HOSTED_UI_READ_KEY: 'private-key-sentinel' } })
  const exported = await readFile(cleared, 'utf8')
  assert.ok(exported.endsWith('HOSTED_UI_READ_KEY=\n'))
  assert.ok(!exported.includes('private-key-sentinel'))
})
test('requires a real Web source and matching overlay, with no credentials on the public request', async () => {
  const options = { expectedOverlay: SHA, fetchImpl: async (url, init) => {
    assert.equal(url, 'https://app.aspectlylabs.com/mikka/api/version')
    assert.equal(init.cache, 'no-store'); assert.equal(init.headers.authorization, undefined)
    return Response.json({ build: OTHER, overlaySha: SHA })
  } }
  assert.deepEqual(await productionOverlay(options), { webBuild: OTHER, overlaySha: SHA })
  await assert.rejects(productionOverlay({ ...options, expectedOverlay: OTHER }), /productionOverlayMismatch/)
  for (const overlaySha of [null, '', 'main', '../source']) await assert.rejects(productionOverlay({ fetchImpl: async () => Response.json({ build: OTHER, overlaySha }) }), /overlayShaRequired/)
})
test('distribution rejects source maps, inline maps, raw UI source and escaping links without exposing paths or content', async t => {
  const path = await directory(t)
  for (const [name, content] of [ ['avatar.js.map', '{}'], ['avatar.js', '//# sourceMappingURL=data:application/json;base64,e30='], ['avatar.css', '/*# sourceMappingURL=avatar.css.map */'], ['avatar.json', '{"sourcesContent":["private"]}'], ['avatar.tsx', 'private source'] ]) {
    await writeFile(join(path, name), content)
    await assert.rejects(assertNoSourceMaps(path), error => /^hostedUi:(sourceInOutput|sourceMapInOutput)$/.test(error.message))
    await rm(join(path, name))
  }
  await symlink('/etc/hostname', join(path, 'escape'))
  await assert.rejects(assertNoSourceMaps(path), /outputOutsideRoot/)
  await rm(join(path, 'escape'))
  await writeFile(join(path, 'avatar.js'), 'export const avatar="compiled";')
  assert.deepEqual(await assertNoSourceMaps(path), { sourceMaps: 0, files: 1 })
  await desktopOverlayEvidence(path, SHA)
  assert.deepEqual(JSON.parse(await readFile(join(path, 'mikka-ui-overlay.json'))), { overlaySha: SHA })
})
test('official jobs keep private code out of public artifacts and pin desktop to Web', async () => {
  const workflow = async name => yaml.load(await readFile(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'))
  const desktop = await workflow('desktop-release')
  const uploaders = Object.values(desktop.jobs).flatMap(job =>
    job.steps.filter(step => step.uses?.startsWith('actions/upload-artifact')))
  assert.equal(uploaders.length, 1)
  assert.equal(uploaders[0].if, 'inputs.skip_notarization != true')
  assert.equal(uploaders[0].with.path, '${{ runner.temp }}/mikka-desktop-release-candidate/*')
  const install = desktop.jobs.macos.steps.find(step => step.name === 'Install private UI runtime dependencies without license scripts')
  assert.match(install?.run ?? '', /--ignore-workspace --prod --ignore-scripts --frozen-lockfile/)
  for (const job of [desktop.jobs.preflight, desktop.jobs.macos]) {
    assert.ok(!job.steps.some(step => /web-deploy\.mjs|hosted-ui\.mjs production/.test(step.run ?? '')))
    assert.equal(job.permissions.issues, 'read')
  }
  const preflightProof = 'node scripts/release/cloudflare-promoted-web.mjs desktop'
  const macosProof = 'node "$RUNNER_TEMP/release-verifier/scripts/release/cloudflare-promoted-web.mjs" desktop'
  const approvedPreflight = desktop.jobs.preflight.steps.filter(step => step.run === preflightProof)
  const approvedMacos = desktop.jobs.macos.steps.filter(step => step.run === macosProof)
  assert.equal(approvedPreflight.length, 1)
  assert.equal(approvedMacos.length, 2)
  const { preflight, macos } = desktop.jobs
  // A push builds nothing. A dispatch's receipt, or the receipt of the Cloudflare gateway observation
  // that started this run, is verified in preflight, and only that unlocks macOS.
  assert.deepEqual(Object.keys(desktop.on).sort(), ['push', 'workflow_dispatch', 'workflow_run'])
  assert.deepEqual(desktop.on.workflow_run, { workflows: ['Cloudflare application deployment'], types: ['completed'] })
  const trigger = preflight.steps.find(step => step.id === 'trigger')
  assert.equal(trigger.if, "github.event_name == 'workflow_run'")
  assert.equal(trigger.run, 'node scripts/release/cloudflare-promoted-web.mjs trigger desktop')
  assert.equal(approvedPreflight[0].env.CLOUDFLARE_RECEIPT, '${{ github.event.inputs.cloudflare_receipt || steps.trigger.outputs.receipt }}')
  assert.equal(approvedPreflight[0].if, "github.event_name == 'workflow_dispatch' || steps.trigger.outputs.ready == 'true'")
  assert.ok(preflight.steps.indexOf(trigger) < preflight.steps.indexOf(approvedPreflight[0]))
  assert.equal(preflight.outputs.receipt, '${{ github.event.inputs.cloudflare_receipt || steps.trigger.outputs.receipt }}')
  for (const step of approvedMacos) {
    assert.equal(step.if, undefined)
    assert.equal(step.env.CLOUDFLARE_RECEIPT, '${{ needs.preflight.outputs.receipt }}')
  }
  assert.equal(preflight.outputs.release, "${{ steps.promoted.outcome == 'success' }}")
  assert.equal(macos.if, "needs.preflight.outputs.release == 'true'")
  const missing = preflight.steps.find(step => step.name === 'Require the Cloudflare promotion receipt')
  assert.equal(missing.if, "github.event_name == 'workflow_dispatch' && github.event.inputs.cloudflare_receipt == ''")
  assert.match(missing.run, /exit 1/)
  assert.ok(preflight.steps.indexOf(missing) < preflight.steps.indexOf(approvedPreflight[0]))
  assert.equal(preflight.outputs['overlay-sha'], '${{ steps.promoted.outputs.overlay-sha }}')
  assert.equal(preflight.env.EXPECTED_UI_OVERLAY_SHA, '${{ inputs.overlay-sha }}')
  assert.equal(macos.env.MIKKA_UI_OVERLAY_SHA, '${{ needs.preflight.outputs.overlay-sha }}')
  const signing = macos.steps
  const stageVerifier = signing.find(step => step.name === 'Stage the trusted release verifier from the workflow revision')
  const copyVerifier = signing.find(step => step.name === 'Copy the trusted release verifier outside the build workspace')
  const productCheckout = signing.find(step => step.uses?.startsWith('actions/checkout@') && step.with?.ref === '${{ needs.preflight.outputs.product }}')
  assert.equal(stageVerifier?.with?.ref, '${{ github.sha }}')
  assert.equal(stageVerifier?.with?.path, '.release-verifier-checkout')
  assert.equal(stageVerifier?.with?.['persist-credentials'], false)
  assert.equal(productCheckout?.with?.path, undefined)
  assert.ok(copyVerifier && productCheckout)
  assert.ok(signing.indexOf(stageVerifier) < signing.indexOf(copyVerifier))
  assert.ok(signing.indexOf(copyVerifier) < signing.indexOf(productCheckout))
  assert.ok(signing.indexOf(productCheckout) < signing.indexOf(approvedMacos[0]))
  assert.ok(signing.findIndex(step => step.run?.includes('evidence.mjs verify')) < signing.indexOf(approvedMacos[1]))
  assert.ok(signing.indexOf(approvedMacos[0]) < signing.findIndex(step => step.uses?.startsWith('Infisical/')))
  assert.equal(signing.indexOf(approvedMacos[1]) + 1, signing.indexOf(uploaders[0]))
  const draft = signing.find(step => step.uses?.startsWith('softprops/'))
  assert.equal(draft.if, 'inputs.skip_notarization == true')
  assert.equal(draft.with.draft, true)
  const publish = desktop.jobs.publish
  assert.deepEqual(publish.needs, ['preflight', 'macos'])
  assert.equal(publish.if, "github.ref == 'refs/heads/main' && inputs.skip_notarization != true")
  const download = publish.steps.find(step => step.uses?.startsWith('actions/download-artifact'))
  assert.equal(download.with['artifact-ids'], '${{ needs.macos.outputs.candidate-id }}')
  const verify = publish.steps.findIndex(step => step.run?.includes('evidence.mjs verify'))
  const recheck = publish.steps.findIndex(step => step.run?.includes(preflightProof))
  const token = publish.steps.findIndex(step => step.uses?.startsWith('actions/create-github-app-token'))
  const release = publish.steps.findIndex(step => step.uses?.startsWith('softprops/'))
  assert.ok(publish.steps.indexOf(download) < verify && verify < recheck && recheck < token && token < release)
  assert.equal(publish.env.RELEASE_MANIFEST_SHA256, '${{ needs.macos.outputs.manifest-sha256 }}')
  assert.equal(publish.steps[token].with['permission-workflows'], 'write')
  assert.equal(publish.steps[release].with.tag_name, 'desktop-${{ needs.preflight.outputs.version }}')
  assert.equal(publish.steps[release].with.target_commitish, '${{ needs.preflight.outputs.product }}')
  assert.ok(signing.some(step => step.run?.includes('evidence.mjs verify')))
  const checkout = desktop.jobs.macos.steps.find(step => step.with?.path === '.hosted-ui')
  assert.equal(checkout.with.ref, '${{ needs.preflight.outputs.overlay-sha }}')
  assert.equal(checkout.with['persist-credentials'], false)
  assert.equal(checkout.with['ssh-key'], '${{ env.HOSTED_UI_READ_KEY }}')
  assert.equal(checkout.with.token, undefined)
  assert.ok(desktop.jobs.macos.steps.some(step => step.run?.includes('audit "$RUNNER_TEMP/official-packaged-app"')))
  // Verify the sparse-checked-out verifier tree imports cleanly outside the repo workspace.
  const isolated = await mkdtemp(join(tmpdir(), 'release-verifier-'))
  try {
    const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
    const workspace = join(isolated, 'workspace')
    const checkoutDir = join(workspace, stageVerifier.with.path)
    for (const rel of stageVerifier.with['sparse-checkout'].split('\n').map(line => line.trim()).filter(Boolean)) {
      const target = join(checkoutDir, rel)
      await mkdir(dirname(target), { recursive: true })
      await cp(join(repoRoot, rel), target, { recursive: true })
    }
    execFileSync('bash', ['-e', '-c', copyVerifier.run], { cwd: workspace, env: { ...process.env, RUNNER_TEMP: isolated }, stdio: 'pipe' })
    await assert.rejects(stat(checkoutDir))
    execFileSync(process.execPath, ['--input-type=module', '-e', `import { verifyDesktopPromotedWeb } from ${JSON.stringify(join(isolated, 'release-verifier/scripts/release/cloudflare-promoted-web.mjs'))}; if (typeof verifyDesktopPromotedWeb !== 'function') throw Error('missing')`], { cwd: isolated, stdio: 'pipe' })
  } finally {
    await rm(isolated, { force: true, recursive: true })
  }
})

test('active release admission requires a coherent official identity and archived iOS stays closed', async () => {
  for (const [file, job, archived = false] of [
    ['desktop-release', 'preflight'],
    ['mobile-next-ios', 'ios', true],
    ['mobile-next-update', 'update', true],
    ['e2b-official-runtime', 'check'],
    ['e2b-runtime-release', 'recheck'],
    ['e2b-runtime-release', 'cleanup'],
    ['e2b-template', 'build'],
    ['publish-daemon', 'publish'],
  ]) {
    const workflow = yaml.load(await readFile(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), 'utf8'))
    const allowed = new Function('github', 'needs', 'always', 'inputs', 'contains', 'fromJSON', `return ${workflow.jobs[job].if ?? "true"}`)
    for (const repository of ['alexj11324/Mikka', 'aspectly-labs/Mikka', 'foreign/Mikka']) {
      for (const repository_id of ['1427517699', '999']) {
        for (const repository_owner_id of ['183887963', '359279274', '999']) {
          // A listed promoter dispatching (release-promoters.json); the promoter gate itself is tested in release-policy.test.mjs.
          const github = { repository, repository_id, repository_owner_id, ref: 'refs/heads/main', event_name: 'workflow_dispatch',
            actor_id: '183887963', actor: 'alexj11324', triggering_actor: 'alexj11324' }
          const expected = repository_id === '1427517699' && ((repository === 'alexj11324/Mikka' && repository_owner_id === '183887963') || (repository === 'aspectly-labs/Mikka' && repository_owner_id === '359279274'))
          assert.equal(allowed(github, { recheck: { result: 'success', outputs: {} } }, () => true, { phase: 'promote' },
            (list, item) => list.includes(item), JSON.parse), !archived && expected, `${file}:${job}:${JSON.stringify(github)}`)
        }
      }
    }
  }
})
test('native private UI selection rejects unknown owners before reading credentials', async () => {
  for (const [file, job] of [['desktop-release', 'macos'], ['mobile-next-ios', 'ios'], ['mobile-next-update', 'update']]) {
    const workflow = yaml.load(await readFile(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), 'utf8'))
    const steps = workflow.jobs[job].steps
    const check = steps.find(step => step.name === 'Validate the selected private UI owner before credential access')
    assert.ok(check, `${file}: private owner validation is required`)
    assert.ok(steps.indexOf(check) < steps.findIndex(step => step.uses?.startsWith('Infisical/')), file)
    const checkout = steps.find(step => step.with?.path === '.hosted-ui')
    const select = new Function('vars', 'format', `return ${checkout.with.repository.slice(3, -3)}`)
    assert.equal(workflow.env.MIKKA_HOSTED_UI_GITHUB_OWNER, '${{ vars.MIKKA_HOSTED_UI_GITHUB_OWNER }}')
    for (const owner of ['', 'alexj11324', 'aspectly-labs', 'foreign']) {
      for (const uiOwner of ['', 'alexj11324', 'aspectly-labs', 'foreign']) {
        const env = { MIKKA_PRIVATE_GITHUB_OWNER: owner, MIKKA_HOSTED_UI_GITHUB_OWNER: uiOwner }
        const run = () => execFileSync('bash', ['-e', '-c', check.run], { cwd: new URL('../../', import.meta.url), env: { ...process.env, ...env }, stdio: 'pipe' })
        if ((uiOwner || owner) === 'foreign') assert.throws(run, /CI_PRIVATE_REPOSITORY_OWNER_REQUIRED/)
        else {
          run()
          assert.equal(select(env, (_, value) => `${value}/mikka-hosted-ui`), `${uiOwner || owner || 'alexj11324'}/mikka-hosted-ui`)
        }
      }
    }
  }
})
test('daemon metadata follows official Actions identities while fork builds retain the canonical source', async () => {
  const script = await readFile(new URL('../../packages/daemon/scripts/build.mjs', import.meta.url), 'utf8')
  // Exercise only the metadata preflight; do not start a local package build.
  const preflight = script.slice(script.indexOf('const repository ='), script.indexOf('const root ='))
  const select = new Function('process', `${preflight}; return repository`)
  const url = new Function('repository', `return ${script.match(/repository: \{ type: 'git', url: (.+), directory:/)[1]}`)
  assert.equal(url(select({ env: {} })), 'git+https://github.com/alexj11324/Mikka.git')
  for (const [owner, id] of [['alexj11324', '183887963'], ['aspectly-labs', '359279274']]) {
    const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: `${owner}/Mikka`, GITHUB_REPOSITORY_ID: '1427517699', GITHUB_REPOSITORY_OWNER_ID: id }
    assert.equal(url(select({ env })), `git+https://github.com/${owner}/Mikka.git`)
    for (const patch of [{ GITHUB_REPOSITORY: 'foreign/Mikka' }, { GITHUB_REPOSITORY_ID: '1' }, { GITHUB_REPOSITORY_OWNER_ID: id === '183887963' ? '359279274' : '183887963' }]) {
      assert.equal(url(select({ env: { ...env, ...patch } })), 'git+https://github.com/alexj11324/Mikka.git')
    }
  }
})
test('source App routing validates owner and secret path before reads and rejects the wrong App before minting', async t => {
  const directoryPath = await directory(t)
  for (const file of ['cloud-services-ci', 'cloudflare-api-image', 'cloudflare-app-deploy', 'cloudflare-world-deploy', 'marketing-build']) {
    const workflow = yaml.load(await readFile(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), 'utf8'))
    for (const job of Object.values(workflow.jobs)) {
      const steps = job.steps ?? []
      const selector = steps.find(step => step.id === 'source-app')
      if (!selector) {
        assert.ok(!steps.some(step => step.uses?.startsWith('actions/create-github-app-token')), file)
        continue
      }
      const marketing = file === 'marketing-build'
      assert.equal(selector.env.SOURCE_OWNER, marketing ? '${{ steps.website-owner.outputs.owner }}' : "${{ vars.MIKKA_PRIVATE_GITHUB_OWNER || 'alexj11324' }}")
      assert.equal(selector.env.ORG_SECRET_PATH, '${{ vars.MIKKA_ORG_GITHUB_SECRET_PATH }}')
      const reads = steps.filter(step => ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY'].includes(step.with?.['secret-name']))
      assert.equal(reads.length, 2)
      for (const read of reads) {
        assert.ok(steps.indexOf(selector) < steps.indexOf(read), file)
        assert.equal(read.with['secret-path'], '${{ steps.source-app.outputs.secret-path }}')
      }
      const verification = steps.find(step => step.name === 'Verify the selected source App')
      assert.equal(verification.env.EXPECTED_SOURCE_APP_ID, '${{ steps.source-app.outputs.app-id }}')
      assert.ok(reads.every(step => steps.indexOf(step) < steps.indexOf(verification)))
      const tokens = steps.filter(step => step.uses?.startsWith('actions/create-github-app-token'))
      assert.ok(tokens.every(step => steps.indexOf(verification) < steps.indexOf(step)), file)
      for (const [owner, path, expected] of [
        ['alexj11324', '', '4840908'], ['alexj11324', '/unused-fixture', '4840908'],
        ['aspectly-labs', '/isolated-fixture', '5853576'],
        ['aspectly-labs', '', null], ['aspectly-labs', '  ', null],
        ['aspectly-labs', '/fixture\nowner=foreign', null], ['foreign', '/fixture', null],
      ]) {
        const output = join(directoryPath, 'outputs')
        await writeFile(output, '')
        const run = () => execFileSync('bash', ['-e', '-c', selector.run], { env: { PATH: process.env.PATH, SOURCE_OWNER: owner, ORG_SECRET_PATH: path, GITHUB_OUTPUT: output }, stdio: 'pipe' })
        if (!expected) {
          assert.throws(run, /CI_SOURCE_APP_(?:OWNER|SECRET_PATH)_REQUIRED/)
          assert.equal(await readFile(output, 'utf8'), '')
          continue
        }
        run()
        assert.equal(await readFile(output, 'utf8'), `owner=${owner}\nsecret-path=${owner === 'alexj11324' ? '/github' : path}\napp-id=${expected}\n`)
        for (const token of tokens) {
          const ownerExpression = token.with.owner.slice(3, -3).replace('steps.website-owner', "steps['website-owner']")
          const actual = new Function('vars', 'steps', `return ${ownerExpression}`)({ MIKKA_PRIVATE_GITHUB_OWNER: marketing ? 'alexj11324' : owner }, { 'website-owner': { outputs: { owner } } })
          assert.equal(actual, owner)
        }
        for (const appId of ['4840908', '5853576', '']) {
          const verify = () => execFileSync('bash', ['-e', '-c', verification.run], { env: { PATH: process.env.PATH, GITHUB_APP_ID: appId, EXPECTED_SOURCE_APP_ID: expected }, stdio: 'pipe' })
          if (appId === expected) verify()
          else assert.throws(verify, marketing ? /MARKETING_APP_ID_MISMATCH/ : /CI_SOURCE_APP_ID_MISMATCH/)
        }
      }
    }
  }
})
