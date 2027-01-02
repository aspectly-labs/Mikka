import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import lockfile from 'proper-lockfile'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Daemon } from '../src/main'
import { runCli } from '../src/cli'
import { createLogger } from '../src/log'
import { CLIENT_VERSION_HEADER, DEVICE_SESSION_HEADER, DEVICE_SESSION_VERSION } from '@mikka/protocol'
import { DAEMON_VERSION, daemonPaths } from '../src/paths'
import { MemoryServer } from './memory-server'
import { connectDaemonInDataDir } from '../src/rpc/client'
import { RpcServer } from '../src/rpc/server'
import { SessionRejectedError } from '../src/server-link-http'
import { writeJsonAtomic } from '../src/fs-util'
import { cleanupTempDirs, tempDir, waitFor } from './helpers'

const credential = `orv_${'n'.repeat(43)}`
const oldCredential = `orv_${'o'.repeat(43)}`
const daemons: Daemon[] = []
const io = { out() {}, err() {} }

beforeEach(() => {
  vi.stubEnv('MIKKA_PUBLIC_URL', undefined)
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ownerId }))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const daemon of daemons.splice(0)) await daemon.stop()
  cleanupTempDirs()
})

function daemon(dataDir: string, serverUrl?: string, expectedOwnerId?: string) {
  const server = new MemoryServer('startup-device')
  const link = { ...server.link(), serverUrl }
  const registerDevice = link.registerDevice
  const register = vi.spyOn(link, 'registerDevice')
  if (serverUrl) register.mockImplementation(async (...args) => ({ ...await registerDevice(...args), ownerId: expectedOwnerId ?? ownerId }))
  const process = new Daemon({ dataDir, flavor: 'prod', link, expectedOwnerId, harnesses: [{ harness: 'mock', installed: true, version: 'fixture' }],
    quotaSource: null, agentSandbox: null, log: createLogger({ level: 'silent' }) })
  daemons.push(process)
  return { process, register, link, server }
}

const serverUrl = 'https://issuer.test/mikka'
const ownerId = 'profile-owner'

it.each(['fresh', 'expired'])('permits scoped repair without claiming a live registration (%s profile)', async state => {
  const root = tempDir()
  const { process, register } = daemon(root, serverUrl, state === 'fresh' ? ownerId : undefined)
  if (state === 'expired') {
    writeJsonAtomic(daemonPaths(root).device, { serverUrl, ownerId, credential: oldCredential, deviceId: 'startup-device' })
    register.mockRejectedValueOnce(new SessionRejectedError())
  }
  await process.start()
  await waitFor(() => process.status().session === 'signed_out')
  const out = vi.fn()
  const status = (server = serverUrl, owner = ownerId) => runCli(
    ['daemon', 'status', '--data-dir', root, '--server', server, '--owner-id', owner], { ...io, out })
  expect(await status(serverUrl + '/other')).toBe(1)
  expect(await status(serverUrl, 'other')).toBe(1)
  expect(out).not.toHaveBeenCalled()
  expect(await status()).toBe(0)
  expect(JSON.parse(out.mock.calls[0]![0])).toEqual({
    server: 'unregistered', signedIn: false, serverUrl, profileOwnerId: ownerId,
  })
  expect(process.status().ownerId).toBeUndefined()

  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  register.mockImplementationOnce(async () => { await gate; return { deviceId: 'startup-device', ownerId } })
  try {
    expect(await runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--owner-id', ownerId, '--token', credential], io)).toBe(0)
    expect(process.status().profileOwnerId).toBeUndefined()
    expect(await status()).toBe(1)
    // During registration the daemon has neither a verified owner nor a repair profile.
    expect(await runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--token', oldCredential], io)).toBe(1)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(readFileSync(daemonPaths(root).device, 'utf8')).credential).toBe(credential)
  } finally { release() }
  await waitFor(() => process.status().server === 'online')
  expect(await status()).toBe(0)
  expect(JSON.parse(out.mock.calls[1]![0])).toMatchObject({ server: 'online', signedIn: true, ownerId, deviceId: 'startup-device' })
})

it.each([{}, { ownerId }, { deviceId: 'old' }, { serverUrl, deviceId: 'old' }, { serverUrl, workspaceId: 'old' },
  { serverUrl, credential: 'unknown-owner' }, { serverUrl, ownerId: 'other' }])(
  'keeps an unverified profile untouched at startup and offline login (%j)', async device => {
    const root = tempDir()
    const paths = daemonPaths(root)
    writeJsonAtomic(paths.device, device)
    const { process, register } = daemon(root, serverUrl, ownerId)
    await expect(process.start()).rejects.toThrow('localDeviceMismatch')
    const err = vi.fn()
    expect(await runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--owner-id', ownerId, '--token', credential], { ...io, err })).toBe(1)
    expect(err).toHaveBeenCalledWith(expect.stringContaining('different data directory'))
    expect(JSON.parse(readFileSync(paths.device, 'utf8'))).toEqual(device)
    expect(existsSync(paths.deviceStatus)).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
    expect(register).not.toHaveBeenCalled()
  })

it('refuses scoped repair on an unregistered server profile without an owner', async () => {
  const root = tempDir()
  writeJsonAtomic(daemonPaths(root).device, { serverUrl })
  await daemon(root, serverUrl).process.start()
  const out = vi.fn()
  expect(await runCli(['daemon', 'status', '--data-dir', root, '--server', serverUrl, '--owner-id', ownerId], { ...io, out })).toBe(1)
  expect(out).not.toHaveBeenCalled()
})

it.each([
  { server: undefined, owner: undefined },
  { server: serverUrl + '/other', owner: ownerId },
  { server: serverUrl, owner: 'other' },
  { server: serverUrl, owner: 'other', registered: true },
])('does not hand a credential to an unverified running daemon (%j)', async ({ server, owner, registered = false }) => {
  const root = tempDir()
  const { process, register } = daemon(root, server, owner)
  if (registered) {
    writeJsonAtomic(daemonPaths(root).device, { serverUrl, ownerId: owner, credential: oldCredential })
    register.mockResolvedValueOnce({ deviceId: 'startup-device', ownerId: owner })
  }
  await process.start()
  if (registered) await waitFor(() => process.status().server === 'online')
  const err = vi.fn()
  expect(await runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--owner-id', ownerId, '--token', credential], { ...io, err })).toBe(1)
  expect(err).toHaveBeenCalledWith(expect.stringContaining('active device'))
  expect(fetch).not.toHaveBeenCalled()
  expect(process.status().signedIn).toBe(registered)
  expect(register).toHaveBeenCalledTimes(registered ? 1 : 0)
})

it.each(['before', 'during'])('refuses a legacy daemon started %s a one-use grant exchange', async timing => {
  const root = tempDir()
  const { process: legacy, register } = daemon(root)
  if (timing === 'before') await legacy.start()
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([oldCredential]) as typeof process.stdin)
  vi.mocked(fetch).mockImplementationOnce(async () => {
    if (timing === 'during') await legacy.start()
    return Response.json({ credential })
  })
  expect(await runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--registration-token-stdin'], io)).toBe(1)
  expect(fetch).toHaveBeenCalledTimes(timing === 'before' ? 0 : 2)
  if (timing === 'during') {
    expect(new Headers(vi.mocked(fetch).mock.calls[1]![1]?.headers).get('authorization')).toBe('Bearer ' + credential)
  }
  expect(existsSync(daemonPaths(root).device)).toBe(false)
  expect(register).not.toHaveBeenCalled()
})

it.each(['a name', '11111111-1111-4111-8111-111111111111'])('rejects --workspace %s before consuming a login grant', async workspace => {
  const root = tempDir()
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([oldCredential]) as typeof process.stdin)
  expect(await runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--workspace', workspace, '--registration-token-stdin'], io)).toBe(2)
  expect(fetch).not.toHaveBeenCalled()
  expect(existsSync(daemonPaths(root).device)).toBe(false)
})

it('discards stale workspace hints when the same account renews an offline login', async () => {
  const root = tempDir(), path = daemonPaths(root).device
  writeJsonAtomic(path, { serverUrl, ownerId, deviceId: 'same-device', workspaceId: 'bad-hint', credential: oldCredential })
  expect(await runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--token', credential], io)).toBe(0)
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ serverUrl, ownerId, deviceId: 'same-device', credential })
})

it.each([['--token', credential], ['--registration-token-stdin']])('requires an explicit issuer for %s', async (...args) => {
  const root = tempDir()
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([oldCredential]) as typeof process.stdin)
  expect(await runCli(['daemon', 'login', '--data-dir', root, ...args], io)).toBe(2)
  expect(fetch).not.toHaveBeenCalled()
  expect(existsSync(daemonPaths(root).device)).toBe(false)
})

it.each(['online', 'offline'])('keeps the original account when a second account signs in on the same server (%s)', async state => {
  const root = tempDir()
  const paths = daemonPaths(root)
  writeJsonAtomic(paths.device, { serverUrl, ownerId, deviceId: 'startup-device', credential: oldCredential })
  const { process, register, server } = daemon(root, serverUrl)
  if (state === 'online') {
    await process.start()
    await waitFor(() => process.status().server === 'online')
    await process.syncWithServer()
  }
  const before = readFileSync(paths.device, 'utf8')
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ownerId: 'second' }))
  expect(await runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--token', credential], io)).toBe(1)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(readFileSync(paths.device, 'utf8')).toBe(before)
  if (state === 'online') {
    await process.syncWithServer()
    expect(process.status()).toMatchObject({ signedIn: true, server: 'online', ownerId })
    expect(server.registration?.credential).toBe(oldCredential)
    expect(register).toHaveBeenCalledTimes(1)
  } else expect(existsSync(paths.deviceStatus)).toBe(false)
})

it('does not accept the selected account as proof of a token owner', async () => {
  const root = tempDir()
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ownerId: ' ' + ownerId }))
  expect(await runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--owner-id', ownerId, '--token', credential], io)).toBe(1)
  expect(existsSync(daemonPaths(root).device)).toBe(false)
})

it.each([401, 404, 426, 503, 'network', 'missing', 'blank', 'long'])('leaves an existing credential intact if verification fails (%s)', async failure => {
  const root = tempDir()
  const paths = daemonPaths(root)
  const prior = { serverUrl, ownerId, credential: oldCredential }
  writeJsonAtomic(paths.device, prior)
  const log = vi.fn()
  if (failure === 'network') vi.mocked(fetch).mockRejectedValueOnce(new Error(credential))
  else if (typeof failure === 'number') vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ownerId, error: credential }, { status: failure }))
  else vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ownerId: failure === 'blank' ? '  ' : failure === 'long' ? 'a'.repeat(257) : undefined }))
  expect(await runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--token', credential], { out: log, err: log })).toBe(1)
  expect(log).toHaveBeenCalledOnce()
  expect(log.mock.calls.flat().join('')).not.toContain(credential)
  expect(JSON.parse(readFileSync(paths.device, 'utf8'))).toEqual(prior)
  expect(existsSync(paths.deviceStatus)).toBe(false)
})

it('uses the same default server for browser authorization and account verification', async () => {
  const root = tempDir()
  const requests = vi.mocked(fetch)
    .mockResolvedValueOnce(Response.json({ device_code: 'code', user_code: '1234', verification_uri: '/device', expires_in: 60, interval: 0.001 }))
    .mockResolvedValueOnce(Response.json({ access_token: credential }))
  expect(await runCli(['daemon', 'login', '--dev', '--data-dir', root], io)).toBe(0)
  const issuer = new URL(String(requests.mock.calls[0]![0])).origin
  expect(String(requests.mock.calls[2]![0])).toBe(issuer + '/v1/devices/session')
  expect(JSON.parse(readFileSync(daemonPaths(root).device, 'utf8'))).toEqual({ credential, ownerId, serverUrl: issuer })
})

it('rejects a non-URL server without creating a device credential in dev', async () => {
  const root = tempDir()
  expect(await runCli(['daemon', '--dev', '--server', 'memory', '--data-dir', root], io)).toBe(2)
  expect(existsSync(daemonPaths(root).device)).toBe(false)
})

it('checks the saved profile under the lock even before a starting daemon publishes its PID', async () => {
  const root = tempDir()
  const paths = daemonPaths(root)
  const previous = { serverUrl: serverUrl + '/other', ownerId, credential: oldCredential }
  const release = await lockfile.lock(root, { lockfilePath: paths.lock, realpath: false })
  const login = runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--token', credential], io)
  try {
    await new Promise(resolve => setImmediate(resolve))
    writeJsonAtomic(paths.device, previous)
  } finally { await release() }
  expect(await login).toBe(1)
  expect(JSON.parse(readFileSync(paths.device, 'utf8'))).toEqual(previous)
  expect(existsSync(paths.deviceStatus)).toBe(false)
})

it('persists the verified issuer and account for a later normal start', async () => {
  const root = tempDir()
  vi.stubEnv('MIKKA_PUBLIC_URL', serverUrl + '/')
  expect(await runCli(['daemon', 'login', '--data-dir', root, '--token', credential], io)).toBe(0)
  const [url, init] = vi.mocked(fetch).mock.calls[0]!
  expect(String(url)).toBe(serverUrl + '/v1/devices/session')
  expect(init).toMatchObject({ method: 'GET', redirect: 'error', signal: expect.any(AbortSignal) })
  const headers = new Headers(init?.headers)
  expect(headers.get('authorization')).toBe('Bearer ' + credential)
  expect(headers.get(CLIENT_VERSION_HEADER)).toBe(DAEMON_VERSION)
  expect(headers.get(DEVICE_SESSION_HEADER)).toBe(String(DEVICE_SESSION_VERSION))
  expect(JSON.parse(readFileSync(daemonPaths(root).device, 'utf8'))).toEqual({ credential, serverUrl, ownerId })
  expect(JSON.parse(readFileSync(daemonPaths(root).deviceStatus, 'utf8'))).toEqual({ signedIn: true })
  expect(readFileSync(daemonPaths(root).deviceStatus, 'utf8')).not.toContain(credential)
  const { process, register } = daemon(root, serverUrl)
  await process.start()
  await process.syncWithServer()
  expect(process.status().server).toBe('online')
  expect(register).toHaveBeenCalledWith(credential, expect.any(Object), undefined)
})

it.each(['fresh', 'signed out', 'legacy'])('checks the starting daemon before writing a credential (%s)', async state => {
  const root = state === 'fresh' ? join(tempDir(), 'Mikka Test', 'accounts', 'a'.repeat(64)) : tempDir()
  const paths = daemonPaths(root)
  if (state === 'signed out') writeJsonAtomic(paths.device, { serverUrl, ownerId, deviceId: 'startup-device' })
  let release!: () => void, entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const paused = new Promise<void>(resolve => { entered = resolve })
  // Pause after PID publication and the initial device-file read, just before accepting RPC.
  const listen = RpcServer.prototype.listen
  vi.spyOn(RpcServer.prototype, 'listen').mockImplementationOnce(async function (this: RpcServer) {
    entered()
    await gate
    return listen.call(this)
  })
  const { process, register } = daemon(root, state === 'legacy' ? undefined : serverUrl)
  const startup = process.start()
  await paused
  const saved = () => existsSync(paths.device) ? readFileSync(paths.device, 'utf8') : undefined
  const before = saved()
  const login = runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--token', credential], io)
  try {
    await expect(connectDaemonInDataDir(root, { name: 'startup-test', version: 'fixture' })).rejects.toMatchObject({ code: 'ENOENT' })
    expect(saved()).toBe(before)
    release()
    await startup
    if (state === 'legacy') {
      expect(await login).toBe(1)
      expect(saved()).toBe(before)
      expect(register).not.toHaveBeenCalled()
      return
    }
    expect(await login).toBe(0)
    await process.syncWithServer()
    expect(process.status().server).toBe('online')
    expect(register.mock.calls.at(-1)?.[0]).toBe(credential)
    // A revoked/cleared live session must never re-import a stale disk value.
    const client = await connectDaemonInDataDir(root, { name: 'startup-test', version: 'fixture' })
    try { await client.request('device.clearCredential') } finally { client.close() }
    const count = register.mock.calls.length
    writeJsonAtomic(daemonPaths(root).device, { credential: oldCredential })
    await process.syncWithServer()
    expect(process.status().server).toBe('unregistered')
    expect(register).toHaveBeenCalledTimes(count)
  } finally { release(); await startup; await login }
})

it.each(['replace', 'clear', 'workspace'] as const)('discards an in-flight registration after %s changes the device session', async change => {
  const root = tempDir()
  const workspaceId = '11111111-1111-4111-8111-111111111111'
  const nextWorkspaceId = '22222222-2222-4222-8222-222222222222'
  writeJsonAtomic(daemonPaths(root).device, { credential: oldCredential, workspaceId })
  const { process, register, link, server } = daemon(root)
  let release!: () => void, entered!: () => void, releaseNext!: () => void, enteredNext!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const paused = new Promise<void>(resolve => { entered = resolve })
  const nextGate = new Promise<void>(resolve => { releaseNext = resolve })
  const nextPaused = new Promise<void>(resolve => { enteredNext = resolve })
  let settled = false
  register.mockImplementationOnce(async () => { entered(); await gate; settled = true; return { deviceId: 'stale-device' } })
  register.mockImplementationOnce(async (...args) => { enteredNext(); await nextGate; return server.link().registerDevice(...args) })
  const report = vi.spyOn(link, 'report')
  // The device session's first ticket registers: that is the in-flight registration.
  await process.start()
  const client = await connectDaemonInDataDir(root, { name: 'registration-test', version: 'fixture' })
  try {
    await paused
    if (change === 'clear') await client.request('device.clearCredential')
    else await client.request('device.setCredential', {
      credential: change === 'replace' ? credential : oldCredential,
      workspaceId: change === 'workspace' ? nextWorkspaceId : workspaceId,
    })
    release()
    await waitFor(() => settled)
    await new Promise(resolve => setImmediate(resolve))
    const saved = JSON.parse(readFileSync(daemonPaths(root).device, 'utf8'))
    expect(saved.deviceId).toBeUndefined()
    expect(saved.credential).toBe(change === 'clear' ? undefined : change === 'replace' ? credential : oldCredential)
    expect(saved.workspaceId).toBe(change === 'workspace' ? nextWorkspaceId : workspaceId)
    expect(report).not.toHaveBeenCalled()
    expect(register.mock.calls[0]?.[1].workspaceId).toBe(workspaceId)
    if (change === 'clear') {
      await process.syncWithServer()
      expect(process.status().server).toBe('unregistered')
      expect(register).toHaveBeenCalledTimes(1)
    } else {
      await nextPaused
      expect(register.mock.calls[1]?.[0]).toBe(change === 'replace' ? credential : oldCredential)
      expect(register.mock.calls[1]?.[1].workspaceId).toBe(change === 'workspace' ? nextWorkspaceId : workspaceId)
      expect(register.mock.calls[1]?.[2]).toBeUndefined()
      releaseNext()
      await process.syncWithServer()
      expect(JSON.parse(readFileSync(daemonPaths(root).device, 'utf8')).deviceId).toBe('startup-device')
      expect(report.mock.calls.every(([deviceId]) => deviceId === 'startup-device')).toBe(true)
      expect(process.status().server).toBe('online')
    }
  } finally { release(); releaseNext(); client.close() }
})

it('does not report success when a live holder never opens its RPC socket', async () => {
  const root = tempDir()
  writeFileSync(join(root, 'daemon.pid'), `${process.pid}\n`)
  await expect(runCli(['daemon', 'login', '--data-dir', root, '--server', serverUrl, '--token', credential], io))
    .rejects.toThrow('control socket did not become ready within 6 seconds')
  expect(existsSync(daemonPaths(root).device)).toBe(false)
  expect(existsSync(daemonPaths(root).deviceStatus)).toBe(false)
}, 10_000)

it('rejects retired thread CLI commands and omits them from CLI usage', async () => {
  const helpOut: string[] = []
  expect(await runCli(['--help'], { out: line => helpOut.push(line), err: () => {} })).toBe(0)
  const helpText = helpOut.join('\n')
  expect(helpText).toContain('mikka daemon')
  expect(helpText).not.toMatch(/mikka (?:threads|thread|send)\b/)

  for (const argv of [['threads'], ['thread', '11111111-1111-4111-8111-111111111111'], ['send', '11111111-1111-4111-8111-111111111111', 'hello']]) {
    const out: string[] = []
    expect(await runCli(argv, { out: line => out.push(line), err: () => {} })).toBe(2)
    expect(out.join('\n')).toContain('Usage:')
  }
})
