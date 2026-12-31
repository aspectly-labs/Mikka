import 'server-only'
import { e2bApiOptions, findUniqueE2bSandbox } from '@/lib/cloud-computer/machine-types'
import { createPrepaidE2B, releaseInterruptedE2BCreation, E2B_TIMEOUT_REQUEST_BUDGET_MS, e2bCreationTimeout, e2bInitialAllocationNeedsRecovery, settleE2BAwakeInterval, withE2BProviderTime, observeMissingE2BAllocation, verifyE2BAllocation } from '@/lib/cloud-computer/e2b-compute-billing'
import { isCloudEdition } from '@/lib/edition'
import { releasedDesktopWorker } from '@/lib/cloud-template-models'
import { armDueTimerSoon } from '@/lib/due-timer'
import { e2bResourceAccount, e2bCreateAccount, bindE2BResource } from '@/lib/secrets/e2b-resource'
import { createHash, createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ApiClient, ConnectionConfig, GuestUnresponsiveError, Sandbox, SandboxNotFoundError, type SandboxConnectOpts } from 'e2b'
import type { PoolClient } from 'pg'
import { computerTemplate, sandboxKeyOwner, withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { E2BKeyError } from '@/lib/secrets/flag'
import { bootstrapOfficialInstance, runtimeCommandOptions, runtimeRequestOptions, type RuntimeBudget } from './official-runtime'
import type { ProcessedCaptureVideo, RecordingStep } from '@mikka/daemon/capture-video'
import { causeFields } from '@mikka/protocol/coded-error'
import { SANDBOX_VNC_PROBE_URL } from '@/lib/env/hosts'
import { readEnv } from '@/lib/env/server'

const lifetime = 15 * 60_000
export type DesktopLease = { botId: string; ownerId: string; display: number; epoch: number; controlledBy: string | null; controlUntil: number; computerAllowed: boolean;
  /** Compat: pre-upgrade lease drivers still compare the stored version. */
  policyVersion: number }
// A sandbox belongs to the E2B account that allocated it.
// Every call resolves the owner from the machine's record, never from whoever is asking.
const options = (apiKey: string) => e2bApiOptions(apiKey, { timeoutMs: lifetime })
const combineSignals = (a?: AbortSignal, b?: AbortSignal) => (a && b ? AbortSignal.any([a, b]) : a ?? b)
const ownerOf = async (workspaceId: string, id: string) => {
  const owner = await sandboxKeyOwner(workspaceId, id)
  if (!owner) throw new E2BKeyError('e2b_unavailable', 'sandbox has no owner record')
  return owner
}

/** Recover the original disk only when E2B explicitly refuses to restore
 * its frozen guest. Both requests share one paid interval and sandbox ID. */
async function connectSavedSandbox(id: string, opts: SandboxConnectOpts & { timeoutMs: number }) {
  const start = performance.now()
  try {
    return await Sandbox.connect(id, opts)
  } catch (error) {
    if (!(error instanceof GuestUnresponsiveError)) throw error
    const elapsed = performance.now() - start
    const timeoutMs = Math.floor((opts.timeoutMs - elapsed) / 1000) * 1000
    const requestTimeoutMs = Math.floor((opts.requestTimeoutMs ?? 30_000) - elapsed)
    if (opts.signal?.aborted || timeoutMs < 1000 || requestTimeoutMs < 1) throw error
    return Sandbox.connect(id, { ...opts, timeoutMs, requestTimeoutMs, onResume: 'reboot', retries: 0 })
  }
}

export async function connectComputer(workspaceId: string, id: string, signal?: AbortSignal, budget?: RuntimeBudget, policyOnly = false) {
  const owner = await ownerOf(workspaceId, id)
  if (policyOnly) return connectRunningComputer(owner, id)
  const account = await e2bResourceAccount(owner, 'sandbox', id)
  const base = options(account.apiKey)
  const request = runtimeRequestOptions(budget)
  const boundedSignal = combineSignals(signal, request.signal)
  const inspect = () => withE2BErrors(owner, false, () => Sandbox.getInfo(id, { ...base, ...request, signal: boundedSignal }))
  return withE2BProviderTime(owner, id, base.timeoutMs, { providerScope: account.scope, inspect },
    timeoutMs => withE2BErrors(owner, false, () => connectSavedSandbox(id, { ...base, ...request, timeoutMs,
      ...(isCloudEdition() ? {
        requestTimeoutMs: Math.min(E2B_TIMEOUT_REQUEST_BUDGET_MS, request.requestTimeoutMs ?? E2B_TIMEOUT_REQUEST_BUDGET_MS), retries: 0,
      } : {}),
      ...(boundedSignal ? { signal: boundedSignal, retries: 0 } : {}) })))
}

/** Open only the existing envd data plane. The authenticated GET exposes the
 * envd token that Sandbox.getInfo projects away. The Sandbox constructor does
 * no provider I/O, so a concurrent pause cannot be undone by this path. */
export async function connectRunningComputer(owner: string, id: string, client?: PoolClient, signal?: AbortSignal): Promise<Sandbox> {
  const read = () => e2bResourceAccount(owner, 'sandbox', id)
  const account = client ? await (await import('@/lib/db')).withDatabaseClient(client, read) : await read()
  const prepared = { ...options(account.apiKey), requestTimeoutMs: E2B_TIMEOUT_REQUEST_BUDGET_MS, retries: 0 }
  const config = new ConnectionConfig(prepared)
  const { data, response } = await new ApiClient(config).api.GET('/sandboxes/{sandboxID}', {
    params: { path: { sandboxID: id } }, signal: combineSignals(signal, config.getSignal(E2B_TIMEOUT_REQUEST_BUDGET_MS)),
  })
  if (response.status === 404 || data?.state === 'paused' || data?.lifecycle?.autoResume === true)
    throw new PolicySandboxUnavailable()
  if (!data || data.sandboxID !== id || data.state !== 'running' || !data.envdVersion || !data.envdAccessToken)
    throw new E2BKeyError('e2b_unavailable', 'Running E2B data plane unavailable')
  const end = Date.parse(data.endAt)
  if (!Number.isFinite(end) || end <= Date.now()) throw new PolicySandboxUnavailable()
  return new Sandbox({ ...prepared, sandboxId: id, sandboxDomain: data.domain ?? undefined,
    envdVersion: data.envdVersion, envdAccessToken: data.envdAccessToken })
}

export class PolicySandboxUnavailable extends Error {
  constructor() { super('No safely addressable running sandbox to synchronize') }
}

/** The machine's sandbox no longer exists at E2B (killed, or expired while paused). */
export function computerGone(error: unknown) {
  return error instanceof SandboxNotFoundError
}

/** Static provider observation. Unlike connect(), this cannot resume a paused machine. */
export async function readComputerMetrics(ownerId: string, sandboxId: string, start: Date, end: Date, signal: AbortSignal) {
  const base = options((await e2bResourceAccount(ownerId, 'sandbox', sandboxId)).apiKey)
  return withE2BErrors(ownerId, false, () => Sandbox.getMetrics(sandboxId, {
    ...base, start, end, signal, retries: 0, requestTimeoutMs: 10_000,
  }))
}

/** The worker commit baked into the sandbox's template. */
export async function computerWorkerSha(sandbox: Sandbox) {
  return (await sandbox.files.read('/opt/mikka/worker-source-sha', { user: 'root' })).trim()
}

export async function killComputer(workspaceId: string, id: string) {
  const owner = await ownerOf(workspaceId, id)
  const base = options((await e2bResourceAccount(owner, 'sandbox', id)).apiKey)
  await withE2BErrors(owner, false, () => Sandbox.kill(id, base))
  await settleE2BAwakeInterval(owner, id)
}

export async function computerState(workspaceId: string, id: string, observed?: (expiresAt: Date) => void) {
  const owner = await ownerOf(workspaceId, id)
  const base = options((await e2bResourceAccount(owner, 'sandbox', id)).apiKey)
  const info = await withE2BErrors(owner, false, () => Sandbox.getInfo(id, base))
  if (info.state !== 'paused') observed?.(info.endAt)
  return info.state === 'paused' ? 'sleeping' : 'running'
}

/** Check a desktop before a connection can buy time or wake it. An immutable
 * released template identifies a paused desktop without resuming its guest. */
export async function observeComputerWorker(workspaceId: string, id: string): Promise<'current' | 'stale' | 'gone' | 'unknown'> {
  const workerSha = readEnv('MIKKA_CLOUD_WORKER_SHA')
  if (!isCloudEdition() || !workerSha) return 'unknown'
  const owner = await ownerOf(workspaceId, id)
  const account = await e2bResourceAccount(owner, 'sandbox', id)
  const info = await withE2BErrors(owner, false, () => Sandbox.getInfo(id, {
    ...options(account.apiKey), requestTimeoutMs: E2B_TIMEOUT_REQUEST_BUDGET_MS, retries: 0,
  })).catch(error => {
    if (computerGone(error)) return null
    throw error
  })
  if (!info) return 'gone'
  if (info.state === 'running') {
    try {
      const running = await connectRunningComputer(owner, id)
      return await computerWorkerSha(running) === workerSha ? 'current' : 'stale'
    } catch (error) {
      if (error instanceof PolicySandboxUnavailable) return 'unknown'
      throw error
    }
  }
  const recordedWorker = info.metadata.application === 'mikka' && info.metadata.workspaceId === workspaceId
    && /^[a-f0-9]{40}$/.test(info.metadata.workerSha ?? '') ? info.metadata.workerSha : undefined
  const knownWorker = recordedWorker ?? releasedDesktopWorker(info.templateId)
  if (info.state !== 'paused' || !knownWorker) return 'unknown'
  return knownWorker === workerSha ? 'current' : 'stale'
}

/** Verified additive desktop image, or the original official base for rollback. */
export async function createComputer(workspaceId: string, operationId: string) {
  // Flag on: only the public template from E2B_BYO_COMPUTER_TEMPLATE; a 404 becomes e2b_template_unavailable.
  const template = computerTemplate()
  // The machine row is written before provisioning; its owner's key creates the sandbox.
  const { pool } = await import('@/lib/db')
  const owner = (await pool.query<{ ownerId: string }>('SELECT "ownerId" FROM cloud_machines WHERE "workspaceId"=$1 AND "operationId"=$2', [workspaceId, operationId])).rows[0]?.ownerId
  if (!owner) throw new E2BKeyError('e2b_unavailable', 'cloud machine has no owner record')
  const account = await e2bCreateAccount(owner, operationId)
  const base = options(account.apiKey)
  const workerSha = isCloudEdition() ? releasedDesktopWorker(template) : undefined
  const metadata = { application: 'mikka', workspaceId, operationId, ...(workerSha ? { workerSha } : {}) }
  if (await e2bInitialAllocationNeedsRecovery(owner, operationId)) {
    const recovered = await reconcileInitialComputerAllocation(workspaceId, owner, operationId)
    if (!recovered) throw new E2BKeyError('e2b_unavailable', 'Bot computer allocation recovery pending')
    const sandboxId = recovered.sandboxId
    return withE2BProviderTime(owner, sandboxId, lifetime, { providerScope: account.scope,
      inspect: () => withE2BErrors(owner, false, () => Sandbox.getInfo(sandboxId, base)) },
    timeoutMs => withE2BErrors(owner, false, () => connectSavedSandbox(sandboxId, {
      ...base, timeoutMs, requestTimeoutMs: E2B_TIMEOUT_REQUEST_BUDGET_MS, retries: 0,
    })))
  }
  base.timeoutMs = await e2bCreationTimeout(owner, account.scope, operationId, template, { workspaceId, runId: null }, lifetime)
  if (isCloudEdition()) armDueTimerSoon('run-recovery')
  const sandbox = await createPrepaidE2B(owner, operationId, () => withE2BErrors(owner, true, () => Sandbox.create(template, { ...base, retries: 0, idempotencyKey: operationId,
    metadata,
    lifecycle: { onTimeout: 'pause', autoResume: false },
  })))
  await verifyE2BAllocation(owner, operationId, sandbox.sandboxId, base)
  await bindE2BResource(owner, 'sandbox', sandbox.sandboxId, account.scope)
  if (template === 'desktop') await bootstrapOfficialInstance(sandbox, 'desktop')
  return sandbox
}

/** Observe an expired desktop allocation by its exact durable create identity.
 * Recovery does not connect, allocate or renew a sandbox. */
export async function reconcileInitialComputerAllocation(workspaceId: string, ownerId: string, operationId: string) {
  if (await releaseInterruptedE2BCreation(ownerId, operationId)) return null
  const account = await e2bResourceAccount(ownerId, 'operation', operationId)
  const prepared = { ...options(account.apiKey), requestTimeoutMs: 8_000, retries: 0 }
  const lookup = await findUniqueE2bSandbox(
    { application: 'mikka', workspaceId, operationId },
    prepared,
    () => new E2BKeyError('e2b_unavailable', 'Bot computer allocation identity unavailable'),
    op => withE2BErrors(ownerId, false, op),
  )
  if (lookup.kind === 'missing') {
    await observeMissingE2BAllocation(ownerId, operationId)
    return null
  }
  await verifyE2BAllocation(ownerId, operationId, lookup.sandbox.sandboxId, prepared, lookup.sandbox)
  await bindE2BResource(ownerId, 'sandbox', lookup.sandbox.sandboxId, account.scope)
  return lookup.sandbox
}

/** Refresh authorization guards without replacing the desktop script baked
 * with each template's package set. Hashes also catch partial guard updates. */
export async function installComputerRuntime(sandbox: Sandbox, budget?: RuntimeBudget) {
  const files = await Promise.all(['viewer-gateway.py', 'lease-driver.py'].map(async name => ({
    path: `/opt/mikka/computer/${name}`, data: await readFile(join(process.cwd(), 'scripts/e2b', name), 'utf8'),
  })))
  const manifest = files.map(file => `${createHash('sha256').update(file.data).digest('hex')}  ${file.path}`).join('\n')
  // Only digests and fixed file names enter the command. The key stays private
  // to this instance, never baked into the public template or logged.
  const start = `if ! sha256sum --check --status <<'MIKKA_RUNTIME_HASHES'
${manifest}
MIKKA_RUNTIME_HASHES
then printf 'mikka-runtime-install-required'; exit 0; fi
set -e
if getent group user >/dev/null; then install -d -m 710 -o root -g user /run/mikka-viewer; else install -d -m 700 /run/mikka-viewer; fi
umask 077
head -c 32 /dev/urandom > /run/mikka-viewer/key
chmod 0755 /opt/mikka/computer/lease-driver.py
nohup flock -n /run/mikka-viewer/gateway.lock /usr/bin/python3 /opt/mikka/computer/viewer-gateway.py </dev/null >>/run/mikka-viewer/gateway.log 2>&1 &
for i in $(seq 1 30); do [ "$(curl -s -o /dev/null -w "%{http_code}" ${SANDBOX_VNC_PROBE_URL})" = 401 ] && exit 0; sleep .2; done
exit 1`
  const result = await sandbox.commands.run(start, { user: 'root', ...runtimeCommandOptions(10_000, budget) })
  if (result.stdout.trim() !== 'mikka-runtime-install-required') return
  await sandbox.files.write(files, { user: 'root', ...runtimeRequestOptions(budget) })
  const installed = await sandbox.commands.run(start, { user: 'root', ...runtimeCommandOptions(10_000, budget) })
  if (installed.stdout.trim() === 'mikka-runtime-install-required') throw new Error('Computer runtime installation failed')
}

const assertValidDisplay = (display: number) => {
  if (!Number.isInteger(display) || display < 1 || display > 999) throw new Error('Invalid display')
}

export async function startDesktop(sandbox: Sandbox, display: number, managedChrome = false, budget?: RuntimeBudget) {
  assertValidDisplay(display)
  await sandbox.commands.run(`bash /opt/mikka/computer/start-desktop.sh ${display}`, { user: 'user', background: true, timeoutMs: 0, ...runtimeRequestOptions(budget), ...(managedChrome ? { envs: { MIKKA_MANAGED_CHROME: '1' } } : {}) })
  await sandbox.commands.run(`for i in $(seq 1 60); do DISPLAY=:${display} xdpyinfo >/dev/null 2>&1 && test -S /home/user/.mikka/vnc/${display}-view.sock && test -S /home/user/.mikka/vnc/${display}-control.sock && exit 0; sleep .25; done; exit 1`, { user: 'user', ...runtimeCommandOptions(20_000, budget) })
}

export async function syncDesktopLease(sandbox: Sandbox, lease: DesktopLease, budget?: RuntimeBudget) {
  // Atomic rename: readers never observe a truncated revocation/control state.
  assertValidDisplay(lease.display)
  // Existing sandboxes may have been provisioned by an older deployment.
  // Install the current guard before publishing a policy-bearing lease.
  const guard = await readFile(join(process.cwd(), 'scripts/e2b/lease-driver.py'), 'utf8')
  await sandbox.files.write('/opt/mikka/computer/lease-driver.py', guard, { user: 'root', ...runtimeRequestOptions(budget) })
  await sandbox.commands.run('chmod 0755 /opt/mikka/computer/lease-driver.py', { user: 'root', ...runtimeCommandOptions(10_000, budget) })
  const path = `/run/mikka-viewer/${lease.display}`
  await sandbox.files.write(`${path}.next`, JSON.stringify(lease), { user: 'root', ...runtimeRequestOptions(budget) })
  // A shared lock is held for the whole CUA driver process. Takeover waits
  // until it exits, then publishes the new lease before granting control.
  await sandbox.commands.run(`touch ${path}.lock; if getent group user >/dev/null; then chown root:user ${path}.lock ${path}.next; chmod 660 ${path}.lock; chmod 640 ${path}.next; else chmod 600 ${path}.lock ${path}.next; fi; flock -x ${path}.lock mv ${path}.next ${path}.json`, { user: 'root', ...runtimeCommandOptions(45_000, budget) })
}

export async function viewerGrant(sandbox: Sandbox, lease: DesktopLease, userId: string, mode: 'view' | 'control') {
  if (mode === 'control' && (lease.controlledBy !== userId || lease.controlUntil <= Date.now() / 1000)) throw new Error('Control is not held')
  const exp = Math.floor(Date.now() / 1000) + 120
  const payload = Buffer.from(JSON.stringify({ ...lease, userId, mode, exp })).toString('base64url')
  const key = await sandbox.files.read('/run/mikka-viewer/key', { user: 'root', format: 'bytes' })
  const signature = createHmac('sha256', key).update(payload).digest('base64url')
  return { url: `wss://${sandbox.getHost(6080)}/vnc?token=${payload}.${signature}`, expiresAt: new Date(exp * 1000).toISOString() }
}

// --- Screen captures (lib/captures/screen.ts) ---------------------------------
// ffmpeg's x11grab on the Bot's own display, as the desktop account. The
// noVNC viewer is untouched: captures read the X display, not the viewer.

const CAPTURE_DIR = '/home/user/.mikka/captures'
const CAPTURE_SCRIPT = '/opt/mikka/computer/screen-capture.sh'
const CAPTURE_VIDEO_SCRIPT = '/opt/mikka/computer/capture-video.mjs'
const assertCaptureTarget = (display: number, id: string) => {
  assertValidDisplay(display)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error('Invalid capture id')
}
const discardCapture = (sandbox: Sandbox, display: number, id: string, signal?: AbortSignal) =>
  sandbox.commands.run(`bash ${CAPTURE_SCRIPT} discard ${display} ${id}`, { user: 'user', timeoutMs: 10_000, signal })
async function discardCaptureBestEffort(sandbox: Sandbox, display: number, id: string, signal?: AbortSignal) {
  if (signal?.aborted) return
  try { await discardCapture(sandbox, display, id, signal) }
  catch (error) { console.warn('[capture] discard temporary file failed', { causes: causeFields(error) }) }
}

async function installCaptureScript(sandbox: Sandbox, signal?: AbortSignal) {
  // Machines provisioned by an older deployment lack it; writing it each time keeps them current.
  // Copied into .output/resources by apps/api/scripts/finalize-build.mjs.
  const scripts = await Promise.all([
    { path: CAPTURE_SCRIPT, source: 'scripts/e2b/screen-capture.sh' },
    { path: CAPTURE_VIDEO_SCRIPT, source: 'packages/daemon/src/agents/capture-video.mjs' },
  ].map(async file => ({ path: file.path, data: await readFile(join(process.cwd(), file.source), { encoding: 'utf8', signal }) })))
  signal?.throwIfAborted()
  await sandbox.files.write(scripts, { user: 'root', signal })
  signal?.throwIfAborted()
  await sandbox.commands.run(`chmod 0755 ${CAPTURE_SCRIPT}`, { user: 'root', timeoutMs: 10_000, signal })
}

export async function captureScreenshot(sandbox: Sandbox, display: number, id: string, signal?: AbortSignal): Promise<Uint8Array> {
  assertCaptureTarget(display, id)
  await installCaptureScript(sandbox, signal)
  signal?.throwIfAborted()
  await sandbox.commands.run(`bash ${CAPTURE_SCRIPT} shot ${display} ${id}`, { user: 'user', timeoutMs: 20_000, signal })
  try {
    signal?.throwIfAborted()
    return await sandbox.files.read(`${CAPTURE_DIR}/${id}.png`, { user: 'user', format: 'bytes', signal })
  } finally {
    await discardCaptureBestEffort(sandbox, display, id, signal)
  }
}

export async function startScreenRecording(sandbox: Sandbox, display: number, id: string, seconds: number, signal?: AbortSignal) {
  assertCaptureTarget(display, id)
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 300) throw new Error('Invalid recording length')
  await installCaptureScript(sandbox, signal)
  signal?.throwIfAborted()
  await sandbox.commands.run(`bash ${CAPTURE_SCRIPT} record ${display} ${id} ${seconds}`, { user: 'user', background: true, timeoutMs: 0, signal })
  signal?.throwIfAborted()
  await sandbox.commands.run(`bash ${CAPTURE_SCRIPT} started ${display} ${id}`, { user: 'user', timeoutMs: 10_000, signal })
}

/** Ends the recording and returns the mp4 with its length; the file leaves the machine. */
export async function stopScreenRecording(sandbox: Sandbox, display: number, id: string, signal?: AbortSignal, steps: RecordingStep[] = []): Promise<{ bytes: Uint8Array; durationMs: number; steps?: RecordingStep[] }> {
  // The script the recording started with is on the machine; a run ending
  // elsewhere (heartbeat, completion) need not bundle it.
  assertCaptureTarget(display, id)
  signal?.throwIfAborted()
  try {
    await sandbox.commands.run(`bash ${CAPTURE_SCRIPT} stop ${display} ${id}`, { user: 'user', timeoutMs: 30_000, signal })
    signal?.throwIfAborted()
    // Only data goes in this file. Labels never enter a command or FFmpeg filter.
    await sandbox.files.write(`${CAPTURE_DIR}/${id}.steps.json`, JSON.stringify({ steps, timeoutMs: 75_000 }), { user: 'user', signal })
    const processed = await sandbox.commands.run(`node ${CAPTURE_VIDEO_SCRIPT} ${CAPTURE_DIR}/${id}.mp4 ${CAPTURE_DIR}/${id}.processed.mp4 ${CAPTURE_DIR}/${id}.steps.json`, { user: 'user', timeoutMs: 80_000, signal })
    const result = JSON.parse(processed.stdout.trim()) as ProcessedCaptureVideo
    if (!Number.isSafeInteger(result.durationMs) || result.durationMs <= 0 || result.durationMs > 300_000 || !Array.isArray(result.steps))
      throw new Error('Recording processing result is invalid')
    const bytes = await sandbox.files.read(`${CAPTURE_DIR}/${id}.processed.mp4`, { user: 'user', format: 'bytes', signal })
    return { bytes, durationMs: result.durationMs, steps: result.steps }
  } finally {
    await discardCaptureBestEffort(sandbox, display, id, signal)
  }
}
