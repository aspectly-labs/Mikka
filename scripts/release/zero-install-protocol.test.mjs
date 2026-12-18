import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { ensureZeroInstallProtocol, validateZeroInstallProtocol, ZERO_INSTALL_PROTOCOL_MANIFEST } from './zero-install-protocol.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'mikka-zero-install-'))
  for (const file of [ZERO_INSTALL_PROTOCOL_MANIFEST, 'packages/protocol/package.json', 'packages/protocol/src/public-env-names.mjs', 'packages/protocol/src/deployment-id.mjs', 'packages/protocol/src/engineering-sandbox.mjs', 'packages/protocol/src/renderer-actions.mjs', 'packages/protocol/src/release-artifact-hygiene.mjs', 'packages/protocol/src/route-path.mjs', 'packages/protocol/src/subscription-chat-route.mjs', 'packages/protocol/src/internal-api-routes.mjs']) {
    mkdirSync(dirname(join(directory, file)), { recursive: true })
    cpSync(join(root, file), join(directory, file))
  }
  return directory
}

test('the zero-install protocol runfiles closure links the owning package without copying source', async () => {
  const entries = await validateZeroInstallProtocol(root)
  assert.deepEqual(entries.map(entry => `${entry.package}/${entry.export.slice(2)}`), ['@mikka/protocol/public-env-names', '@mikka/protocol/deployment-id', '@mikka/protocol/engineering-sandbox', '@mikka/protocol/renderer-actions', '@mikka/protocol/release-artifact-hygiene', '@mikka/protocol/route-path', '@mikka/protocol/subscription-chat-route', '@mikka/protocol/internal-api-routes'])
  assert.ok(entries[0].link.endsWith('node_modules/@mikka/protocol'))
})

test('zero-install protocol validation fails closed on foreign or incomplete runfiles', () => {
  const missingExport = fixture()
  const manifest = JSON.parse(readFileSync(join(missingExport, 'packages/protocol/package.json'), 'utf8'))
  delete manifest.exports['./public-env-names']
  writeFileSync(join(missingExport, 'packages/protocol/package.json'), JSON.stringify(manifest))
  assert.throws(() => ensureZeroInstallProtocol(missingExport), /does not export/)
  rmSync(missingExport, { recursive: true, force: true })

  const foreign = fixture()
  mkdirSync(dirname(join(foreign, 'node_modules/@mikka/protocol')), { recursive: true })
  symlinkSync(join(foreign, 'packages'), join(foreign, 'node_modules/@mikka/protocol'), 'junction')
  assert.throws(() => ensureZeroInstallProtocol(foreign), /already exists/)
  rmSync(foreign, { recursive: true, force: true })
})


test('zero-install protocol validation follows an existing node_modules symlink used by narrow CI dependency closures', () => {
  const linked = fixture()
  const external = mkdtempSync(join(tmpdir(), 'mikka-zero-install-node-modules-'))
  symlinkSync(external, join(linked, 'node_modules'), 'junction')
  const entries = ensureZeroInstallProtocol(linked)
  assert.equal(entries.length, 8)
  assert.ok(readFileSync(join(external, '@mikka/protocol/package.json'), 'utf8').includes('@mikka/protocol'))
  rmSync(linked, { recursive: true, force: true })
  rmSync(external, { recursive: true, force: true })
})

function workflowJobs(text) {
  const lines = text.split('\n')
  const start = lines.indexOf('jobs:')
  assert.notEqual(start, -1, 'workflow must declare jobs')
  const jobs = new Map()
  let current = null
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]
    if (line && !line.startsWith(' ')) break
    const match = line.match(/^  ([A-Za-z0-9_-]+):\s*$/)
    if (match) {
      current = match[1]
      jobs.set(current, [])
      continue
    }
    if (current) jobs.get(current).push(line)
  }
  return jobs
}

test('zero-install workflows link runfiles before importing protocol-dependent release modules', () => {
  for (const [workflow, consumer] of [
    ['cloud-services-ci.yml', 'scripts/cloudflare-cloud-ci.mjs publish'],
    ['cloudflare-api-image.yml', 'scripts/cloudflare-native-oci'],
    ['engineering-sandbox.yml', 'scripts/engineering-sandbox.mjs'],
    ['marketing-build.yml', 'scripts/cloudflare-marketing-ci.mjs'],
    ['production-smoke.yml', 'scripts/ops/egress-monitor'],
    ['production-smoke.yml', 'scripts/ops/route-probe.mjs'],
    ['mobile-next-ios.yml', 'scripts/cloudflare-native-oci'],
    ['mobile-next-update.yml', 'scripts/cloudflare-native-oci'],
    ['desktop-release.yml', 'scripts/release/cloudflare-promoted-web.mjs'],
    ['e2b-official-runtime.yml', 'scripts/release/cloudflare-promoted-web.mjs'],
    ['e2b-runtime-release.yml', 'scripts/release/cloudflare-promoted-web.mjs'],
    ['factory-visual-evidence-acceptance.yml', 'scripts/acceptance/factory-visual-evidence'],
    ['production-readiness.yml', 'scripts/acceptance/production-readiness.mjs'],
    ['project-decisions-acceptance.yml', 'scripts/acceptance/project-decisions.mjs'],
    ['task-attachment-production.yml', 'scripts/acceptance/task-attachment-release.mjs'],
  ]) {
    const text = readFileSync(join(root, '.github/workflows', workflow), 'utf8')
    const jobs = workflowJobs(text)
    let consumers = 0
    for (const [job, lines] of jobs) {
      const use = lines.findIndex(line => line.includes(consumer))
      if (use === -1) continue
      consumers++
      const before = lines.slice(0, use)
      const linked = before.some(line => line.includes('uses: ./.github/actions/zero-install-protocol'))
      const installed = before.some(line => line.includes('uses: ./.github/actions/pnpm-install') || line.includes('pnpm install --frozen-lockfile'))
      const copiedVerifier = lines[use].includes('$RUNNER_TEMP/release-verifier') && before.some(line => line.includes('release-verifier/scripts/release/zero-install-protocol.mjs'))
      assert.ok(linked || installed || copiedVerifier, `${workflow}:${job} must link protocol runfiles or install workspace dependencies before ${consumer}`)
    }
    assert.ok(consumers > 0, `${workflow} must still consume ${consumer}`)
  }
})

test('Factory links its checked-out daemon after creating the package scope and before the video test', () => {
  const workflow = readFileSync(join(root, '.github/workflows/factory-visual-evidence-acceptance.yml'), 'utf8')
  const steps = workflowJobs(workflow).get('acceptance')
  assert.ok(steps)
  const protocol = steps.findIndex(line => line.includes('uses: ./.github/actions/zero-install-protocol'))
  const daemon = steps.findIndex(line => line.trim() === 'run: ln -sT "$GITHUB_WORKSPACE/packages/daemon" node_modules/@mikka/daemon')
  const video = steps.findIndex(line => line.includes('scripts/acceptance/factory-visual-evidence.test.mjs'))
  assert.ok(protocol >= 0 && protocol < daemon && daemon < video)
})

test('the zero-install protocol action owns the single linker invocation', () => {
  const action = readFileSync(join(root, '.github/actions/zero-install-protocol/action.yml'), 'utf8')
  assert.ok(action.includes('using: composite'))
  assert.ok(action.includes('run: node scripts/release/zero-install-protocol.mjs'))
})

