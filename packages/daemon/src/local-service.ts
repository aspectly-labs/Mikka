import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  DAEMON_RPC_ERRORS, type DaemonRpcParams, type DaemonRpcResult, type DeviceForemanBinding,
  type DeviceForemanCommand, type DeviceForemanRequest,
} from '@mikka/protocol'
import { foremanResultSchema, type ForemanStreamChunk, type ThreadForemanResult } from '@mikka/protocol/eve-foreman'
import { DaemonError, ServerUnreachableError } from './errors'
import { readJson, writeJsonAtomic } from './fs-util'
import { localModelPort, localModelURL, localSettings, verifyLocalModel, type LocalSettings } from './local-model'
import type { ServerLink } from './server-link'
import { SessionRejectedError } from './server-link-http'

type Control = DaemonRpcParams<'device.foreman'>
type Status = DaemonRpcResult<'device.foreman'>
type Options = {
  binding: DeviceForemanBinding
  model: string | null
  resources: string
  dataDir: string
  link: ServerLink
  redial: (error: SessionRejectedError | ServerUnreachableError) => void
}
type ActiveWorker = { attemptId: string; controller: AbortController; done: Promise<void> }

const MAX_STARTED_ATTEMPTS = 256
const MAX_STREAM_BATCH = 64
const MAX_STREAM_DELTA = 8_000
const STREAM_DRAIN_MS = 500

function coalesceStreamChunks(queue: ForemanStreamChunk[], incoming: readonly ForemanStreamChunk[]) {
  for (const chunk of incoming) {
    const previous = queue.at(-1)
    if (
      previous
      && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')
      && previous.type === chunk.type
      && previous.delta.length + chunk.delta.length <= MAX_STREAM_DELTA
    ) {
      queue[queue.length - 1] = { type: previous.type, delta: previous.delta + chunk.delta }
      continue
    }
    if (queue.length < MAX_STREAM_BATCH) queue.push(chunk)
  }
}

/** @internal */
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
  private settings?: LocalSettings
  private pending?: DeviceForemanCommand
  private restoring = false
  private startedRestore = false
  private readonly started = new Set<string>()
  private worker?: ActiveWorker

  constructor(private readonly options: Options) {
    this.directory = foremanDirectory(options.dataDir, options.binding)
    this.file = join(this.directory, 'settings.json')
    this.model = options.model
  }

  /** Restores a previously configured model selection outside the constructor. */
  start(): this {
    if (!this.model || this.startedRestore || this.lifetime.signal.aborted) return this
    this.startedRestore = true
    this.restoring = true
    this.commands = this.enable(this.model, undefined, true)
      .catch(error => {
        if (!this.lifetime.signal.aborted) {
          this.error = controlFailure(error)
          this.restoring = false
          this.startPending()
        }
      })
      .finally(() => {
        this.restoring = false
      })
    return this
  }

  private call<A extends DeviceForemanRequest['action']>(request: DeviceForemanRequest & { action: A }, signal: AbortSignal) {
    signal.throwIfAborted()
    const { link, binding } = this.options
    if (!link.foreman || link.serverUrl !== binding.serverUrl) throw new Error('localDeviceMismatch')
    return link.foreman<A>(binding.deviceId, request, signal).catch(error => {
      if (error instanceof SessionRejectedError && !signal.aborted) this.options.redial(error)
      throw error
    })
  }

  /** Queue configuration changes only. A job never blocks a stop request. */
  control(input: Control): Promise<Status> {
    const { expected } = input, { binding } = this.options
    if (expected.serverUrl !== binding.serverUrl || expected.ownerId !== binding.ownerId || expected.deviceId !== binding.deviceId)
      throw new DaemonError(DAEMON_RPC_ERRORS.unauthorized, 'localDeviceMismatch')
    const response = this.commands.then(async () => {
      const signal = this.lifetime.signal
      signal.throwIfAborted()
      try {
        if (input.action === 'start') await this.enable(input.model, input.modelUrl)
        if (input.action === 'status' && this.settings) {
          const { model, port } = this.settings
          await verifyLocalModel(model, port, signal)
          this.error = undefined
        }
        if (input.action === 'stop') {
          this.pending = undefined
          await this.stopWorker()
          if ((await this.call({ action: 'configure', model: null }, signal)).configured) throw new Error('localServiceUnavailable')
          this.model = null
          this.error = undefined
        }
      } catch (error) {
        const failure = controlFailure(error)
        if (input.action === 'stop' || input.action === 'status') this.error = failure
        if (!signal.aborted) return { ...binding, state: 'unavailable' as const, model: this.model, error: failure }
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
    if (this.settings && this.settings.port !== port) await this.stopWorker()
    signal.throwIfAborted()
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    writeJsonAtomic(this.file, settings)
    this.model = model
    this.error = undefined
    this.settings = settings
    this.startPending()
  }

  /** A commands read may race configuration or repeat a turn after delivery. */
  sync(command: DeviceForemanCommand | null) {
    if (command !== null && command.ownerId !== this.options.binding.ownerId) return
    if (command === null) {
      this.pending = undefined
      this.worker?.controller.abort()
      return
    }
    if (this.worker?.attemptId === command.attemptId || this.started.has(command.attemptId)) return
    this.pending = command
    if (this.worker && this.worker.attemptId !== command.attemptId) this.worker.controller.abort()
    this.startPending()
  }

  private recordStarted(attemptId: string) {
    this.started.add(attemptId)
    while (this.started.size > MAX_STARTED_ATTEMPTS) {
      const oldest = this.started.values().next().value
      if (oldest === undefined) break
      this.started.delete(oldest)
    }
  }

  private launchWorker(attemptId: string, run: (signal: AbortSignal) => Promise<void>, onError: (error: unknown) => void) {
    const controller = new AbortController()
    const worker: ActiveWorker = { attemptId, controller, done: Promise.resolve() }
    this.worker = worker
    worker.done = run(controller.signal).catch(error => {
      if (controller.signal.aborted) return
      onError(error)
    }).finally(() => {
      if (this.worker === worker) {
        this.worker = undefined
        this.startPending()
      }
    })
  }

  /** Keep only the latest assignment while the previous Eve process exits. */
  private startPending() {
    const { settings, pending } = this
    if (!pending || this.worker) return
    if (!settings) {
      // Honest failure when restore already failed; keep queued while restoring or stopped.
      if (!this.model || this.restoring || this.error === undefined) return
      this.pending = undefined
      this.recordStarted(pending.attemptId)
      this.launchWorker(
        pending.attemptId,
        signal => this.finishAttempt(pending.attemptId, { kind: 'failed', text: '' }, signal),
        error => { if (error instanceof ServerUnreachableError) this.options.redial(error) },
      )
      return
    }
    this.pending = undefined
    this.recordStarted(pending.attemptId)
    this.error = undefined
    this.launchWorker(
      pending.attemptId,
      signal => this.execute(pending, settings, signal),
      error => {
        this.error = controlFailure(error)
        if (error instanceof ServerUnreachableError) this.options.redial(error)
      },
    )
  }

  private createAttemptStreamRelay(attemptId: string, signal: AbortSignal) {
    const streamController = new AbortController()
    const streamSignal = AbortSignal.any([signal, streamController.signal])
    const queue: ForemanStreamChunk[] = []
    let active: Promise<void> | null = null
    let closed = false

    const pump = async (): Promise<void> => {
      try {
        while (!closed && !streamSignal.aborted && queue.length > 0) {
          const batch = queue.splice(0, MAX_STREAM_BATCH)
          const response = await this.call({ action: 'stream', attemptId, chunks: batch }, streamSignal)
          if (!response.accepted) {
            closed = true
            queue.length = 0
            return
          }
        }
      } catch (error) {
        // Streaming is best-effort live preview; stop relaying for this attempt without stalling finishAttempt.
        closed = true
        queue.length = 0
        if (error instanceof Error && !streamSignal.aborted) return
      } finally {
        active = null
        if (!closed && !streamSignal.aborted && queue.length > 0) active = pump()
      }
    }

    return {
      push(chunks: readonly ForemanStreamChunk[]) {
        if (closed || streamSignal.aborted || !chunks.length) return
        coalesceStreamChunks(queue, chunks)
        if (!active && queue.length > 0) active = pump()
      },
      async finish() {
        if (active && !closed && !signal.aborted) {
          let timer: NodeJS.Timeout | undefined
          const timeout = new Promise<void>(resolve => {
            timer = setTimeout(resolve, STREAM_DRAIN_MS)
            timer.unref?.()
          })
          try { await Promise.race([active, timeout]) }
          finally { clearTimeout(timer) }
        }
        closed = true
        queue.length = 0
        streamController.abort()
      },
      abort() {
        closed = true
        queue.length = 0
        streamController.abort()
      },
    }
  }

  private async finishAttempt(attemptId: string, result: ThreadForemanResult, signal: AbortSignal) {
    // Retry only this result for this attempt on the registered server.
    for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
      try {
        await this.call({ action: 'finish', attemptId, result }, signal)
        return
      } catch (error) {
        if (!(error instanceof ServerUnreachableError) || attempt === 2) throw error
        await delay(1_000, undefined, { signal, ref: false })
      }
    }
  }

  private async execute(job: DeviceForemanCommand, settings: LocalSettings, signal: AbortSignal) {
    const { model, ...input } = job
    const streamRelay = this.createAttemptStreamRelay(input.attemptId, signal)
    let result: ThreadForemanResult
    try {
      if (!settings.models.includes(model)) throw new Error('localModelNotListed')
      await verifyLocalModel(model, settings.port, signal)
      const { runDeviceForeman } = await import('./device-foreman-runner')
      signal.throwIfAborted()
      result = foremanResultSchema.parse(await runDeviceForeman(input, { model, baseURL: localModelURL(settings.port) },
        { signal, resources: this.options.resources, dataDir: this.directory, onStream: chunks => streamRelay.push(chunks) }))
    } catch (error) {
      // Never send an exception, credential or model response as an error.
      streamRelay.abort()
      if (signal.aborted) return
      this.error = controlFailure(error)
      result = { kind: 'failed', text: '' }
    }
    await streamRelay.finish()
    await this.finishAttempt(input.attemptId, result, signal)
  }

  private async stopWorker() {
    this.settings = undefined
    this.worker?.controller.abort()
    await this.worker?.done
    const runner = await import('./device-foreman-runner')
    await runner.closeDeviceForemanPeers?.(this.directory)
  }

  async close() {
    this.lifetime.abort()
    this.model = null
    await Promise.all([this.commands, this.stopWorker()])
  }
}
