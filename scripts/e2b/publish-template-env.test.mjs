import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { api, assertConservation, assertReleaseEvidence, pairEnv } from './publish-template-env.mjs'
import { readRuntimeReport, reportDigest, templateModels } from './runtime-report.mjs'

const SHA = 'a'.repeat(40), COMMIT = 'b'.repeat(40)
const report = harness => ({ harness, installed: true, version: null, models: ['fixture-model'] })
const MODELS = { desktop: [report('claude_code'), report('codex')], claude: [report('claude_code')], codex: [report('codex')] }
const TEMPLATES = { desktop: 'tpl-desktop', claude: 'tpl-claude', codex: 'tpl-codex' }
const PROOF = { entries: 100, sha256: 'd'.repeat(64) }
const POLICY_SHA = createHash('sha256').update(readFileSync(new URL('./e2b-finalization-files.json', import.meta.url))).digest('hex')
const conservation = kind => ({ before: PROOF, after: PROOF, finalization: {
  kind, policySha256: POLICY_SHA, before: PROOF, after: PROOF, originalBefore: PROOF, originalAfter: PROOF, providerChanges: [],
} })
const ROOT_CA = '/usr/local/share/ca-certificates/e2b-ca.crt'
// Desktop is official-only artifact 13538924302; Claude is the d63 fresh-scan
// failure (42326876749 / 128264238545), not by itself a production gate pass.
// Codex is the official-only ready/fresh observation in run 42670291715.
const ROOT_CA_ROTATIONS = {
  desktop: ['7177f680c9c87f91ff9ab72a4409511cc4781d7c3dc549f302bfa17bd973b6b9', '88a5a279fec06a155bf9de1dd28abc93aae0f17db5f9febe69d5e25b15f8ff4d'],
  claude: ['fd1175201e861f159f0d6ae42523b0f5d754ade8a36d105e8b7110b180101862', '21899698fbaa1da5314e42bc049b146f16cddb2e7540822b2a15f009f8342996'],
  codex: ['713ed37b92f312cf89345677c1d7f413c55b38ca0c1c636ce0fecc672d08ed9a', '545244c4bc7f902ed9a6d843dd6ccaed08d0a59bbfc1b60064bd0278e026da5a'],
}
const EVIDENCE = { sourceCommit: COMMIT, workerSha: SHA,
  templates: Object.fromEntries(Object.entries(TEMPLATES).map(([kind, templateId]) => [kind, {
  templateId, buildId: `build-${kind}`, baseTemplate: kind, preinstalled: true, public: true, buildStatus: 'ready',
  conservation: conservation(kind), models: MODELS[kind],
}])) }

test('startup configuration reads stay on the team API and report only the status on HTTP failure', async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(url.origin, 'https://api.vercel.com')
    assert.ok(url.searchParams.get('teamId'))
    assert.equal(init.method ?? 'GET', 'GET')
    assert.equal(init.body, undefined)
    assert.equal(init.headers.authorization, 'Bearer fixture')
    assert.equal(init.redirect, 'error')
    return new Response('private-response-marker', { status: 503 })
  }
  const options = { token: 'fixture', fetchImpl, method: 'POST', body: [{ key: 'unexpected' }] }
  await assert.rejects(api('/env', options), { message: 'vercel_api_http_503 GET /env' })
  await assert.rejects(api('https://example.invalid/env', options), /api_origin_invalid/)
})

test('the producer verifies the complete release file and exports only the runtime settings', t => {
  const dir = mkdtempSync(join(tmpdir(), 'publication-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'release.json'), evidence = structuredClone(EVIDENCE)
  for (const [kind, row] of Object.entries(evidence.templates)) row.name = `mikka-${COMMIT.slice(0, 12)}-123-2-${kind}`
  evidence.subscriptionAcceptance = { fixture: true }
  evidence.templates.claude.conservation.providerManifest = Array.from({ length: 5000 }, (_, index) => ({ path: `official/file-${index}`, sha256: 'd'.repeat(64) }))
  const bytes = Buffer.from(JSON.stringify(evidence) + '\n')
  assert.ok(bytes.length > 310446, 'the full report exceeds the original environment payload limit')
  writeFileSync(path, bytes)
  const expected = { sha256: reportDigest(bytes), workerSha: SHA, sourceCommit: COMMIT, runId: '123', runAttempt: '2' }
  const releaseEvidence = readRuntimeReport(path, expected)
  const input = { releaseEvidence, templates: TEMPLATES, sourceSha: SHA, sourceCommit: COMMIT, models: templateModels(releaseEvidence) }
  assert.deepEqual(input.releaseEvidence, evidence)
  assert.deepEqual(input.models, MODELS)
  assert.doesNotThrow(() => assertReleaseEvidence(input))
  const { MIKKA_CLOUD_TEMPLATE_MODELS: catalogue, ...settings } = Object.fromEntries(pairEnv(input).map(({ key, value }) => [key, value]))
  assert.deepEqual(settings, { E2B_BYO_COMPUTER_TEMPLATE: TEMPLATES.desktop, E2B_CLAUDE_TEMPLATE: TEMPLATES.claude,
    E2B_CODEX_TEMPLATE: TEMPLATES.codex, MIKKA_CLOUD_WORKER_SHA: SHA })
  const parsed = JSON.parse(catalogue)
  assert.equal(parsed.sourceCommit, COMMIT)
  assert.equal(parsed.workerSha, SHA)
  for (const [kind, templateId] of Object.entries(TEMPLATES))
    assert.deepEqual(parsed.templates[kind], { templateId, baseTemplate: kind, preinstalled: true, models: MODELS[kind] })
  assert.doesNotMatch(catalogue, /providerManifest|subscriptionAcceptance/)
  assert.throws(() => readRuntimeReport(path, { ...expected, runAttempt: '3' }), /attempt_mismatch/)
  assert.throws(() => readRuntimeReport(path, { ...expected, sha256: 'c'.repeat(64) }), /digest_mismatch/)
  assert.throws(() => assertReleaseEvidence({ ...input, templates: { ...TEMPLATES, codex: 'other' } }), /template_invalid/)
})

test('publication emits every verified task hardware tier and refuses inconsistent reports', () => {
  const releaseEvidence = structuredClone(EVIDENCE)
  for (const row of Object.values(releaseEvidence.templates)) {
    Object.assign(row, { machineSize: 'medium', cpuCount: 2, memoryMB: 8192 })
  }
  releaseEvidence.machineVariants = ['claude', 'codex'].map(kind => ({
    ...releaseEvidence.templates[kind], templateId: `tpl-${kind}-small`, machineSize: 'small', cpuCount: 1, memoryMB: 4096,
  }))
  const input = { releaseEvidence, templates: TEMPLATES, models: MODELS, sourceSha: SHA, sourceCommit: COMMIT }
  assert.doesNotThrow(() => assertReleaseEvidence(input))
  const env = Object.fromEntries(pairEnv(input).map(({ key, value }) => [key, value]))
  const catalogue = JSON.parse(env.MIKKA_CLOUD_TEMPLATE_MODELS)
  assert.deepEqual(catalogue.machineVariants.find(row => row.kind === 'codex' && row.size === 'small'),
    { kind: 'codex', size: 'small', templateId: 'tpl-codex-small', cpuCount: 1, memoryMB: 4096 })
  assert.equal(catalogue.machineVariants.length, 5)
  releaseEvidence.machineVariants[0].memoryMB = 8192
  assert.throws(() => assertReleaseEvidence(input), /variant_hardware_invalid/)
  releaseEvidence.machineVariants.pop()
  releaseEvidence.machineVariants[0].memoryMB = 4096
  assert.throws(() => assertReleaseEvidence(input), /default_variants_missing/)
})

test('conservation requires both strict installation and exact provider-only finalization changes', () => {
  const proof = conservation('claude')
  proof.finalization.providerChanges.push({ path: '/.e2b', before: { sha256: 'a'.repeat(64) }, after: { sha256: 'b'.repeat(64) } })
  assert.doesNotThrow(() => assertConservation(proof, 'claude'))
  for (const mutate of [
    value => { delete value.finalization },
    value => { value.after = { ...PROOF, sha256: 'e'.repeat(64) } },
    value => { value.finalization.providerChanges[0].path = '/usr/local/bin/codex' },
    value => { value.finalization.providerChanges[0] = { path: '/.e2b', before: { uid: 0 }, after: { uid: 1000 } } },
    value => { value.finalization.providerChanges[0] = { path: '/usr/local/share/e2b/ssl-certs.tar', before: { mode: 420 }, after: { mode: 438 } } },
    value => { value.finalization.originalBefore = { ...PROOF, sha256: 'e'.repeat(64) } },
  ]) {
    const invalid = structuredClone(proof); mutate(invalid)
    assert.throws(() => assertConservation(invalid, 'claude'), /runtime_release_conservation_invalid/)
  }
})

for (const [kind, [beforeSha, afterSha]] of Object.entries(ROOT_CA_ROTATIONS)) {
  test(`${kind} exact root CA rotation permits only finalization with an unchanged installation proof`, () => {
    for (const modeChanged of [false, true]) {
      const proof = conservation(kind)
      proof.finalization.originalAfter = { ...PROOF, sha256: 'e'.repeat(64) }
      proof.finalization.providerChanges = [{ path: ROOT_CA, kind: 'file',
        before: { sha256: beforeSha, ...(modeChanged ? { mode: 420 } : {}) },
        after: { sha256: afterSha, ...(modeChanged ? { mode: 511 } : {}) } }]
      assert.doesNotThrow(() => assertConservation(proof, kind))
      const invalid = structuredClone(proof)
      invalid.after = proof.finalization.originalAfter
      assert.throws(() => assertConservation(invalid, kind), /runtime_release_conservation_invalid/)
    }
  })
}

test('exact root CA publication rules preserve metadata and reject other certificate or CLI paths', () => {
  const [beforeSha, afterSha] = ROOT_CA_ROTATIONS.desktop
  const forbidden = [
    { before: { uid: 0 }, after: { uid: 1000 } },
    { before: { gid: 0 }, after: { gid: 1000 } },
    { before: { mode: 420 }, after: { mode: 438 } },
    { before: { kind: 'file', sha256: beforeSha, target: null }, after: { kind: 'link', sha256: null, target: '/opt/mikka/replaced.crt' } },
    { before: { kind: 'file', sha256: beforeSha, target: null }, after: { kind: 'link', sha256: null, target: ROOT_CA } },
    { before: { kind: 'file', sha256: beforeSha }, after: { kind: 'directory', sha256: null } },
  ]
  for (const kind of ['claude', 'desktop', 'codex']) {
    for (const fields of forbidden) {
      const proof = conservation(kind)
      proof.finalization.providerChanges = [{ path: ROOT_CA, kind: 'file', ...fields }]
      assert.throws(() => assertConservation(proof, kind), /runtime_release_conservation_invalid/)
    }
    for (const path of ['/usr/local/share/ca-certificates/unobserved.crt', '/usr/local/share/ca-certificates/e2b-ca.crt.backup',
      '/etc/ssl/certs/unobserved.crt', '/usr/local/bin/claude', '/usr/local/bin/codex']) {
      const proof = conservation(kind)
      proof.finalization.providerChanges = [{ path, kind: 'file', before: { sha256: beforeSha }, after: { sha256: afterSha } }]
      assert.throws(() => assertConservation(proof, kind), /runtime_release_conservation_invalid/)
    }
    for (const side of ['before', 'after']) {
      for (const value of [null, '', 'f'.repeat(63), 'g'.repeat(64), 'A'.repeat(64), 123]) {
        const proof = conservation(kind)
        const change = { path: ROOT_CA, kind: 'file', before: { sha256: beforeSha }, after: { sha256: afterSha } }
        change[side].sha256 = value
        proof.finalization.providerChanges = [change]
        assert.throws(() => assertConservation(proof, kind), /runtime_release_conservation_invalid/)
      }
    }
  }
  const codex = conservation('codex')
  codex.finalization.providerChanges = [{ path: ROOT_CA, kind: 'file', before: { sha256: beforeSha }, after: { sha256: afterSha } }]
  assert.doesNotThrow(() => assertConservation(codex, 'codex'))
  codex.finalization.providerChanges[0] = { path: ROOT_CA, kind: 'file', before: { mode: 420 }, after: { mode: 493 } }
  assert.throws(() => assertConservation(codex, 'codex'), /runtime_release_conservation_invalid/)
})

test('Codex observed root CA mode-only finalization does not require a simultaneous digest change', () => {
  const proof = conservation('codex')
  proof.finalization.originalAfter = { ...PROOF, sha256: 'e'.repeat(64) }
  // The official pre_finalization -> ready pair keeps the same 713ed37b digest.
  // The producer reports only changed fields; its outer kind is the original kind.
  proof.finalization.providerChanges = [{ path: ROOT_CA, kind: 'file', before: { mode: 420 }, after: { mode: 511 } }]
  assert.doesNotThrow(() => assertConservation(proof, 'codex'))
})

for (const [kind, path, entryKind, beforeMode] of [
  ['claude', '/usr/local/share/e2b', 'directory', 493],
  ['codex', ROOT_CA, 'file', 420],
]) {
  test(`${kind} finalization requires the policy's original ${entryKind} kind`, () => {
    const proof = conservation(kind)
    proof.finalization.originalAfter = { ...PROOF, sha256: 'e'.repeat(64) }
    proof.finalization.providerChanges = [{ path, kind: entryKind, before: { mode: beforeMode }, after: { mode: 511 } }]
    assert.doesNotThrow(() => assertConservation(proof, kind))
    for (const invalidKind of [undefined, null, 'link', entryKind === 'file' ? 'directory' : 'file', 1]) {
      const invalid = structuredClone(proof)
      if (invalidKind === undefined) delete invalid.finalization.providerChanges[0].kind
      else invalid.finalization.providerChanges[0].kind = invalidKind
      assert.throws(() => assertConservation(invalid, kind), /runtime_release_conservation_invalid/,
        `reject original kind ${String(invalidKind)}`)
    }
  })
}

test('certificate conversion proof fixes the original bytes and exact link target', () => {
  const certificate = JSON.parse(readFileSync(new URL('./e2b-certificate-relinks.json', import.meta.url)))
    .find(row => row.templates.includes('claude') && !row.providerRoot)
  const proof = conservation('claude')
  proof.finalization.providerChanges = [{ path: certificate.path, kind: 'file',
    before: { kind: 'file', mode: 420, sha256: certificate.sha256, target: null },
    after: { kind: 'link', mode: 511, sha256: null, target: certificate.target }, resolvedSha256: certificate.sha256 }]
  assert.doesNotThrow(() => assertConservation(proof, 'claude'))
  for (const mutate of [
    row => { row.after.target = '/opt/mikka/replaced.crt' },
    row => { row.resolvedSha256 = 'a'.repeat(64) },
    row => { delete row.resolvedSha256 },
    row => { row.path = '/etc/ssl/certs/unobserved.pem' },
    row => { row.before.sha256 = 'a'.repeat(64) },
  ]) {
    const invalid = structuredClone(proof); mutate(invalid.finalization.providerChanges[0])
    assert.throws(() => assertConservation(invalid, 'claude'), /runtime_release_conservation_invalid/)
  }
})

test('pair validation still rejects short worker SHA, odd or missing template IDs and unmeasured harnesses', () => {
  assert.throws(() => pairEnv({ templates: TEMPLATES, sourceSha: 'abc1234' }), /source_sha_invalid/)
  assert.throws(() => pairEnv({ templates: { ...TEMPLATES, claude: 'a/b' }, sourceSha: SHA }), /template_id_invalid claude/)
  assert.throws(() => pairEnv({ templates: { desktop: 'tpl1', claude: 'tpl2' }, sourceSha: SHA }), /template_id_invalid codex/)
  assert.throws(() => pairEnv({ templates: TEMPLATES, sourceSha: SHA }), /template_models_invalid/)
  assert.throws(() => pairEnv({ templates: TEMPLATES, sourceSha: SHA, models: { ...MODELS, desktop: [report('codex')] } }), /template_models_missing desktop claude_code/)
})

test('release evidence binds the source, models, conservation proof and public candidates', () => {
  for (const [mutate, error] of [
    [value => { value.sourceCommit = SHA }, /runtime_release_source_invalid/],
    [value => { value.workerSha = COMMIT }, /runtime_release_source_invalid/],
    [value => { value.templates.codex.models[0].models = ['unmeasured-model'] }, /runtime_release_models_invalid codex/],
    [value => { value.templates.desktop.conservation.after = { ...PROOF, sha256: 'e'.repeat(64) } }, /runtime_release_conservation_invalid desktop/],
    [value => { value.templates.codex.public = false }, /runtime_release_template_invalid codex/],
  ]) {
    const releaseEvidence = structuredClone(EVIDENCE)
    mutate(releaseEvidence)
    assert.throws(() => assertReleaseEvidence({ releaseEvidence, templates: TEMPLATES, sourceSha: SHA, sourceCommit: COMMIT, models: MODELS }), error)
  }
})
