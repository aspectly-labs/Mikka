import { chmodSync, existsSync, mkdirSync } from 'node:fs'

import type { Flavor } from '@mikka/protocol'

import type { AutoUpdateRuntime } from './auto-update'
import type { ComputerBroker } from './computer/broker.mjs'
import type { CredentialExecutorAuthority } from './computer/credential-executor'
import { loadDeviceFile, readBoundDevice, writeDeviceStatusSnapshot } from './device-file'
import { readJson, writeJsonAtomic } from './fs-util'
import type { HarnessOptions } from './harnesses'
import { acquireLock } from './lock'
import type { Logger } from './log'
import type { DaemonPaths } from './paths'
import type { QuotaSource } from './quota/poller'
import { assertSafeAbsolutePath } from './safe-path'
import type { ServerLink } from './server-link'

/** What `daemon status` says about the device session (decision 2026-11-17-2215). */
export type DaemonSessionState = "signed_out" | "connecting" | "open" | "update_required" | "gateway_required"

export interface DaemonOptions extends HarnessOptions {
  /** Supplied only by the managed public npm CLI. */
  autoUpdate?: AutoUpdateRuntime
  flavor: Flavor
  link: ServerLink
  /** A desktop profile pins both the server link and its enrolled account. */
  expectedOwnerId?: string
  /** Absolute trusted installation path supplied by the daemon launcher. */
  localResources?: string
  /** Device credential; otherwise read from `device.json`. */
  credential?: string
  mockSpeed?: number
  fixturesDir?: string
  log?: Logger
  /** Jitter for the session's redial backoff (tests). */
  random?: () => number
  /** Watchdog limit without progress (default 10 minutes). */
  stallMs?: number
  /** Finished worktrees older than this are removed. */
  retentionMs?: number
  /** Keep acceptance worktrees, refs and failed clones for later inspection. */
  retainResources?: boolean
  /**
   * On-demand subscription-quota reader (never polled while idle). Omitted or `null`: disabled.
   */
  quotaSource?: QuotaSource | null
  /** `null` disables local harnesses and computer detection for mock runs. */
  agentSandbox?: null
  /** One-use control-plane locator; the existing registered claim still authorizes it. */
  initialRunId?: string
  /** Linux-only operator mode; no native/local credential source is opened. */
  hostedSubscriptions?: boolean
  /** Private task-image entry only. Registration has completed on the server. */
  taskRegistered?: () => void
  /** Trusted acceptance launcher only; opt in to persisted run/CLI diagnostics. */
  collectCliTiming?: boolean
  /** Only the trusted E2B runner is allowed to select its isolated socket. */
  e2bContainerRuntime?: boolean
  /** Trusted infrastructure supplies its already-listening review broker. */
  computerBroker?: ComputerBroker
  /** Trusted E2B mode: create a guarded broker tied to the run journal. */
  cloudComputer?: boolean
  /** Trusted infrastructure only. Omit until the persistent action authority,
   * live target fence, and credential service are installed together. */
  credentialExecutorAuthority?: CredentialExecutorAuthority
  /** Called once the daemon stopped after `daemon.drain`. */
  onDrained?: () => void
  /**
   * Called once the daemon stopped because another process took its data
   * dir lock; the process should exit (the CLI exits 1).
   */
  onLockLost?: (error: Error) => void
}

export function lockDaemonProfile(paths: DaemonPaths, onCompromised?: (error: Error) => void) {
  const dataDir = assertSafeAbsolutePath(paths.dataDir, 'daemon dataDir')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  // A directory that already exists keeps its previous mode.
  if (process.platform !== "win32") chmodSync(dataDir, 0o700)
  return acquireLock(dataDir, paths.lock, onCompromised, { socketPath: paths.socket })
}

export function readDaemonProfile(paths: DaemonPaths, options: DaemonOptions, log: Logger) {
  const serverUrl = !options.hostedSubscriptions && options.link.serverUrl
  const device = serverUrl
    ? readBoundDevice(paths, serverUrl, options.expectedOwnerId)
    : loadDeviceFile(readJson(paths.device))
  if (serverUrl) {
    if (!existsSync(paths.device)) writeJsonAtomic(paths.device, device)
    if (!device.credential && !options.credential) options.link.clearCredential?.()
  }
  const startupSnapshotError = writeDeviceStatusSnapshot(paths.deviceStatus, device)
  if (startupSnapshotError) log.warn({ err: startupSnapshotError }, "device status snapshot write failed")
  return device
}
