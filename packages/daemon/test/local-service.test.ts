import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { daemonRpc, type DeviceForemanRequest, type DeviceForemanResponse } from '@mikka/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli'
import { runDeviceForeman } from '../src/device-foreman-runner'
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

vi.mock('../src/device-foreman-runner', () => ({ runDeviceForeman: vi.fn() }))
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
  type Job = NonNullable<DeviceForemanResponse<'next'>['job']>
  const job: Job = { ownerId, workspaceId: randomUUID(), botId: randomUUID(), threadId: randomUUID(), attemptId: randomUUID(),
    model: other, leaseId: randomUUID(), message: 'Can you help?' }
  const requests: DeviceForemanRequest[] = [], jobs: Job[] = []
  const server = { model: null as string | null, active: true, reject: false, retryFinish: false, auth: [] as string[] }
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
      case 'configure': server.model = request.model; return Response.json({ configured: Boolean(request.model) })
      case 'next': return Response.json({ job: jobs.shift() ?? null })
      case 'check': return Response.json({ active: server.active })
      case 'finish':
        if (server.retryFinish) { server.retryFinish = false; return new Response('', { status: 503 }) }
        return Response.json({ accepted: server.active })
    }
  })
  const http = new HttpServerLink(serverUrl + '/', fetcher as typeof fetch)
  const link = { ...memory.link(), serverUrl: http.serverUrl, registerDevice: http.registerDevice.bind(http),
    foreman: http.foreman.bind(http), clearCredential: http.clearCredential.bind(http) }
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
  return { profile, modelUrl, directory, resources, start, daemon, fetcher, server, requests, jobs, job, memory, http, latest, install,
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

it('runs a leased model switch locally and retries only the same finish on the registered link', async () => {
  const f = await fixture()
  run.mockResolvedValue({ kind: 'answer', text: 'local answer' })
  f.server.retryFinish = true
  f.jobs.push(f.job)
  expect(await local(f.profile, 'status')).toMatchObject({ code: 0, state: 'stopped', model: null })
  expect(await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)).toMatchObject({ code: 0, state: 'running', serverUrl, ownerId, model })
  await waitFor(() => f.requests.filter(r => r.action === 'finish').length === 2)
  expect(f.requests[0]).toEqual({ action: 'configure', model, models: [model, other] })
  const { leaseId, model: selected, ...input } = f.job
  expect(run).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledWith(input, { model: selected, baseURL: f.modelUrl }, {
    resources: f.resources, dataDir: f.directory, signal: expect.any(AbortSignal),
  })
  expect(f.requests.filter(r => r.action === 'finish')).toEqual(Array(2).fill({
    action: 'finish', attemptId: input.attemptId, leaseId, result: { kind: 'answer', text: 'local answer' },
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

it('cancels the active worker on sign-out and forgets its registration before a stale reply', async () => {
  const f = await fixture()
  f.jobs.push(f.job)
  run.mockImplementation(async (_job, _model, { signal }) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { kind: 'answer', text: 'stale reply' }
  })
  await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
  await waitFor(() => run.mock.calls.length > 0)
  const client = await connectDaemonInDataDir(f.profile.dataDir, { name: 'test', version: '1' })
  try { await client.request('device.clearCredential') } finally { client.close() }
  expect(run.mock.calls[0]![2].signal.aborted).toBe(true)
  expect(f.daemon.status().ownerId).toBeUndefined()
  expect(await local(f.profile, 'status')).toMatchObject({ error: 'localSignInRequired' })
  await expect(f.http.foreman(f.profile.deviceId, { action: 'next' }, new AbortController().signal)).rejects.toThrow()
  expect(f.requests.some(r => r.action === 'finish')).toBe(false)
})

it('never starts a job from another account or after its lease is revoked', async () => {
  const f = await fixture()
  f.jobs.push({ ...f.job, ownerId: 'someone-else' })
  await local(f.profile, 'start', '--model', model, '--model-url', f.modelUrl)
  await waitFor(() => f.requests.some(r => r.action === 'next'))
  await local(f.profile, 'stop')
  f.server.active = false
  f.jobs.push(f.job)
  await local(f.profile, 'start')
  await waitFor(() => f.requests.some(r => r.action === 'check'))
  expect(run).not.toHaveBeenCalled()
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
  f.jobs.push(f.job)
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
