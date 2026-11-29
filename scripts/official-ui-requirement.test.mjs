import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REQUIRE_OFFICIAL_UI, officialUiRequired, officialUiSkip } from './official-ui-requirement.mjs'
import { followLayerShim, resolveOfficialUiFile } from './official-ui-tree.mjs'

const repository = fileURLToPath(new URL('..', import.meta.url))

test('a present checkout never skips, with or without the requirement', () => {
  for (const value of [undefined, '', '0', '1']) assert.equal(officialUiSkip('/checkout/core', 'x', { [REQUIRE_OFFICIAL_UI]: value }), false)
  assert.throws(() => officialUiSkip('/checkout/core', 'x', { [REQUIRE_OFFICIAL_UI]: 'yes' }), /OFFICIAL_UI_REQUIREMENT_INVALID/, 'an invalid value fails even with the checkout')
})

test('a missing checkout skips with a reason unless the requirement is set', () => {
  for (const value of [undefined, '', ' ', '0']) {
    assert.equal(officialUiRequired({ [REQUIRE_OFFICIAL_UI]: value }), false)
    assert.match(officialUiSkip(null, '.hosted-ui', { [REQUIRE_OFFICIAL_UI]: value }), /^needs the official UI checkout \(\.hosted-ui\)/)
  }
  assert.throws(() => officialUiSkip(null, '.hosted-ui', { [REQUIRE_OFFICIAL_UI]: '1' }), /^Error: OFFICIAL_UI_REQUIRED: MIKKA_REQUIRE_OFFICIAL_UI=1 .*\(\.hosted-ui\)/)
})

test('a malformed requirement fails closed instead of reading as off', () => {
  for (const value of ['true', 'yes', '2']) {
    assert.throws(() => officialUiRequired({ [REQUIRE_OFFICIAL_UI]: value }), /OFFICIAL_UI_REQUIREMENT_INVALID/)
    assert.throws(() => officialUiSkip(null, 'x', { [REQUIRE_OFFICIAL_UI]: value }), /OFFICIAL_UI_REQUIREMENT_INVALID/)
  }
})

// The real helpers in a child process without any checkout: the repository-view one is pointed at a directory that
// does not exist, the overlay ones get no MIKKA_UI_OVERLAY_DIR.
const { NODE_TEST_CONTEXT: _context, MIKKA_UI_OVERLAY_DIR: _dir, MIKKA_UI_OVERLAY_SHA: _sha, [REQUIRE_OFFICIAL_UI]: _required, ...inherited } = process.env
const missing = { ...inherited, MIKKA_UI_OVERLAY_DIR: '.cache/no-official-ui-checkout' }
const helpers = [
  ['scripts/official-ui-tree.mjs', missing],
  ['apps/desktop/scripts/official-ui.mjs', inherited],
  ['apps/frontend/scripts/application-test-build.mjs', inherited],
]
const run = (args, env) => spawnSync(process.execPath, args, { cwd: repository, env, encoding: 'utf8', timeout: 120_000 })
const probe = (module, env) => run(['--input-type=module', '-e', `const { needsOfficialUi } = await import(${JSON.stringify(new URL(module, new URL('..', import.meta.url)).href)}); console.log(JSON.stringify(needsOfficialUi))`], env)

for (const [module, env] of helpers) test(`${module} skips without the checkout and fails when it is required`, () => {
  const skipped = probe(module, env)
  assert.equal(skipped.status, 0, skipped.stderr)
  assert.match(JSON.parse(skipped.stdout.trim().split('\n').at(-1)), /^needs the official UI checkout/)
  const required = probe(module, { ...env, [REQUIRE_OFFICIAL_UI]: '1' })
  assert.notEqual(required.status, 0, 'a required checkout that is missing must not import cleanly')
  assert.match(required.stderr, /OFFICIAL_UI_REQUIRED/)
})

test('a real official-UI test file skips by default and fails under the requirement', () => {
  const file = 'scripts/badge-size-policy.test.mjs'
  const skipped = run(['--test', '--test-reporter=tap', file], missing)
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr)
  assert.match(skipped.stdout, /# SKIP needs the official UI checkout/)
  const required = run(['--test', '--test-reporter=tap', file], { ...missing, [REQUIRE_OFFICIAL_UI]: '1' })
  assert.notEqual(required.status, 0, 'the file must fail, not skip')
  assert.match(required.stdout + required.stderr, /OFFICIAL_UI_REQUIRED/)
  assert.doesNotMatch(required.stdout, /# SKIP/)
})

test('a fixture repository run from another directory is not held to the requirement', () => {
  const tree = new URL('./official-ui-tree.mjs', import.meta.url).href
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `const { needsOfficialUi } = await import(${JSON.stringify(tree)}); console.log(JSON.stringify(needsOfficialUi))`],
    { cwd: fileURLToPath(new URL('./ci/fixtures/', import.meta.url)), env: { ...inherited, [REQUIRE_OFFICIAL_UI]: '1' }, encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, result.stderr)
  assert.match(JSON.parse(result.stdout.trim()), /^needs the official UI checkout/)
})

test('no test skips on a missing official UI checkout on its own', () => {
  // A hand-written skip bypasses the switch: under MIKKA_REQUIRE_OFFICIAL_UI=1 it would still pass by skipping.
  const listed = spawnSync('git', ['ls-files', '-z', '*.test.*'], { cwd: repository, encoding: 'utf8' })
  assert.equal(listed.status, 0, listed.stderr)
  const offenders = []
  for (const file of listed.stdout.split('\0').filter(Boolean)) {
    if (file.startsWith('scripts/official-ui-requirement')) continue
    const source = readFileSync(join(repository, file), 'utf8')
    // Any skip whose reason or condition names the checkout (.hosted-ui, the official UI, the UI overlay), and any
    // test that reads the switch itself instead of officialUiRequired.
    const skipsOnCheckout = /\bskip\s*\(\s*['"`][^'"`]*(?:hosted[- ]?ui|official[- ]ui|ui (?:checkout|overlay))/i.test(source) ||
      /\bskip\s*:\s*[^,}\n]*(?:hosted-ui|MIKKA_UI_OVERLAY_DIR)/.test(source) ||
      // A skip whose reason sits in a variable: the file checks for the checkout and skips, without the switch.
      (/existsSync\([^)]*hosted-ui/.test(source) && /\bskip\b/.test(source) && !/officialUiSkip|needsOfficialUi|officialUi\b/.test(source))
    if (skipsOnCheckout || /\benv(?:\.MIKKA_REQUIRE_OFFICIAL_UI|\[['"]MIKKA_REQUIRE_OFFICIAL_UI['"]\])/.test(source)) offenders.push(file)
  }
  assert.deepEqual(offenders, [], 'route these through officialUiSkip')
})

test('official-ui-tree follows pure core/ re-export shims into ui/, shared/, features/, and routes/', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'mikka-ui-tree-shims-'))
  const hosted = '@hosted'
  try {
    const core = join(fixture, 'core')
    mkdirSync(join(core, 'components/auth'), { recursive: true })
    mkdirSync(join(core, 'renderer'), { recursive: true })
    mkdirSync(join(fixture, 'features/auth'), { recursive: true })
    mkdirSync(join(fixture, 'routes'), { recursive: true })

    const shim = join(core, 'components/auth/reset-password-form.tsx')
    const target = join(fixture, 'features/auth/reset-password-form.tsx')
    writeFileSync(shim, `// Re-export shim\nexport { ResetPasswordForm } from '${hosted}/features/auth/reset-password-form'\n`)
    writeFileSync(target, `import { Button } from '${hosted}/ui/button'\nimport { cn } from '${hosted}/core/lib/utils'\nwindow.history.replaceState(null, '', '/')\n`)
    assert.equal(followLayerShim(shim, fixture, core), target)

    const multiSame = join(core, 'renderer/offline.tsx')
    const routeTarget = join(fixture, 'routes/offline.tsx')
    writeFileSync(multiSame, `export * from '${hosted}/routes/offline'\nexport { default } from '${hosted}/routes/offline'\n`)
    writeFileSync(routeTarget, 'export default function Offline() { return null }\n')
    assert.equal(followLayerShim(multiSame, fixture, core), routeTarget)

    const nonShim = join(core, 'components/auth/custom.tsx')
    writeFileSync(nonShim, `export * from '${hosted}/features/auth/reset-password-form'\nexport const extra = 1\n`)
    assert.equal(followLayerShim(nonShim, fixture, core), nonShim)

    const traversal = join(core, 'components/auth/bad.tsx')
    writeFileSync(traversal, `export * from '${hosted}/features/../../etc/passwd'\n`)
    assert.equal(followLayerShim(traversal, fixture, core), traversal)

    // web/ and components/mikka/ 'use client' shims also follow cleanly into ui/, shared/, features/, routes/
    mkdirSync(join(fixture, 'web/components/coordinator'), { recursive: true })
    mkdirSync(join(fixture, 'components/mikka'), { recursive: true })
    mkdirSync(join(fixture, 'features/coordinator'), { recursive: true })
    mkdirSync(join(fixture, 'shared'), { recursive: true })
    const webShim = join(fixture, 'web/components/coordinator/coordinator-chat.tsx')
    const webTarget = join(fixture, 'features/coordinator/coordinator-chat.tsx')
    writeFileSync(webShim, `'use client'\n\nexport * from '${hosted}/features/coordinator/coordinator-chat'\n`)
    writeFileSync(webTarget, "export function CoordinatorChat() { return null }\n")
    assert.equal(followLayerShim(webShim, fixture), webTarget)
    assert.equal(resolveOfficialUiFile(['routes/coordinator-chat.tsx', 'web/components/coordinator/coordinator-chat.tsx'], fixture), webTarget)

    const mikkaShim = join(fixture, 'components/mikka/swr-defaults.tsx')
    const sharedTarget = join(fixture, 'shared/swr-defaults.tsx')
    writeFileSync(mikkaShim, `'use client'\nexport * from '${hosted}/shared/swr-defaults'\n`)
    writeFileSync(sharedTarget, `import { Link } from '${hosted}/shared/client-runtime/localized-navigation'\nimport { Check } from '${hosted}/ui/icons'\nexport const SWRDefaults = () => null\n`)
    assert.equal(followLayerShim(mikkaShim, fixture), sharedTarget)

    mkdirSync(join(fixture, 'slots'), { recursive: true })
    const slotShim = join(fixture, 'slots/workspace-entry.tsx')
    const slotTarget = join(fixture, 'routes/workspace-entry.tsx')
    writeFileSync(slotShim, `'use client'\nexport * from '${hosted}/routes/workspace-entry'\n`)
    writeFileSync(slotTarget, 'export function Workspace() { return null }\n')
    assert.equal(followLayerShim(slotShim, fixture), slotTarget)

    const tree = new URL('./official-ui-tree.mjs', import.meta.url).href
    const script = `
      import assert from 'node:assert/strict'
      import { officialCoreFiles, readUi, uiExists, uiPath } from ${JSON.stringify(tree)}
      assert.equal(uiPath('components/auth/reset-password-form.tsx'), ${JSON.stringify(target)})
      const text = readUi('components/auth/reset-password-form.tsx')
      assert.match(text, /from '@\\/components\\/ui\\/button'/)
      assert.match(text, /from '@\\/lib\\/utils'/)
      assert.match(text, /history\\.replaceState/)
      // Even without a core/components/swr-defaults.tsx shim, CORE_LAYER_FALLBACKS resolves shared/swr-defaults.tsx
      assert.equal(uiExists('components/swr-defaults.tsx'), true)
      assert.equal(uiPath('components/swr-defaults.tsx'), ${JSON.stringify(sharedTarget)})
      assert.ok(officialCoreFiles().includes('components/swr-defaults.tsx'))
      const sharedText = readUi('components/swr-defaults.tsx')
      assert.match(sharedText, /from '@\\/lib\\/client-runtime\\/localized-navigation'/)
      assert.match(sharedText, /from '@\\/components\\/icons'/)
    `
    const result = run(['--input-type=module', '-e', script], { ...inherited, MIKKA_UI_OVERLAY_DIR: fixture })
    assert.equal(result.status, 0, result.stdout + result.stderr)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
