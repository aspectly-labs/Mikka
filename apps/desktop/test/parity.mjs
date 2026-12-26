import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { publishedActions } from '@mikka/protocol/renderer-actions'
import { chromium } from '@playwright/test'
import { acquireTestAccounts, auditEvidence } from '../../../scripts/test-accounts/session.mjs'
import { loadEnvironment } from '../../../scripts/test-accounts/environment.mjs'
import { createParityFixtures } from './parity-fixtures.mjs'
import { compareImages, screenshot } from './parity-images.mjs'
import { createCaptureClock, installCaptureClock } from './parity-clock.mjs'
import { launchElectron } from './electron-launch.mjs'
import { signInBundledAccount } from './bundled-sign-in.mjs'
import { closeElectron, stopLocalDaemons } from './native-cleanup.mjs'
import { captureNativeResources } from './native-resources.mjs'
import { captureGeneratedWorkspaceName } from './generated-workspace-name.mjs'
import { assertNativeViewport, assertViewportPng, setNativeViewport } from './native-viewport.mjs'
import { authDiagnosticRoute, nativeDiagnosticFailure, readNativeAuthDiagnostics, startNativeAuthDiagnostics, stopNativeAuthDiagnostics } from './native-auth-diagnostics.mjs'
import { observeReads, pageReadRequirements, pageReady, selectParityWorkspace } from './parity-page-ready.mjs'
import { isolatedCatalogScenario, settingsReadRequirements, settingsReady, settingsSections } from './parity-settings-ready.mjs'
import { waitForNativeDevice } from './native-device-ready.mjs'

// A real production backend and one leased dataset serve both modes. These
// screenshots exercise application routes, components and RPCs; there are no
// response routes, fake auth hooks, component previews or browser UI substitutes.
const root = fileURLToPath(new URL('../../..', import.meta.url))
const environment = await loadEnvironment()
const mode = process.env.MIKKA_DESKTOP_PARITY_MODE ?? 'desktop'
assert.ok(['desktop', 'web-capture'].includes(mode), 'Unknown parity mode')
const isolatedCatalog = isolatedCatalogScenario(process.argv.slice(2), environment, mode, process.env)
const output = resolve(process.env.MIKKA_DESKTOP_EVIDENCE ?? '.cache/desktop-evidence',
  isolatedCatalog ? 'parity-isolated-no-skills-identity' : 'parity')
const started = Date.now()
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const manifest = resolve(process.env.MIKKA_TEST_APP_DIR ?? process.cwd(), '.output/public/mikka/renderer-manifest.json')
const actions = publishedActions(JSON.parse(await readFile(manifest, 'utf8')))
const harness = createHash('sha256')
for (const file of [
  'parity', 'parity-fixtures', 'generated-workspace-name', 'parity-images', 'parity-clock',
  'native-viewport', 'native-auth-diagnostics', 'parity-reader-defaults', 'parity-reads', 'parity-page-ready',
  'parity-settings-ready', 'native-device-ready', 'native-document', 'bundled-sign-in', 'bundled-session',
  'browser-handoff', '../../../scripts/acceptance/read-action-transport',
]) harness.update(await readFile(new URL(file + '.mjs', import.meta.url)))
const report = {
  ...(isolatedCatalog && { scenario: 'isolated-no-skills-identity' }),
  version: 1, mode, appRevision: environment.deploymentSha, harnessRevision: revision,
  harnessSha256: harness.digest('hex'),
  environmentId: environment.id, database: environment.database.name, origin: environment.origin,
  viewport: { width: 1440, height: 900 }, colorThreshold: 0, maximumChangedRatio: 0.001,
  timeZone: 'UTC',
  captureClock: createCaptureClock(started, process.env.MIKKA_DESKTOP_CAPTURE_TIME),
  nativeViewports: [],
  themes: ['light', 'dark'], masksAllowed: ['timestamps'], excludedDesktopOnly: [], startedAt: new Date(started).toISOString(), screens: [],
}
await mkdir(output, { recursive: true })
let scope
let fixtures
let nativeResources
let generatedWorkspaceName
let systemBrowser
let webBrowser
const applications = new Set()
const nativeTimeZoneSessions = new Map()
const profiles = []
const pendingImages = new Map()
const errors = []
let passed = false
let cleaned = false
let cleanupError
let stage = 'prepare'

async function launch(mode) {
  stage = `launch-${mode}`
  // Both modes use the same real local daemon/device. Their Chromium session
  // partitions remain separate, and only one app owns this profile at a time.
  const profile = profiles[0] ?? join(tmpdir(), `mikka-parity-${process.pid}-${started}`)
  if (!profiles.length) profiles.push(profile)
  const application = await launchElectron({
    ...(process.env.MIKKA_DESKTOP_EXECUTABLE ? { executablePath: process.env.MIKKA_DESKTOP_EXECUTABLE } : {}),
    args: process.env.MIKKA_DESKTOP_EXECUTABLE ? [] : [join(root, 'apps/desktop')],
    cwd: root,
    env: { ...process.env, MIKKA_DESKTOP_RENDERER: mode, MIKKA_USER_DATA_DIR: profile },
    timeout: 90_000,
  })
  applications.add(application)
  const page = await application.firstWindow({ timeout: 90_000 })
  stage = `renderer-ready-${mode}`
  page.setDefaultTimeout(45_000)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  page.on('pageerror', error => errors.push({ mode, name: error.name }))
  await page.waitForLoadState('domcontentloaded')
  // Initial hosted navigation may still be redirecting to sign-in after the
  // first DOMContentLoaded. Wait for the real anonymous or signed-in surface
  // before reading its viewport; keep all dimension assertions unchanged.
  const initialSurface = page.locator('input[type="email"]').or(page.getByRole('button', { name: '切换工作区', exact: true }))
  await initialSurface.first().waitFor()
  const base = mode === 'bundled' ? 'mikka://app/mikka' : `${environment.origin}${environment.basePath}`
  const fingerprint = await page.evaluate(async url => (await import(url)).rendererBuild, `${base}/renderer-build.js`)
  assert.match(fingerprint, /^[a-f0-9]{64}$/, 'A packaged comparison needs the actual renderer fingerprint')
  report.nativeRendererBuilds ??= {}
  if (report.nativeRendererBuilds[mode]) assert.equal(report.nativeRendererBuilds[mode], fingerprint)
  report.nativeRendererBuilds[mode] = fingerprint
  if (mode === 'bundled') await page.waitForFunction(() => Boolean(window.mikka?.bundled))
  else assert.equal(new URL(page.url()).origin, environment.origin, 'Hosted comparison must use the attested backend')
  stage = `viewport-${mode}`
  const nativeViewport = await setNativeViewport(application, page, report.viewport)
  // Keep the public CDP session attached until this app closes. The same UTC
  // reader defaults are exercised by the ordinary web comparison context.
  const timeZoneSession = await page.context().newCDPSession(page)
  await timeZoneSession.send('Emulation.setTimezoneOverride', { timezoneId: report.timeZone })
  nativeTimeZoneSessions.set(application, timeZoneSession)
  const actualTimeZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  assert.equal(actualTimeZone, report.timeZone)
  report.nativeViewports.push({ mode, ...nativeViewport, timeZone: { method: 'cdp_timezone_override', actual: actualTimeZone } })
  await assertNativeViewport(page, report.viewport)
  // Anonymous capture navigates and reloads after this point, so the shared
  // provider's first render in every captured document sees the fixed Date.
  await installCaptureClock(page, report.captureClock)
  return { mode, application, page, base }
}

async function closeTarget(target) {
  stage = `close-${target.mode}`
  await closeElectron(target.application)
  applications.delete(target.application)
  nativeTimeZoneSessions.delete(target.application)
}

async function go(target, suffix = '/') {
  await scope?.assertActive()
  const href = target.base + suffix
  await target.page.goto(href, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  if (suffix.startsWith('/settings?')) {
    await target.page.getByLabel('搜索设置').waitFor()
  } else {
    await target.page.getByRole('button', { name: '切换工作区', exact: true }).waitFor()
  }
}

async function theme(target, value) {
  stage = `theme-${target.mode}-${value}`
  // Apply the ordinary persisted appearance preference to each renderer
  // partition. A hosted auth redirect can replace its document after native
  // readiness: Playwright retries this idempotent predicate in the new context.
  await target.page.waitForFunction(value => {
    localStorage.setItem('mikka:appearance', value)
    return localStorage.getItem('mikka:appearance') === value
  }, value)
  await target.page.emulateMedia({ colorScheme: value, reducedMotion: 'reduce' })
  await target.page.reload({ waitUntil: 'domcontentloaded' })
  await target.page.waitForFunction(value => getComputedStyle(document.documentElement).colorScheme === value, value)
}

async function pair(name, appearance, targets, open, check) {
  const key = `${appearance}/${name}`
  const images = pendingImages.get(key) ?? new Map()
  for (const target of targets) {
    stage = `capture-${target.mode}-${name}`
    await open(target)
    if (name !== 'offline') assert.equal(await target.page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), appearance)
    assert.ok(!images.has(target.mode), 'Each native mode is captured once per screen')
    await assertNativeViewport(target.page, report.viewport)
    assert.equal(await target.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), report.timeZone)
    const captured = await screenshot(target.page, join(output, `${appearance}-${name}-${target.mode}.png`))
    await check?.(target)
    assertViewportPng(captured.bytes, report.viewport)
    images.set(target.mode, captured)
  }
  pendingImages.set(key, images)
  if (!images.has('hosted') || !images.has('bundled')) return
  const comparison = await compareImages(images.get('hosted'), images.get('bundled'), join(output, `${appearance}-${name}-diff.png`))
  pendingImages.delete(key)
  const result = { name, theme: appearance, ...comparison }
  report.screens.push(result)
  await writeFile(join(output, 'parity.json'), `${JSON.stringify(report, null, 2)}\n`)
  console.log(`${comparison.passed ? 'PASS' : 'FAIL'} ${appearance}/${name}: ${(comparison.changedRatio * 100).toFixed(5)}% pixels${comparison.maskGeometryMatches ? '' : '; mask geometry differs'}`)
}

async function offlinePairs(targets) {
  const portProbe = createServer()
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve))
  const closedPort = portProbe.address().port
  await new Promise(resolve => portProbe.close(resolve))
  async function network(target, blocked) {
    // Chromium performs the real failed connection. Only these isolated app
    // sessions use the closed proxy; the shared backend and lease stay live.
    await target.application.evaluate(async ({ BrowserWindow, session }, { mode, blocked, port }) => {
      const window = BrowserWindow.getAllWindows()[0]
      const transport = mode === 'bundled' ? session.fromPartition('persist:mikka-dev-bundled-backend') : window.webContents.session
      await transport.setProxy(blocked
        ? { proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' }
        : { mode: 'direct' })
      await transport.closeAllConnections()
      if (blocked) await transport.clearCache()
    }, { mode: target.mode, blocked, port: closedPort })
  }
  for (const appearance of report.themes) {
    for (const target of targets) await theme(target, appearance)
    try {
      await pair('offline', appearance, targets, async target => {
        await network(target, true)
        await target.page.reload({ waitUntil: 'domcontentloaded' }).catch(error => {
          if (target.mode !== 'hosted' || !/ERR_(?:PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED)/.test(error.message)) throw error
        })
        if (target.mode === 'hosted') {
          await target.page.waitForURL('file:**/offline.html?**')
          await target.page.getByRole('status').waitFor()
        } else await target.page.getByRole('alert').filter({ hasText: '连接失败，请重试' })
          .getByRole('button', { name: '重试', exact: true }).waitFor()
        assert.equal(new URL(target.page.url()).protocol, target.mode === 'hosted' ? 'file:' : 'mikka:')
      })
    } finally {
      for (const target of targets) await network(target, false)
      for (const target of targets) await go(target)
    }
  }
}

async function authenticateHosted(hosted) {
  const state = JSON.parse(await readFile(scope.owner.storageStatePath, 'utf8'))
  // Hosted fallback remains a normal web session. Bundled receives no cookies;
  // its session goes through the actual browser/loopback/PKCE implementation.
  await hosted.application.evaluate(async ({ BrowserWindow }, { cookies, origin }) => {
    // Electron uses its explicitly named window session, which need not be
    // Playwright's default browser context. Seed only the hosted window.
    const partition = BrowserWindow.getAllWindows()[0].webContents.session
    for (const cookie of cookies) await partition.cookies.set({
      url: `${origin}${cookie.path}`, name: cookie.name, value: cookie.value,
      domain: cookie.domain, path: cookie.path, secure: cookie.secure, httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite === 'None' ? 'no_restriction' : cookie.sameSite?.toLowerCase(),
      ...(cookie.expires > 0 ? { expirationDate: cookie.expires } : {}),
    })
    await partition.cookies.flushStore()
  }, { cookies: state.cookies, origin: environment.origin })
  await selectFixtureWorkspace(hosted)
}

async function authenticateBundled(bundled) {
  stage = 'bundled-auth-browser'
  systemBrowser = await chromium.launch({ headless: true })
  const browserResponses = []
  const observeResponse = response => {
    if (browserResponses.length < 200) browserResponses.push({ at: Date.now(), route: authDiagnosticRoute(response.url()), status: response.status() })
  }
  await startNativeAuthDiagnostics(bundled.application, { profile: profiles[0], ownerId: scope.owner.userId, serverUrl: environment.origin + environment.basePath })
  try {
    const identity = await signInBundledAccount({
      application: bundled.application, page: bundled.page, browser: systemBrowser,
      account: scope.owner, scope, origin: environment.origin, observeResponse,
      mark: phase => { stage = 'bundled-' + phase },
    })
    assert.deepEqual(Object.keys(identity.session), ['id'])
  } catch (error) {
    report.authFailure = { stage, error: nativeDiagnosticFailure(error), browserResponses,
      main: await readNativeAuthDiagnostics(bundled.application).catch(() => ({ available: false })) }
    throw error
  } finally {
    await stopNativeAuthDiagnostics(bundled.application)
  }
  await systemBrowser.close(); systemBrowser = undefined
  stage = 'bundled-auth-workspace'
  await selectFixtureWorkspace(bundled)
}

async function selectFixtureWorkspace(target) {
  await go(target)
  await selectParityWorkspace(target.page, fixtures.fixture, scope.owner.userId)
  await coordinatorReady(target.page)
}

async function coordinatorReady(page) {
  await page.getByRole('region', { name: '聊天消息', exact: true }).getByText('Review the desktop workspace, including conversations, tasks, artifacts and settings.', { exact: true }).waitFor()
}

function screens(fixture) {
  const route = (name, path, ready) => ({ name, open: async target => { await go(target, path); if (ready) await ready(target.page) } })
  const matrix = [
    { name: 'workspace-link', open: async target => {
      await target.page.goto(`${target.base}/w/${fixture.workspaceSlug}`, { waitUntil: 'domcontentloaded' })
      await target.page.waitForURL(url => [environment.basePath, environment.basePath + '/'].includes(url.pathname))
      // The last selected tab persists across themes, including Settings.
      await target.page.getByRole('navigation', { name: '工作区', exact: true })
        .getByRole('button', { name: 'Coordinator', exact: true }).click()
      await coordinatorReady(target.page)
    } },
    ...['task', 'task-thread'].map(name => route(name, '/?view=tasks', async page => {
      await page.locator('[data-slot="task-row"]').getByRole('button')
        .filter({ hasText: fixture.issueIdentifier }).filter({ hasText: fixture.issueTitle }).click()
    })),
    route('all-threads', '/?view=threads'),
    route('bot-thread-list', `/?view=bot:${fixture.bot}`),
    ...['thread', 'artifact-library', 'artifact-markdown', 'artifact-html'].map(name => route(name, '/?view=thread:' + fixture.thread)),
    route('pulls', '/?view=pulls'),
    route('automations', '/?view=automations'),
    route('new-thread', '/?view=new'),
    route('list', '/?view=tasks', page => page.locator('[data-slot="task-row"]')
      .filter({ hasText: fixture.issueIdentifier }).filter({ hasText: fixture.issueTitle }).waitFor()),
    route('suggestions', '/?view=suggestions'),
    route('new-task', '/?view=tasks', async page => {
      await page.getByRole('button', { name: '新建任务', exact: true }).click()
      await page.getByRole('dialog').getByLabel('交给 Bot').click()
      await page.getByRole('option', { name: fixture.botName, exact: true }).click()
    }),
    ...Object.keys(settingsSections).map(id => route('settings-' + id, '/settings?section=' + id, async page => {
      if (id === 'bots') await page.locator('.settings-shell').getByRole('button', { name: '配置 ' + fixture.botName, exact: true }).click()
    })),
  ]
  assert.equal(new Set(matrix.map(screen => screen.name)).size, matrix.length, 'Every parity screen needs a unique evidence name')
  return matrix.map(screen => ({ ...screen, open: async target => {
    const section = screen.name.startsWith('settings-') ? screen.name.slice('settings-'.length) : null
    const requirements = section ? settingsReadRequirements(section, fixture, isolatedCatalog ? target.base : undefined) : pageReadRequirements(screen.name, fixture)
    for (const { action } of requirements) if (action) assert.ok(actions.has(action), `Renderer did not publish ${action}`)
    const readsFinished = observeReads(target.page, requirements, environment.basePath)
    await screen.open(target)
    if (section) {
      const status = await readsFinished()
      await settingsReady(target.page, section, fixture, status)
      if (status.catalogUnavailable) (report.catalogReads ??= []).push({ mode: target.mode, ...status.catalogUnavailable })
    } else {
      await pageReady(target.page, screen.name, fixture)
      await readsFinished()
    }
  } }))
}

function publicScreens(fixture) {
  return [
    { name: 'shared-markdown', token: fixture.markdownToken, ready: async page => {
      await page.getByRole('heading', { level: 1, name: fixture.artifactTitle, exact: true }).waitFor()
      await page.locator('main article').getByText('The workspace shares its components with the web application.').waitFor()
    } },
    { name: 'shared-html', token: fixture.htmlToken, ready: async page => {
      await page.getByRole('heading', { level: 1, name: fixture.htmlTitle, exact: true }).waitFor()
      await page.frameLocator('main iframe').getByRole('heading', { name: 'Desktop review', exact: true }).waitFor()
    } },
    { name: 'shared-missing', token: 'mks_missing-desktop-review', ready: page => page.getByRole('alert').filter({ hasText: '分享链接不可用或已过期。' }).waitFor() },
  ].map(({ name, token, ready }) => ({ name, open: async target => {
    // Public capability links are exercised before either app receives a
    // leased session. Tokens are recorded only in the private evidence scanner.
    try { await target.page.goto(`${target.base}/a/${token}`, { waitUntil: 'domcontentloaded' }) }
    catch { throw new Error(`Public artifact navigation failed: ${name}`) }
    await ready(target.page)
  } }))
}

try {
  stage = 'acquire-lease'
  scope = await acquireTestAccounts({ runId: `parity-${started}`, workerId: 'desktop-parity', requestId: `parity-${started}`, ttlMs: 300_000 })
  if (mode === 'desktop') {
    stage = 'capture-generated-workspace-name'
    generatedWorkspaceName = await captureGeneratedWorkspaceName(scope)
  }
  stage = 'create-fixtures'
  fixtures = await createParityFixtures(scope)
  report.fixtureEpoch = fixtures.fixture.epoch
  stage = 'capture-native-baseline'
  if (mode === 'desktop') nativeResources = await captureNativeResources(scope)
  if (mode === 'web-capture') {
    webBrowser = await chromium.launch({ headless: true })
    const context = await webBrowser.newContext({ viewport: report.viewport, deviceScaleFactor: 1, reducedMotion: 'reduce', timezoneId: 'UTC' })
    const page = await context.newPage()
    await installCaptureClock(page, report.captureClock)
    page.setDefaultTimeout(45_000)
    page.on('pageerror', error => errors.push({ mode: 'web', name: error.name }))
    const target = { mode: 'web', page, base: `${environment.origin}${environment.basePath}` }
    async function capture(name, appearance, open, check) {
      stage = `capture-web-${name}`
      await open(target)
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), appearance)
      assert.equal(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), report.timeZone)
      const filename = `${appearance}-${name}-web.png`
      const result = await screenshot(page, join(output, filename), { identities: fixtures.fixture.dynamicIdentityEmails })
      await check?.(target)
      assertViewportPng(result.bytes, report.viewport)
      report.screens.push({ name, theme: appearance, filename, masks: result.masks, sha256: createHash('sha256').update(result.bytes).digest('hex') })
      await writeFile(join(output, 'parity.json'), `${JSON.stringify(report, null, 2)}\n`)
      console.log(`CAPTURE ${appearance}/${name}`)
    }
    for (const appearance of report.themes) {
      await page.goto(`${target.base}/sign-in`, { waitUntil: 'domcontentloaded' })
      await theme(target, appearance)
      await capture('sign-in', appearance, async () => { await page.locator('input[type="email"]').waitFor() })
      for (const screen of publicScreens(fixtures.fixture)) await capture(screen.name, appearance, screen.open)
    }
    await context.addCookies(JSON.parse(await readFile(scope.owner.storageStatePath, 'utf8')).cookies)
    await selectFixtureWorkspace(target)
    const matrix = screens(fixtures.fixture)
    report.requiredScreens = ['sign-in', ...publicScreens(fixtures.fixture).map(screen => screen.name), ...matrix.map(screen => screen.name)]
    for (const appearance of report.themes) {
      await theme(target, appearance)
      for (const screen of matrix) await capture(screen.name, appearance, screen.open, screen.check)
    }
    assert.deepEqual(errors, [], 'Web capture must have no uncaught page errors')
    assert.equal(report.screens.length, report.requiredScreens.length * report.themes.length)
    passed = true
  } else {
    const matrix = screens(fixtures.fixture)
    report.requiredScreens = ['sign-in', ...publicScreens(fixtures.fixture).map(screen => screen.name), ...matrix.map(screen => screen.name), 'offline']
    report.nativeModeOrder = ['hosted-anonymous', 'bundled-anonymous', 'bundled-authenticated', 'hosted-authenticated']
    report.nativeProfiles = 1
    async function captureAnonymous(target) {
      for (const appearance of report.themes) {
        await target.page.goto(`${target.base}/sign-in`, { waitUntil: 'domcontentloaded' })
        await theme(target, appearance)
        await pair('sign-in', appearance, [target], async () => { await target.page.locator('input[type="email"]').waitFor() })
        for (const screen of publicScreens(fixtures.fixture)) await pair(screen.name, appearance, [target], screen.open)
      }
    }
    async function captureAuthenticated(target) {
      stage = `native-device-${target.mode}`
      await waitForNativeDevice(target, { scope, profile: profiles[0], record: value => { (report.nativeDeviceChecks ??= []).push(value) } })
      for (const appearance of report.themes) {
        await theme(target, appearance)
        for (const screen of matrix) await pair(screen.name, appearance, [target], screen.open, screen.check)
      }
      await offlinePairs([target])
    }
    // Anonymous screens precede the native vault login. Close only the window
    // between modes; the shared daemon is drained once, after all captures.
    const anonymousHosted = await launch('hosted')
    await captureAnonymous(anonymousHosted)
    await closeTarget(anonymousHosted)
    const bundled = await launch('bundled')
    await captureAnonymous(bundled)
    await authenticateBundled(bundled)
    await captureAuthenticated(bundled)
    await closeTarget(bundled)
    const hosted = await launch('hosted')
    await authenticateHosted(hosted)
    await captureAuthenticated(hosted)
    await closeTarget(hosted)
    assert.deepEqual(errors, [], 'The reused renderer must have no uncaught page errors')
    assert.equal(pendingImages.size, 0, 'Every native screenshot needs its corresponding mode')
    assert.equal(report.screens.length, report.requiredScreens.length * report.themes.length, 'Every screen must be captured in both themes')
    assert.equal(report.screens.filter(screen => !screen.passed).length, 0, 'Every screenshot must differ by at most 0.1% with identical dynamic-mask geometry')
    passed = true
  }
} catch (error) {
  report.failure = { stage, error: nativeDiagnosticFailure(error) }
  throw error
} finally {
  const failedCleanup = error => {
    cleanupError ??= error
    report.cleanupFailures ??= []
    if (report.cleanupFailures.length < 8) report.cleanupFailures.push({ stage, error: nativeDiagnosticFailure(error) })
  }
  let closed = true
  const failedClose = error => { closed = false; failedCleanup(error) }
  stage = 'close-browser'
  await systemBrowser?.close().catch(failedClose)
  await webBrowser?.close().catch(failedClose)
  stage = 'close-applications'
  for (const application of [...applications].reverse()) await closeElectron(application).catch(failedClose)
  nativeTimeZoneSessions.clear()
  let drained = profiles.length === 0
  if (closed && profiles.length) {
    stage = 'drain-profiles'
    try { drained = (await stopLocalDaemons(profiles)).profilesStopped } catch (error) { failedCleanup(error) }
  }
  if (closed && drained) {
    try {
      stage = 'cleanup-native-resources'
      if (nativeResources) report.nativeCleanup = await nativeResources.cleanup({ drained: true })
      stage = 'cleanup-fixtures'
      if (fixtures) { await fixtures.cleanup(); cleaned = true }
      if (cleaned && report.nativeCleanup?.cleaned === true && generatedWorkspaceName) {
        stage = 'cleanup-generated-workspace-name'
        try { await generatedWorkspaceName.restore({ drained: true }) }
        finally { report.workspaceNameCleanup = generatedWorkspaceName.read() }
      }
    } catch (error) { failedCleanup(error) }
  }
  // The pool re-fingerprints both users. A visual mismatch can release a clean
  // pair only after exact cleanup; unknown or leftover writes quarantine it.
  stage = 'release-lease'
  try { if (scope) await scope.release({ outcome: cleaned && !cleanupError ? 'clean' : 'dirty' }) } catch (error) { failedCleanup(error) }
  if (!cleanupError) for (const profile of profiles) await rm(profile, { recursive: true, force: true })
  report.result = passed && !cleanupError ? 'passed' : 'failed'
  report.cleanup = cleanupError ? 'failed' : cleaned ? 'passed' : 'not-created'
  if (cleanupError) report.cleanupError = nativeDiagnosticFailure(cleanupError)
  report.finishedAt = new Date().toISOString()
  report.pageErrors = errors
  await writeFile(join(output, 'parity.json'), `${JSON.stringify(report, null, 2)}\n`)
  await auditEvidence([output], { environment })
}
if (cleanupError) throw cleanupError
