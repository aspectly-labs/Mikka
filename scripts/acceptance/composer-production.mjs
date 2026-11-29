#!/usr/bin/env node
/**
 * #3333 Composer deployed production acceptance driver.
 *
 * Exercises live https://app.aspectlylabs.com using only the authorized shared
 * smoke account in Acme Inc. Strictly zero live model calls, zero valid audio
 * transcription uploads, zero spawned runs, zero uncleaned shared-state writes,
 * and zero credentials/emails/cookies/raw IDs in logs or closed JSON reports.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createSessionClient,
  restoreAcceptanceWorkspace,
  selectAcceptanceTeam,
  smokeAcceptanceAccount,
} from './cloud-startup.mjs'
import { selectBrowserTeamWorkspace } from './deployed-browser-session.mjs'

export const ORIGIN = 'https://app.aspectlylabs.com'
export const REPOSITORY = 'aspectly-labs/Mikka'
export const WORKFLOW_PATH = '.github/workflows/composer-production-acceptance.yml'
export const ISSUE_NUMBER = 3333
export const EXPECTED_OWNER_HASH = 'c4d6b5727534'
export const EXPECTED_TEAM_HASH = 'fb00a1d8c63a0ae1c56ff3273bd259fd0756b8631b83e42f226926d389b3dade'
export const MISSING_UUID = '00000000-0000-4000-8000-000000000099'
export const DEFERRED_COMMANDS = Object.freeze(['private', 'share', 'shared', 'subscribe', 'unsubscribe'])
export const BLOCKED_CLI_COMMANDS = Object.freeze(['login', 'logout', 'config', 'permissions', 'mcp', 'resume'])
export const REFERENCE_KINDS = Object.freeze(['task', 'thread', 'pr', 'bot', 'device', 'subagent', 'plugin'])
export const DICTATION_MAX_BYTES = 10 * 1024 * 1024

const SHA = /^[a-f0-9]{40}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const REPORT_DIR = 'production-composer-report'
const ATTESTATION_FILE = `${REPORT_DIR}/attestation.json`
const REPORT_FILE = `${REPORT_DIR}/report.json`

const sha = value => createHash('sha256').update(String(value)).digest('hex')
const jsonPost = body => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

export class ComposerAcceptanceError extends Error {
  constructor(code) {
    super(typeof code === 'string' && /^[a-z0-9_]+$/.test(code) ? code : 'acceptance_failed')
    this.name = 'ComposerAcceptanceError'
    this.code = this.message
  }
}

function check(condition, code) {
  if (!condition) throw new ComposerAcceptanceError(code)
}

export function parseTarget(env) {
  const applicationSha = env.APPLICATION_SHA ?? ''
  const overlaySha = env.OVERLAY_SHA ?? ''
  const repository = env.GITHUB_REPOSITORY ?? ''
  const ownerOk = repository === 'aspectly-labs/Mikka' || repository === 'alexj11324/Mikka'
  check(
    env.GITHUB_ACTIONS === 'true'
      && ownerOk
      && env.GITHUB_REF === 'refs/heads/main'
      && env.GITHUB_EVENT_NAME === 'workflow_dispatch'
      && SHA.test(applicationSha)
      && SHA.test(overlaySha)
      && SHA.test(env.GITHUB_SHA ?? '')
      && /^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ID ?? '')
      && /^[1-9]\d{0,4}$/.test(env.GITHUB_RUN_ATTEMPT ?? ''),
    'target_refused',
  )
  return {
    repository,
    applicationSha,
    overlaySha,
    driverRevision: env.GITHUB_SHA,
    driverRunId: Number(env.GITHUB_RUN_ID),
    driverRunAttempt: Number(env.GITHUB_RUN_ATTEMPT),
  }
}

export function versionMatches(version, target) {
  return Boolean(
    version
      && version.build === target.applicationSha
      && version.apiBuild === target.applicationSha
      && version.overlaySha === target.overlaySha
      && version.apiOverlaySha === target.overlaySha,
  )
}

async function fetchJson(url, { headers = {}, fetchImpl = fetch } = {}) {
  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(30_000),
      headers: { accept: 'application/json', 'cache-control': 'no-store', ...headers },
    })
  } catch {
    throw new ComposerAcceptanceError('transport_failed')
  }
  check(response.ok && !response.redirected, 'http_status_refused')
  try {
    return await response.json()
  } catch {
    throw new ComposerAcceptanceError('response_invalid')
  }
}

export async function readLiveVersion(fetchImpl = fetch) {
  const data = await fetchJson(`${ORIGIN}/mikka/api/version`, { fetchImpl })
  check(
    SHA.test(data?.build ?? '')
      && SHA.test(data?.apiBuild ?? '')
      && SHA.test(data?.overlaySha ?? '')
      && SHA.test(data?.apiOverlaySha ?? ''),
    'version_shape_invalid',
  )
  return {
    build: data.build,
    apiBuild: data.apiBuild,
    overlaySha: data.overlaySha,
    apiOverlaySha: data.apiOverlaySha,
  }
}

export async function attestTarget({ env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const target = parseTarget(env)
  check(typeof env.GH_TOKEN === 'string' && env.GH_TOKEN.length > 0, 'github_token_missing')
  const issue = await fetchJson(`https://api.github.com/repos/${target.repository}/issues/${ISSUE_NUMBER}`, {
    fetchImpl,
    headers: {
      authorization: `Bearer ${env.GH_TOKEN}`,
      'x-github-api-version': '2022-11-28',
    },
  })
  check(issue?.number === ISSUE_NUMBER && !issue.pull_request && issue.state === 'open', 'issue_not_open')
  const live = await readLiveVersion(fetchImpl)
  check(versionMatches(live, target), 'version_mismatch')
  return {
    version: 1,
    issue: ISSUE_NUMBER,
    purpose: 'composer-production-acceptance',
    status: 'ready',
    ...target,
    liveVersion: live,
    issueState: issue.state,
    attestedAt: new Date(now()).toISOString(),
  }
}

export function assertCleanReport(report, forbiddenLiterals = []) {
  const text = JSON.stringify(report)
  for (const literal of forbiddenLiterals) {
    if (typeof literal === 'string' && literal.length >= 4 && text.toLowerCase().includes(literal.toLowerCase())) {
      throw new ComposerAcceptanceError('report_secret_leak')
    }
  }
  const patterns = [
    /\bset-cookie\b/i,
    /\bbearer\s+[a-z0-9._-]{8,}/i,
    /\b(?:ghp|gho|ghu|ghs|github_pat)_[a-zA-Z0-9_]{8,}/,
    /\bsk-[a-zA-Z0-9_-]{12,}/,
    /\+mikka-smoke@/i,
    /better-auth\.session_token/i,
  ]
  for (const pattern of patterns) {
    if (pattern.test(text)) throw new ComposerAcceptanceError('report_secret_leak')
  }
  return true
}

function normalizeModes(raw) {
  return {
    fast: Boolean(raw?.fast),
    ultrafast: Boolean(raw?.ultrafast),
    pro: Boolean(raw?.pro),
    daybreak: Boolean(raw?.daybreak),
  }
}

function sameChatSettings(a, b) {
  const modesA = normalizeModes(a?.modes)
  const modesB = normalizeModes(b?.modes)
  return (
    (a?.effort ?? null) === (b?.effort ?? null)
    && modesA.fast === modesB.fast
    && modesA.ultrafast === modesB.ultrafast
    && modesA.pro === modesB.pro
    && modesA.daybreak === modesB.daybreak
  )
}

function pickReversibleChatMutation(menu) {
  const caps = menu?.current?.capabilities ?? {}
  const currentEffort = menu?.chat?.effort ?? null
  const currentModes = normalizeModes(menu?.chat?.modes)
  const efforts = Array.isArray(caps.efforts) ? caps.efforts : []
  if (efforts.length >= 2) {
    const candidate = efforts.find(value => value !== currentEffort)
    if (candidate) return { kind: 'effort', payload: { effort: candidate }, verify: m => m?.chat?.effort === candidate }
  }
  const speeds = Array.isArray(caps.speedModes) ? caps.speedModes : []
  if (speeds.includes('fast') && !currentModes.ultrafast && !currentModes.pro) {
    const next = { ...currentModes, fast: !currentModes.fast }
    return { kind: 'fast', payload: { modes: next }, verify: m => Boolean(m?.chat?.modes?.fast) === next.fast }
  }
  if (caps.pro === true && !currentModes.fast && !currentModes.ultrafast) {
    const next = { ...currentModes, pro: !currentModes.pro }
    return { kind: 'pro', payload: { modes: next }, verify: m => Boolean(m?.chat?.modes?.pro) === next.pro }
  }
  return null
}

async function rawRpc(client, action, args, extraHeaders = {}) {
  const response = await client.request('/api/rpc', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-mikka-rpc': '1',
      ...extraHeaders,
    },
    body: JSON.stringify({ version: 1, action, args }),
  })
  const body = await response.json().catch(() => null)
  return { status: response.status, cacheControl: response.headers.get('cache-control'), body }
}

async function rawUnauth(path, init = {}, fetchImpl = fetch) {
  const response = await fetchImpl(`${ORIGIN}${path}`, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  const body = await response.json().catch(() => null)
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    error: typeof body?.error === 'string' ? body.error : body?.error?.code ?? null,
  }
}

const OPEN_POP_MENU = '.ui-ccc__menu[data-open="true"] .ui-ccc__menu-panel'

export async function withOversizedTempFile(bytes, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mikka-3333-upload-'))
  const filePath = join(dir, 'oversized-3333.txt')
  try {
    await writeFile(filePath, '')
    await truncate(filePath, bytes)
    return await fn(filePath)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export function evaluateP6MachineContract({
  machineOptionsShapeOk,
  invalidMachineRejected,
  optionCount,
  planCapWriteRejected,
  machineDialogOk,
}) {
  return Boolean(
    machineOptionsShapeOk
      && invalidMachineRejected
      && machineDialogOk
      && (optionCount > 0 || planCapWriteRejected),
  )
}

export function evaluateP7Pass({
  httpControlsOk,
  rpcControlsOk,
  codingMenuHasForkAndSide,
  branchButtonVisible,
  forkDialogOpenCancelOk,
  forkMutationsSent,
}) {
  return Boolean(
    httpControlsOk
      && rpcControlsOk
      && codingMenuHasForkAndSide
      && branchButtonVisible
      && forkDialogOpenCancelOk
      && forkMutationsSent === 0,
  )
}

export function rankCodingThreadCandidates(items) {
  const valid = (Array.isArray(items) ? items : []).filter(
    item => item?.kind === 'run' && UUID.test(item.id ?? '') && UUID.test(item.issueId ?? ''),
  )
  const score = item => {
    const succeeded = item.runStatus === 'succeeded' || item.status === 'succeeded' ? 2 : 0
    const hasPrompt = typeof item.asked === 'string' && item.asked.trim().length > 0 ? 1 : 0
    return succeeded + hasPrompt
  }
  return [...valid].sort((a, b) => score(b) - score(a))
}

async function runRow(checks, id, fn) {
  const startedAt = new Date().toISOString()
  let stage = 'init'
  const setStage = next => { stage = next }
  try {
    const detail = await fn(setStage)
    const pass = detail?.pass !== false
    checks[id] = { status: pass ? 'pass' : 'fail', startedAt, finishedAt: new Date().toISOString(), ...detail }
  } catch (error) {
    const code = error instanceof ComposerAcceptanceError ? error.code : 'row_failed'
    checks[id] = { status: 'fail', code, failedStage: stage, startedAt, finishedAt: new Date().toISOString() }
  }
}

async function defaultBrowserFactory() {
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch({
    headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  })
  const context = await browser.newContext({
    baseURL: ORIGIN,
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    permissions: ['microphone'],
  })
  const page = await context.newPage()
  return { browser, context, page }
}

async function readSlashMenuNames(page) {
  const list = page.locator(OPEN_POP_MENU).first()
  await list.waitFor({ state: 'visible', timeout: 10_000 })
  const nameNodes = list.locator('.ui-ccc__option-name')
  const texts = (await nameNodes.count()) > 0
    ? await nameNodes.allInnerTexts()
    : await list.locator('[role="option"], [role="menuitem"]').allInnerTexts()
  return [...new Set(
    texts
      .map(text => text.trim().split(/\s+/)[0] ?? '')
      .filter(token => token.startsWith('/'))
      .map(token => token.slice(1).toLowerCase()),
  )]
}

async function clearEditor(page, editor) {
  await editor.click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Escape')
}

export async function runComposerAcceptance({
  env = process.env,
  fetchImpl = fetch,
  createClient = origin => createSessionClient(origin, fetchImpl),
  selectTeam = selectAcceptanceTeam,
  restoreWorkspace = restoreAcceptanceWorkspace,
  selectBrowserTeam = selectBrowserTeamWorkspace,
  launchBrowser = defaultBrowserFactory,
  now = Date.now,
} = {}) {
  const startedAt = new Date(now()).toISOString()
  const target = parseTarget(env)
  const report = {
    version: 1,
    issue: ISSUE_NUMBER,
    startedAt,
    finishedAt: null,
    overallStatus: 'fail',
    target,
    versionBefore: null,
    versionAfter: null,
    versionUnchanged: false,
    cleanup: {
      modelOptionsRestored: 'not_needed',
      threadMetadataRestored: 'not_needed',
      browserClosed: false,
      browserSignedOut: false,
      browserAnonymousVerified: false,
      workspaceRestored: false,
      httpSignedOut: false,
      httpAnonymousVerified: false,
      cleanupSucceeded: false,
      failures: [],
    },
    reusedEvidence: {
      pairedScriptedMatrix: 'A1-A15a (16/16 PASS, isolated PG17 + real Claude Code/Codex daemons + Eve + scripted LiteLLM)',
      productionSmokeRun: '46227484257 (route-probe 473/473, API smoke 4/4 PASS)',
      reusedRowsForLiveExecution: ['A3', 'A4', 'A5', 'A6', 'A7a', 'A7b', 'A8'],
    },
    checks: {},
  }

  const forbidden = []
  const client = createClient(ORIGIN)
  let originalWorkspaceId = null
  let ownerId = null
  let workspaceId = null
  let httpLoggedIn = false
  let browserSession = null
  let browserLoggedIn = false
  let modelSnapshot = null
  let threadSnapshot = null

  try {
    // P1: Version pinning before + HTTP auth + team workspace selection
    await runRow(report.checks, 'P1', async () => {
      const before = await readLiveVersion(fetchImpl)
      report.versionBefore = before
      check(versionMatches(before, target), 'version_mismatch_before')

      const account = smokeAcceptanceAccount(env)
      forbidden.push(account.email, account.password)
      httpLoggedIn = true
      const login = await client.request('/api/auth/sign-in/email', jsonPost({ ...account, rememberMe: false }))
      check(login.status === 200 && login.headers.getSetCookie().length > 0, 'http_login_failed')

      const session = await client.json('/api/auth/get-session?disableCookieCache=true')
      check(
        typeof session?.user?.id === 'string'
          && session.user.email?.toLowerCase() === account.email.toLowerCase(),
        'session_identity_mismatch',
      )
      ownerId = session.user.id
      forbidden.push(ownerId)
      const ownerHash = sha(`owner:${ownerId}`).slice(0, 12)
      check(ownerHash === EXPECTED_OWNER_HASH, 'owner_hash_mismatch')

      const scope = await selectTeam(client, { ownerId }, id => { originalWorkspaceId = id })
      workspaceId = scope.workspaceId
      forbidden.push(workspaceId)
      const teamHash = sha(`team-workspace\0${workspaceId}`)
      check(teamHash === EXPECTED_TEAM_HASH, 'team_hash_mismatch')

      // Launch browser and sign in to same authorized account + Acme Inc.
      browserSession = await launchBrowser()
      const { page } = browserSession
      let pageErrorCount = 0
      page.on('pageerror', () => { pageErrorCount++ })
      browserSession.getPageErrorCount = () => pageErrorCount

      browserLoggedIn = true
      const browserSignIn = await page.request.post(`${ORIGIN}/mikka/api/auth/sign-in/email`, {
        data: { email: account.email, password: account.password, rememberMe: false },
        headers: { origin: ORIGIN },
      })
      check(browserSignIn.status() === 200, 'browser_login_failed')
      const browserSessionData = await (await page.request.get(`${ORIGIN}/mikka/api/auth/get-session?disableCookieCache=true`)).json()
      check(browserSessionData?.user?.id === ownerId, 'browser_session_mismatch')
      const browserTeam = await selectBrowserTeam({ page, baseURL: ORIGIN, ownerId })
      check(browserTeam?.teamWorkspaceConfirmed === true && browserTeam.teamWorkspaceHash === EXPECTED_TEAM_HASH, 'browser_team_mismatch')

      return {
        pass: true,
        ownerHash,
        teamWorkspaceHash: teamHash,
        versionBeforeMatched: true,
        httpSessionVerified: true,
        browserSessionVerified: true,
      }
    })

    check(ownerId && workspaceId && browserSession?.page, 'baseline_required')
    const { page } = browserSession

    // P2: Coordinator / menu, /help, placeholder, deferred absence, formatting toolbar (read-only)
    await runRow(report.checks, 'P2', async setStage => {
      setStage('rpc-bot-commands')
      const botCommands = await client.rpc('coordinator.getBotCommands', [null])
      const rpcNames = (botCommands?.commands ?? []).map(cmd => String(cmd.name).toLowerCase())
      const expectedEve = ['memory', 'compact', 'clear', 'schedules', 'subagents', 'web-search', 'dispatch', 'help', 'model', 'new']
      const missingRpc = expectedEve.filter(name => !rpcNames.includes(name))
      const leakedDeferredRpc = DEFERRED_COMMANDS.filter(name => rpcNames.includes(name))
      const leakedBlockedRpc = BLOCKED_CLI_COMMANDS.filter(name => rpcNames.includes(name))

      setStage('nav-coordinator')
      const navResponse = await page.goto(`${ORIGIN}/mikka/en`, { waitUntil: 'domcontentloaded' })
      check(navResponse && navResponse.status() === 200, 'coordinator_nav_failed')
      browserSession.lastPagePermissionsPolicy = navResponse.headers()['permissions-policy'] ?? null
      check(!/\/sign-in/.test(page.url()), 'redirected_to_sign_in')

      setStage('open-coordinator')
      const coordinatorBtn = page.getByRole('button', { name: 'Coordinator', exact: true })
        .or(page.getByRole('button', { name: 'Coordinator, working', exact: true }))
      await coordinatorBtn.waitFor({ state: 'visible', timeout: 20_000 })
      await coordinatorBtn.click()

      setStage('wait-composer')
      const composer = page.locator('[aria-label="Message composer"]').first()
      await composer.waitFor({ state: 'visible', timeout: 20_000 })
      const editor = composer.locator('.ProseMirror[contenteditable="true"]').first()
      await editor.waitFor({ state: 'visible', timeout: 15_000 })

      const placeholderText = await editor.evaluate(el => {
        const p = el.querySelector('p[data-placeholder]')
        return p?.getAttribute('data-placeholder') ?? el.getAttribute('aria-placeholder') ?? ''
      })
      const placeholderHasSlashHint = placeholderText.includes('/ for commands')

      // Track zero Coordinator message submissions
      let coordinatorPosts = 0
      const onRequest = req => {
        if (req.method() === 'POST' && /\/mikka\/api\/(coordinator|chat)\b/.test(req.url())) coordinatorPosts++
      }
      page.on('request', onRequest)
      try {
        setStage('slash-menu')
        await clearEditor(page, editor)
        await editor.click()
        await page.keyboard.type('/')
        const domSlashNames = await readSlashMenuNames(page)
        const leakedDeferredDom = DEFERRED_COMMANDS.filter(name => domSlashNames.includes(name))
        const leakedBlockedDom = BLOCKED_CLI_COMMANDS.filter(name => domSlashNames.includes(name))
        const hasMemoryInMenu = domSlashNames.includes('memory')
        const hasHelpInMenu = domSlashNames.includes('help')

        // Open /help locally (zero network send) and verify localized /memory description
        setStage('help-dialog')
        await page.keyboard.type('help')
        await page.keyboard.press('Enter')
        const dialog = page.locator('[role="dialog"]').first()
        await dialog.waitFor({ state: 'visible', timeout: 10_000 })
        const helpText = await dialog.innerText()
        const helpHasMemoryDescription = helpText.includes('Inspect or update memory')
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {})

        // Open Formatting toolbar from Add menu, test Bold + Inline code + javascript: rejection + https: apply
        setStage('add-menu-formatting')
        const addBtn = composer.locator('button[aria-label="Add"], button[aria-label="Add attachment"]').first()
        await addBtn.click()
        const formatItem = page
          .locator(`${OPEN_POP_MENU} [role="menuitemcheckbox"], ${OPEN_POP_MENU} [role="menuitem"]`)
          .filter({ hasText: 'Formatting' })
          .first()
        await formatItem.waitFor({ state: 'visible', timeout: 5_000 })
        await formatItem.click()

        setStage('formatting-toolbar')
        const toolbar = composer.locator('[data-slot="composer-formatting-toolbar"]').first()
        await toolbar.waitFor({ state: 'visible', timeout: 5_000 })
        await clearEditor(page, editor)
        await editor.click()
        await page.keyboard.type('hello')
        await page.keyboard.press('ControlOrMeta+A')
        await toolbar.locator('button[aria-label="Bold"]').click()
        const boldApplied = (await editor.locator('strong').count()) > 0
        await toolbar.locator('button[aria-label="Inline code"]').click()
        const codeApplied = (await editor.locator('code').count()) > 0

        setStage('formatting-link')
        await clearEditor(page, editor)
        await editor.click()
        await page.keyboard.type('example')
        await page.keyboard.press('ControlOrMeta+A')
        await toolbar.locator('button[aria-label="Link"]').click()
        const linkInput = toolbar.locator('input[aria-label="Link"]').first()
        await linkInput.waitFor({ state: 'visible', timeout: 5_000 })
        await linkInput.fill('javascript:alert(1)')
        await toolbar.locator('button[aria-label="Save"]').click()
        const jsLinkRejected = (await editor.locator('a[href^="javascript:"]').count()) === 0
        await linkInput.fill('https://example.com')
        await toolbar.locator('button[aria-label="Save"]').click()
        const httpsLinkApplied = (await editor.locator('a[href="https://example.com/"], a[href="https://example.com"]').count()) > 0

        await clearEditor(page, editor)
        const closeToolbarBtn = toolbar.locator('button[aria-label="Close"]')
        if (await closeToolbarBtn.isVisible().catch(() => false)) await closeToolbarBtn.click()

        const pageErrorCount = browserSession.getPageErrorCount()
        const pass =
          missingRpc.length === 0
          && leakedDeferredRpc.length === 0
          && leakedBlockedRpc.length === 0
          && placeholderHasSlashHint
          && hasMemoryInMenu
          && hasHelpInMenu
          && leakedDeferredDom.length === 0
          && leakedBlockedDom.length === 0
          && helpHasMemoryDescription
          && boldApplied
          && codeApplied
          && jsLinkRejected
          && httpsLinkApplied
          && coordinatorPosts === 0
          && pageErrorCount === 0

        return {
          pass,
          rpcCommandCount: rpcNames.length,
          missingRpc,
          leakedDeferredRpc,
          leakedBlockedRpc,
          placeholderHasSlashHint,
          domSlashCount: domSlashNames.length,
          hasMemoryInMenu,
          hasHelpInMenu,
          leakedDeferredDom,
          leakedBlockedDom,
          helpHasMemoryDescription,
          boldApplied,
          codeApplied,
          jsLinkRejected,
          httpsLinkApplied,
          coordinatorPosts,
          pageErrorCount,
        }
      } finally {
        page.off('request', onRequest)
      }
    })

    // P3: Coordinator model/mode options reversible contract
    await runRow(report.checks, 'P3', async () => {
      const initialMenu = await client.rpc('execution-settings.getBotModelMenu', [null])
      const original = {
        effort: initialMenu?.chat?.effort ?? null,
        modes: normalizeModes(initialMenu?.chat?.modes),
      }
      modelSnapshot = original
      report.cleanup.modelOptionsRestored = 'pending'

      const invalidResp = await rawRpc(client, 'execution-settings.setChatModelOptions', [null, { effort: 'invalid-effort-3333' }])
      const invalidRejected = invalidResp.status === 400 || invalidResp.body?.ok === false || Boolean(invalidResp.body?.result?.error)

      const mutation = pickReversibleChatMutation(initialMenu)
      let toggledObserved = false
      let restoredObserved = false

      if (mutation) {
        const updated = await client.rpc('execution-settings.setChatModelOptions', [null, mutation.payload])
        toggledObserved = mutation.verify(updated)
        const readback = await client.rpc('execution-settings.getBotModelMenu', [null])
        toggledObserved = toggledObserved && mutation.verify(readback)
      } else {
        toggledObserved = true
      }

      // Restore exact original settings immediately (and also guarded in finally)
      const restored = await client.rpc('execution-settings.setChatModelOptions', [null, { effort: original.effort, modes: original.modes }])
      const verified = await client.rpc('execution-settings.getBotModelMenu', [null])
      restoredObserved = sameChatSettings(restored?.chat, original) && sameChatSettings(verified?.chat, original)
      if (restoredObserved) {
        report.cleanup.modelOptionsRestored = 'confirmed'
        modelSnapshot = null
      }

      return {
        pass: invalidRejected && toggledObserved && restoredObserved,
        originalFingerprint: sha(JSON.stringify(original)).slice(0, 12),
        capabilityEfforts: initialMenu?.current?.capabilities?.efforts ?? [],
        capabilitySpeedModes: initialMenu?.current?.capabilities?.speedModes ?? [],
        capabilityPro: Boolean(initialMenu?.current?.capabilities?.pro),
        mutationKind: mutation?.kind ?? 'none_supported_by_current_model',
        invalidRejected,
        toggledObserved,
        restoredObserved,
      }
    })

    // P4: Mentions (@ 7 kinds, # Slack lazy-load, $ skills)
    await runRow(report.checks, 'P4', async setStage => {
      setStage('rpc-references')
      const kindCounts = {}
      let all7KindsOk = true
      for (const kind of REFERENCE_KINDS) {
        const items = await client.rpc('task-runs.findThreadReferences', [workspaceId, '', kind])
        if (!Array.isArray(items)) all7KindsOk = false
        kindCounts[kind] = Array.isArray(items) ? items.length : -1
      }

      setStage('rpc-slack-skills')
      const slack = await client.rpc('task-runs.listComposerSlackChannels', [workspaceId])
      const slackShapeOk = typeof slack?.connected === 'boolean' && Array.isArray(slack?.channels)

      const skillsResp = await client.request('/api/skills')
      const skillsBody = await skillsResp.json().catch(() => null)
      const skillsList = Array.isArray(skillsBody) ? skillsBody : Array.isArray(skillsBody?.skills) ? skillsBody.skills : null
      const skillsOk = skillsResp.status === 200 && skillsList !== null
      const skillsCount = skillsList ? skillsList.filter(s => s?.enabled !== false).length : -1

      setStage('rest-mentions')
      const mentionsStatuses = {}
      for (const type of ['task', 'bot', 'thread', 'pr', 'file']) {
        const resp = await client.request(`/api/mentions?workspaceId=${workspaceId}&type=${type}&q=`)
        mentionsStatuses[type] = resp.status
      }
      const unsupportedMention = await client.request(`/api/mentions?workspaceId=${workspaceId}&type=device&q=`)
      const unsupportedBody = await unsupportedMention.json().catch(() => null)
      const mentionsSupportedOk = Object.values(mentionsStatuses).every(s => s === 200)
      const mentionsUnsupported400 = unsupportedMention.status === 400 && unsupportedBody?.error === 'searchInvalidParam'

      // Browser checks on Coordinator composer
      setStage('browser-mentions')
      const composer = page.locator('[aria-label="Message composer"]').first()
      const editor = composer.locator('.ProseMirror[contenteditable="true"]').first()
      await clearEditor(page, editor)
      await editor.click()
      await page.keyboard.type('@')
      const mentionMenu = page.locator(OPEN_POP_MENU).first()
      const atOpensPicker = await mentionMenu.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true, () => false)
      await page.keyboard.press('Escape')

      await clearEditor(page, editor)
      await editor.click()
      await page.keyboard.type('hello $')
      const dollarPickerSettled = await mentionMenu.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true, () => false)
      const dollarPickerContractOk = skillsCount === 0 || dollarPickerSettled
      await page.keyboard.press('Escape')

      await clearEditor(page, editor)
      await editor.click()
      await page.keyboard.type('#')
      await page.waitForTimeout(600)
      let hashContractOk = false
      if (slack?.connected === false) {
        const menuVisible = await mentionMenu.isVisible().catch(() => false)
        const leakedExpanded = await composer.locator('[aria-expanded="true"]').count()
        await page.keyboard.press('Escape')
        hashContractOk = !menuVisible && leakedExpanded === 0
      } else {
        const opened = await mentionMenu.waitFor({ state: 'visible', timeout: 6_000 }).then(() => true, () => false)
        await page.keyboard.press('Escape')
        hashContractOk = opened
      }
      await clearEditor(page, editor)

      const pass =
        all7KindsOk
        && slackShapeOk
        && skillsOk
        && mentionsSupportedOk
        && mentionsUnsupported400
        && atOpensPicker
        && dollarPickerContractOk
        && hashContractOk

      return {
        pass,
        all7KindsOk,
        kindCounts,
        slackConnected: slack?.connected ?? null,
        slackChannelCount: Array.isArray(slack?.channels) ? slack.channels.length : -1,
        skillsOk,
        skillsCount,
        mentionsStatuses,
        mentionsUnsupported400,
        atOpensPicker,
        dollarPickerOpened: dollarPickerSettled,
        dollarPickerContractOk,
        hashContractOk,
      }
    })

    // P5: Voice dictation contract + browser Permissions-Policy
    await runRow(report.checks, 'P5', async () => {
      const dictationMatrix = {}
      const oversized = new Uint8Array(DICTATION_MAX_BYTES + 1)

      for (const route of ['/mikka/api/chat/dictation', '/mikka/api/tasks/dictation']) {
        const short = route.slice('/mikka'.length)
        const unauth = await rawUnauth(route, { method: 'POST', headers: { 'content-type': 'audio/webm' }, body: new Uint8Array([1, 2]) }, fetchImpl)
        const badOriginResp = await client.request(short, {
          method: 'POST',
          headers: { origin: 'https://evil.example', 'content-type': 'audio/webm' },
          body: new Uint8Array([1, 2]),
        })
        const badOriginBody = await badOriginResp.json().catch(() => null)
        const badMimeResp = await client.request(short, {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: 'not audio',
        })
        const badMimeBody = await badMimeResp.json().catch(() => null)
        const emptyResp = await client.request(short, {
          method: 'POST',
          headers: { 'content-type': 'audio/webm' },
          body: new Uint8Array(0),
        })
        const emptyBody = await emptyResp.json().catch(() => null)
        const tooLargeResp = await client.request(short, {
          method: 'POST',
          headers: { 'content-type': 'audio/webm' },
          body: oversized,
        })
        const tooLargeBody = await tooLargeResp.json().catch(() => null)

        const entry = {
          unauth401: unauth.status === 401 && unauth.cacheControl === 'private, no-store',
          badOrigin403: badOriginResp.status === 403 && badOriginBody?.error === 'originNotAllowed' && badOriginResp.headers.get('cache-control') === 'private, no-store',
          badMime400: badMimeResp.status === 400 && badMimeBody?.error === 'invalid' && badMimeResp.headers.get('cache-control') === 'private, no-store',
          empty400: emptyResp.status === 400 && emptyBody?.error === 'invalid' && emptyResp.headers.get('cache-control') === 'private, no-store',
          tooLarge413: tooLargeResp.status === 413 && tooLargeBody?.error === 'tooLarge' && tooLargeResp.headers.get('cache-control') === 'private, no-store',
        }
        dictationMatrix[route] = entry
      }

      const httpMatrixPass = Object.values(dictationMatrix).every(
        e => e.unauth401 && e.badOrigin403 && e.badMime400 && e.empty400 && e.tooLarge413,
      )

      const permissionsPolicyHeader = browserSession.lastPagePermissionsPolicy
      const headerAllowsSelfMic = typeof permissionsPolicyHeader === 'string' && /microphone=\([^)]*self[^)]*\)/.test(permissionsPolicyHeader)
      const browserMicProbe = await page.evaluate(async () => {
        const fp = document.featurePolicy ?? document.permissionsPolicy
        const allowsMic = fp ? fp.allowsFeature('microphone') : null
        let gumOk = false
        let gumErrorName = null
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
          stream.getTracks().forEach(t => t.stop())
          gumOk = true
        } catch (err) {
          gumErrorName = err?.name ?? 'Error'
        }
        return { allowsMic, gumOk, gumErrorName }
      })

      let dictationPosts = 0
      const onDictationReq = req => {
        if (req.method() === 'POST' && req.url().includes('/api/chat/dictation')) dictationPosts++
      }
      page.on('request', onDictationReq)
      let micStartCancelOk = false
      try {
        const voiceBtn = page.locator('button[aria-label="Voice input"]').first()
        const voiceBtnVisible = await voiceBtn.isVisible().catch(() => false)
        if (voiceBtnVisible && browserMicProbe.gumOk) {
          await voiceBtn.click()
          const discardBtn = page.locator('button[aria-label="Discard recording"]').first()
          const started = await discardBtn.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)
          if (started) {
            await discardBtn.click()
            const returnedIdle = await voiceBtn.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)
            micStartCancelOk = returnedIdle && dictationPosts === 0
          }
        }
      } finally {
        page.off('request', onDictationReq)
      }

      const browserMicPass = headerAllowsSelfMic && browserMicProbe.allowsMic === true && browserMicProbe.gumOk && micStartCancelOk && dictationPosts === 0

      return {
        pass: httpMatrixPass && browserMicPass,
        httpMatrixPass,
        dictationMatrix,
        permissionsPolicyHeader,
        headerAllowsSelfMic,
        allowsMic: browserMicProbe.allowsMic,
        gumOk: browserMicProbe.gumOk,
        gumErrorName: browserMicProbe.gumErrorName,
        micStartCancelOk,
        dictationPosts,
      }
    })

    // P6: Coding thread Composer controls (/model, /machine, /folder, /tags, no Eve bleed)
    let eligibleThread = null
    await runRow(report.checks, 'P6', async setStage => {
      setStage('thread-discovery')
      const directory = await client.rpc('task-runs.listConversations', [{ state: 'idle', archived: false }])
      const candidates = rankCodingThreadCandidates(directory?.items)

      let threadCommands = null
      for (const candidate of candidates.slice(0, 12)) {
        try {
          const cmds = await client.rpc('agents.getThreadCommands', [{ issueId: candidate.issueId, runId: candidate.id }])
          if (cmds && (cmds.harness === 'claude_code' || cmds.harness === 'codex')) {
            // Confirm thread continuation model scope is available (ended, owned, task-bound)
            const contModels = await client.rpc('agents.getThreadContinuationModels', [candidate.issueId, candidate.id]).catch(() => null)
            if (contModels) {
              eligibleThread = { runId: candidate.id, issueId: candidate.issueId, harness: cmds.harness }
              threadCommands = cmds
              break
            }
          }
        } catch {
          // Candidate not owned or ineligible; try next.
        }
      }
      check(eligibleThread !== null && threadCommands !== null, 'eligible_coding_thread_not_found')

      const cmdNames = (threadCommands.commands ?? []).map(cmd => String(cmd.name).toLowerCase())
      const leakedDeferredRpc = DEFERRED_COMMANDS.filter(name => cmdNames.includes(name))
      const leakedBlockedRpc = BLOCKED_CLI_COMMANDS.filter(name => cmdNames.includes(name))

      // /machine options + invalid size + plan-cap negative control
      setStage('machine-options')
      const machineOptions = await client.rpc('agents.getThreadMachineOptions', [{ issueId: eligibleThread.issueId, runId: eligibleThread.runId }])
      const machineOptionsShapeOk = typeof machineOptions?.current === 'string' && machineOptions.current.length > 0 && Array.isArray(machineOptions?.options)
      const machineOptionCount = Array.isArray(machineOptions?.options) ? machineOptions.options.length : 0
      const invalidMachineResp = await rawRpc(client, 'agents.setThreadMachineSize', [{
        issueId: eligibleThread.issueId,
        runId: eligibleThread.runId,
        machineSize: 'invalid-size-3333',
      }])
      const invalidMachineRejected = invalidMachineResp.status === 400 || invalidMachineResp.body?.ok === false || Boolean(invalidMachineResp.body?.result?.error)
      let planCapWriteRejected = false
      if (machineOptionsShapeOk && machineOptionCount === 0) {
        const cappedResp = await rawRpc(client, 'agents.setThreadMachineSize', [{
          issueId: eligibleThread.issueId,
          runId: eligibleThread.runId,
          machineSize: machineOptions.current,
        }])
        planCapWriteRejected = cappedResp.status === 400 || cappedResp.body?.ok === false || Boolean(cappedResp.body?.result?.error)
      }

      // /folder and /tags reversible round-trip + negative controls
      setStage('folder-tags')
      const origFolderRes = await client.rpc('task-runs.threadFolder', [eligibleThread.runId])
      const origTagsRes = await client.rpc('task-runs.threadTags', [eligibleThread.runId])
      const origFolder = origFolderRes?.folder ?? null
      const origTags = Array.isArray(origTagsRes?.tags) ? origTagsRes.tags : []
      threadSnapshot = { runId: eligibleThread.runId, folder: origFolder, tags: origTags }
      report.cleanup.threadMetadataRestored = 'pending'

      const over60Folder = await rawRpc(client, 'task-runs.threadFolder', [eligibleThread.runId, 'f'.repeat(61)])
      const over60FolderRejected = over60Folder.status === 400 || over60Folder.body?.ok === false || Boolean(over60Folder.body?.result?.error)
      const over60Tag = await rawRpc(client, 'task-runs.threadTags', [eligibleThread.runId, ['t'.repeat(61)]])
      const over60TagRejected = over60Tag.status === 400 || over60Tag.body?.ok === false || Boolean(over60Tag.body?.result?.error)
      const over20Tags = await rawRpc(client, 'task-runs.threadTags', [eligibleThread.runId, Array.from({ length: 21 }, (_, idx) => `tag-${idx}`)])
      const over20TagsRejected = over20Tags.status === 400 || over20Tags.body?.ok === false || Boolean(over20Tags.body?.result?.error)

      const probeFolder = `mikka-3333-probe-${target.driverRunId}`
      const probeTags = [`mikka-3333-probe-${target.driverRunId}`]
      await client.rpc('task-runs.threadFolder', [eligibleThread.runId, probeFolder])
      const folderReadback = await client.rpc('task-runs.threadFolder', [eligibleThread.runId])
      const foldersList = await client.rpc('task-runs.listThreadFolders', [])
      const folderRoundTripOk = folderReadback?.folder === probeFolder && Array.isArray(foldersList?.folders) && foldersList.folders.includes(probeFolder)

      await client.rpc('task-runs.threadTags', [eligibleThread.runId, probeTags])
      const tagsReadback = await client.rpc('task-runs.threadTags', [eligibleThread.runId])
      const tagsRoundTripOk = Array.isArray(tagsReadback?.tags) && tagsReadback.tags.length === 1 && tagsReadback.tags[0] === probeTags[0]

      // Restore exact original folder & tags immediately (also guarded in finally)
      await client.rpc('task-runs.threadFolder', [eligibleThread.runId, origFolder])
      await client.rpc('task-runs.threadTags', [eligibleThread.runId, origTags])
      const restoredFolder = await client.rpc('task-runs.threadFolder', [eligibleThread.runId])
      const restoredTags = await client.rpc('task-runs.threadTags', [eligibleThread.runId])
      const metadataRestoredOk =
        (restoredFolder?.folder ?? null) === origFolder
        && JSON.stringify(restoredTags?.tags ?? []) === JSON.stringify(origTags)
      if (metadataRestoredOk) {
        report.cleanup.threadMetadataRestored = 'confirmed'
        threadSnapshot = null
      }

      // Browser coding-thread composer check (?mainThread= mounts ThreadColumn directly in main pane)
      setStage('nav-thread')
      await page.goto(`${ORIGIN}/mikka/en?mainThread=${eligibleThread.runId}`, { waitUntil: 'domcontentloaded' })
      setStage('thread-composer')
      const composer = page.locator('[aria-label="Message composer"]').first()
      await composer.waitFor({ state: 'visible', timeout: 20_000 })
      const editor = composer.locator('.ProseMirror[contenteditable="true"]').first()
      await editor.waitFor({ state: 'visible', timeout: 15_000 })
      setStage('thread-slash-menu')
      await clearEditor(page, editor)
      await editor.click()
      await page.keyboard.type('/')
      const domSlashNames = await readSlashMenuNames(page)

      // Open /machine dialog locally (read-only) and verify either paid tiers or Free plan-cap notice
      setStage('thread-machine-dialog')
      await page.keyboard.type('machine')
      await page.keyboard.press('Enter')
      const machineDialog = page.locator('[role="dialog"]').first()
      let machineDialogOk = false
      if (await machineDialog.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true, () => false)) {
        if (machineOptionCount === 0) {
          machineDialogOk = await machineDialog
            .locator('[data-slot="machine-unavailable"]')
            .filter({ hasText: 'Unavailable on this plan' })
            .first()
            .waitFor({ state: 'visible', timeout: 5_000 })
            .then(() => true, () => false)
        } else {
          const firstRadio = machineDialog.locator('[role="radiogroup"] [role="radio"]').first()
          const radioVisible = await firstRadio.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)
          const radioCount = await machineDialog.locator('[role="radiogroup"] [role="radio"]').count()
          machineDialogOk = radioVisible && radioCount === machineOptionCount
        }
        await page.keyboard.press('Escape')
        await machineDialog.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {})
      }
      await clearEditor(page, editor)

      const eveOnlyCommands = ['reasoning', 'effort', 'fast', 'ultrafast', 'pro']
      const leakedEveDom = eveOnlyCommands.filter(name => domSlashNames.includes(name))
      const leakedDeferredDom = DEFERRED_COMMANDS.filter(name => domSlashNames.includes(name))
      const leakedBlockedDom = BLOCKED_CLI_COMMANDS.filter(name => domSlashNames.includes(name))
      const hasCodingCommandsDom = ['model', 'machine', 'folder', 'tags', 'fork', 'fork-summary', 'side', 'help'].every(
        name => domSlashNames.includes(name),
      )
      const machineOptionsOk = evaluateP6MachineContract({
        machineOptionsShapeOk,
        invalidMachineRejected,
        optionCount: machineOptionCount,
        planCapWriteRejected,
        machineDialogOk,
      })

      const pass =
        leakedDeferredRpc.length === 0
        && leakedBlockedRpc.length === 0
        && machineOptionsOk
        && over60FolderRejected
        && over60TagRejected
        && over20TagsRejected
        && folderRoundTripOk
        && tagsRoundTripOk
        && metadataRestoredOk
        && hasCodingCommandsDom
        && leakedEveDom.length === 0
        && leakedDeferredDom.length === 0
        && leakedBlockedDom.length === 0

      return {
        pass,
        threadHash: sha(eligibleThread.runId).slice(0, 12),
        harness: eligibleThread.harness,
        machineOptionCount,
        machineOptionsShapeOk,
        planCapWriteRejected,
        machineDialogOk,
        machineOptionsOk,
        invalidMachineRejected,
        over60FolderRejected,
        over60TagRejected,
        over20TagsRejected,
        folderRoundTripOk,
        tagsRoundTripOk,
        metadataRestoredOk,
        domSlashCount: domSlashNames.length,
        hasCodingCommandsDom,
        leakedEveDom,
        leakedDeferredRpc,
        leakedBlockedRpc,
        leakedDeferredDom,
        leakedBlockedDom,
      }
    })

    // P7: Fork & Side thread — strictly non-mutating negative/read-only controls
    await runRow(report.checks, 'P7', async setStage => {
      setStage('http-fork-side')
      const forkBadUuid = await client.request('/api/threads/not-a-uuid/fork', jsonPost({ mode: 'full' }))
      const forkBadOrigin = await client.request(`/api/threads/${MISSING_UUID}/fork`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'full' }),
      })
      const forkBadMode = await client.request(`/api/threads/${MISSING_UUID}/fork`, jsonPost({ mode: 'bogus' }))
      const forkConflictIdem = await client.request(`/api/threads/${MISSING_UUID}/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'key-a' },
        body: JSON.stringify({ mode: 'full', idempotencyKey: 'key-b' }),
      })
      const forkMissing = await client.request(`/api/threads/${MISSING_UUID}/fork`, jsonPost({ mode: 'full' }))

      const sideBadUuid = await client.request('/api/threads/not-a-uuid/side-threads', jsonPost({}))
      const sideBadOrigin = await client.request(`/api/threads/${MISSING_UUID}/side-threads`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      const sideConflictIdem = await client.request(`/api/threads/${MISSING_UUID}/side-threads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'key-a' },
        body: JSON.stringify({ idempotencyKey: 'key-b' }),
      })
      const sideMissing = await client.request(`/api/threads/${MISSING_UUID}/side-threads`, jsonPost({}))

      setStage('rpc-fork-side')
      const rpcForkMissing = await rawRpc(client, 'task-runs.forkThreadFrom', [{
        runId: MISSING_UUID,
        mode: 'full',
        text: 'probe',
        requestId: MISSING_UUID,
      }])
      const rpcBtwMissing = await rawRpc(client, 'agents.btwIssueThreadMessage', [{
        issueId: null,
        runId: MISSING_UUID,
        text: 'probe',
      }])
      const rpcBtwEmpty = await rawRpc(client, 'agents.btwIssueThreadMessage', [{
        issueId: null,
        runId: MISSING_UUID,
        text: '',
      }])

      // Browser read-only check on the coding thread already open from P6
      setStage('browser-branch-dialog')
      let forkMutationsSent = 0
      const onForkReq = req => {
        if (req.method() === 'POST' && (req.url().includes('/fork') || req.url().includes('/side-threads'))) forkMutationsSent++
      }
      page.on('request', onForkReq)
      let branchButtonVisible = false
      let forkDialogOpenCancelOk = false
      try {
        const branchBtn = page.locator('button[aria-label="Branch from here"]').last()
        branchButtonVisible = await branchBtn.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)
        if (!branchButtonVisible && (await branchBtn.count()) > 0) {
          await branchBtn.scrollIntoViewIfNeeded().catch(() => {})
          await branchBtn.hover({ force: true }).catch(() => {})
          branchButtonVisible = await branchBtn.isVisible().catch(() => false)
        }
        if (branchButtonVisible) {
          await branchBtn.click()
          const dialog = page.locator('[role="dialog"]').first()
          const opened = await dialog.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)
          if (opened) {
            await page.keyboard.press('Escape')
            forkDialogOpenCancelOk = await dialog.waitFor({ state: 'hidden', timeout: 5_000 }).then(() => true, () => false)
          }
        }
      } finally {
        page.off('request', onForkReq)
      }

      const httpControlsOk =
        forkBadUuid.status === 400
        && forkBadOrigin.status === 403
        && forkBadMode.status === 400
        && forkConflictIdem.status === 400
        && forkMissing.status === 404
        && sideBadUuid.status === 400
        && sideBadOrigin.status === 403
        && sideConflictIdem.status === 400
        && sideMissing.status === 404
      const rpcControlsOk =
        (rpcForkMissing.body?.ok === false || Boolean(rpcForkMissing.body?.result?.error))
        && (rpcBtwMissing.body?.ok === false || Boolean(rpcBtwMissing.body?.result?.error))
        && (rpcBtwEmpty.status === 400 || rpcBtwEmpty.body?.ok === false || Boolean(rpcBtwEmpty.body?.result?.error))
      const codingMenuHasForkAndSide = report.checks.P6?.hasCodingCommandsDom === true
      const pass = evaluateP7Pass({
        httpControlsOk,
        rpcControlsOk,
        codingMenuHasForkAndSide,
        branchButtonVisible,
        forkDialogOpenCancelOk,
        forkMutationsSent,
      })

      return {
        pass,
        httpControlsOk,
        rpcControlsOk,
        codingMenuHasForkAndSide,
        branchButtonVisible,
        forkDialogOpenCancelOk,
        forkMutationsSent,
      }
    })

    // P8: Blocked dangerous commands & /compact / /clear — zero live calls or writes
    await runRow(report.checks, 'P8', async () => {
      const compactThreadMissing = await rawRpc(client, 'agents.compactThread', [{ issueId: null, runId: MISSING_UUID }])
      const compactBotMissing = await rawRpc(client, 'coordinator.compactBotChat', [MISSING_UUID])
      const clearBotMissing = await rawRpc(client, 'coordinator.clearBotChat', [MISSING_UUID])
      const replyMissing = await rawRpc(client, 'agents.sendIssueThreadReply', [{
        issueId: null,
        runId: MISSING_UUID,
        text: '/login',
      }])

      const rejected = res => res.status >= 400 || res.body?.ok === false || Boolean(res.body?.result?.error)
      const p2BlockedClean = (report.checks.P2?.leakedBlockedRpc?.length ?? 1) === 0 && (report.checks.P2?.leakedBlockedDom?.length ?? 1) === 0
      const p6BlockedClean = (report.checks.P6?.leakedBlockedRpc?.length ?? 1) === 0 && (report.checks.P6?.leakedBlockedDom?.length ?? 1) === 0

      const pass =
        p2BlockedClean
        && p6BlockedClean
        && rejected(compactThreadMissing)
        && rejected(compactBotMissing)
        && rejected(clearBotMissing)
        && rejected(replyMissing)

      return {
        pass,
        p2BlockedClean,
        p6BlockedClean,
        compactThreadMissingRejected: rejected(compactThreadMissing),
        compactBotMissingRejected: rejected(compactBotMissing),
        clearBotMissingRejected: rejected(clearBotMissing),
        replyMissingRejected: rejected(replyMissing),
      }
    })

    // P9: Security & negative controls (unauth REST + RPC + 26 MiB client rejection)
    await runRow(report.checks, 'P9', async setStage => {
      setStage('unauth-rest')
      const restProbes = [
        ['chatDictation', '/mikka/api/chat/dictation', { method: 'POST', headers: { 'content-type': 'audio/webm' }, body: new Uint8Array([1]) }],
        ['tasksDictation', '/mikka/api/tasks/dictation', { method: 'POST', headers: { 'content-type': 'audio/webm' }, body: new Uint8Array([1]) }],
        ['mentions', `/mikka/api/mentions?workspaceId=${MISSING_UUID}&type=bot&q=`, { method: 'GET' }],
        ['skills', '/mikka/api/skills', { method: 'GET' }],
        ['fork', `/mikka/api/threads/${MISSING_UUID}/fork`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
        ['sideThreads', `/mikka/api/threads/${MISSING_UUID}/side-threads`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
        ['machine', `/mikka/api/threads/${MISSING_UUID}/machine`, { method: 'GET' }],
        ['patchThread', `/mikka/api/threads/${MISSING_UUID}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' }],
        ['orgMachineSizes', `/mikka/api/organizations/${MISSING_UUID}/machine-sizes`, { method: 'GET' }],
      ]
      const restResults = {}
      let restAllClosed = true
      for (const [label, path, init] of restProbes) {
        const res = await rawUnauth(path, init, fetchImpl)
        const ok = (res.status === 401 || res.status === 403) && (!res.cacheControl || res.cacheControl.includes('no-store'))
        if (!ok) restAllClosed = false
        restResults[label] = { status: res.status, ok }
      }

      setStage('unauth-rpc')
      const rpcActions = [
        ['coordinator.getBotCommands', [null]],
        ['agents.getThreadCommands', [{ issueId: null, runId: MISSING_UUID }]],
        ['agents.getThreadMachineOptions', [{ issueId: null, runId: MISSING_UUID }]],
        ['task-runs.findThreadReferences', [MISSING_UUID, '', 'bot']],
        ['task-runs.threadFolder', [MISSING_UUID]],
        ['task-runs.threadTags', [MISSING_UUID]],
      ]
      let rpcAuth401AllOk = true
      for (const [action, args] of rpcActions) {
        const res = await rawUnauth('/mikka/api/rpc', {
          method: 'POST',
          headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-mikka-rpc': '1' },
          body: JSON.stringify({ version: 1, action, args }),
        }, fetchImpl)
        if (res.status !== 401 || res.error !== 'desktop_session_expired') rpcAuth401AllOk = false
      }
      const rpcMissingHeader = await rawUnauth('/mikka/api/rpc', {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ version: 1, action: 'coordinator.getBotCommands', args: [null] }),
      }, fetchImpl)
      const rpcHeaderGuard403 = rpcMissingHeader.status === 403 && rpcMissingHeader.error === 'desktop_rpc_request_invalid'

      // Browser synthetic 26 MiB file input check on Coordinator composer (25 MB x 10 cap intact, zero upload network call)
      setStage('oversized-file-check')
      let uploadPosts = 0
      const onUploadReq = req => {
        if (req.method() === 'POST' && /\/attachments|\/upload/i.test(req.url())) uploadPosts++
      }
      page.on('request', onUploadReq)
      let oversizedRejectedClientSide = false
      let oversizedErrorVisible = false
      try {
        await page.goto(`${ORIGIN}/mikka/en`, { waitUntil: 'domcontentloaded' })
        const coordinatorBtn = page.getByRole('button', { name: 'Coordinator', exact: true })
          .or(page.getByRole('button', { name: 'Coordinator, working', exact: true }))
        if (await coordinatorBtn.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false)) {
          await coordinatorBtn.click()
        }
        const composer = page.locator('[aria-label="Message composer"]').first()
        await composer.waitFor({ state: 'visible', timeout: 20_000 })
        await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})
        const fileInput = page
          .locator('[data-chat-composer-card] input[type="file"][accept*=".pdf"]:not([disabled]), input[type="file"][accept*=".pdf"]:not([disabled])')
          .first()
        await fileInput.waitFor({ state: 'attached', timeout: 15_000 })
        await withOversizedTempFile(26 * 1024 * 1024, async tmpFile => {
          await fileInput.setInputFiles(tmpFile)
          const errBanner = page
            .locator('[data-slot="composer-upload-error"], .ui-th-uploads li[data-state="failed"]')
            .filter({ hasText: 'File exceeds 25 MB' })
            .first()
          oversizedErrorVisible = await errBanner.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)
        })
        oversizedRejectedClientSide = oversizedErrorVisible && uploadPosts === 0
        const removeErrBtn = page
          .locator('[data-slot="composer-upload-remove"], .ui-th-uploads li[data-state="failed"] button.ui-th-file__x')
          .first()
        if (await removeErrBtn.isVisible().catch(() => false)) await removeErrBtn.click()
      } finally {
        page.off('request', onUploadReq)
      }

      return {
        pass: restAllClosed && rpcAuth401AllOk && rpcHeaderGuard403 && oversizedRejectedClientSide && uploadPosts === 0,
        restAllClosed,
        restResults,
        rpcAuth401AllOk,
        rpcHeaderGuard403,
        oversizedErrorVisible,
        oversizedRejectedClientSide,
        uploadPosts,
      }
    })
  } catch (error) {
    report.fatalCode = error instanceof ComposerAcceptanceError ? error.code : 'acceptance_failed'
  } finally {
    // 1. Restore any pending model options or thread metadata
    if (modelSnapshot) {
      try {
        await client.rpc('execution-settings.setChatModelOptions', [null, { effort: modelSnapshot.effort, modes: modelSnapshot.modes }])
        const verified = await client.rpc('execution-settings.getBotModelMenu', [null])
        report.cleanup.modelOptionsRestored = sameChatSettings(verified?.chat, modelSnapshot) ? 'confirmed' : 'failed'
      } catch {
        report.cleanup.modelOptionsRestored = 'failed'
      }
    }
    if (threadSnapshot) {
      try {
        await client.rpc('task-runs.threadFolder', [threadSnapshot.runId, threadSnapshot.folder])
        await client.rpc('task-runs.threadTags', [threadSnapshot.runId, threadSnapshot.tags])
        const f = await client.rpc('task-runs.threadFolder', [threadSnapshot.runId])
        const t = await client.rpc('task-runs.threadTags', [threadSnapshot.runId])
        const ok = (f?.folder ?? null) === threadSnapshot.folder && JSON.stringify(t?.tags ?? []) === JSON.stringify(threadSnapshot.tags)
        report.cleanup.threadMetadataRestored = ok ? 'confirmed' : 'failed'
      } catch {
        report.cleanup.threadMetadataRestored = 'failed'
      }
    }

    // 2. Close & sign out browser session FIRST (per Checker Safeguard Note #1)
    if (browserSession) {
      try {
        if (browserLoggedIn && browserSession.page) {
          const out = await browserSession.page.request.post(`${ORIGIN}/mikka/api/auth/sign-out`, {
            data: {},
            headers: { origin: ORIGIN },
          })
          report.cleanup.browserSignedOut = out.status() === 200
          const anon = await (await browserSession.page.request.get(`${ORIGIN}/mikka/api/auth/get-session?disableCookieCache=true`)).json().catch(() => 'invalid')
          report.cleanup.browserAnonymousVerified = anon === null
        }
      } catch {
        report.cleanup.browserSignedOut = false
      }
      try {
        await browserSession.page?.close({ runBeforeUnload: false })
        await browserSession.context?.close()
        await browserSession.browser?.close()
        report.cleanup.browserClosed = true
      } catch {
        report.cleanup.browserClosed = false
      }
    } else {
      report.cleanup.browserClosed = true
      report.cleanup.browserSignedOut = true
      report.cleanup.browserAnonymousVerified = true
    }

    // 3. Restore original workspace via HTTP client, then sign out & verify anonymous
    if (originalWorkspaceId && ownerId) {
      try {
        await restoreWorkspace(client, ownerId, originalWorkspaceId)
        report.cleanup.workspaceRestored = true
      } catch {
        report.cleanup.workspaceRestored = false
      }
    } else if (!httpLoggedIn) {
      report.cleanup.workspaceRestored = true
    }

    if (httpLoggedIn) {
      try {
        const out = await client.request('/api/auth/sign-out', jsonPost({}))
        report.cleanup.httpSignedOut = out.status === 200
        const anon = await client.json('/api/auth/get-session?disableCookieCache=true')
        report.cleanup.httpAnonymousVerified = anon === null
      } catch {
        report.cleanup.httpSignedOut = false
      }
    } else {
      report.cleanup.httpSignedOut = true
      report.cleanup.httpAnonymousVerified = true
    }
    client.clear()

    // 4. Re-verify 4-field live version AFTER all checks
    try {
      const after = await readLiveVersion(fetchImpl)
      report.versionAfter = after
      report.versionUnchanged = versionMatches(after, target)
    } catch {
      report.versionUnchanged = false
    }

    if (report.cleanup.modelOptionsRestored === 'failed') report.cleanup.failures.push('model_options_restore')
    if (report.cleanup.threadMetadataRestored === 'failed') report.cleanup.failures.push('thread_metadata_restore')
    if (!report.cleanup.browserClosed) report.cleanup.failures.push('browser_close')
    if (!report.cleanup.browserSignedOut || !report.cleanup.browserAnonymousVerified) report.cleanup.failures.push('browser_sign_out')
    if (!report.cleanup.workspaceRestored) report.cleanup.failures.push('workspace_restore')
    if (!report.cleanup.httpSignedOut || !report.cleanup.httpAnonymousVerified) report.cleanup.failures.push('http_sign_out')
    report.cleanup.cleanupSucceeded = report.cleanup.failures.length === 0
  }

  const requiredRows = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9']
  const allRowsPassed = requiredRows.every(id => report.checks[id]?.status === 'pass')
  report.overallStatus = !report.fatalCode && allRowsPassed && report.versionUnchanged && report.cleanup.cleanupSucceeded ? 'pass' : 'fail'
  report.finishedAt = new Date(now()).toISOString()

  assertCleanReport(report, forbidden)
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2] ?? '--run'
  try {
    await mkdir(REPORT_DIR, { recursive: true, mode: 0o700 })
    if (mode === '--attest') {
      const attestation = await attestTarget({ env: process.env })
      assertCleanReport(attestation)
      await writeFile(ATTESTATION_FILE, JSON.stringify(attestation, null, 2) + '\n', { mode: 0o600 })
      console.log(`Composer target attested: build=${attestation.applicationSha.slice(0, 12)} overlay=${attestation.overlaySha.slice(0, 12)}`)
    } else if (mode === '--run') {
      // Confirm prior attestation file exists and matches target before proceeding
      const attestation = JSON.parse(await readFile(ATTESTATION_FILE, 'utf8'))
      const target = parseTarget(process.env)
      check(
        attestation?.status === 'ready'
          && attestation.applicationSha === target.applicationSha
          && attestation.overlaySha === target.overlaySha
          && attestation.driverRunId === target.driverRunId,
        'attestation_mismatch',
      )
      const report = await runComposerAcceptance({ env: process.env })
      await writeFile(REPORT_FILE, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
      const summary = Object.entries(report.checks).map(([id, row]) => `${id}:${row.status}`).join(' ')
      console.log(`Composer production acceptance ${report.overallStatus} (${summary}) cleanup=${report.cleanup.cleanupSucceeded} versionUnchanged=${report.versionUnchanged}`)
      if (report.overallStatus !== 'pass') process.exitCode = 1
    } else {
      throw new ComposerAcceptanceError('arguments_invalid')
    }
  } catch (error) {
    const code = error instanceof ComposerAcceptanceError ? error.code : 'acceptance_failed'
    console.error(`Composer production acceptance failed: ${code}`)
    process.exitCode = 1
  }
}
