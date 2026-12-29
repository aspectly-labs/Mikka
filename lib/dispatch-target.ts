import 'server-only'
import type { Pool } from 'pg'
import { deviceIsOnline, type DevicePresence } from './device-presence'

// Where a dispatch runs when the person named the place (decision
// 2026-11-01-1330-one-thread-per-task, device targets): one of their own
// computers, or the cloud. The server checks the computer every time; a
// computer that is not theirs, removed or unknown is refused, and one that
// is offline or switched off gets the 没有可用的电脑 card at once, with nothing
// queued and no other computer picked instead.

/** What the person asked for: one of their computers by id, or the cloud. */
export type DispatchTarget = 'cloud' | { deviceId: string }

/** Where a run actually runs, as the dispatch result reports it. */
type RunPlacement = { kind: 'device'; deviceId: string; name: string } | { kind: 'cloud' }

type Query = Pick<Pool, 'query'>

type DeviceAgent = { id: string; harness: string }

/** Read the named computer and its owner's installed Agents together, in dispatch order. */
export async function targetDevice(query: Query, userId: string, deviceId: string): Promise<
  { deviceId: string; agents: DeviceAgent[] } | { error: 'notFound' | 'unavailable' }> {
  const { rows: [device] } = await query.query<DevicePresence & { enabled: boolean; agents: DeviceAgent[] | null }>(
    `SELECT d.id,d.enabled,d."sessionOpenedAt",d."sessionClosedAt",
       (SELECT jsonb_agg(jsonb_build_object('id',a.id,'harness',a.harness) ORDER BY a."createdAt",a.id)
        FROM agents a WHERE a."deviceId"=d.id AND a."userId"=d."ownerId"
          AND d.harnesses @> jsonb_build_array(jsonb_build_object('harness',a.harness,'installed',true))) AS agents
     FROM devices d WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='local' AND d."removedAt" IS NULL`, [deviceId, userId])
  if (!device) return { error: 'notFound' }
  if (!device.enabled || !deviceIsOnline(device) || !device.agents) return { error: 'unavailable' }
  return { deviceId: device.id, agents: device.agents }
}

/** Where the run is: the person's computer by name, or the cloud (a Bot computer or a thread machine). */
export async function runPlacement(query: Query, userId: string, runId: string): Promise<RunPlacement | null> {
  const { rows: [row] } = await query.query<{ deviceId: string | null; name: string | null; kind: string | null; cloud: boolean }>(
    `SELECT r."deviceId",d.name,d.kind,EXISTS (SELECT 1 FROM computer_run_bindings b WHERE b."runId"=r.id) AS cloud
     FROM agent_runs r LEFT JOIN devices d ON d.id=r."deviceId" WHERE r.id=$1 AND r."userId"=$2`, [runId, userId])
  if (!row) return null
  if (row.cloud || row.kind === 'cloud') return { kind: 'cloud' }
  return row.deviceId && row.name ? { kind: 'device', deviceId: row.deviceId, name: row.name } : null
}

/** Whether `target` names another place than where `placement` is; no target never moves a thread. */
export function movesThread(target: DispatchTarget | undefined, placement: RunPlacement | null): boolean {
  if (!target || !placement) return false
  return target === 'cloud' ? placement.kind !== 'cloud' : placement.kind !== 'device' || placement.deviceId !== target.deviceId
}

/** A named Agent must match the model. Without either choice, only a single harness is unambiguous. */
export function chooseDeviceAgent(agents: readonly DeviceAgent[], agentId?: string, harness?: string):
  { id: string } | { error: 'agentRequired' | 'agentHarnessMissing' } {
  const agent = agents.find(item => (!agentId || item.id === agentId) && (!harness || item.harness === harness))
  if (!agent) return { error: 'agentHarnessMissing' }
  if (!agentId && !harness && agents.some(item => item.harness !== agent.harness)) return { error: 'agentRequired' }
  return { id: agent.id }
}
