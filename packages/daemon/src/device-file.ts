import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DAEMON_RPC_ERRORS } from '@mikka/protocol'
import { DaemonError } from './errors'
import { readJson, writeJsonAtomic } from "./fs-util"
import type { DaemonPaths } from './paths'
import type { DeviceRepo } from "./server-link"

/** Persisted in `device.json` (mode 0600). */
export interface DeviceFile {
  completedDeviceCommands?: string[]
  failedDeviceCommands?: { id: string; error: string }[]
  credential?: string
  /** The issuer and account bound to this installation's private state. */
  serverUrl?: string
  ownerId?: string
  /**
   * This machine's one device id, the same in every workspace it joins
   * (ADR ORV-284). Kept across sign-outs and workspace switches.
   */
  deviceId?: string
  /** Assigned by hosted worker bootstrap. Local devices serve jobs in each authorized workspace. */
  workspaceId?: string
  /** Last repository settings from the server; paths are logical keys locally. */
  repos?: DeviceRepo[]
}

/**
 * Reads `device.json`. Files from before ADR ORV-284 also hold `deviceIds`,
 * one id per workspace; the current id wins, else the first saved one, and
 * the map is dropped on the next save.
 */
export function loadDeviceFile(raw: unknown): DeviceFile {
  if (!raw || typeof raw !== "object") return {}
  const { deviceIds, ...file } = raw as DeviceFile & {
    deviceIds?: Record<string, unknown>
  }
  if (!file.deviceId && deviceIds && typeof deviceIds === "object") {
    const first = Object.values(deviceIds).find(
      (id): id is string => typeof id === "string"
    )
    if (first) file.deviceId = first
  }
  return file
}

/** Check the issuer under the daemon lock before login or replaying any work.
 * A lost device file does not make the old journal or pending uploads public. */
export function readBoundDevice(paths: DaemonPaths, serverUrl: string, ownerId?: string): DeviceFile {
  if (!existsSync(paths.device)) {
    const state = [paths.journal, paths.outbox, paths.deviceStatus, paths.worktrees, paths.repos, paths.adapterState, join(paths.dataDir, 'capture-pending')]
    if (!state.some(path => existsSync(path))) return { serverUrl, ownerId }
  } else {
    const device = loadDeviceFile(readJson(paths.device))
    const assigned = device.credential || device.deviceId || device.workspaceId
    if (device.serverUrl === serverUrl && (!assigned || device.ownerId) &&
      (!ownerId || !device.ownerId || ownerId === device.ownerId)) {
      delete device.workspaceId
      return device
    }
  }
  throw new DaemonError(DAEMON_RPC_ERRORS.unauthorized, 'localDeviceMismatch')
}

/** Non-secret device identity the desktop may read while the daemon is offline. */
export interface DeviceStatusFile {
  deviceId?: string
  workspaceId?: string
  signedIn?: boolean
}

/** Projects the persisted device file down to data that may cross out of the daemon. */
export function deviceStatusFile(file: DeviceFile): DeviceStatusFile {
  return {
    ...(file.deviceId ? { deviceId: file.deviceId } : {}),
    ...(file.workspaceId ? { workspaceId: file.workspaceId } : {}),
    signedIn: Boolean(file.credential),
  }
}

/** Reads `device-status.json`; unknown or malformed fields are dropped. */
export function loadDeviceStatusFile(raw: unknown): DeviceStatusFile {
  if (!raw || typeof raw !== "object") return {}
  const input = raw as Record<string, unknown>
  return {
    ...(typeof input.deviceId === "string" ? { deviceId: input.deviceId } : {}),
    ...(typeof input.workspaceId === "string" ? { workspaceId: input.workspaceId } : {}),
    signedIn: input.signedIn === true,
  }
}

/** Writes the derived non-secret snapshot without letting it break device state. */
export function writeDeviceStatusSnapshot(file: string, device: DeviceFile): Error | undefined {
  try {
    writeJsonAtomic(file, deviceStatusFile(device))
    return undefined
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}
