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
  type ThreadForemanInput, type ThreadForemanResult } from '@mikka/protocol/eve-foreman'
import { signInternalEveAuthorization } from '@mikka/protocol/eve-host-authorization'
import { writeJsonAtomic } from './fs-util'

type Job = z.infer<typeof deviceForemanJob>
type Model = { model: string; baseURL: string }
type Options = { signal: AbortSignal; resources: string; dataDir: string }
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
  const fingerprint = hash([job, model.model, model.baseURL])
  const state: z.infer<typeof stateSchema> = existsSync(path)
    ? stateSchema.parse(JSON.parse(readFileSync(path, 'utf8'))) : { fingerprint, sessionId: null, result: null }
  if (state.fingerprint !== fingerprint) throw new Error('threadDeliveryUnavailable')
  const { message, quote, previousWork, ...input } = job
  return {
    input, state,
    exchange(raw: unknown, interruption: ThreadForemanResult | null) {
      const { id, input: observed, action } = deviceForemanExchange.parse(raw)
      if (hash(observed) !== hash(input) || (state.sessionId && action.sessionId !== state.sessionId))
        throw new Error('threadDeliveryUnavailable')
      if (action.kind === 'read') return { id, ok: true, value: { sessionId: state.sessionId, stopRequested: !!interruption,
        message, quote, previousWork, runtime: { harness: 'ai_sdk', model: model.model } } }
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

async function runPeer(directory: string, attempt: ReturnType<typeof openAttempt>, model: Model, options: Options) {
  const origin = await reserveOrigin()
  const secret = randomBytes(32).toString('hex')
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(120_000)])
  signal.throwIfAborted()
  const child = startPeer(options.resources, directory, model, origin, secret)
  let started = false
  const ready = new Promise<void>(resolve => {
    let tail = ''
    child.stdout?.on('data', chunk => {
      tail = (tail + String(chunk)).slice(-2048)
      if (tail.includes('Listening on') && tail.includes(origin)) resolve()
    })
  })
  const exited = new Promise<never>((_, reject) => {
    child.once('error', reject)
    child.once('exit', () => reject(new Error('threadDeliveryUnavailable')))
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const finished = new Promise<ThreadForemanResult>((resolve, reject) => {
    child.on('message', raw => {
      try {
        const response = attempt.exchange(raw, options.signal.aborted ? cancelled : signal.aborted ? failed : null)
        child.send(response, error => {
          if (error) reject(error)
          else if (attempt.state.result) resolve(attempt.state.result)
        })
      } catch (error) { reject(error) }
    })
  })
  try {
    const accepted = ready.then(async () => {
      signal.throwIfAborted()
      started = true
      await command(attempt.input, origin, secret, 'start', signal)
    })
    const [, result] = await Promise.race([Promise.all([accepted, finished]), exited])
    return result
  } catch {
    if (started && signal.aborted) {
      const stop = command(attempt.input, origin, secret, 'stop', AbortSignal.timeout(2500))
      await Promise.race([Promise.all([stop, finished]), delay(3000, undefined, { ref: false })])
    }
    return options.signal.aborted ? cancelled : attempt.state.result ?? failed
  } finally { await closePeer(child) }
}

/** One pre-admitted turn from the authenticated server. dataDir already
 * separates installations and device identities. A thread owns its local
 * Workflow database and at most one Eve process across daemon restarts. */
export async function runDeviceForeman(job: Job, model: Model, options: Options): Promise<ThreadForemanResult> {
  if (options.signal.aborted) return cancelled
  try {
    const input = deviceForemanJob.parse(job)
    const url = URL.parse(model.baseURL)
    if (!isAbsolute(options.resources) || !isAbsolute(options.dataDir) ||
        !url || url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || model.baseURL !== url.origin + '/v1' ||
        Number(url.port) < 1024 || [3000, 43178].includes(Number(url.port)) || !/^[\w][\w.:/-]{0,127}$/.test(model.model)) return failed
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
