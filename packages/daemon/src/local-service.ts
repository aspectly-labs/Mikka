import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  DAEMON_RPC_ERRORS, type DaemonRpcParams, type DaemonRpcResult, type DeviceForemanBinding,
  type DeviceForemanRequest, type DeviceForemanResponse,
} from '@mikka/protocol'
import { foremanResultSchema, type ThreadForemanResult } from '@mikka/protocol/eve-foreman'
import { DaemonError, ServerUnreachableError } from './errors'
import { readJson, writeJsonAtomic } from './fs-util'
import { localModelPort, localModelURL, localSettings, verifyLocalModel, type LocalSettings } from './local-model'
import type { ServerLink } from './server-link'
import { SessionRejectedError } from './server-link-http'

type Control = DaemonRpcParams<'device.foreman'>
type Status = DaemonRpcResult<'device.foreman'>
type Lease = NonNullable<DeviceForemanResponse<'next'>['job']>
type Options = {
  binding: DeviceForemanBinding
  model: string | null
  resources: string
  dataDir: string
  link: ServerLink
  rejected: () => void
}
const pollMs = 5_000
const renewMs = 10_000

export function foremanDirectory(root: string, binding: DeviceForemanBinding) {
  const { serverUrl, deviceId, ownerId } = binding
  const key = createHash('sha256').update(JSON.stringify([serverUrl, deviceId, ownerId])).digest('hex')
  return join(root, 'foreman', key)
}

function controlFailure(error: unknown) {
  const known = ['localModelRequired', 'localResourcesMissing', 'localModelSettingsInvalid', 'localModelUnavailable', 'localModelNotListed']
  return error instanceof Error && known.includes(error.message) ? error.message : 'localServiceUnavailable'
}

/** One authorized device session. A socket loss discards this instance.
 * The next registration supplies the server's current model selection. */
export class DeviceForeman {
  private readonly lifetime = new AbortController()
  private readonly directory: string
  private readonly file: string
  private model: string | null
  private error?: string
  private commands: Promise<unknown> = Promise.resolve()
  private worker?: { controller: AbortController; done: Promise<void>; settings: LocalSettings }
  private retry?: NodeJS.Timeout

  constructor(private readonly options: Options) {
    this.directory = foremanDirectory(options.dataDir, options.binding)
    this.file = join(this.directory, 'settings.json')
    this.model = options.model
    if (this.model) this.restore()
  }

  private call<A extends DeviceForemanRequest['action']>(request: DeviceForemanRequest & { action: A }, signal: AbortSignal) {
    signal.throwIfAborted()
    const { link, binding } = this.options
    if (!link.foreman || link.serverUrl !== binding.serverUrl) throw new Error('localDeviceMismatch')
    return link.foreman<A>(binding.deviceId, request, signal).catch(error => {
      if (error instanceof SessionRejectedError && !signal.aborted) this.options.rejected()
      throw error
    })
  }

  /** Queue configuration changes only. A job never blocks a stop request. */
  control(input: Control): Promise<Status> {
    const { expected } = input, { binding } = this.options
    if (expected && (expected.serverUrl !== binding.serverUrl || expected.ownerId !== binding.ownerId || expected.deviceId !== binding.deviceId))
      throw new DaemonError(DAEMON_RPC_ERRORS.unauthorized, 'localDeviceMismatch')
    const response = this.commands.then(async () => {
      const signal = this.lifetime.signal
      signal.throwIfAborted()
      try {
        if (input.action === 'start') await this.enable(input.model, input.modelUrl)
        if (input.action === 'status' && this.worker) {
          const { model, port } = this.worker.settings
          await verifyLocalModel(model, port, signal)
        }
        if (input.action === 'stop') {
          clearTimeout(this.retry)
          await this.stopWorker()
          if ((await this.call({ action: 'configure', model: null }, signal)).configured) throw new Error('localServiceUnavailable')
          this.model = null
          this.error = undefined
        }
      } catch (error) {
        if (input.action === 'stop') this.error = controlFailure(error)
        if (!signal.aborted) return { ...binding, state: 'unavailable' as const, model: this.model, error: controlFailure(error) }
      }
      signal.throwIfAborted()
      return { ...binding, model: this.model, state: this.error ? 'unavailable' as const : this.model ? 'running' as const : 'stopped' as const,
        ...(this.error ? { error: this.error } : {}) }
    })
    this.commands = response.catch(error => {
      if (!this.lifetime.signal.aborted) this.error = controlFailure(error)
    })
    return response
  }

  private restore() {
    this.commands = this.commands.then(async () => {
      if (!this.model || this.lifetime.signal.aborted) return
      try { await this.enable(this.model, undefined, true) }
      catch (error) {
        if (this.lifetime.signal.aborted) return
        this.error = controlFailure(error)
        if (this.error !== 'localModelRequired') this.retry = setTimeout(() => this.restore(), pollMs).unref()
      }
    })
  }

  private async enable(requested?: string, address?: string, restore = false) {
    const signal = this.lifetime.signal
    const saved = localSettings.safeParse(readJson(this.file)).data
    const model = requested ?? saved?.model
    if (!model || (restore && !saved?.models.includes(model))) throw new Error('localModelRequired')
    const port = address === undefined ? saved?.port ?? 11434 : localModelPort(address)
    const eve = join(this.options.resources, 'eve')
    if (!existsSync(join(eve, 'server/index.mjs')) || !existsSync(join(eve, 'mikka-eve-build.json'))) throw new Error('localResourcesMissing')
    const settings = await verifyLocalModel(model, port, signal)
    const response = await this.call({ action: 'configure', model, models: settings.models }, signal)
    if (!response.configured) throw new Error('localServiceUnavailable')
    clearTimeout(this.retry)
    if (this.worker?.settings.port !== port) await this.stopWorker()
    signal.throwIfAborted()
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    writeJsonAtomic(this.file, settings)
    this.model = model
    this.error = undefined
    // Re-selecting a model on this endpoint must not cancel an admitted turn.
    if (this.worker) {
      Object.assign(this.worker.settings, settings)
      return
    }
    const controller = new AbortController()
    this.worker = { controller, settings, done: this.poll(settings, AbortSignal.any([signal, controller.signal])) }
  }

  private async poll(settings: LocalSettings, signal: AbortSignal) {
    while (!signal.aborted) {
      let wait = pollMs
      try {
        const { job } = await this.call({ action: 'next' }, signal)
        if (signal.aborted) break
        this.error = undefined
        if (job && job.ownerId === this.options.binding.ownerId) {
          await this.execute(job, settings, signal)
          wait = 1_000
        }
      } catch {
        if (!signal.aborted) this.error = 'localServiceUnavailable'
      }
      try { await delay(wait, undefined, { signal, ref: false }) }
      catch (error) {
        if (signal.aborted) break
        throw error
      }
    }
  }

  private async execute(job: Lease, settings: LocalSettings, signal: AbortSignal) {
    const { model, leaseId, ...input } = job
    const lease = { attemptId: input.attemptId, leaseId }
    const check = async (current: AbortSignal) => (await this.call({ action: 'check', ...lease }, current)).active
    if (!await check(signal)) return
    const controller = new AbortController()
    const active = AbortSignal.any([signal, controller.signal])
    let result: ThreadForemanResult
    // Loss of authority (including an unreachable relay) stops local inference.
    const watch = (async () => {
      try {
        while (!active.aborted) {
          await delay(renewMs, undefined, { signal: active, ref: false })
          if (!await check(active)) break
        }
      } catch {
        if (!active.aborted) this.error = 'localServiceUnavailable'
      }
      controller.abort()
    })()
    try {
      if (!settings.models.includes(model)) throw new Error('localModelNotListed')
      await verifyLocalModel(model, settings.port, active)
      const { runDeviceForeman } = await import('./device-foreman-runner')
      active.throwIfAborted()
      result = foremanResultSchema.parse(await runDeviceForeman(input, { model, baseURL: localModelURL(settings.port) },
        { signal: active, resources: this.options.resources, dataDir: this.directory }))
    } catch (error) {
      // Never send an exception, credential or model response as an error.
      if (!active.aborted) this.error = controlFailure(error)
      result = { kind: 'failed', text: '' }
    }
    const lost = active.aborted
    controller.abort()
    await watch
    if (lost) return
    // Retry only this result under this lease, never inference or another issuer.
    for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
      try {
        if (await check(signal)) await this.call({ action: 'finish', ...lease, result }, signal)
        return
      } catch (error) {
        if (!(error instanceof ServerUnreachableError) || attempt === 2) throw error
        await delay(1_000, undefined, { signal, ref: false })
      }
    }
  }

  private async stopWorker() {
    const worker = this.worker
    this.worker = undefined
    worker?.controller.abort()
    await worker?.done
  }

  async close() {
    this.lifetime.abort()
    clearTimeout(this.retry)
    this.model = null
    await Promise.all([this.commands, this.stopWorker()])
  }
}
