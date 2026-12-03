import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import postcss from 'postcss'
import { repository } from './application-plugin.mjs'
import { compileApplication as compile, needsOfficialUi, officialUi, uiFixture } from './application-test-build.mjs'
import { sharedStylePlugins } from './shared-styles.mjs'

let sequence = 0
test('the actual Vite graph preserves action arity and the web/native transport separation', async () => {
  const source = 'export { listProjects, listWorkspaceProjects } from "@/app/actions/projects"; export { getArtifact } from "@/app/actions/artifacts"; export { startCardVerification, startPointsPurchase } from "@/lib/billing/verification-client";'
  const windowBefore = globalThis.window
  const fetchBefore = globalThis.fetch
  const workspace = 'bf0f49e9-60ef-42a2-9e46-519b6010d7ef'
  try {
    for (const target of ['web', 'desktop']) {
      const { code, inventory } = await compile(source, target)
      assert.ok(inventory.usedActions.includes('projects.listProjects'))
      assert.ok(inventory.usedActions.includes('billing.startPointsPurchase'))
      assert.deepEqual(inventory.serverModules, [])
      assert.ok(inventory.inputs.every(path => !path.startsWith('app/actions/')))
      const requests = []
      globalThis.window = { location: new URL(target === 'web' ? 'https://app.example/mikka/en' : 'mikka://app/mikka/en') }
      globalThis.fetch = async (url, options) => { requests.push({ url, options }); return Response.json({ version: 1, ok: true, result: null }) }
      const actions = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#vite-contract-${++sequence}`)
      await actions.listProjects('ignored SWR key')
      await actions.listWorkspaceProjects(workspace, 'ignored SWR key')
      await actions.getArtifact('artifact-id', 'ignored extra argument')
      await actions.startCardVerification(workspace)
      await actions.startPointsPurchase(workspace, 25)
      assert.deepEqual(requests.map(request => JSON.parse(request.options.body)), [
        { version: 1, action: 'projects.listProjects', args: [] },
        { version: 1, action: 'projects.listWorkspaceProjects', args: [workspace] },
        { version: 1, action: 'artifacts.getArtifact', args: ['artifact-id'] },
        { version: 1, action: 'billing.startCardVerification', args: [workspace] },
        { version: 1, action: 'billing.startPointsPurchase', args: [workspace, 25] },
      ])
      assert.ok(requests.every(request => request.url === `/mikka/api/${target === 'web' ? '' : 'desktop/'}rpc`))
      assert.ok(requests.every(request => request.options.credentials === (target === 'web' ? 'same-origin' : 'omit')))
      assert.ok(requests.every(request => !Object.hasOwn(request.options.headers, 'authorization')))
    }
  } finally { globalThis.window = windowBefore; globalThis.fetch = fetchBefore }
})

test('actual Vite resolution rejects server runtime and unregistered action consumers before output', async () => {
  for (const source of [
    'import "node:fs"',
    'import "next/headers"',
    'import "server-only"',
    'import "@/lib/auth"',
    // Server translations read the request scope and ship both message catalogs;
    // a component that needs them must import the client entry instead. This
    // names a value and calls it, so the bundler cannot drop the import before
    // resolution.
    'import { getTranslations } from "@/lib/intl/i18n-server"; export const read = () => getTranslations("Common")',
  ]) await assert.rejects(compile(source), /FRONTEND_SERVER_(?:IMPORT|MODULE)/)
  await assert.rejects(compile('export { createIssueForTeam } from "@/app/actions/issues"'), /FRONTEND_ACTION_NOT_ALLOWED: issues.createIssueForTeam/)
})

test('actual emitted CommonJS and ESM syntax themes retain their conditional export semantics', async () => {
  const require = createRequire(import.meta.url)
  const commonjs = require.resolve('react-syntax-highlighter/dist/cjs/styles/prism')
  const esm = require.resolve('react-syntax-highlighter/dist/esm/styles/prism/coldark-dark')
  const expected = require('react-syntax-highlighter/dist/cjs/styles/prism').coldarkDark
  const source = `export { coldarkDark as commonjs } from ${JSON.stringify(commonjs)}; export { default as esm } from ${JSON.stringify(esm)};`
  for (const target of ['web', 'desktop']) {
    const { code } = await compile(source, target)
    const themes = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#syntax-exports-${++sequence}`)
    assert.deepEqual(themes.commonjs, expected)
    assert.deepEqual(themes.esm, expected)
  }
})

test('Vite uses the same existing Lightning CSS color space and neutral mixing as hosted CSS', { skip: needsOfficialUi }, async () => {
  const globalsFile = resolve(officialUi.dir, 'core/app/globals.css')
  const tokensFile = resolve(officialUi.dir, 'styles/tokens.css')
  const globalsCss = await postcss(sharedStylePlugins(repository, { overlay: officialUi })).process(await readFile(globalsFile, 'utf8'), { from: globalsFile })
  const tokensCss = await postcss(sharedStylePlugins(repository, { overlay: officialUi })).process(await readFile(tokensFile, 'utf8'), { from: tokensFile })
  const light = new Map()
  const dark = new Map()
  for (const root of [tokensCss.root, globalsCss.root]) {
    root.walkRules(rule => {
      const sels = rule.selectors.map(s => s.trim())
      const isLight = sels.some(s => s === ':root' || s === ':root:not(.dark)')
      const isDark = sels.some(s => s === '.dark' || s === ':root.dark' || s === ':root')
      if (!isLight && !isDark) return
      for (const node of rule.nodes) {
        if (node.type !== 'decl') continue
        if (isLight) light.set(node.prop, node.value)
        if (isDark) dark.set(node.prop, node.value)
      }
    })
  }
  const resolveTheme = async (prop, map) => {
    let val = map.get(prop)
    for (let hop = 0; hop < 8 && val; hop++) {
      const m = /^var\((--[\w-]+)\)$/.exec(val.trim())
      if (!m) break
      val = map.get(m[1])
    }
    assert.ok(val != null, `unresolved ${prop}`)
    const probe = await postcss(sharedStylePlugins(repository, { overlay: officialUi })).process(`:root { --probe: ${val}; }`, { from: tokensFile })
    let compiled
    probe.root.walkDecls('--probe', node => { compiled = node.value })
    return compiled
  }
  assert.equal(await resolveTheme('--sidebar-primary', light), '#0060e2')
  assert.equal(await resolveTheme('--sidebar', light), '#f2f2f4')
  assert.match(await resolveTheme('--sidebar-primary', dark), /^#(?:5b9aff|87b8ff)$/)
  assert.equal(await resolveTheme('--sidebar', dark), '#0e0e10')
  // Cartesian mixing keeps the primary blue on the neutral sidebar ground.
  assert.match(await resolveTheme('--sidebar-primary-soft', light), /color-mix\(in oklab,\s*var\(--sidebar-primary\)\s*15%,\s*var\(--sidebar\)\)/)
  assert.match(await resolveTheme('--sidebar-primary-soft', dark), /color-mix\(in oklab,\s*var\(--sidebar-primary\)\s*40%,\s*var\(--sidebar\)\)/)
})

test('the application is the checkout\'s core/renderer, every file of it is required, and without a checkout only the headless page builds', async t => {
  const { OVERLAY_APPLICATION, uiOverlay } = await import('../../../lib/ui-overlay.mjs')
  const fixture = await uiFixture({
    'core/renderer/index.tsx': 'globalThis.officialEntry = "official-entry"',
    'core/renderer/platform.tsx': 'export const platform = "desktop-platform"',
    'core/renderer/web/platform.tsx': 'export const platform = "web-platform"',
    'core/renderer/auth-form.tsx': 'export const AuthForm = "desktop-auth-form"',
    'core/components/auth-form.tsx': 'export const AuthForm = "web-auth-form"',
    'features/auth/auth-form.tsx': 'export const AuthForm = "web-4layer-auth-form"',
    'shared/client-runtime/script.tsx': 'export const Script = "web-script"',
  })
  t.after(fixture.cleanup)
  const overlay = fixture.overlay()
  const relDir = relative(repository, fixture.dir).split(sep).join('/')

  const application = 'import "mikka:application"; export const ready = true'
  for (const target of ['web', 'desktop']) {
    const { code, inventory } = await compile(application, target, [], overlay)
    assert.match(code, /official-entry/)
    assert.ok(inventory.inputs.includes(`${relDir}/core/renderer/index.tsx`))
    assert.ok(!inventory.inputs.includes('apps/frontend/src/headless.ts'))
    assert.equal(inventory.headless, undefined)
  }
  const platform = 'export { platform } from "mikka:platform"; export { AuthForm } from "@hosted/core/components/auth-form"'
  assert.match((await compile(platform, 'web', [], overlay)).code, /web-platform[\s\S]*web-auth-form|web-auth-form[\s\S]*web-platform/)
  assert.match((await compile(platform, 'desktop', [], overlay)).code, /desktop-platform[\s\S]*desktop-auth-form|desktop-auth-form[\s\S]*desktop-platform/)
  const layeredPlatform = 'export { platform } from "mikka:platform"; export { AuthForm } from "@hosted/features/auth/auth-form"'
  assert.match((await compile(layeredPlatform, 'web', [], overlay)).code, /web-platform[\s\S]*web-4layer-auth-form|web-4layer-auth-form[\s\S]*web-platform/)
  assert.match((await compile(layeredPlatform, 'desktop', [], overlay)).code, /desktop-platform[\s\S]*desktop-auth-form|desktop-auth-form[\s\S]*desktop-platform/)
  await assert.rejects(compile('export { Script } from "@hosted/shared/client-runtime/script"', 'desktop', [], overlay), /FRONTEND_DESKTOP_REMOTE_SCRIPT_FORBIDDEN/)
  for (const target of ['web', 'desktop']) await assert.rejects(compile('import "@ui-slot/workspace-entry"', target, [], overlay), /UI_SLOT_RETIRED: @ui-slot\/workspace-entry/)

  for (const path of Object.values(OVERLAY_APPLICATION)) {
    const file = join(fixture.dir, path)
    const source = await readFile(file, 'utf8')
    await rm(file)
    assert.throws(() => uiOverlay(repository, { MIKKA_UI_OVERLAY_DIR: fixture.dir }), { message: `UI_OVERLAY_APPLICATION_REQUIRED: ${path}` })
    await writeFile(file, source)
  }

  const headless = { dir: null, application: null }
  const { code, inventory } = await compile(application, 'web', [], headless)
  assert.deepEqual(inventory.inputs.filter(path => !path.endsWith('/contract.ts')), ['apps/frontend/src/headless.ts'])
  assert.equal(inventory.headless, true)
  assert.doesNotMatch(code, /official-entry/)
  await assert.rejects(compile('export { platform } from "mikka:platform"', 'web', [], headless), /FRONTEND_PLATFORM_WITHOUT_UI/)
  await assert.rejects(compile('import "@hosted/core/renderer/app"', 'web', [], headless), /UI_OVERLAY_IMPORT_WITHOUT_OVERLAY/)
  // A desktop test build without the checkout shows the same page; apps/desktop/scripts/build.mjs refuses a production one.
  const desktop = await compile(application, 'desktop', [], headless)
  assert.deepEqual(desktop.inventory.inputs.filter(path => !path.endsWith('/contract.ts')), ['apps/frontend/src/headless.ts'])
})

test('official builds compile @hosted/web and the desktop feature override', async t => {
  const fixture = await uiFixture({
    'web/hooks/use-feature-availability.ts': 'import "posthog-js"; export function useFeatureAvailability() { return "hosted-posthog" }',
    'web/entry.tsx': 'import { useFeatureAvailability } from "@hosted/web/hooks/use-feature-availability"\n'
      + 'import { listProjects } from "@/app/actions/projects"\n'
      + 'export function Workspace() { return { useFeatureAvailability, listProjects } }\n',
  })
  t.after(fixture.cleanup)
  const overlay = fixture.overlay()
  const relDir = relative(repository, fixture.dir).split(sep).join('/')
  const consumer = 'export { Workspace } from "@hosted/web/entry"'
  const external = ['posthog-js', 'react', 'react/jsx-runtime', 'use-intl']
  const webCompiled = await compile(consumer, 'web', external, overlay)
  assert.ok(webCompiled.inventory.usedActions.includes('projects.listProjects'))
  assert.ok(webCompiled.inventory.inputs.includes(`${relDir}/web/entry.tsx`))
  assert.ok(webCompiled.inventory.inputs.includes(`${relDir}/web/hooks/use-feature-availability.ts`))

  const desktopCompiled = await compile(consumer, 'desktop', external, overlay)
  assert.ok(desktopCompiled.inventory.inputs.includes('apps/desktop/src/renderer/feature-availability.ts'))
  assert.ok(!desktopCompiled.inventory.inputs.includes(`${relDir}/web/hooks/use-feature-availability.ts`))
  assert.doesNotMatch(desktopCompiled.code, /hosted-posthog|posthog-js/)
})

test('review sending compiles in the actual browser graph and preserves workspace refusal validation', async t => {
  for (const target of ['web', 'desktop']) await t.test(target, async () => {
    const source = 'export { sendToAgent, ReviewRequestError } from "@/lib/code-review/client"'
    const { code, inventory } = await compile(source, target)
    assert.deepEqual(inventory.serverModules, [])
    assert.ok(inventory.inputs.includes('lib/code-review/send-contract.ts'))
    const client = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#review-send-${++sequence}`)
    const taskId = 'ba04e4d1-73a5-4b1e-b748-e849daab854f'
    const input = {
      reviewRef: { snapshotId: '25d9452b-2bd1-4ea8-92c6-acb4ce926cb4', sourceVersion: 'a'.repeat(64) },
      comments: [], note: 'Preserve the source boundary.', attachedChecks: [],
      idempotencyKey: '3294df79-5e5a-43d9-ab31-cfc85b946e1b',
    }
    const receipt = {
      submissionId: '3caa20bf-c3a4-4167-8fd8-af8cc30fa02c', reviewRef: input.reviewRef, state: 'blocked',
      agent: { batchId: 'db47abc7-6c83-45ae-9f1e-24ab0ec5f791', destination: 'agent', state: 'prepared',
        sourceVersion: input.reviewRef.sourceVersion, revision: 1, delivery: null },
      github: null, error: 'workspace_request_expired',
    }
    const fetchBefore = globalThis.fetch
    const requests = []
    let reply = receipt
    try {
      globalThis.fetch = async (url, options) => {
        requests.push({ url, options })
        return Response.json(reply, { status: 409 })
      }
      assert.deepEqual(await client.sendToAgent(taskId, input), { kind: 'blocked', receipt })
      assert.equal(requests[0].url, `/mikka/api/tasks/${taskId}/review/send`)
      assert.equal(requests[0].options.method, 'POST')
      assert.deepEqual(JSON.parse(requests[0].options.body), input)
      reply = { ...receipt, error: 'unknown_workspace_failure' }
      await assert.rejects(client.sendToAgent(taskId, input), client.ReviewRequestError)
      assert.equal(requests.length, 2)
    } finally { globalThis.fetch = fetchBefore }
  })
})

test('official builds compile @hosted/shared/hooks/use-feature-availability and swap both specifier and relative imports on desktop', async t => {
  const fixture = await uiFixture({
    'shared/hooks/use-feature-availability.ts': 'import "posthog-js"; export function useFeatureAvailability() { return "hosted-shared-posthog" }',
    'shared/relative-consumer.ts': 'export { useFeatureAvailability as useRelativeFeature } from "./hooks/use-feature-availability"\n',
    'routes/entry.tsx': 'import { useFeatureAvailability } from "@hosted/shared/hooks/use-feature-availability"\n'
      + 'import { useRelativeFeature } from "@hosted/shared/relative-consumer"\n'
      + 'import { listProjects } from "@/app/actions/projects"\n'
      + 'export function Workspace() { return { useFeatureAvailability, useRelativeFeature, listProjects } }\n',
  })
  t.after(fixture.cleanup)
  const overlay = fixture.overlay()
  const relDir = relative(repository, fixture.dir).split(sep).join('/')
  const consumer = 'export { Workspace } from "@hosted/routes/entry"'
  const external = ['posthog-js', 'react', 'react/jsx-runtime', 'use-intl']

  const webCompiled = await compile(consumer, 'web', external, overlay)
  assert.ok(webCompiled.inventory.usedActions.includes('projects.listProjects'))
  assert.ok(webCompiled.inventory.inputs.includes(`${relDir}/routes/entry.tsx`))
  assert.ok(webCompiled.inventory.inputs.includes(`${relDir}/shared/hooks/use-feature-availability.ts`))

  const desktopCompiled = await compile(consumer, 'desktop', external, overlay)
  assert.ok(desktopCompiled.inventory.inputs.includes('apps/desktop/src/renderer/feature-availability.ts'))
  assert.ok(!desktopCompiled.inventory.inputs.includes(`${relDir}/shared/hooks/use-feature-availability.ts`))
  assert.doesNotMatch(desktopCompiled.code, /hosted-shared-posthog|posthog-js/)
})

test('official builds route both cn and @/lib/utils to overlay/lib/utils.ts while headless keeps the public helper', async t => {
  const fixture = await uiFixture({
    'lib/utils.ts': 'export function cn(...inputs: unknown[]) { return ["overlay-cn", ...inputs].join(" ") }\n',
    'routes/cn-consumer.tsx': 'import { cn as pkgCn } from "cn"\n'
      + 'import { cn as aliasCn } from "@/lib/utils"\n'
      + 'export const sample = () => [pkgCn("text-ui", "text-muted-foreground"), aliasCn("text-title", "text-text-primary")]\n',
  })
  t.after(fixture.cleanup)
  const overlay = fixture.overlay()
  const relDir = relative(repository, fixture.dir).split(sep).join('/')
  const consumer = 'export { sample } from "@hosted/routes/cn-consumer"'

  for (const target of ['web', 'desktop']) {
    const compiled = await compile(consumer, target, [], overlay)
    assert.ok(compiled.inventory.inputs.includes(`${relDir}/lib/utils.ts`), `${target} resolves to overlay/lib/utils.ts`)
    assert.ok(!compiled.inventory.inputs.includes('lib/utils.ts'), `${target} does not pull parent lib/utils.ts`)
    const mod = await import(`data:text/javascript;base64,${Buffer.from(compiled.code).toString('base64')}#overlay-cn-${target}-${++sequence}`)
    assert.deepEqual(mod.sample(), [
      'overlay-cn text-ui text-muted-foreground',
      'overlay-cn text-title text-text-primary',
    ])
  }

  const headless = { dir: null, application: null }
  const headlessCompiled = await compile('export { cn } from "@/lib/utils"', 'web', [], headless)
  assert.ok(headlessCompiled.inventory.inputs.includes('lib/utils.ts'), 'headless keeps public lib/utils.ts')
  assert.ok(!headlessCompiled.inventory.inputs.includes(`${relDir}/lib/utils.ts`))
})
