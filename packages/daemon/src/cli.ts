// `mikka daemon | daemon login | daemon status` (ADR 0004). The desktop app
// runs the same entry with `daemon --data-dir <userData>`.
import { parseArgs } from "node:util"
import { watch } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Flavor } from "@mikka/protocol"

import { loadDeviceFile, writeDeviceStatusSnapshot } from "./device-file"
import { readJson, writeJsonAtomic } from "./fs-util"
import { DaemonAlreadyRunningError, daemonProcessAlive, LOCK_TAKEOVER_MS } from "./lock"
import { createLogger } from "./log"
import { trackDaemonLifecycle } from "./lifecycle-record"
import { managedAutoUpdateRuntime } from "./auto-update"
import { installService } from "./service"
import { deviceLogin, registrationLogin } from "./login"
import { startDaemon } from "./main"
import { DAEMON_VERSION, accountDataDir, daemonPaths, defaultDataDir } from "./paths"
import { connectDaemonInDataDir, isNoDaemon, type DaemonClient } from "./rpc/client"
import { HttpServerLink } from "./server-link-http"
import type { HostedModelProbe } from "./cloud-model-probe"
import { LOCAL_USAGE, runLocalCli } from './local-cli'
import { canonicalDeviceServer, CLOUD_SERVER } from './device-server'

export { runLocalCli }

const USAGE = `Usage:
${LOCAL_USAGE}
  mikka daemon [--dev] [--no-auto-update] [--data-dir <dir>] [--server <url>] [--owner-id <id>] [--local-resources <dir>] [--mock-speed <n>] [--fixtures-dir <dir>] [--stall-minutes <n>] [--hosted-subscriptions]
  mikka daemon login [--server <url>] [--owner-id <id>] [--workspace <id>] [--token <device-token>] [--dev] [--data-dir <dir>]
  mikka daemon status [--dev] [--data-dir <dir>] [--server <url>] [--owner-id <id>]`

const SERVER_URLS: Record<Flavor, string> = {
  prod: CLOUD_SERVER,
  dev: "http://localhost:4000",
}

const CLIENT = { name: "mikka-cli", version: DAEMON_VERSION }

/** A service may hold its lock/read device.json before opening its RPC socket.
 * A login persisted in that window must reach the live process as well. Watch
 * readiness rather than sleeping, and retain the daemon's existing startup bound. */
async function connectStartingDaemon(dataDir: string): Promise<DaemonClient | undefined> {
  if (!daemonProcessAlive(dataDir)) return undefined
  let revision = 0, timedOut = false, failure: Error | undefined
  let wake: (() => void) | undefined
  const changed = () => { revision++; wake?.() }
  const watcher = watch(dataDir, changed)
  watcher.on('error', error => { failure = error; changed() })
  const timer = setTimeout(() => { timedOut = true; changed() }, LOCK_TAKEOVER_MS)
  try {
    for (;;) {
      if (failure) throw failure
      if (timedOut) throw new Error(`The daemon is starting but its control socket did not become ready within ${LOCK_TAKEOVER_MS / 1000} seconds. Retry sign-in when the service is ready.`)
      const before = revision
      try { return await connectDaemonInDataDir(dataDir, CLIENT) }
      catch (error) { if (!isNoDaemon(error)) throw error }
      // If the holder exited, the saved credential belongs to its next start.
      if (!daemonProcessAlive(dataDir)) return undefined
      if (revision !== before) continue
      await new Promise<void>(resolve => { wake = resolve })
      wake = undefined
    }
  } finally { clearTimeout(timer); watcher.close() }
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
      if ((server && status.serverUrl !== server) || (ownerId && status.ownerId !== ownerId)) {
        io.err('The active device does not match this server and account.')
        return 1
      }
      io.out(JSON.stringify(status, null, 2))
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

async function logInDaemon(
  values: { token?: string; 'registration-token-stdin'?: boolean; workspace?: string },
  io: CliIO,
  server: string,
  ownerId: string | undefined,
  dataDir: string
) {
  // Better Auth device authorization (RFC 8628), like `gh auth login`.
  // `--token` takes an existing device token (manual setup or tests).
  let credential = values.token
  if (values["registration-token-stdin"]) {
    let input = ''
    for await (const chunk of process.stdin) {
      input += chunk
      if (input.length > 256) throw new Error('Invalid registration token')
    }
    credential = await registrationLogin({ serverUrl: server, token: input.trim() })
  }
  if (!credential) {
    try {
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
    } catch (error) {
      io.err(error instanceof Error ? error.message : String(error))
      return 1
    }
  }
  const workspaceId = values.workspace
  const session = { credential, serverUrl: server, ownerId, ...(workspaceId ? { workspaceId } : {}) }
  try {
    const client = await connectDaemonInDataDir(dataDir, CLIENT)
    try { await client.request("device.setCredential", session) }
    finally { client.close() }
  } catch (error) {
    if (!isNoDaemon(error)) throw error
    const file = daemonPaths(dataDir).device
    const current =
      (readJson(file) as Record<string, unknown> | undefined) ?? {}
    if ((current.serverUrl && current.serverUrl !== server) || (ownerId && current.ownerId && current.ownerId !== ownerId)) {
      io.err('Use a different data directory for each server and account.')
      return 1
    }
    const next = { ...current, ...session, ownerId: ownerId ?? current.ownerId }
    writeJsonAtomic(file, next)
    const snapshotError = writeDeviceStatusSnapshot(daemonPaths(dataDir).deviceStatus, loadDeviceFile(next))
    if (snapshotError) io.err(`Offline device status snapshot was not updated: ${snapshotError.message}`)
    // Persist before checking the PID. If a process already read the old
    // file, its PID necessarily exists and it must receive the credential
    // over RPC. A process starting later reads the newly persisted file.
    const starting = await connectStartingDaemon(dataDir)
    if (starting) {
      try {
        await starting.request('device.setCredential', session)
      } finally { starting.close() }
    }
  }
  io.out("Signed in. This device registers on the daemon's next sync.")
  return 0
}

/** Returns an exit code, or `null` while the daemon keeps running. */
export async function runCli(
  argv: string[],
  io: CliIO = defaultIO,
  privateConfig?: { taskRegistered?: () => void; protectionBypass?: string; preloadedModels?: HostedModelProbe; initialRunId?: string; collectCliTiming?: boolean; localResources?: string }
): Promise<number | null> {
  if (argv[0] === 'local') return runLocalCli(argv.slice(1), io)
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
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
    },
  })
  const [command, sub] = positionals
  if (values.help || command !== "daemon") {
    io.out(USAGE)
    return values.help ? 0 : 2
  }
  const flavor: Flavor = values.dev ? "dev" : "prod"
  const ownerId = values['owner-id']
  const explicitResources = privateConfig?.localResources ?? values['local-resources']
  if ((ownerId !== undefined && (!ownerId.trim() || ownerId.length > 256)) || (explicitResources !== undefined && !isAbsolute(explicitResources))) {
    io.err('Expected a valid owner and absolute resource path')
    return 2
  }
  let server: string
  try { server = canonicalDeviceServer(values.server ?? process.env.MIKKA_PUBLIC_URL ?? SERVER_URLS[flavor]) }
  catch { io.err('Expected an HTTPS or loopback server URL'); return 2 }
  const dataDir = values['data-dir'] ?? (ownerId ? accountDataDir(flavor, server, ownerId) : defaultDataDir(flavor))
  const autoUpdate = server === CLOUD_SERVER && !values['no-auto-update']

  if (sub === 'service' && positionals[2] === 'install') {
    await installService(server, values['device-type'], { dataDir, dev: values.dev, autoUpdate, ownerId, localResources: explicitResources })
    io.out('Service installed.')
    return 0
  }

  if (sub === "status") return showDaemonStatus(dataDir, io, values.server ? server : undefined, ownerId)
  if (sub === "login") return logInDaemon(values, io, server, ownerId, dataDir)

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
