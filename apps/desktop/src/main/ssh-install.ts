import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { connectDaemonInDataDir, type DaemonClient } from '@mikka/daemon/client'
import daemonPackage from '@mikka/daemon/package.json' with { type: 'json' }
import { daemonPaths } from '@mikka/daemon/paths'
import { LOCAL_TARGET, type LocalInstallState } from '@mikka/protocol/bridge'
import { officialAccount, sameAccount, type DesktopScope } from './server-policy'
import type { LocalSetup } from '../../../../lib/local-device-setup'
import { InstallProcessError, installFailure, INSTALL_FAILURE_REASON, nodeDiscoveryScript, redactInstallLog } from './local-install'

export const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

/** The person's login shell, so a Finder-launched app sees the PATH where node and npm live. */
export function loginShell(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform) {
  const shell = env.SHELL && /^\/[\w/.+-]+$/.test(env.SHELL) ? env.SHELL : platform === 'darwin' ? '/bin/zsh' : '/bin/sh'
  return { command: shell, args: (script: string) => ['-lc', script] }
}

export function runProcess(command: string, args: string[], input?: string, timeout = 60_000, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    // A login shell/npm can start children. Cancelling only the shell leaves
    // those installers writing into the next attempt's package directory.
    // Own one POSIX process group; never signal an inherited/user service group.
    const grouped = process.platform !== 'win32'
    const child = spawn(command, args, { detached: grouped, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''; let error = ''
    let timedOut = false
    let stopped = false
    let closed = false
    const stop = () => {
      if (stopped || closed || !child.pid) return
      stopped = true
      try {
        if (grouped) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch (reason) { if ((reason as NodeJS.ErrnoException).code !== 'ESRCH') reject(reason) }
    }
    const abort = () => { stop() }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    // Resolve/reject only after close, including timed out commands. Cleanup
    // must not start a new installation while the old command is still alive.
    const timer = setTimeout(() => { timedOut = true; stop() }, timeout)
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { error += chunk })
    child.on('error', reason => { closed = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(reason) })
    child.on('close', code => {
      closed = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) { reject(new InstallProcessError('cancelled', redactInstallLog(output, input), redactInstallLog(error, input), code)); return }
      if (timedOut) { reject(new InstallProcessError('Installation timed out', redactInstallLog(output, input), redactInstallLog(error, input), code)); return }
      if (code === 0) resolve(output.slice(-65536).trim())
      else reject(new InstallProcessError(redactInstallLog(error.trim(), input) || `Installation command failed (${code})`, redactInstallLog(output, input), redactInstallLog(error, input), code))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

class LocalAccountUnconfirmed extends Error {}
class PublicInstallBlockedError extends Error {}

export type InstallationProfile = DesktopScope & {
  dataDir: string
  resources?: string
  /** Explicitly opt in to installing `@aspectlylabs/mikka` from public npm on a self-hosted server. */
  allowPublicInstall?: boolean
}

export type DaemonOnlineStatus = {
  server?: string
  deviceId?: string | null
  signedIn?: boolean
  serverUrl?: string
  ownerId?: string
}

export type ReadDaemonStatus = (profile: InstallationProfile, signal: AbortSignal) => Promise<DaemonOnlineStatus | null>

const DAEMON_CLIENT = { name: 'mikka-desktop', version: daemonPackage.version }
const WAIT_ONLINE_TIMEOUT_MS = 30_000
const WAIT_ONLINE_MAX_TICKS = 30
const WAIT_ONLINE_MAX_FS_WAKES = 10

/** Direct Unix socket RPC status check, avoiding spawning login shells and Node processes. */
export async function readLocalDaemonStatus(profile: InstallationProfile, signal: AbortSignal): Promise<DaemonOnlineStatus | null> {
  signal.throwIfAborted()
  let client: DaemonClient | undefined
  const onAbort = () => { client?.close() }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    client = await connectDaemonInDataDir(profile.dataDir, DAEMON_CLIENT, { timeoutMs: 2_000 })
    if (signal.aborted) return null
    const status = await client.request('daemon.status')
    if (signal.aborted) return null
    return {
      server: status.server,
      deviceId: status.deviceId,
      signedIn: status.signedIn,
      serverUrl: status.serverUrl,
      ownerId: status.ownerId,
    }
  } catch (error) {
    if (signal.aborted) throw error
    return null
  } finally {
    signal.removeEventListener('abort', onAbort)
    client?.close()
  }
}

export class LocalInstaller {
  private controller = new AbortController()
  private pending: Promise<void> = Promise.resolve()
  private current?: LocalInstallState
  private profile!: InstallationProfile
  private nodeBin?: string
  constructor(
    private readonly currentProfile: (ownerId: string) => InstallationProfile | null,
    private mintToken: (signal: AbortSignal) => Promise<string>,
    private verifyLocalDevice: (deviceId: string, ownerId: string) => Promise<boolean>,
    private flavor: 'prod' | 'dev' = 'prod',
    private execute = runProcess,
    private home = homedir(),
    private shell = loginShell(),
    private readStatus: ReadDaemonStatus = readLocalDaemonStatus,
  ) {}
  private report(patch: Partial<LocalInstallState>) {
    this.current = { ...this.current!, ...patch }
  }
  private assertCurrent() {
    if (sameAccount(this.profile, this.currentProfile(this.profile.ownerId))) return
    this.controller.abort()
    throw new Error('Signed-in account changed')
  }
  private allowPublicInstall(): boolean {
    return officialAccount(this.profile)
      || this.profile.allowPublicInstall === true
      || process.env.MIKKA_ALLOW_PUBLIC_DAEMON_INSTALL === '1'
  }
  state() { return this.current && sameAccount(this.profile, this.currentProfile(this.profile.ownerId)) ? { ...this.current } : null }
  async scopeChanged() {
    if (this.current?.status === 'running' && !this.state()) await this.cancel(this.current.id)
    if (!this.state()) this.current = undefined
  }
  async start(ownerId: string, action: LocalSetup) {
    const profile = this.currentProfile(ownerId)
    if (!profile || profile.ownerId !== ownerId) throw new Error('Sign in to register a device')
    // Cancellation reports failure before the old command has closed.
    if (this.controller.signal.aborted) await this.pending
    if (this.current?.status === 'running' && !sameAccount(profile, this.profile)) await this.cancel(this.current.id)
    if (!sameAccount(profile, this.currentProfile(ownerId))) throw new Error('Signed-in account changed')
    if (this.current?.status === 'running') return this.state()
    if (action === 'none') {
      this.current = undefined
      return null
    }
    this.controller = new AbortController()
    this.nodeBin = undefined
    this.profile = profile
    this.current = { id: randomUUID(), target: LOCAL_TARGET, step: action === 'install' ? 'check' : 'service', status: 'running' }
    this.pending = action === 'install' ? this.install() : this.repair()
    return this.state()
  }
  async cancel(id: string) {
    if (this.current?.id !== id || this.current.status !== 'running') throw new Error('No active installation')
    this.controller.abort()
    this.report({ status: 'failed', reason: 'cancelled', retryable: true, error: { code: 'installer_failed', cause: 'cancelled', remedy: 'retry' } })
    await this.pending
    return this.state()
  }
  private async run(command: string, input?: string, timeout?: number) {
    const signal = this.controller.signal
    this.assertCurrent()
    signal.throwIfAborted()
    const path = this.nodeBin ? `export PATH=${quote(join(this.home, '.mikka/npm/bin'))}:${quote(this.nodeBin)}:"$PATH"; ` : ''
    const output = await this.execute(this.shell.command, this.shell.args(path + command), input, timeout, signal)
    signal.throwIfAborted()
    this.assertCurrent()
    return output
  }
  private async fail(error: unknown) {
    if (this.controller.signal.aborted || !this.current) return
    const failure = installFailure(error, this.current.step)
    const logPath = join(this.home, '.mikka', 'logs', `installer-${this.current.id}.log`)
    const diagnostic = error instanceof InstallProcessError
      ? `exitCode=${error.exitCode}\n--- stdout ---\n${error.stdout}\n--- stderr ---\n${error.stderr}`
      : error instanceof Error ? error.message : 'Unknown installer failure'
    try {
      await mkdir(join(this.home, '.mikka', 'logs'), { recursive: true, mode: 0o700 })
      await writeFile(logPath, `step=${this.current.step}\ncode=${failure.code}\ncause=${failure.cause}\n${redactInstallLog(diagnostic)}\n`, { mode: 0o600 })
      failure.logPath = logPath
    } catch { /* A read-only home still gets the structured failure, without an invented log path. */ }
    const summary = INSTALL_FAILURE_REASON[failure.cause]
    const reason = summary + (diagnostic.trim() === summary ? '' : `\n\n${redactInstallLog(diagnostic)}`)
    const retryable = !(error instanceof PublicInstallBlockedError)
    if (!this.controller.signal.aborted) this.report({ status: 'failed', retryable, reason, error: failure })
  }
  private flags() {
    const { ownerId, dataDir, resources } = this.profile
    return ` --owner-id ${quote(ownerId)} --data-dir ${quote(dataDir)}` + (resources ? ` --local-resources ${quote(resources)}` : '') + (this.flavor === 'dev' ? ' --dev' : '')
  }
  private installService() {
    return this.run(`mikka daemon service install --server ${quote(this.profile.serverUrl)} --device-type laptop${this.flags()}`)
  }
  private async install() {
    try {
      if (!this.allowPublicInstall()) {
        this.report({ step: 'install' })
        throw new PublicInstallBlockedError(
          `Automatic public npm install is disabled for self-hosted server ${this.profile.serverUrl}. Install @aspectlylabs/mikka manually from your approved registry and retry.`,
        )
      }
      const engine = daemonPackage.engines.node
      const minimum = /^>=(\d+)$/.exec(engine)?.[1]
      if (!minimum) throw new Error('Unsupported daemon Node engine range')
      await this.selectNode(Number(minimum))
      this.report({ step: 'install' })
      await this.run(`npm install --global --cache ${quote(join(this.home, '.mikka/npm-cache'))} --prefix ${quote(join(this.home, '.mikka/npm'))} @aspectlylabs/mikka`, undefined, 300_000)
      this.report({ step: 'service' })
      await this.installService()
      await this.connect()
    } catch (error) { await this.fail(error) }
  }
  private async connect() {
    this.report({ step: 'connect' })
    this.assertCurrent()
    const token = await this.mintToken(this.controller.signal)
    this.controller.signal.throwIfAborted()
    // Token travels only on stdin, never argv, logs or shell text.
    await this.run(`mikka daemon login --server ${quote(this.profile.serverUrl)} --registration-token-stdin${this.flags()}`, `${token}\n`)
    await this.waitOnline()
  }
  private async selectNode(minimum = 22) {
    const result = await this.run(`/bin/sh -c ${quote(nodeDiscoveryScript(minimum, this.home))}`)
    const selected = result.split('\n').find(line => line.startsWith('MIKKA_NODE_BIN='))?.slice('MIKKA_NODE_BIN='.length)
    if (selected?.startsWith('/') && !/[\r\n]/.test(selected)) this.nodeBin = selected
  }
  private async repair() {
    try {
      await this.selectNode()
      await this.installService()
      if (await this.waitOnline(true) === 'online') return
    } catch (error) {
      if (this.controller.signal.aborted) return
      if (error instanceof LocalAccountUnconfirmed) { this.report({ step: 'connect' }); await this.fail(error); return }
      this.report({ step: 'check' })
      await this.install()
      return
    }
    // The installed daemon answered and explicitly has no credential. Sign it
    // in through the same enrollment flow; reinstalling would stop a working
    // service and needlessly bootstrap it a second time.
    try { await this.connect() } catch (error) { await this.fail(error) }
  }
  private watchSocketDirectory(onEvent: () => void): FSWatcher | undefined {
    if (!existsSync(this.profile.dataDir)) return undefined
    const paths = daemonPaths(this.profile.dataDir)
    const relevant = new Set([basename(paths.socket), basename(paths.secret)])
    try {
      const watcher = watch(this.profile.dataDir, { persistent: false }, (_event, name) => {
        if (!name || relevant.has(String(name))) onEvent()
      })
      watcher.on('error', () => { watcher.close() })
      return watcher
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
      throw error
    }
  }
  private waitRetryDelay(ms: number, wake: { notify?: () => void }): Promise<'timeout' | 'woke'> {
    const signal = this.controller.signal
    if (signal.aborted) return Promise.reject(signal.reason)
    return new Promise<'timeout' | 'woke'>((resolve, reject) => {
      let settled = false
      const finish = (reason: 'timeout' | 'woke') => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        wake.notify = undefined
        resolve(reason)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        wake.notify = undefined
        reject(signal.reason)
      }
      const timer = setTimeout(() => finish('timeout'), ms)
      wake.notify = () => finish('woke')
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  private async waitOnline(allowUnregistered = false): Promise<'online' | 'unregistered'> {
    const wake: { notify?: () => void } = {}
    let waitingForSocket = false
    let fsWakes = 0
    const onFsEvent = () => {
      if (waitingForSocket && fsWakes < WAIT_ONLINE_MAX_FS_WAKES) {
        fsWakes++
        wake.notify?.()
      }
    }
    let watcher = this.watchSocketDirectory(onFsEvent)
    const deadline = Date.now() + WAIT_ONLINE_TIMEOUT_MS
    try {
      for (let ticks = 0; ticks < WAIT_ONLINE_MAX_TICKS && Date.now() < deadline;) {
        this.controller.signal.throwIfAborted()
        this.assertCurrent()
        watcher ??= this.watchSocketDirectory(onFsEvent)
        const daemon = await this.readStatus(this.profile, this.controller.signal).catch(error => {
          if (this.controller.signal.aborted) throw error
          return null
        })
        this.controller.signal.throwIfAborted()
        if (allowUnregistered && daemon?.server === 'unregistered' && daemon.signedIn === false) return 'unregistered'
        if (daemon?.server === 'online') {
          if (
            (daemon.serverUrl && daemon.serverUrl !== this.profile.serverUrl)
            || (daemon.ownerId && daemon.ownerId !== this.profile.ownerId)
            || typeof daemon.deviceId !== 'string'
            || !daemon.deviceId
          ) throw new Error('Device does not belong to the signed-in account')
          let owned: boolean
          this.assertCurrent()
          try { owned = await this.verifyLocalDevice(daemon.deviceId, this.profile.ownerId) }
          catch (error) { throw new LocalAccountUnconfirmed('Device account could not be confirmed', { cause: error }) }
          if (!owned) throw new Error('Device does not belong to the signed-in account')
          this.controller.signal.throwIfAborted()
          this.assertCurrent()
          this.report({ status: 'online', deviceId: daemon.deviceId })
          return 'online'
        }
        waitingForSocket = daemon === null
        try {
          const reason = await this.waitRetryDelay(Math.min(1000, Math.max(1, deadline - Date.now())), wake)
          if (reason === 'timeout') ticks++
        } finally {
          waitingForSocket = false
        }
      }
      throw new Error('Device did not come online within 30 seconds')
    } finally {
      watcher?.close()
    }
  }
}
