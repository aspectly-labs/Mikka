import { existsSync } from "node:fs"
import { createHash } from 'node:crypto'
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

import type { Flavor } from "@mikka/protocol"

import pkg from "../package.json" with { type: "json" }
import { canonicalDeviceServer } from './device-server'

export { canonicalDeviceServer }

export const DAEMON_VERSION: string = pkg.version

/** Same folder names Electron uses for `userData` (docs/architecture.md, "Flavors"). */
export function productName(flavor: Flavor): string {
  return flavor === "dev" ? "Mikka Dev" : "Mikka"
}

/**
 * The flavor's data dir, matching Electron's `app.getPath("userData")` so the
 * desktop app and a headless daemon of the same flavor find the same socket.
 * `MIKKA_USER_DATA_DIR` overrides it for dev builds only (tests, parallel
 * worktrees), mirroring apps/desktop/src/main/index.ts.
 */
export function defaultDataDir(
  flavor: Flavor,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (flavor === "dev" && env.MIKKA_USER_DATA_DIR) {
    return env.MIKKA_USER_DATA_DIR
  }
  const home = env.HOME || homedir()
  const base =
    platform === "darwin"
      ? join(home, "Library", "Application Support")
      : platform === "win32"
        ? env.APPDATA || join(home, "AppData", "Roaming")
        : env.XDG_CONFIG_HOME || join(home, ".config")
  const dir = join(base, productName(flavor))
  // Machines linked before the Orvilo -> Mikka rename keep their device
  // token and run journal in the old folder; keep using it until it is moved.
  const legacy = join(base, legacyProductName(flavor))
  return !existsSync(dir) && existsSync(legacy) ? legacy : dir
}

function legacyProductName(flavor: Flavor): string {
  return flavor === "dev" ? "Orvilo Dev" : "Orvilo"
}

/** CLI enrollment can begin before the server confirms the account ID. It
 * gets a separate directory per issuer, never the old shared daemon root.
 * An account selected explicitly always has its own profile on that server. */
export function accountDataDir(
  flavor: Flavor,
  serverUrl: string,
  ownerId: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (ownerId !== null && (!ownerId.trim() || ownerId.length > 256)) throw new Error('Invalid account')
  const key = createHash('sha256').update(JSON.stringify([canonicalDeviceServer(serverUrl), ownerId])).digest('hex')
  return join(defaultDataDir(flavor, env), 'accounts', key)
}

/** Account directory hashes plus a home path can exceed Unix socket limits.
 * Keep the socket in a user-owned directory and keep secrets in the profile. */
function daemonSocket(dataDir: string) {
  const socket = join(dataDir, 'daemon.sock')
  if (process.platform !== 'win32' && Buffer.byteLength(socket) <= 100) return socket
  const key = createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, 32)
  if (process.platform === 'win32') return '\\\\.\\pipe\\mikka-daemon-' + key
  const short = join(dirname(dirname(resolve(dataDir))), '.mikka-' + key + '.sock')
  return Buffer.byteLength(short) <= 100 && dirname(resolve(dataDir)).endsWith('/accounts')
    ? short : join(homedir(), '.mikka-' + key + '.sock')
}

/** The daemon's files and local socket. */
export function daemonPaths(dataDir: string) {
  return {
    dataDir,
    socket: daemonSocket(dataDir),
    lock: join(dataDir, "daemon.lock"),
    secret: join(dataDir, "daemon.secret"),
    device: join(dataDir, "device.json"),
    cliAuth: join(dataDir, "cli-auth.json"),
    deviceStatus: join(dataDir, "device-status.json"),
    journal: join(dataDir, "runs.json"),
    outbox: join(dataDir, "outbox"),
    worktrees: join(dataDir, "worktrees"),
    repos: join(dataDir, "repos"),
    adapterState: join(dataDir, "adapters"),
    /** Pinned Claude Code and Codex the daemon installs for its runs. */
    harness: join(dataDir, "harness"),
    logs: join(dataDir, "logs"),
  }
}
export type DaemonPaths = ReturnType<typeof daemonPaths>
