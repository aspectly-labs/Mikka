// `mikka daemon | daemon login | daemon status` (ADR 0004). The desktop app
// runs the same entry with `daemon --data-dir <userData>`.
import { parseArgs } from "node:util"
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Flavor } from "@mikka/protocol"

import { lockDaemonProfile } from "./daemon-startup"
import { loadDeviceFile, readBoundDevice, writeDeviceStatusSnapshot } from "./device-file"
import { disconnectDeviceProfile } from "./disconnect-profile"
import { readJson, writeJsonAtomic } from "./fs-util"
import { DaemonAlreadyRunningError, daemonProcessAlive, LOCK_TAKEOVER_MS } from "./lock"
import { createLogger } from "./log"
import { trackDaemonLifecycle } from "./lifecycle-record"
import { managedAutoUpdateRuntime } from "./auto-update"
import { installService } from "./service"
import { deviceLogin, deviceSessionOwner, LoginError, registrationLogin } from "./login"
import { ServerUnreachableError } from "./errors"
import { startDaemon } from "./main"
import { DAEMON_VERSION, accountDataDir, daemonPaths } from "./paths"
import { connectDaemonInDataDir, isNoDaemon, type DaemonClient } from "./rpc/client"
import { HttpServerLink } from "./server-link-http"
import type { HostedModelProbe } from "./cloud-model-probe"
import { LOCAL_USAGE, runLocalCli } from './local-cli'
import { THREAD_USAGE, runThreadCli } from './thread-cli'
import { canonicalDeviceServer, CLOUD_SERVER } from './device-server'

export { runLocalCli, runThreadCli }

const USAGE = `Usage:
${LOCAL_USAGE}
${THREAD_USAGE}
  mikka daemon [--dev] [--no-auto-update] [--data-dir <dir>] [--server <url>] [--owner-id <id>] [--local-resources <dir>] [--mock-speed <n>] [--fixtures-dir <dir>] [--stall-minutes <n>] [--hosted-subscriptions]
  mikka daemon login [--server <url>] [--owner-id <id>] [--token <device-token>] [--dev] [--data-dir <dir>]
  mikka daemon logout [--server <url>] [--owner-id <id>] [--dev] [--data-dir <dir>]
  mikka daemon status [--dev] [--data-dir <dir>] [--server <url>] [--owner-id <id>]`

const SERVER_URLS: Record<Flavor, string> = {
  prod: CLOUD_SERVER,
  dev: "http://localhost:4000",
}

const CLIENT = { name: "mikka-cli", version: DAEMON_VERSION }

/** A starting daemon may have read device.json before opening its socket.
 * Wait for its identity before handing over any credential. */
async function connectStartingDaemon(dataDir: string): Promise<DaemonClient | undefined> {
  if (!daemonProcessAlive(dataDir)) return undefined
  let revision = 0, timedOut = false, failure: Error | undefined
  let wake: (() => void) | undefined
  const changed = () => { revision++; wake?.() }
  const watchers: FSWatcher[] = []
  const timer = setTimeout(() => { timedOut = true; changed() }, LOCK_TAKEOVER_MS)
  try {
    // A long account path puts the socket outside the PID directory.
    const dirs = new Set([dataDir])
    if (process.platform !== 'win32') dirs.add(dirname(daemonPaths(dataDir).socket))
    for (const dir of dirs) watchers.push(watch(dir, changed).on('error', error => { failure = error; changed() }))
    for (;;) {
      if (failure) throw failure
      const before = revision
      try { return await connectDaemonInDataDir(dataDir, CLIENT) }
      catch (error) { if (!isNoDaemon(error)) throw error }
      if (!daemonProcessAlive(dataDir)) return undefined
      if (timedOut) throw new Error(`The daemon is starting but its control socket did not become ready within ${LOCK_TAKEOVER_MS / 1000} seconds. Retry sign-in when the service is ready.`)
      if (revision !== before) continue
      await new Promise<void>(resolve => { wake = resolve })
      wake = undefined
    }
  } finally {
    clearTimeout(timer)
    for (const watcher of watchers) watcher.close()
  }
}

async function loginTarget(dataDir: string) {
  try { return { client: await connectDaemonInDataDir(dataDir, CLIENT) } }
  catch (error) { if (!isNoDaemon(error)) throw error }
  const client = await connectStartingDaemon(dataDir)
  if (client) return { client }
  const paths = daemonPaths(dataDir)
  try { return { paths, release: await lockDaemonProfile(paths) } }
  catch (error) {
    // A daemon can acquire the lock between the PID check and our lock attempt.
    if (!(error instanceof DaemonAlreadyRunningError)) throw error
    return { client: await connectDaemonInDataDir(dataDir, CLIENT) }
  }
}

export interface CliIO {
  out: (line: string) => void
  err: (line: string) => void
}

const defaultIO: CliIO = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
}

async function showDaemonStatus(dataDir: string, io: CliIO, server?: string, ownerId?: string) {
  try {
    const client = await connectDaemonInDataDir(dataDir, CLIENT)
    try {
      const status = await client.request("daemon.status")
      const { serverUrl, profileOwnerId, signedIn, server: state } = status
      const repair = server && ownerId && !signedIn && state === 'unregistered' && status.ownerId === undefined
      const owner = repair ? profileOwnerId : status.ownerId
      if ((server && serverUrl !== server) || (ownerId && owner !== ownerId)) {
        io.err('The active device does not match this server and account.')
        return 1
      }
      // A signed-out profile can confirm the repair target without revealing work or quotas.
      io.out(JSON.stringify(repair ? { serverUrl, profileOwnerId, signedIn, server: state } : status, null, 2))
    } finally { client.close() }
    return 0
  } catch (error) {
    if (isNoDaemon(error)) {
      io.err(`No daemon running for ${dataDir}`)
      return 1
    }
    throw error
  }
}

/** Check before authorizing and again when committing. A user may spend
 * minutes signing in, so don't hold the directory lock while they do. */
async function verifyLoginProfile(
  dataDir: string,
  io: CliIO,
  profile: { serverUrl: string; ownerId?: string; credential?: undefined }
    | { serverUrl: string; ownerId: string; credential: string }
) {
  const target = await loginTarget(dataDir)
  const { serverUrl, ownerId } = profile
  try {
    if (target.client) {
      // Older daemons accept device.setCredential but ignore the issuer.
      const status = await target.client.request("daemon.status")
      if (status.serverUrl !== serverUrl || (ownerId && [status.ownerId, status.profileOwnerId].some(id => id && id !== ownerId))) {
        io.err('The active device does not match this server and account. Sign in again with a different --data-dir.')
        return false
      }
      if (!status.ownerId && (status.signedIn || (!status.profileOwnerId && (status.deviceId || status.workspaceId)))) {
        io.err('The daemon has not confirmed the device account. Retry sign-in after registration finishes.')
        return false
      }
      if (profile.credential) await target.client.request("device.setCredential", profile)
    } else {
      const current = readBoundDevice(target.paths, serverUrl, ownerId)
      if (!profile.credential) return true
      const next = { ...current, ...profile }
      writeJsonAtomic(target.paths.device, next)
      const snapshotError = writeDeviceStatusSnapshot(target.paths.deviceStatus, next)
      if (snapshotError) io.err(`Offline device status snapshot was not updated: ${snapshotError.message}`)
    }
    return true
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'localDeviceMismatch') throw error
    io.err('Use a different data directory for each server and account. Sign in again with --data-dir <dir>.')
    return false
  } finally {
    if (target.client) target.client.close()
    else await target.release()
  }
}

async function logInDaemon(
  values: { token?: string; 'registration-token-stdin'?: boolean },
  io: CliIO,
  server: string,
  ownerId: string | undefined,
  dataDir: string
) {
  // Better Auth device authorization (RFC 8628), like `gh auth login`.
  // `--token` takes an existing device token (manual setup or tests).
  if (!await verifyLoginProfile(dataDir, io, { serverUrl: server, ownerId })) return 1
  let credential = values.token
  let confirmedOwner: string
  try {
    if (values["registration-token-stdin"]) {
      let input = ''
      for await (const chunk of process.stdin) {
        input += chunk
        if (input.length > 256) throw new LoginError('failed', 'Invalid registration token.')
      }
      credential = await registrationLogin({ serverUrl: server, token: input.trim() })
    }
    if (!credential) {
      credential = await deviceLogin({
        serverUrl: server,
        prompt: (code) => {
          io.out(`Your code: ${code.user_code}`)
          io.out(
            `Approve it in your browser: ${code.verification_uri_complete ?? code.verification_uri}`
          )
          io.out("Waiting for approval...")
        },
      })
    }
    confirmedOwner = await deviceSessionOwner({ serverUrl: server, token: credential })
  } catch (error) {
    io.err(error instanceof LoginError || error instanceof ServerUnreachableError ? error.message : 'Device login failed.')
    return 1
  }
  if (ownerId && ownerId !== confirmedOwner) {
    io.err('This device credential belongs to a different account.')
    return 1
  }
  const profile = { serverUrl: server, ownerId: confirmedOwner, credential }
  if (!await verifyLoginProfile(dataDir, io, profile)) return 1
  io.out("Signed in. This device registers on the daemon's next sync.")
  return 0
}

async function logOutDaemon(
  io: CliIO,
  server: string,
  ownerId: string | undefined,
  dataDir: string,
) {
  let resolvedOwner = ownerId
  let hasSavedCredential = false
  let running = false
  if (!resolvedOwner) {
    try {
      const client = await connectDaemonInDataDir(dataDir, CLIENT)
      running = true
      try {
        const status = await client.request("daemon.status")
        if (status.serverUrl && status.serverUrl !== server) {
          io.err('The active device does not match this server and account.')
          return 1
        }
        resolvedOwner = status.ownerId ?? status.profileOwnerId
      } finally { client.close() }
    } catch (error) {
      if (!isNoDaemon(error)) throw error
    }
  }
  if (!resolvedOwner) {
    const paths = daemonPaths(dataDir)
    if (existsSync(paths.device)) {
      const raw = readJson(paths.device)
      if (!raw) {
        io.err('Device configuration is invalid.')
        return 1
      }
      const saved = loadDeviceFile(raw)
      if (saved.serverUrl && saved.serverUrl !== server) {
        io.err('The active device does not match this server and account.')
        return 1
      }
      hasSavedCredential = Boolean(saved.credential)
      resolvedOwner = saved.ownerId
    }
  }
  if (!resolvedOwner) {
    if (!running && !hasSavedCredential) {
      io.out('Already signed out.')
      return 0
    }
    io.err('Could not determine the device account. Pass --owner-id <id> to sign out.')
    return 1
  }
  try {
    await disconnectDeviceProfile({ dataDir, serverUrl: server, ownerId: resolvedOwner })
  } catch (error) {
    if (error instanceof Error && error.message === 'localDeviceMismatch') {
      io.err('The active device does not match this server and account.')
      return 1
    }
    throw error
  }
  io.out('Signed out.')
  return 0
}

const THREAD_CLI_COMMANDS = new Set(['login', 'logout', 'threads', 'thread', 'new', 'send', 'stop'])

function dispatchSubcommand(argv: string[], io: CliIO): Promise<number> | null {
  if (argv[0] === 'local') return runLocalCli(argv.slice(1), io)
  if (argv[0] && THREAD_CLI_COMMANDS.has(argv[0])) return runThreadCli(argv, io)
  return null
}

const DAEMON_CLI_OPTIONS = {
  dev: { type: "boolean", default: false },
  "no-auto-update": { type: "boolean", default: false },
  "data-dir": { type: "string" },
  server: { type: "string" },
  "owner-id": { type: "string" },
  "local-resources": { type: "string" },
  "mock-speed": { type: "string" },
  "fixtures-dir": { type: "string" },
  "retain-resources": { type: "boolean", default: false },
  "stall-minutes": { type: "string" },
  "hosted-subscriptions": { type: "boolean", default: false },
  "e2b-container-runtime": { type: "boolean", default: false },
  "e2b-computer": { type: "boolean", default: false },
  token: { type: "string" },
  "registration-token-stdin": { type: "boolean" },
  "device-type": { type: "string" },
  workspace: { type: "string" },
  help: { type: "boolean", short: "h", default: false },
} as const

/** Returns an exit code, or `null` while the daemon keeps running. */
export async function runCli(
  argv: string[],
  io: CliIO = defaultIO,
  privateConfig?: { taskRegistered?: () => void; protectionBypass?: string; preloadedModels?: HostedModelProbe; initialRunId?: string; collectCliTiming?: boolean; localResources?: string }
): Promise<number | null> {
  const handled = dispatchSubcommand(argv, io)
  if (handled) return handled
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: DAEMON_CLI_OPTIONS })
  const [command, sub] = positionals
  if (values.help || command !== "daemon") {
    io.out(USAGE)
    return values.help ? 0 : 2
  }
  if (values.workspace !== undefined) {
    io.err('Remove --workspace. Sign in to your account and choose a workspace when you start work.')
    return 2
  }
  const flavor: Flavor = values.dev ? "dev" : "prod"
  const ownerId = values['owner-id']
  const explicitResources = privateConfig?.localResources ?? values['local-resources']
  if ((ownerId !== undefined && (!ownerId.trim() || ownerId.length > 256)) || (explicitResources !== undefined && !isAbsolute(explicitResources))) {
    io.err('Expected a valid owner and absolute resource path')
    return 2
  }
  const selectedServer = values.server ?? process.env.MIKKA_PUBLIC_URL
  if (sub === 'login' && (values.token !== undefined || values['registration-token-stdin']) && !selectedServer) {
    io.err('Specify the issuing server with --server or MIKKA_PUBLIC_URL.')
    return 2
  }
  let server: string
  try { server = canonicalDeviceServer(selectedServer ?? SERVER_URLS[flavor]) }
  catch { io.err('Expected an HTTPS or loopback server URL'); return 2 }
  const dataDir = values['data-dir'] ?? accountDataDir(flavor, server, ownerId ?? null)
  const autoUpdate = server === CLOUD_SERVER && !values['no-auto-update']

  if (sub === 'service' && positionals[2] === 'install') {
    await installService(server, values['device-type'], { dataDir, dev: values.dev, autoUpdate, ownerId, localResources: explicitResources })
    io.out('Service installed.')
    return 0
  }

  if (sub === "status") return showDaemonStatus(dataDir, io, selectedServer || !values['data-dir'] ? server : undefined, ownerId)
  if (sub === "login") return logInDaemon(values, io, server, ownerId, dataDir)
  if (sub === "logout") return logOutDaemon(io, server, ownerId, dataDir)

  if (sub !== undefined) {
    io.out(USAGE)
    return 2
  }

  const log = createLogger({
    dir: daemonPaths(dataDir).logs,
    stdout: flavor === "dev",
  })
  let lifecycle: ReturnType<typeof trackDaemonLifecycle> | undefined
  const speed = values["mock-speed"] ? Number(values["mock-speed"]) : undefined
  try {
    const daemon = await startDaemon({
      dataDir,
      flavor,
      expectedOwnerId: ownerId,
      localResources: explicitResources ?? join(fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../dist/' : './', import.meta.url)), 'mikka-local'),
      autoUpdate: await managedAutoUpdateRuntime(process.argv[1] ?? "", flavor, autoUpdate && !values["hosted-subscriptions"] && !values["e2b-container-runtime"] && !values["e2b-computer"]),
      link: new HttpServerLink(server, fetch, DAEMON_VERSION, privateConfig?.protectionBypass),
      log,
      mockSpeed: speed,
      fixturesDir: values["fixtures-dir"],
      retainResources: values["retain-resources"],
      hostedSubscriptions: values["hosted-subscriptions"],
      taskRegistered: privateConfig?.taskRegistered,
      preloadedModels: privateConfig?.preloadedModels,
      initialRunId: privateConfig?.initialRunId,
      collectCliTiming: privateConfig?.collectCliTiming,
      e2bContainerRuntime: values["e2b-container-runtime"],
      cloudComputer: values["e2b-computer"],
      stallMs: values["stall-minutes"]
        ? Number(values["stall-minutes"]) * 60_000
        : undefined,
      onDrained: () => { lifecycle?.stopping("drained"); process.exit(0) },
      onLockLost: () => { lifecycle?.disown(); process.exit(1) },
    })
    lifecycle = trackDaemonLifecycle(daemonPaths(dataDir).logs)
    const shutdown = (signal: NodeJS.Signals, code: number) => {
      lifecycle?.stopping(`signal:${signal}`)
      void daemon.stop().then(() => process.exit(code))
    }
    process.once('SIGUSR2', () => shutdown('SIGUSR2', 1))
    process.once("SIGINT", () => shutdown("SIGINT", 0))
    process.once("SIGTERM", () => shutdown("SIGTERM", 0))
    return null
  } catch (error) {
    if (error instanceof DaemonAlreadyRunningError) {
      io.err(error.message)
      return 1
    }
    throw error
  }
}

/** Process entry for `bin/mikka.ts` and the app-started daemon. */
export function main(argv = process.argv.slice(2)) {
  runCli(argv).then(
    (code) => {
      if (code !== null) process.exit(code)
    },
    (error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
      )
      process.exit(1)
    }
  )
}
