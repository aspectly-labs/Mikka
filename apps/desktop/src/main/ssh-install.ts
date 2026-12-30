import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import daemonPackage from '@mikka/daemon/package.json' with { type: 'json' }
import { LOCAL_TARGET, type LocalInstallState } from '@mikka/protocol/bridge'
import { sameAccount, type DesktopScope } from './server-policy'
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

export type InstallationProfile = DesktopScope & { dataDir: string; resources?: string }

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
  ) {}
  private report(patch: Partial<LocalInstallState>) {
    this.current = { ...this.current!, ...patch }
  }
  private assertCurrent() {
    if (sameAccount(this.profile, this.currentProfile(this.profile.ownerId))) return
    this.controller.abort()
    throw new Error('Signed-in account changed')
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
    if (!this.controller.signal.aborted) this.report({ status: 'failed', retryable: true, reason, error: failure })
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
  private async waitOnline(allowUnregistered = false): Promise<'online' | 'unregistered'> {
    for (let attempt = 0; attempt < 30; attempt++) {
      this.controller.signal.throwIfAborted()
      const status = await this.run(`mikka daemon status --server ${quote(this.profile.serverUrl)}${this.flags()}`).catch(() => '')
      let daemon: { server?: string; deviceId?: string; signedIn?: boolean }
      try { const parsed = JSON.parse(status); daemon = parsed && typeof parsed === 'object' ? parsed : {} } catch { daemon = {} }
      if (allowUnregistered && daemon.server === 'unregistered' && daemon.signedIn === false) return 'unregistered'
      if (daemon.server === 'online') {
        if (typeof daemon.deviceId !== 'string' || !daemon.deviceId) throw new Error('Device does not belong to the signed-in account')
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
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    throw new Error('Device did not come online within 30 seconds')
  }
}
