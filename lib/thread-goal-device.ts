import { and, eq, isNull } from 'drizzle-orm'
import { isDeviceOnline, type DeviceSessionState } from '@mikka/protocol/device'
import type { HarnessInfo } from '@mikka/protocol/harness'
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

export async function readGoalDevice(ownerId: string, deviceId: string) {
  const [device] = await db.select({ harnesses: devices.harnesses, sessionOpenedAt: devices.sessionOpenedAt, sessionClosedAt: devices.sessionClosedAt })
    .from(devices).where(and(eq(devices.id, deviceId), eq(devices.ownerId, ownerId), eq(devices.kind, 'local'),
      eq(devices.enabled, true), isNull(devices.removedAt))).limit(1)
  return device
}
