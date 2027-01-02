import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import lockfile from 'proper-lockfile'
import { z } from 'zod'
import { deviceForemanExchange, deviceForemanJob, foremanPath, foremanResultSchema,
  type ForemanStreamChunk, type ThreadForemanInput, type ThreadForemanResult } from '@mikka/protocol/eve-foreman'
import { signInternalEveAuthorization } from '@mikka/protocol/eve-host-authorization'
import { deviceForemanModel } from '@mikka/protocol'
import { writeJsonAtomic } from './fs-util'
import { localModelPort, localModelURL } from './local-model'

type Job = z.infer<typeof deviceForemanJob>
type Model = { model: string; baseURL: string }
type Options = { signal: AbortSignal; resources: string; dataDir: string; onStream?: (chunks: ForemanStreamChunk[]) => void }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const failed: ThreadForemanResult = { kind: 'failed', text: '' }
const cancelled: ThreadForemanResult = { kind: 'cancelled', text: '' }
const stateSchema = z.strictObject({
  fingerprint: z.string(), sessionId: z.string().min(1).max(256).nullable(), result: foremanResultSchema.nullable(),
})

// No ambient process credentials, HTTP proxies or server login tokens. The
// production Eve server uses just its own Workflow loopback and the one model.
const guard = `
  if (!process.connected) process.exit(1)
  process.once('disconnect', () => process.exit(1))
  const original = globalThis.fetch
  const workflow = new URL(process.env.WORKFLOW_LOCAL_BASE_URL).origin
  const model = process.env.MIKKA_LOCAL_MODEL_URL + '/chat/completions'
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== workflow && url.href !== model) throw new Error('deviceModelUnavailable')
    return original(input, { ...init, redirect: 'error' })
  }
`

async function reserveOrigin() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  if (!address || typeof address === 'string') throw new Error('deviceModelUnavailable')
  return 'http://127.0.0.1:' + address.port
}

function startPeer(resources: string, directory: string, model: Model, origin: string, secret: string) {
  const root = join(resources, 'eve')
  const port = new URL(origin).port
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production', HOME: directory, HOST: '127.0.0.1', NITRO_HOST: '127.0.0.1', PORT: port, NITRO_PORT: port,
    ELECTRON_RUN_AS_NODE: '1', BETTER_AUTH_SECRET: secret, MIKKA_RUNTIME_RESOURCE_ROOT: root,
    EVE_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1',
    WORKFLOW_TARGET_WORLD: 'local', WORKFLOW_LOCAL_BASE_URL: origin, EVE_PUBLIC_ROUTE_PREFIX: '',
    WORKFLOW_LOCAL_DATA_DIR: join(directory, '.eve', '.workflow-data'),
    MIKKA_EDITION: 'community', MIKKA_DEVICE_FOREMAN: '1',
    MIKKA_LOCAL_MODEL: model.model, MIKKA_LOCAL_MODEL_URL: model.baseURL,
  }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  return spawn(process.execPath, ['--import', 'data:text/javascript;base64,' + Buffer.from(guard).toString('base64'),
    join(root, 'server', 'index.mjs')], { cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore', 'ipc'] })
}

async function closePeer(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  const closed = once(child, 'exit')
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 2500)
  try { await closed } finally { clearTimeout(timer) }
}

function openAttempt(directory: string, job: Job, model: Model) {
  const path = join(directory, job.attemptId + '.json')
  // The server reauthorizes and refreshes reference titles and status on each read.
  const { referenceContext, ...intent } = job
  const fingerprint = hash([intent, model.model, model.baseURL])
  const state: z.infer<typeof stateSchema> = existsSync(path)
    ? stateSchema.parse(JSON.parse(readFileSync(path, 'utf8'))) : { fingerprint, sessionId: null, result: null }
  if (state.fingerprint !== fingerprint) throw new Error('threadDeliveryUnavailable')
  const { message, quote, previousWork, event, eventSource, codeReview, readOnly, factoryExecution, ...input } = intent
  return {
    input, state,
    exchange(raw: unknown, interruption: ThreadForemanResult | null) {
      const { id, input: observed, action } = deviceForemanExchange.parse(raw)
      if (hash(observed) !== hash(input) || (state.sessionId && action.sessionId !== state.sessionId))
        throw new Error('threadDeliveryUnavailable')
      if (action.kind === 'read') return {
        id, ok: true, value: {
          sessionId: state.sessionId, stopRequested: !!interruption,
          message, quote, previousWork, referenceContext,
          ...(event ? { event, eventSource } : {}),
          ...(codeReview ? { codeReview } : {}),
          ...(readOnly ? { readOnly } : {}),
          ...(factoryExecution ? { factoryExecution } : {}),
          runtime: { harness: 'ai_sdk', model: model.model },
        },
      }
      if (action.kind === 'stream') {
        if (!state.sessionId) throw new Error('threadDeliveryUnavailable')
        return { id, ok: true, streamChunks: action.chunks }
      }
      if (action.kind === 'finish' && !state.sessionId) throw new Error('threadDeliveryUnavailable')
      const next = action.kind === 'bind' ? { ...state, sessionId: action.sessionId }
        : { ...state, result: state.result ?? interruption ?? action.result }
      writeJsonAtomic(path, next)
      Object.assign(state, next)
      return { id, ok: true }
    },
  }
}

async function command(input: ThreadForemanInput, origin: string, secret: string, operation: 'start' | 'stop', signal: AbortSignal) {
  const { threadId, attemptId, ...scope } = input
  const response = await fetch(origin + foremanPath, {
    method: 'POST', signal, redirect: 'error',
    headers: { authorization: signInternalEveAuthorization({ ...scope, surface: 'factory' }, secret), 'content-type': 'application/json' },
    body: JSON.stringify({ operation, threadId, attemptId }),
  })
  await response.body?.cancel()
  if (response.status !== 202) throw new Error('threadDeliveryUnavailable')
}

interface WarmPeer {
  directory: string
  configHash: string
  dataDir: string
  origin: string
  secret: string
  child: ReturnType<typeof startPeer>
  timer?: NodeJS.Timeout
  onUnexpectedExit: () => void
  onUnexpectedError: () => void
}

const WARM_PEER_IDLE_MS = 5 * 60_000
const MAX_WARM_PEERS = 8
const warmPeers = new Map<string, WarmPeer>()

function evictWarmPeer(directory: string) {
  const entry = warmPeers.get(directory)
  if (!entry) return undefined
  warmPeers.delete(directory)
  clearTimeout(entry.timer)
  entry.child.off('exit', entry.onUnexpectedExit)
  entry.child.off('error', entry.onUnexpectedError)
  return entry
}

export async function closeDeviceForemanPeers(dataDir?: string): Promise<void> {
  const targets = [...warmPeers.values()].filter(entry => !dataDir || entry.dataDir === dataDir)
  for (const entry of targets) evictWarmPeer(entry.directory)
  await Promise.all(targets.map(entry => closePeer(entry.child)))
}

async function runPeer(directory: string, attempt: ReturnType<typeof openAttempt>, model: Model, options: Options) {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(120_000)])
  signal.throwIfAborted()
  const configHash = hash([options.resources, model.model, model.baseURL])
  const existing = evictWarmPeer(directory)
  const reusable = existing && existing.configHash === configHash &&
      existing.child.connected && existing.child.exitCode === null && existing.child.signalCode === null
    ? existing : undefined
  if (existing && !reusable) await closePeer(existing.child)
  const origin = reusable?.origin ?? await reserveOrigin()
  const secret = reusable?.secret ?? randomBytes(32).toString('hex')
  const child = reusable?.child ?? startPeer(options.resources, directory, model, origin, secret)
  let started = false
  let succeeded = false
  let onStdout: ((chunk: Buffer | string) => void) | undefined
  const ready = reusable ? Promise.resolve() : new Promise<void>(resolve => {
    let tail = ''
    onStdout = (chunk: Buffer | string) => {
      tail = (tail + String(chunk)).slice(-2048)
      if (tail.includes('Listening on') && tail.includes(origin)) resolve()
    }
    child.stdout?.on('data', onStdout)
  })
  let onError!: (error: Error) => void
  let onExit!: () => void
  let onAbort!: () => void
  const exited = new Promise<never>((_, reject) => {
    onError = error => reject(error)
    onExit = () => reject(new Error('threadDeliveryUnavailable'))
    onAbort = () => reject(signal.reason)
    child.once('error', onError)
    child.once('exit', onExit)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  let onMessage!: (raw: unknown) => void
  const finished = new Promise<ThreadForemanResult>((resolve, reject) => {
    onMessage = raw => {
      try {
        const { streamChunks, ...reply } = attempt.exchange(raw, options.signal.aborted ? cancelled : signal.aborted ? failed : null)
        if (streamChunks) options.onStream?.(streamChunks)
        child.send(reply, error => {
          if (error) reject(error)
          else if (attempt.state.result) resolve(attempt.state.result)
        })
      } catch (error) { reject(error) }
    }
    child.on('message', onMessage)
  })
  try {
    const accepted = ready.then(async () => {
      signal.throwIfAborted()
      started = true
      await command(attempt.input, origin, secret, 'start', signal)
    })
    const [, result] = await Promise.race([Promise.all([accepted, finished]), exited])
    succeeded = true
    return result
  } catch {
    if (started && signal.aborted) {
      const stop = command(attempt.input, origin, secret, 'stop', AbortSignal.timeout(2500))
      await Promise.race([Promise.allSettled([stop, finished]), delay(3000, undefined, { ref: false })])
    }
    return options.signal.aborted ? cancelled : attempt.state.result ?? failed
  } finally {
    if (onStdout) child.stdout?.off('data', onStdout)
    child.off('message', onMessage)
    child.off('error', onError)
    child.off('exit', onExit)
    signal.removeEventListener('abort', onAbort)
    if (succeeded && child.connected && child.exitCode === null && child.signalCode === null) {
      while (warmPeers.size >= MAX_WARM_PEERS) {
        const oldestKey = warmPeers.keys().next().value
        if (!oldestKey) break
        const evicted = evictWarmPeer(oldestKey)
        if (evicted) void closePeer(evicted.child)
      }
      const onUnexpectedExit = () => { evictWarmPeer(directory) }
      const onUnexpectedError = () => {
        if (evictWarmPeer(directory)) void closePeer(child)
      }
      const entry: WarmPeer = {
        directory, configHash, dataDir: options.dataDir, origin, secret, child, onUnexpectedExit, onUnexpectedError,
      }
      entry.timer = setTimeout(() => {
        if (evictWarmPeer(directory)) void closePeer(child)
      }, WARM_PEER_IDLE_MS)
      entry.timer.unref?.()
      child.once('exit', onUnexpectedExit)
      child.once('error', onUnexpectedError)
      warmPeers.set(directory, entry)
    } else {
      await closePeer(child)
    }
  }
}

/** One pre-admitted turn from the authenticated server. dataDir already
 * separates installations and device identities. A thread owns its local
 * Workflow database and at most one Eve process across daemon restarts. */
export async function runDeviceForeman(job: Job, model: Model, options: Options): Promise<ThreadForemanResult> {
  if (options.signal.aborted) return cancelled
  try {
    const input = deviceForemanJob.parse(job)
    if (!isAbsolute(options.resources) || !isAbsolute(options.dataDir) ||
        localModelURL(localModelPort(model.baseURL)) !== model.baseURL || !deviceForemanModel.safeParse(model.model).success) return failed
    const directory = join(options.dataDir, hash([input.ownerId, input.workspaceId, input.botId, input.threadId]))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const lost = new AbortController()
    const unlock = await lockfile.lock(directory, { retries: 0, onCompromised: () => lost.abort() })
    try {
      const attempt = openAttempt(directory, input, model)
      return attempt.state.result ?? await runPeer(directory, attempt, model,
        { ...options, signal: AbortSignal.any([options.signal, lost.signal]) })
    } finally { await unlock() }
  } catch {
    // Child and model errors may contain private messages or installation paths.
    return options.signal.aborted ? cancelled : failed
  }
}
