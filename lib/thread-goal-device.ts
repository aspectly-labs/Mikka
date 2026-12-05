import { and, eq, isNull } from 'drizzle-orm'
import { isDeviceOnline, type DeviceSessionState } from '@mikka/protocol/device'
import type { HarnessInfo } from '@mikka/protocol/harness'
import type { WorkerDefinitionSnapshot } from '@/lib/agent-kit/worker'
import { db } from '@/lib/db'
import { devices } from '@/lib/db/schema'

export function acceptsCodexGoal(device: (DeviceSessionState & { harnesses: HarnessInfo[] }) | undefined, resume: boolean) {
  return Boolean(device && isDeviceOnline(device) && device.harnesses.some(harness => harness.harness === 'codex' && harness.installed &&
    harness.codexGoal && (!resume || harness.codexGoalResume)))
}

export function acceptsClaudeGoal(device: (DeviceSessionState & { harnesses: HarnessInfo[] }) | undefined) {
  return Boolean(device && isDeviceOnline(device) && device.harnesses.some(harness =>
    harness.harness === 'claude_code' && harness.installed && harness.claudeGoal))
}

type GoalModelIdentity = Pick<WorkerDefinitionSnapshot, 'model' | 'apiKey' | 'credits' | 'subscription'>

export function matchesClaudeGoalModel(original: GoalModelIdentity | null | undefined, current: GoalModelIdentity | null | undefined) {
  return Boolean(original && current && !original.subscription && !current.subscription && original.model === current.model &&
    original.apiKey?.keyId === current.apiKey?.keyId && original.apiKey?.model === current.apiKey?.model &&
    original.credits?.model === current.credits?.model)
}

export async function readGoalDevice(ownerId: string, deviceId: string) {
  const [device] = await db.select({ harnesses: devices.harnesses, sessionOpenedAt: devices.sessionOpenedAt, sessionClosedAt: devices.sessionClosedAt })
    .from(devices).where(and(eq(devices.id, deviceId), eq(devices.ownerId, ownerId), eq(devices.kind, 'local'),
      eq(devices.enabled, true), isNull(devices.removedAt))).limit(1)
  return device
}
