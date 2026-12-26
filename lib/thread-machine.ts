import type { E2BComputeSpec } from './cloud-computer/e2b-template-pricing'

export type ThreadMachineKind = 'cloud' | 'laptop' | 'server'

/** online/offline for a computer or server; the E2B sandbox's own state for a cloud machine. */
export type ThreadMachineState = 'online' | 'offline' | 'starting' | 'running' | 'paused' | 'restore' | 'ended' | 'error'

export interface ThreadMachine {
  kind: ThreadMachineKind
  state: ThreadMachineState
  /** The device's name; null for a cloud machine, which is named by its sandbox. */
  name: string | null
  platform: string | null
  arch: string | null
  hostname: string | null
  lastSeenAt: string | null
  /** Only for a cloud machine. */
  cloud: { sandboxId: string; template: string; createdAt: string; endedAt: string | null; compute?: E2BComputeSpec } | null
}

/** A device row's kind: a cloud row is cloud; a server is what its daemon reported, else a desktop OS is a laptop. */
export function deviceMachineKind(device: { kind: string | null; deviceType: string | null; platform: string | null }): ThreadMachineKind {
  if (device.kind === 'cloud') return 'cloud'
  if (device.deviceType === 'server') return 'server'
  if (device.platform === 'darwin' || device.platform === 'win32') return 'laptop'
  return device.platform ? 'server' : 'laptop'
}

const CLOUD_STATES = new Set<ThreadMachineState>(['starting', 'running', 'paused', 'restore', 'ended', 'error'])

/** An ended DB write fences new work before provider cleanup. Until its
 * resource references are cleared, use the existing error state rather than
 * presenting an unacknowledged retirement as complete. */
export function cloudMachineState(state: string, resources?: { sandboxId?: string | null; workerLeaseId?: string | null; workerLeaseUntil?: Date | string | null }): ThreadMachineState {
  if (state === 'ended' && (resources?.sandboxId || resources?.workerLeaseId || resources?.workerLeaseUntil)) return 'error'
  return CLOUD_STATES.has(state as ThreadMachineState) ? state as ThreadMachineState : 'error'
}
