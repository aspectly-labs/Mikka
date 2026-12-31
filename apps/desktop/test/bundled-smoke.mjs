import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { chromium } from '@playwright/test'
import { launchElectron } from './electron-launch.mjs'
import { prepareLinuxRepositoryDialog, verifyLinuxRepositoryDialog } from './native-repository-picker.mjs'
import { closeElectron, stopLocalDaemons } from './native-cleanup.mjs'
import { captureNativeResources } from './native-resources.mjs'
import { observeAccountRelease } from './account-release-observer.mjs'
import { captureGeneratedWorkspaceName } from './generated-workspace-name.mjs'
import { waitForBundledSession } from './bundled-session.mjs'
import { selectBundledServer } from './native-document.mjs'
import { continueInSystemBrowser, openAppLink } from './browser-handoff.mjs'
import { nativeCleanupFailure, recordNativeCleanup } from './native-auth-diagnostics.mjs'
import { acquireTestAccounts, auditEvidence } from '../../../scripts/test-accounts/session.mjs'
import { loadEnvironment } from '../../../scripts/test-accounts/environment.mjs'

// This is real production-build/DB acceptance. No test auth endpoint, browser
// cookie injection into the bundled renderer, provider response mock or trace.
const root = fileURLToPath(new URL('../../..', import.meta.url))
const environment = await loadEnvironment()
const output = resolve(process.env.MIKKA_DESKTOP_EVIDENCE ?? '.cache/desktop-evidence')
const started = Date.now()
await mkdir(output, { recursive: true })
const evidence = {
  version: 1, revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  environmentId: environment.id, origin: environment.origin, database: environment.database.name,
  startedAt: new Date(started).toISOString(), checks: [],
}
const check = name => { evidence.checks.push({ name, result: 'passed' }); console.log(`PASS ${name}`) }
const nativeErrors = []
const profile = join(tmpdir(), `mikka-bundled-${process.pid}-${started}`)
let application
let browser
let scope
let nativeResources
let releaseObserver
let generatedWorkspaceName
let passed = false
let failure
let selfHosted
let page

const rendered = target => target.waitForFunction(() => document.documentElement.dataset.mikkaHeadless === 'true'
  ? Boolean(document.querySelector('h1')?.textContent?.trim() && document.querySelector('p')?.textContent?.trim())
  : Boolean(document.querySelector('#root input[name=email]')))

/** A port nothing listens on, for the unreachable probe. */
async function unusedPort() {
  const server = createServer()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const { port } = server.address()
  await new Promise(done => server.close(done))
  return port
}

/** A signed-out loopback server for discovery, configuration and stream disposal. */
async function startDiscoveryStub() {
  let configReads = 0
  const streams = []
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://stub').pathname
    if (path === '/mikka/api/desktop/discovery') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ name: 'Acceptance self-hosted', version: 'acceptance', edition: 'community', basePath: '/mikka', desktopProtocol: { min: 0, max: 1 }, signIn: { google: false, github: false, email: true } }))
    } else if (path === '/mikka/api/desktop/config') {
      configReads++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ googleEnabled: false, githubEnabled: false, emailEnabled: true }))
    } else if (path === '/mikka/api/agents/eve/v1/session/wrun_smoke/stream') {
      streams.push(response)
      response.writeHead(200, { 'content-type': 'application/x-ndjson' })
      response.write('{"ready":true}\n')
    } else if (path === '/mikka/api/desktop/rpc') {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ version: 1, ok: false, error: { code: 'desktop_session_expired' } }))
    } else { response.writeHead(404); response.end() }
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const address = `http://127.0.0.1:${server.address().port}`
  return { address, url: `${address}/mikka`, configReads: () => configReads, streams,
    close: () => new Promise(done => { server.close(done); server.closeAllConnections() }) }
}

try {
  scope = await acquireTestAccounts({ runId: `desktop-${started}`, workerId: 'bundled-smoke', requestId: `desktop-${started}`, ttlMs: 300_000 })
  releaseObserver = await observeAccountRelease(scope)
  generatedWorkspaceName = await captureGeneratedWorkspaceName(scope)
  nativeResources = await captureNativeResources(scope, { readerDefaults: true })
  const picker = process.env.MIKKA_TEST_X11_DIRECTORY_DIALOG === '1' ? await prepareLinuxRepositoryDialog(profile) : null
  application = await launchElectron({
    ...(process.env.MIKKA_DESKTOP_EXECUTABLE ? { executablePath: process.env.MIKKA_DESKTOP_EXECUTABLE } : {}),
    args: process.env.MIKKA_DESKTOP_EXECUTABLE ? [] : [join(root, 'apps/desktop')],
    cwd: root,
    env: { ...process.env, TZ: 'UTC', ...(picker ? { XDG_CONFIG_HOME: picker.config } : {}), MIKKA_DESKTOP_RENDERER: 'bundled', MIKKA_USER_DATA_DIR: profile },
    timeout: 90_000,
  })
  page = await application.firstWindow({ timeout: 90_000 })
  page.setDefaultTimeout(30_000)
  page.on('pageerror', error => nativeErrors.push(error.name))
  await page.waitForLoadState('domcontentloaded')
  await page.waitForFunction(() => Boolean(window.mikka?.bundled))
  assert.equal(new URL(page.url()).protocol, 'mikka:')
  assert.equal(new URL(page.url()).hostname, 'app')
  const boundary = await page.evaluate(() => ({
    require: typeof window.require, process: typeof window.process,
    runtime: window.mikka.app.runtime, auth: typeof window.mikka.auth,
    cookies: document.cookie, flavor: window.mikka.app.flavor,
    mainFrame: window.top === window,
  }))
  assert.deepEqual(boundary, {
    require: 'undefined', process: 'undefined', runtime: 'electron', auth: 'undefined',
    cookies: '', flavor: 'dev', mainFrame: true,
  })
  check('packaged local origin and isolated renderer')
  if (picker) {
    await verifyLinuxRepositoryDialog(page, picker)
    check('Linux system directory picker selects nested Git roots with origin and upstream, and cancels through native IPC')
  }

  const csp = await page.evaluate(async () => (await fetch(location.href)).headers.get('content-security-policy'))
  assert.ok(csp?.includes("default-src 'none'"))
  assert.ok(csp.includes("object-src 'none'"))
  assert.ok(!csp.includes("'unsafe-eval'"))
  const blocked = await page.evaluate(async () => {
    try { await fetch('https://example.com/desktop-boundary'); return false } catch { return true }
  })
  assert.equal(blocked, true)
  check('local document CSP blocks external renderer fetches')

  await rendered(page)
  // A build without the official UI checkout shows apps/frontend/src/headless.ts, which renders text and reads
  // nothing. The shell around it is what this repository owns; the official renderer's own reads are covered
  // where it is built in (hosted Electron CI).
  const headless = await page.evaluate(() => document.documentElement.dataset.mikkaHeadless === 'true')
  evidence.renderer = headless ? 'headless' : 'official'

  // #1557: the sign-in page's server. A self-hosted one is accepted only after
  // a probe; choosing it reloads the page, and the page's server and its
  // signed-out reads follow; choosing the built-in server comes back.
  const builtIn = `${environment.origin}/mikka`
  assert.equal(await page.evaluate(() => window.mikka.app.serverUrl), builtIn)
  const initialServer = await page.evaluate(() => window.mikka.bundled.server.state())
  assert.equal(initialServer.current.url, builtIn)
  assert.equal(initialServer.current.cloud, builtIn === 'https://app.aspectlylabs.com/mikka')
  assert.ok(initialServer.servers.some(server => server.cloud && server.url === 'https://app.aspectlylabs.com/mikka'))
  selfHosted = await startDiscoveryStub()
  const closedPort = await unusedPort()
  assert.equal((await page.evaluate(address => window.mikka.bundled.server.probe(address), `http://127.0.0.1:${closedPort}`)).status, 'unreachable')
  assert.equal((await page.evaluate(() => window.mikka.bundled.server.probe('http://example.com'))).status, 'https_required')
  const ownProbe = await page.evaluate(address => window.mikka.bundled.server.probe(address), builtIn)
  // Before #1556 the local server has no discovery read and is an older Mikka.
  assert.ok(['ok', 'server_update_required'].includes(ownProbe.status), ownProbe.status)
  evidence.builtInDiscovery = ownProbe.status
  assert.equal(await page.evaluate(url => window.mikka.bundled.server.select(url).then(() => 'selected', () => 'refused'), selfHosted.url), 'refused')
  const probed = await page.evaluate(address => window.mikka.bundled.server.probe(address), selfHosted.address)
  assert.equal(probed.status, 'ok')
  assert.equal(probed.server.url, selfHosted.url)
  assert.equal(probed.server.name, 'Acceptance self-hosted')
  // Main may reload before evaluate replies; bind selection to its next completed document.
  await selectBundledServer(page, selfHosted.url, selfHosted.url)
  await rendered(page)
  if (headless) {
    // Use the same public configuration endpoint as the shared login page,
    // made here explicitly through the same renderer transport: main must send it to the chosen server.
    const before = selfHosted.configReads()
    const read = await page.evaluate(async () => {
      const response = await fetch('/mikka/api/desktop/config', { cache: 'no-store', credentials: 'omit' })
      return { status: response.status, body: await response.json() }
    })
    assert.deepEqual(read, { status: 200, body: { googleEnabled: false, githubEnabled: false, emailEnabled: true } })
    assert.equal(selfHosted.configReads(), before + 1, 'the renderer transport must reach the chosen server')
  } else {
    for (let attempt = 0; attempt < 100 && selfHosted.configReads() === 0; attempt++) await new Promise(done => setTimeout(done, 100))
    assert.ok(selfHosted.configReads() > 0, 'the signed-out page must read the chosen server')
  }
  // Keep one reader alive at the same URL. Neither cancellation should close
  // its connection until switching servers replaces the document.
  const live = await page.waitForFunction(async () => {
    const open = async signal => {
      const response = await fetch('/mikka/api/agents/eve/v1/session/wrun_smoke/stream', { signal, cache: 'no-store' })
      const reader = response.body.getReader()
      if (!response.ok || (await reader.read()).done) throw new Error('Expected a live Eve stream')
      return reader
    }
    const active = await open()
    const controller = new AbortController()
    await open(controller.signal)
    controller.abort()
    const cancelled = await open()
    await cancelled.cancel()
    return active
  }, undefined, { timeout: 10_000 })
  assert.equal(selfHosted.streams.length, 3)
  const [active, aborted, cancelled] = selfHosted.streams
  const waitForClose = async stream => {
    if (!stream.closed) await once(stream, 'close', { signal: AbortSignal.timeout(5_000) })
  }
  await Promise.all([waitForClose(aborted), waitForClose(cancelled)])
  assert.equal(active.closed, false)
  await selectBundledServer(page, builtIn, builtIn)
  await waitForClose(active)
  await live.dispose()
  await rendered(page)
  check('aborting, cancelling and reloading a streamed response release its backend connection')
  check(`server choice: probe states, probed-only selection, the ${headless ? 'renderer transport' : 'signed-out page'} follows the chosen server and returns`)
  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ timezoneId: 'UTC', storageState: scope.owner.storageStatePath })
  const systemBrowser = await context.newPage()

  // Observe the real system-browser handoff. The browser carries the leased
  // user's ordinary session; begin/return/PKCE exchange all execute normally.
  // This verifies handoff/reuse, not a new external Google/GitHub challenge.
  await application.evaluate(({ shell }) => {
    globalThis.__mikkaAcceptanceExternal = null
    shell.openExternal = async url => { globalThis.__mikkaAcceptanceExternal = url }
  })
  const handoff = page.evaluate(() => window.mikka.bundled.signIn({ provider: 'google', next: '/', locale: 'en' }))
  // Observe rejection while waiting, avoiding an unhandled promise on failure.
  let handoffError
  handoff.catch(error => { handoffError = error })
  let external
  for (let attempt = 0; attempt < 100; attempt++) {
    if (handoffError) throw new Error('Desktop handoff failed before browser navigation', { cause: handoffError })
    external = await application.evaluate(() => globalThis.__mikkaAcceptanceExternal)
    if (external) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(external, 'main must open the system browser')
  assert.equal(new URL(external).origin, environment.origin)
  const appLink = await continueInSystemBrowser(systemBrowser, external)
  await handoff
  const publicSession = await waitForBundledSession(page, scope.owner.userId)
  assert.equal(publicSession.user.id, scope.owner.userId)
  assert.deepEqual(Object.keys(publicSession.session), ['id'])
  await scope.recordResource({ type: 'session', id: publicSession.session.id, ownerId: scope.owner.userId })
  check(`system browser ${headless ? 'follows the signed-in account\'s continue link' : 'shows the signed-in account'}, then loopback and single-use PKCE session handoff`)
  assert.match(appLink ?? '', /^mikka-dev-auth:\/\/auth\/done\?id=[A-Za-z0-9_-]{32,64}$/)
  check('the callback page opens the Dev build\'s own app link')
  if (process.platform === 'darwin' && process.env.MIKKA_DESKTOP_EXECUTABLE) {
    assert.equal(await openAppLink(application, appLink, process.env.MIKKA_DESKTOP_EXECUTABLE), true, 'the app link must bring the hidden app to the front')
    check('opening the app link brings the packaged app to the front')
  }

  const state = await readFile(scope.owner.storageStatePath, 'utf8')
  const secrets = JSON.parse(state).cookies.map(cookie => cookie.value).filter(Boolean)
  const rendererState = await page.evaluate(async () => ({
    cookie: document.cookie, local: { ...localStorage }, session: { ...sessionStorage },
    auth: await window.mikka.bundled.session(),
  }))
  for (const value of secrets) assert.ok(!JSON.stringify(rendererState).includes(value), 'browser credential reached renderer state')
  assert.equal(rendererState.cookie, '')
  check('no browser session credential in renderer-accessible state')

  await page.evaluate(() => window.mikka.notifications.setBadge(3))
  await page.evaluate(() => window.mikka.notifications.setBadge(0))
  const rejected = await page.evaluate(async () => {
    try { await window.mikka.notifications.show({ id: '', kind: 'awaiting', title: '', body: '', href: 'https://evil.example' }); return false } catch { return true }
  })
  assert.equal(rejected, true)
  const native = await page.evaluate(async () => ({ device: await window.mikka.device.status(), quota: await window.mikka.quota.get() }))
  assert.ok(['online', 'offline', 'connecting'].includes(native.device.status))
  assert.ok(Array.isArray(native.quota.quotas))
  check('native badge, payload validation, device and quota bridge')

  await page.goto('mikka://app/mikka/settings?section=computers', { waitUntil: 'domcontentloaded' })
  // A build without the official UI checkout shows the page that says so (apps/frontend/src/headless.ts); the shell
  // around it is what this repository owns, and the devices page is checked where the official UI is built in.
  // Whether this build has the official UI was read once the first page rendered; reading the marker again right after
  // domcontentloaded would race the application's dynamic import.
  if (headless) {
    await rendered(page)
    assert.equal(nativeErrors.length, 0, `renderer uncaught errors: ${nativeErrors.join(',')}`)
    check('settings deep link reaches the renderer (no official UI in this build)')
  } else {
    await page.getByRole('heading', { name: /^(?:Devices|设备)$/ }).waitFor({ state: 'visible' })
    assert.equal(nativeErrors.length, 0, `renderer uncaught errors: ${nativeErrors.join(',')}`)
    check('settings deep link and shared devices page')
  }

  await page.evaluate(() => window.mikka.bundled.signOut())
  assert.equal(await page.evaluate(() => window.mikka.bundled.session()), null)
  check('sign-out clears the main-owned session')
  passed = true
} catch (error) {
  failure = error
  // Screenshots only on failure: CI keeps no picture of a passing view.
  if (page && !page.isClosed()) await page.screenshot({ path: join(output, 'failure.png'), animations: 'disabled', timeout: 10_000 }).catch(() => {})
} finally {
  const cleanupErrors = []
  evidence.cleanupStages = []
  const cleanup = (stage, action) => recordNativeCleanup(stage, action, evidence.cleanupStages)
  const failedCleanup = error => { passed = false; cleanupErrors.push(error) }
  if (browser) await cleanup('browser-close', () => browser.close()).catch(failedCleanup)
  if (selfHosted) await selfHosted.close().catch(failedCleanup)
  let closed = true
  await cleanup('electron-close', () => closeElectron(application)).catch(error => { closed = false; failedCleanup(error) })
  let drained = false
  if (closed) {
    try { drained = (await cleanup('daemon-drain', () => stopLocalDaemons([profile]))).profilesStopped } catch (error) { failedCleanup(error) }
  }
  if (drained && nativeResources) {
    try { evidence.nativeCleanup = await cleanup('native-resources', () => nativeResources.cleanup({ drained: true })) } catch (error) { failedCleanup(error) }
  }
  if (drained && evidence.nativeCleanup?.cleaned && generatedWorkspaceName) {
    try { await cleanup('workspace-generated-name', () => generatedWorkspaceName.restore({ drained: true })) } catch (error) { failedCleanup(error) }
    finally { evidence.workspaceNameCleanup = generatedWorkspaceName.read() }
  }
  if (scope) await cleanup('lease-release', () => scope.release({ outcome: passed ? 'clean' : 'dirty' })).catch(failedCleanup)
  evidence.accountObservation = releaseObserver?.read() ?? { observed: false }
  releaseObserver?.restore()
  if (cleanupErrors.length) failure = new AggregateError([...(failure ? [failure] : []), ...cleanupErrors], 'DESKTOP_SMOKE_CLEANUP_FAILED')
  if (failure) evidence.failure = nativeCleanupFailure(failure)
  evidence.finishedAt = new Date().toISOString()
  evidence.result = passed ? 'passed' : 'failed'
  await writeFile(join(output, 'smoke.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  await auditEvidence([output], { environment })
  if (!cleanupErrors.length) await rm(profile, { recursive: true, force: true })
}
if (failure) throw failure
