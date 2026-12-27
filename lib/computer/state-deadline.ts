import type { ComputerState } from '@mikka/protocol/computer'

/** The earliest observed expiry needs a fresh read. A recurring heartbeat
 * extends the next read only when the server actually observes that extension. */
export function computerLiveState(workspaceId: string, deadlines: readonly (Date | string | number | null | undefined)[], now = Date.now()): NonNullable<ComputerState['live']> {
  const dates = deadlines.filter(value => value != null).map(value => new Date(value!).getTime()).filter(Number.isFinite)
  if (!dates.length) return { workspaceId }
  const expiresAt = Math.min(...dates)
  return { workspaceId, deadline: { at: new Date(expiresAt).toISOString(), afterMs: Math.max(0, Math.ceil(expiresAt - now)) } }
}
