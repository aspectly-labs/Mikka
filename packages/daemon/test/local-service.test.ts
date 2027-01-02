import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { mock } from 'node:test'
import { daemonRpc, type DeviceForemanCommand, type DeviceForemanRequest } from '@mikka/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli'
import { runDeviceForeman } from '../src/device-foreman-runner'
import { ServerUnreachableError } from '../src/errors'
import { disconnectDeviceProfile, runLocalCli, type LocalCliProfile } from '../src/local-cli'
import { localModelPort, localModelURL } from '../src/local-model'
import { foremanDirectory } from '../src/local-service'
import { createLogger } from '../src/log'
import { Daemon } from '../src/main'
import { accountDataDir, daemonPaths } from '../src/paths'
import { connectDaemonInDataDir } from '../src/rpc/client'
import { HttpServerLink } from '../src/server-link-http'
import * as service from '../src/service'
import { CLOUD_SERVER } from '../src/device-server'
import { cleanupTempDirs, tempDir, waitFor } from './helpers'
import { MemoryServer } from './memory-server'

vi.mock('../src/device-foreman-runner', () => ({ runDeviceForeman: vi.fn(), closeDeviceForemanPeers: vi.fn(async () => {}) }))
const run = vi.mocked(runDeviceForeman)
const credential = 'orv_' + 't'.repeat(43)
const serverUrl = 'https://own.test/customer/mikka'
const ownerId = 'account'
const model = 'test/model:latest'
const other = 'other:2'
const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() }
  finally { vi.unstubAllEnvs(); run.mockReset(); cleanupTempDirs() }
})

function capture() {
  const lines: string[] = []
  const out = (line: string) => { lines.push(line) }
  return { lines, io: { out, err: out } }
}

async function local(profile: LocalCliProfile, ...args: string[]) {
  const { io, lines } = capture()
  const code = await runLocalCli([...args, '--json'], io, profile)
  expect(lines.join('')).not.toContain(credential)
  return { ...JSON.parse(lines[0]!), code }
}

async function withClock(test: () => Promise<void>) {
  mock.timers.enable({ apis: ['setTimeout'] })
  syncBuiltinESMExports() // Include named imports from node:timers/promises.
  try { await test() }
  finally { mock.timers.reset(); syncBuiltinESMExports() }
}

async function fixture(options: { signedOut?: boolean; offline?: boolean; registeredOwner?: string; long?: boolean; directory?: string } = {}) {
  let models = [model, other], probes = 0
  const listener = createServer((request, response) => {
    if (request.url !== '/v1/models' || request.headers.authorization) return response.writeHead(403).end()
    probes++
    response.end(JSON.stringify({ data: [...models, model, 'invalid name'].map(id => ({ id })) }))
  })
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => { listener.close() })
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('No loopback port')
  const modelUrl = 'http://127.0.0.1:' + address.port + '/v1'
  const dataDir = options.directory ?? (options.long ? join(tempDir(), 'Mikka Test', 'accounts', 'a'.repeat(64)) : tempDir())
  const resources = tempDir()
  const memory = new MemoryServer()
  memory.online = !options.offline
  const profile = { dataDir, deviceId: memory.deviceId, ownerId, serverUrl }
  const directory = foremanDirectory(dataDir, profile)
  mkdirSync(join(resources, 'eve/server'), { recursive: true })
  writeFileSync(join(resources, 'eve/server/index.mjs'), 'export {}')
  writeFileSync(join(resources, 'eve/mikka-eve-build.json'), '{}')
  const job: DeviceForemanCommand = { ownerId, workspaceId: randomUUID(), botId: randomUUID(), threadId: randomUUID(), attemptId: randomUUID(),
    model: other, message: 'Can you help?' }
  const requests: DeviceForemanRequest[] = []
  const server = {
    model: null as string | null,
    configured: Promise.resolve(),
    reject: false,
    retryFinish: false,
    streamHandler: undefined as ((request: Extract<DeviceForemanRequest, { action: 'stream' }>, signal?: AbortSignal | null) => Promise<Response> | Response) | undefined,
    auth: [] as string[],
  }
  const fetcher = vi.fn(async (raw: string | URL | Request, init?: RequestInit) => {
    const url = String(raw)
    expect(init?.redirect).toBe('manual')
    const token = new Headers(init?.headers).get('authorization')
    server.auth.push(token ?? '')
    if (url === serverUrl + '/v1/devices/register') return Response.json({
      deviceId: memory.deviceId, workspaceId: job.workspaceId, ownerId: options.registeredOwner ?? ownerId, foremanModel: server.model,
    })
    expect(url).toBe(serverUrl + '/v1/devices/' + memory.deviceId + '/foreman')
    const request = JSON.parse(String(init?.body)) as DeviceForemanRequest
    requests.push(request)
    if (server.reject) return Response.json({ error: 'Unauthorized' }, { status: 401 })
    switch (request.action) {
      case 'configure':
        server.model = request.model
        if (!request.model) memory.foreman = null
        memory.pushWork(memory.deviceId)
        await server.configured
        return Response.json({ configured: Boolean(request.model) })
      case 'stream': {
        if (server.streamHandler) return server.streamHandler(request, init?.signal)
        return Response.json({ accepted: memory.foreman?.attemptId === request.attemptId })
      }
      case 'finish': {
        if (server.retryFinish) { server.retryFinish = false; return new Response('', { status: 503 }) }
        const accepted = memory.foreman?.attemptId === request.attemptId
        if (accepted) memory.foreman = null
        return Response.json({ accepted })
      }
    }
  })
  const http = new HttpServerLink(serverUrl + '/', fetcher as typeof fetch)
  const link = { ...memory.link(), serverUrl: http.serverUrl, registerDevice: http.registerDevice.bind(http),
    foreman: http.foreman.bind(http), clearCredential: http.clearCredential.bind(http) }
  const fetchCommands = vi.spyOn(link, 'fetchCommands')
  const push = async (command: DeviceForemanCommand | null | undefined) => {
    const before = fetchCommands.mock.calls.length
    memory.foreman = command
    memory.pushWork(memory.deviceId)
    await waitFor(() => fetchCommands.mock.calls.length > before, 2_000)
  }
  const install = vi.fn(async () => {}), latest = vi.fn(async () => '9.9.9')
  const start = async (session?: string) => {
    const daemon = new Daemon({ dataDir, expectedOwnerId: ownerId, localResources: resources, flavor: 'prod', link,
      credential: session, harnesses: [], autoUpdate: { install, latest }, log: createLogger({ level: 'silent' }) })
    cleanups.push(() => daemon.stop())
    await daemon.start()
    if (session && !options.offline && !options.registeredOwner) await waitFor(() => daemon.status().session === 'open')
    return daemon
  }
  const daemon = await start(options.signedOut ? undefined : credential)
  return { profile, modelUrl, directory, resources, start, daemon, fetcher, server, requests, job, memory, http, latest, install, fetchCommands, push,
    probes: () => probes, setModels: (available: string[]) => { models = available } }
}

it('rejects off-device, credential-bearing and non-model URLs', () => {
  expect(localModelPort('http://localhost:11434/v1/')).toBe(11434)
  for (const port of [1024, 3000, 43178, 65535])
    expect(localModelURL(localModelPort('http://localhost:' + port + '/v1'))).toBe('http://127.0.0.1:' + port + '/v1')
  for (const url of ['https://example.org/v1', 'http://localhost:80/v1', 'http://user@localhost:8080/v1',
    'http://host.docker.internal:11434/v1', 'http://localhost:1234/v1?key=x', 'http://localhost:11434/admin'])
    expect(() => localModelPort(url)).toThrow()
})

it('routes local commands only to an explicitly selected server profile and live registration', async () => {
  const root = tempDir()
  vi.stubEnv('MIKKA_USER_DATA_DIR', root)
  vi.stubEnv('MIKKA_PUBLIC_URL', undefined)
  const directory = accountDataDir('dev', serverUrl, null)
  expect(directory).not.toBe(root)
  expect(directory).not.toBe(accountDataDir('dev', serverUrl, ownerId))
  const f = await fixture({ directory })
  async function cli(...args: string[]) {
    const { lines, io } = capture()
    const code = await runCli(['local', ...args, '--dev', '--json'], io)
    return { code, ...JSON.parse(lines[0]!) }
  }
  for (const action of ['status', 'start', 'stop']) {
    expect(daemonRpc['device.foreman'].params.safeParse({ action }).success).toBe(false)
    expect(await cli(action)).toMatchObject({ code: 1, error: 'localProfileRequired' })
  }
  const settings = ['--model', model, '--model-url', f.modelUrl]
  for (const target of [['--server', 'https://own.test/other/mikka'], ['--owner-id', 'other']]) {
    expect(await cli('start', ...settings, '--data-dir', directory, ...target)).toMatchObject({ code: 1, error: 'localDeviceMismatch' })
  }
  expect(f.probes()).toBe(0)
  expect(f.requests).toEqual([])
  expect(await cli('start', ...settings, '--server', serverUrl + '/')).toMatchObject({ code: 0, state: 'running', serverUrl, ownerId })
  vi.stubEnv('MIKKA_PUBLIC_URL', serverUrl)
  expect(await cli('status')).toMatchObject({ code: 0, state: 'running', deviceId: f.profile.deviceId })
  expect(await cli('stop')).toMatchObject({ code: 0, state: 'stopped' })
})

it('rejects a lost device file before loading the previous queue or uploads', async () => {
  for (const path of ['journal', 'outbox'] as const) {
    const directory = tempDir()
    const target = daemonPaths(directory)[path]
    if (path === 'journal') writeFileSync(target, '[]')
    else mkdirSync(target)
    await expect(fixture({ directory })).rejects.toThrow('localDeviceMismatch')
  }
})

it('requires a running, registered and connected daemon before any model probe', async () => {
  const fresh = tempDir(), { io, lines } = capture()
  expect(await runLocalCli(['status', '--dev', '--data-dir', fresh, '--json'], io)).toBe(1)
  expect(JSON.parse(lines[0]!)).toMatchObject({ state: 'unavailable', error: 'localDaemonRequired' })
  const f = await fixture({ signedOut: true })
  expect(await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)).toMatchObject({ code: 1, error: 'localSignInRequired' })
  expect(f.fetcher).not.toHaveBeenCalled()
  expect(f.probes()).toBe(0)
  const offline = await fixture({ offline: true })
  expect(await local(offline.profile, 'status')).toMatchObject({ code: 1, error: 'localSignInRequired' })
  expect(offline.requests).toEqual([])
})

it('uses the same canonical server and application path for desktop start, status and stop', async () => {
  const f = await fixture()
  const profile = { ...f.profile, serverUrl: 'https://OWN.test:443/customer/mikka/' }
  expect(await local(profile, 'start', '--model', model, '--model-url', f.modelUrl)).toMatchObject({ code: 0, state: 'running', serverUrl, ownerId })
  expect(await local(profile, 'status')).toMatchObject({ code: 0, state: 'running', serverUrl, ownerId })
  expect(await local(profile, 'stop')).toMatchObject({ code: 0, state: 'stopped', serverUrl, ownerId })
})

it('rejects stale account, server and device bindings before model selection, and refuses wrong-issuer credentials', async () => {
  const f = await fixture()
  for (const other of [{ serverUrl: serverUrl + '/different' }, { ownerId: 'new' }, { deviceId: randomUUID() }]) {
    const profile = { ...f.profile, ...other }
    expect(foremanDirectory(f.profile.dataDir, profile)).not.toBe(f.directory)
    expect(await local(profile, 'start', '--model', model, '--model-url', f.modelUrl)).toMatchObject({ code: 1, error: 'localDeviceMismatch' })
  }
  expect(f.probes()).toBe(0)
  const client = await connectDaemonInDataDir(f.profile.dataDir, { name: 'test', version: '1' })
  try {
    const previous = readFileSync(daemonPaths(f.profile.dataDir).device, 'utf8')
    for (const binding of [{ serverUrl: 'https://other.test', ownerId }, { serverUrl }, { serverUrl, ownerId: 'other' }, { serverUrl, ownerId, workspaceId: randomUUID() }]) {
      await expect(client.request('device.setCredential', { credential: 'other', ...binding })).rejects.toThrow('localDeviceMismatch')
    }
    expect(readFileSync(daemonPaths(f.profile.dataDir).device, 'utf8')).toBe(previous)
    expect(await client.request('daemon.status')).toMatchObject({ session: 'open', ownerId })
    expect(await client.request('daemon.update')).toEqual({ state: 'unmanaged' })
  } finally { client.close() }
  expect(f.install).not.toHaveBeenCalled()
  expect(f.latest).not.toHaveBeenCalled()
  expect(f.server.auth).toEqual(['Bearer ' + credential])
})

it('runs the assigned model locally and retries only the same finish on the registered link', async () => {
  const f = await fixture()
  run.mockResolvedValue({ kind: 'answer', text: 'local answer' })
  f.server.retryFinish = true
  f.memory.foreman = f.job
  expect(await local(f.profile, 'status')).toMatchObject({ code: 0, state: 'stopped', model: null })
  expect(await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)).toMatchObject({ code: 0, state: 'running', serverUrl, ownerId, model })
  await waitFor(() => f.requests.filter(r => r.action === 'finish').length === 2)
  await f.push(f.job) // A read that raced delivery must not restart the turn.
  expect(f.requests[0]).toEqual({ action: 'configure', model, models: [model, other] })
  const { model: selected, ...input } = f.job
  expect(run).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledWith(input, { model: selected, baseURL: f.modelUrl }, {
    resources: f.resources, dataDir: f.directory, signal: expect.any(AbortSignal), onStream: expect.any(Function),
  })
  expect(f.requests.filter(r => r.action === 'finish')).toEqual(Array(2).fill({
    action: 'finish', attemptId: input.attemptId, result: { kind: 'answer', text: 'local answer' },
  }))
  expect(f.server.auth.every(value => value === 'Bearer ' + credential)).toBe(true)
  expect(f.probes()).toBe(2)
  const file = join(f.directory, 'settings.json')
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readFileSync(file, 'utf8')).not.toContain(credential)
  expect(await local(f.profile, 'stop')).toMatchObject({ code: 0, model: null, state: 'stopped' })
  expect(f.server.model).toBeNull()
  expect(await local(f.profile, 'start')).toMatchObject({ code: 0, model, state: 'running' })
})

it('uses only the latest commands snapshot when configuration is still in flight', async () => {
  const f = await fixture()
  run.mockResolvedValue({ kind: 'answer', text: 'done' })
  let release!: () => void
  f.server.configured = new Promise<void>(resolve => { release = resolve })
  const starting = local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
  const latest = { ...f.job, attemptId: randomUUID() }
  try {
    await waitFor(() => f.requests.length === 1)
    await f.push(f.job)
    await f.push(latest)
    expect(run).not.toHaveBeenCalled()
  } finally { release() }
  expect(await starting).toMatchObject({ state: 'running' })
  await waitFor(() => f.requests.length === 2)
  expect(run.mock.calls.map(([input]) => input.attemptId)).toEqual([latest.attemptId])
  expect(f.requests[1]).toMatchObject({ action: 'finish', attemptId: latest.attemptId })
})

it('cancels a replaced turn and waits for it to exit before starting the latest assignment', async () => {
  const f = await fixture()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  run.mockImplementationOnce(async () => { await gate; return { kind: 'answer', text: 'stale' } })
    .mockResolvedValue({ kind: 'answer', text: 'current' })
  const latest = { ...f.job, attemptId: randomUUID() }
  try {
    await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
    await f.push(f.job)
    await waitFor(() => run.mock.calls.length === 1)
    await f.push({ ...f.job, attemptId: randomUUID() })
    expect(run.mock.calls[0]![2].signal.aborted).toBe(true)
    await f.push(latest)
    expect(run).toHaveBeenCalledOnce()
  } finally { release() }
  await waitFor(() => f.requests.length === 2)
  expect(run.mock.calls.map(([input]) => input.attemptId)).toEqual([f.job.attemptId, latest.attemptId])
  expect(f.requests[1]).toEqual({ action: 'finish', attemptId: latest.attemptId, result: { kind: 'answer', text: 'current' } })
})

it('refreshes the catalogue on reconnect only when the server still enables this profile', async () => {
  const f = await fixture()
  await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
  await f.daemon.stop()
  f.setModels([model, 'new-local'])
  const restored = await f.start()
  await waitFor(() => restored.status().session === 'open')
  expect(await local(f.profile, 'status')).toMatchObject({ code: 0, model, state: 'running' })
  expect(f.requests.filter(r => r.action === 'configure').at(-1)).toEqual({ action: 'configure', model, models: [model, 'new-local'] })
  await restored.stop()
  const before = f.probes()
  f.server.model = null
  const disabled = await f.start()
  await waitFor(() => disabled.status().session === 'open')
  expect(await local(f.profile, 'status')).toMatchObject({ code: 0, state: 'stopped' })
  expect(f.probes()).toBe(before)
})

it('tries a failed restore once per socket and resumes on reconnect', async () => {
  const f = await fixture()
  await local(f.profile, 'start', '--model', other, '--model-url', f.modelUrl)
  f.setModels([model])
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    f.memory.closeSessions()
    await vi.advanceTimersByTimeAsync(500)
    await vi.waitFor(() => expect(f.probes()).toBe(2), { timeout: 2_000 })
    expect(await local(f.profile, 'status')).toMatchObject({ state: 'unavailable', error: 'localModelNotListed' })
    f.setModels([other])
    f.memory.pushWork(f.profile.deviceId)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await local(f.profile, 'status')).toMatchObject({ state: 'unavailable', error: 'localModelNotListed' })
    expect(f.probes()).toBe(2)
    expect(f.requests.map(r => r.action)).toEqual(['configure'])
  } finally { vi.useRealTimers() }
  f.memory.closeSessions()
  await waitFor(() => f.requests.length >= 2)
  expect(f.requests.map(r => r.action)).toEqual(['configure', 'configure'])
})

function runUntilAborted() {
  run.mockImplementation(async (_job, _model, { signal }) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { kind: 'answer', text: 'stale reply' }
  })
}

it('stays quiet while idle and running, ignores duplicates and stops on an explicit withdrawal', async () => {
  const f = await fixture()
  runUntilAborted()
  await withClock(async () => {
    await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
    const reads = f.fetchCommands.mock.calls.length
    mock.timers.tick(60_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.fetchCommands).toHaveBeenCalledTimes(reads)
    expect(f.probes()).toBe(1)
    f.memory.foreman = f.job
    f.memory.pushWork(f.profile.deviceId)
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    mock.timers.tick(60_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.fetchCommands).toHaveBeenCalledTimes(reads + 1)
    expect(f.requests.map(r => r.action)).toEqual(['configure'])
  })
  const { signal } = run.mock.calls[0]![2]
  await f.push(undefined)
  await f.push(f.job)
  expect(signal.aborted).toBe(false)
  await f.push(null)
  expect(signal.aborted).toBe(true)
  await f.push(f.job)
  expect(run).toHaveBeenCalledOnce()
  expect(f.requests.some(r => r.action === 'finish')).toBe(false)
  const next = { ...f.job, attemptId: randomUUID() }
  run.mockResolvedValueOnce({ kind: 'answer', text: 'after re-enable' })
  await f.push(next)
  await waitFor(() => f.requests.some(r => r.action === 'finish' && r.attemptId === next.attemptId))
  expect(run).toHaveBeenCalledTimes(2)
})

it('redials after an unavailable commands read and signs out on a rejected device credential', async () => {
  const f = await fixture()
  f.memory.foreman = f.job
  runUntilAborted()
  await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
  await waitFor(() => run.mock.calls.length === 1)
  f.fetchCommands.mockRejectedValueOnce(new ServerUnreachableError())
  await f.push(null)
  await waitFor(() => f.requests.length === 2, 3_000)
  expect(run.mock.calls[0]![2].signal.aborted).toBe(true)
  expect(f.requests.map(r => r.action)).toEqual(['configure', 'configure'])
  f.server.reject = true
  await local(f.profile, 'start')
  await waitFor(() => f.daemon.status().session === 'signed_out', 2_000)
  expect(await local(f.profile, 'status')).toMatchObject({ error: 'localSignInRequired' })
})

it('cancels the active worker on sign-out and forgets its registration before a stale reply', async () => {
  const f = await fixture()
  f.memory.foreman = f.job
  runUntilAborted()
  await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
  await waitFor(() => run.mock.calls.length > 0)
  const client = await connectDaemonInDataDir(f.profile.dataDir, { name: 'test', version: '1' })
  try { await client.request('device.clearCredential') } finally { client.close() }
  expect(run.mock.calls[0]![2].signal.aborted).toBe(true)
  expect(f.daemon.status().ownerId).toBeUndefined()
  expect(await local(f.profile, 'status')).toMatchObject({ error: 'localSignInRequired' })
  await expect(f.http.foreman(f.profile.deviceId, { action: 'configure', model: null }, new AbortController().signal)).rejects.toThrow()
  expect(f.requests.some(r => r.action === 'finish')).toBe(false)
})

it('rejects other owners and stops local work before disabling the device', async () => {
  const f = await fixture()
  runUntilAborted()
  await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
  await f.push({ ...f.job, ownerId: 'someone-else' })
  expect(run).not.toHaveBeenCalled()
  expect(f.probes()).toBe(1)
  await f.push(f.job)
  await waitFor(() => run.mock.calls.length === 1)
  expect(await local(f.profile, 'stop')).toMatchObject({ state: 'stopped' })
  expect(run.mock.calls[0]![2].signal.aborted).toBe(true)
  expect(f.requests.some(r => r.action === 'finish')).toBe(false)
})

it('enforces account and issuer scope across daemon restarts and CLI logins', async () => {
  const f = await fixture()
  await f.daemon.stop()
  const saved = readFileSync(daemonPaths(f.profile.dataDir).device, 'utf8')
  const { io } = capture()
  expect(await runCli(['daemon', 'login', '--data-dir', f.profile.dataDir, '--server', 'https://other.test', '--token', 'other'], io)).toBe(1)
  expect(readFileSync(daemonPaths(f.profile.dataDir).device, 'utf8')).toBe(saved)
  const mismatch = await fixture({ registeredOwner: 'other' })
  await waitFor(() => mismatch.daemon.status().session === 'signed_out')
  expect(mismatch.requests).toEqual([])
})

it('enables managed updates only for the official server and honors opt-out on install', async () => {
  const install = vi.spyOn(service, 'installService').mockResolvedValue(undefined)
  try {
    for (const [server, flags, autoUpdate] of [
      [serverUrl, [], false], [CLOUD_SERVER + '/tenant', [], false],
      [CLOUD_SERVER, [], true], [CLOUD_SERVER, ['--no-auto-update'], false],
    ] as const) {
      expect(await runCli(['daemon', 'service', 'install', '--server', server, '--device-type', 'server', ...flags], capture().io)).toBe(0)
      expect(install).toHaveBeenLastCalledWith(server, 'server', expect.objectContaining({
        dataDir: accountDataDir('prod', server, null), autoUpdate,
      }))
    }
  } finally { install.mockRestore() }
})

it('keeps the selected server, owner, data directory and trusted assets on managed restarts', () => {
  const options = { server: serverUrl, ownerId, dataDir: '/data/profile', localResources: '/app/mikka-local', dev: true, autoUpdate: false,
    home: '/home/test', node: '/bin/node', entry: '/app/mikka.js', path: '/bin', deviceType: 'laptop' }
  for (const platform of ['linux', 'darwin']) {
    const definition = service.serviceDefinition({ ...options, platform })
    for (const setting of ['--server', serverUrl, '--owner-id', ownerId, '--data-dir', options.dataDir, '--local-resources', options.localResources,
      '--dev', '--no-auto-update']) expect(definition).toContain(setting)
  }
})

it('isolates account paths and signs out a live long-path profile before another server can start', async () => {
  expect(accountDataDir('prod', serverUrl + '/', ownerId)).toBe(accountDataDir('prod', serverUrl, ownerId))
  expect(accountDataDir('prod', serverUrl, ownerId)).not.toBe(accountDataDir('prod', serverUrl, 'other'))
  expect(accountDataDir('prod', serverUrl, ownerId)).not.toBe(accountDataDir('prod', 'https://other.test/mikka', ownerId))
  const f = await fixture({ long: true })
  expect(Buffer.byteLength(daemonPaths(f.profile.dataDir).socket)).toBeLessThan(104)
  await expect(disconnectDeviceProfile({ ...f.profile, ownerId: 'other' })).rejects.toThrow('localDeviceMismatch')
  expect(await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)).toMatchObject({ state: 'running' })
  await disconnectDeviceProfile(f.profile)
  expect(await local(f.profile, 'status')).toMatchObject({ error: 'localDaemonRequired' })
  expect(readFileSync(daemonPaths(f.profile.dataDir).device, 'utf8')).not.toContain(credential)
  const calls = f.fetcher.mock.calls.length
  const next = await f.start()
  await next.syncWithServer()
  expect(next.status().session).toBe('signed_out')
  expect(f.fetcher.mock.calls.length).toBe(calls)
})

it('revokes a stopped profile without touching another server or leaving a restart credential', async () => {
  const f = await fixture()
  await f.daemon.stop()
  await expect(disconnectDeviceProfile({ ...f.profile, serverUrl: 'https://other.test' })).rejects.toThrow('localDeviceMismatch')
  expect(readFileSync(daemonPaths(f.profile.dataDir).device, 'utf8')).toContain(credential)
  await disconnectDeviceProfile(f.profile)
  expect(readFileSync(daemonPaths(f.profile.dataDir).device, 'utf8')).not.toContain(credential)
  const next = await f.start()
  expect(next.status().signedIn).toBe(false)
  expect(f.server.auth).toEqual(['Bearer ' + credential])
})

it('switching the default on the same endpoint preserves the running turn and its selected model', async () => {
  const f = await fixture()
  f.memory.foreman = f.job
  type Reply = { kind: 'answer'; text: string }
  let finish!: (reply: Reply) => void
  const result = new Promise<Reply>(resolve => { finish = resolve })
  run.mockImplementation(async (_job, _model, { signal }) => {
    signal.addEventListener('abort', () => finish({ kind: 'answer', text: 'aborted' }), { once: true })
    return result
  })
  await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
  await waitFor(() => run.mock.calls.length === 1)
  expect(await local(f.profile, 'start', '--model', other)).toMatchObject({ state: 'running', model: other })
  expect(run.mock.calls[0]![2].signal.aborted).toBe(false)
  finish({ kind: 'answer', text: 'finished' })
  await waitFor(() => f.requests.some(r => r.action === 'finish'))
  expect(f.requests.find(r => r.action === 'finish')).toMatchObject({ result: { kind: 'answer', text: 'finished' } })
})

it('rejects gateways on other hosts and aborts both queued and active requests at sign-out', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ url: 'wss://vendor.test/relay', protocol: 'mikka-ticket-1-' + 'a'.repeat(64) }))
  const link = new HttpServerLink(serverUrl, fetcher as typeof fetch)
  await expect(link.deviceGateway('device')).rejects.toThrow('no device gateway')
  let started!: () => void
  const waiting = new Promise<void>(resolve => { started = resolve })
  fetcher.mockImplementation((_url, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    started()
  }))
  const pending = expect(link.report('device', {})).rejects.toThrow('Server unreachable')
  await waiting
  link.clearCredential()
  await pending
  await expect(link.report('device', {})).rejects.toThrow('Server unreachable')
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('preserves active work against foreign commands and recovers cleanly across connected disable and re-enable', async () => {
  const f = await fixture()
  runUntilAborted()
  await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
  await f.push(f.job)
  await waitFor(() => run.mock.calls.length === 1)
  const firstSignal = run.mock.calls[0]![2].signal
  // A foreign-owner command must be ignored without aborting this owner's active attempt.
  await f.push({ ...f.job, attemptId: randomUUID(), ownerId: 'someone-else' })
  expect(firstSignal.aborted).toBe(false)
  // Server disable withdraws active work; stale re-offer after re-enable must not replay.
  await f.push(null)
  expect(firstSignal.aborted).toBe(true)
  await f.push(f.job)
  expect(run).toHaveBeenCalledTimes(1)
  expect(f.requests.some(r => r.action === 'finish')).toBe(false)
  // Fresh turn after re-enable executes exactly once.
  const fresh = { ...f.job, attemptId: randomUUID() }
  run.mockResolvedValueOnce({ kind: 'answer', text: 'fresh after re-enable' })
  await f.push(fresh)
  await waitFor(() => f.requests.some(r => r.action === 'finish' && r.attemptId === fresh.attemptId))
  await f.push(fresh)
  expect(run).toHaveBeenCalledTimes(2)
  expect(f.requests.filter(r => r.action === 'finish')).toEqual([
    { action: 'finish', attemptId: fresh.attemptId, result: { kind: 'answer', text: 'fresh after re-enable' } },
  ])
})

it('relays ordered coalesced stream chunks before finish and never lets a slow or rejecting stream stall completion', async () => {
  const f = await fixture()
  await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
  let releaseFirstStream!: () => void
  const firstStreamPaused = new Promise<void>(resolve => { releaseFirstStream = resolve })
  let streamCalls = 0
  f.server.streamHandler = async (req) => {
    streamCalls++
    if (streamCalls === 1) await firstStreamPaused
    return Response.json({ accepted: f.memory.foreman?.attemptId === req.attemptId })
  }
  run.mockImplementationOnce(async (_input, _model, opts) => {
    opts.onStream?.([{ type: 'reasoning-delta', delta: 'Think ' }])
    opts.onStream?.([{ type: 'text-delta', delta: 'Hel' }, { type: 'text-delta', delta: 'lo ' }])
    opts.onStream?.([{ type: 'text-delta', delta: 'world' }, { type: 'text-end' }])
    releaseFirstStream()
    return { kind: 'answer', text: 'Hello world' }
  })
  await f.push(f.job)
  await waitFor(() => f.requests.some(r => r.action === 'finish' && r.attemptId === f.job.attemptId))
  const actions = f.requests.filter(r => r.action !== 'configure')
  const finishIndex = actions.findIndex(r => r.action === 'finish')
  expect(finishIndex).toBeGreaterThan(0)
  const streamedChunks = actions
    .slice(0, finishIndex)
    .flatMap(r => r.action === 'stream' ? r.chunks : [])
  expect(streamedChunks).toEqual([
    { type: 'reasoning-delta', delta: 'Think ' },
    { type: 'text-delta', delta: 'Hello world' },
    { type: 'text-end' },
  ])

  // Slow/unresponsive stream endpoint must abort on bounded drain without stalling finishAttempt.
  const slowJob = { ...f.job, attemptId: randomUUID() }
  let slowStreamAborted = false
  f.server.streamHandler = (_req, signal) => new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      slowStreamAborted = true
      reject(new Error('aborted'))
    }, { once: true })
  })
  run.mockImplementationOnce(async (_input, _model, opts) => {
    opts.onStream?.([{ type: 'text-delta', delta: 'slow chunk' }])
    return { kind: 'answer', text: 'completed despite slow stream' }
  })
  await f.push(slowJob)
  await waitFor(() => f.requests.some(r => r.action === 'finish' && r.attemptId === slowJob.attemptId), 2_000)
  expect(slowStreamAborted).toBe(true)
  expect(f.requests.find(r => r.action === 'finish' && r.attemptId === slowJob.attemptId)).toEqual({
    action: 'finish', attemptId: slowJob.attemptId, result: { kind: 'answer', text: 'completed despite slow stream' },
  })
})
